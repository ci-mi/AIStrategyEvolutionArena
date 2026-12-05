#include "arena.hpp"
#include <charconv>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <set>
#include <atomic>
#include <thread>

#ifdef _WIN32
#define NOMINMAX
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#endif

namespace {
namespace fs = std::filesystem;
using namespace arena;
struct UsageError : std::runtime_error {using std::runtime_error::runtime_error;};
struct Options {
    fs::path config, replay, summary, batch, batch_out, migrate, out;
    unsigned jobs = 1;
    bool no_replay=false, validate_only=false;
    std::optional<std::uint64_t> seed;
};
Options parse(const std::vector<fs::path>& args) {
    Options o;
    std::set<fs::path> seen;
    for (size_t i=0; i<args.size(); ++i) {
        const auto& key=args[i];
        if (!seen.insert(key).second) throw UsageError("duplicate option: "+key.string());
        if (key=="--no-replay") {o.no_replay=true; continue;}
        if (key=="--validate-only") {o.validate_only=true; continue;}
        if (key!="--config" && key!="--replay-out" && key!="--summary-out" && key!="--seed" &&
            key!="--batch" && key!="--batch-out" && key!="--jobs" && key!="--migrate-v2" && key!="--out")
            throw UsageError("unknown option: "+key.string());
        if (++i==args.size() || args[i].empty() || args[i].native().starts_with(fs::path("--").native()))
            throw UsageError("missing value for "+key.string());
        if (key=="--config") o.config=args[i];
        else if (key=="--replay-out") o.replay=args[i];
        else if (key=="--summary-out") o.summary=args[i];
        else if (key=="--batch") o.batch=args[i];
        else if (key=="--batch-out") o.batch_out=args[i];
        else if (key=="--migrate-v2") o.migrate=args[i];
        else if (key=="--out") o.out=args[i];
        else if (key=="--jobs") {
            const auto value=args[i].string();
            auto [end,err]=std::from_chars(value.data(),value.data()+value.size(),o.jobs);
            if (end!=value.data()+value.size() || err!=std::errc{} || !o.jobs) throw UsageError("invalid --jobs");
        } else {
            const auto value=args[i].string();
            std::uint64_t parsed{};
            auto [end,err]=std::from_chars(value.data(),value.data()+value.size(),parsed);
            if (end!=value.data()+value.size() || err!=std::errc{}) throw UsageError("invalid uint64 --seed");
            o.seed=parsed;
        }
    }
    if (int(!o.config.empty()) + int(!o.batch.empty()) + int(!o.migrate.empty()) != 1)
        throw UsageError("specify exactly one of --config, --batch or --migrate-v2");
    if (o.config.empty() && (o.no_replay || o.validate_only || o.seed || !o.replay.empty() || !o.summary.empty()))
        throw UsageError("single-match option requires --config");
    if (o.batch.empty() && (!o.batch_out.empty() || seen.contains("--jobs"))) throw UsageError("batch option requires --batch");
    if (o.migrate.empty() && !o.out.empty()) throw UsageError("--out requires --migrate-v2");
    if (o.no_replay && !o.replay.empty()) throw UsageError("--no-replay conflicts with --replay-out");
    return o;
}
struct PathOrder {
    bool operator()(const fs::path& a, const fs::path& b) const {
#ifdef _WIN32
        return CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_LESS_THAN;
#else
        return a < b;
#endif
    }
};
void write_record(std::ostream& out,const Json& record) {
    out << record.dump() << '\n';
    if (!out) throw std::ios_base::failure("writing JSON output failed");
}
std::ofstream output(const fs::path& path) {
    std::ofstream out;
    out.exceptions(std::ios::failbit | std::ios::badbit);
    out.open(path,std::ios::out | std::ios::binary);
    return out;
}
std::string path_name(const fs::path& path) {
    const auto name=path.u8string();
    return {name.begin(),name.end()};
}

std::string read_text(const fs::path& path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::ios_base::failure("cannot open " + path_name(path));
    input.exceptions(std::ios::badbit);
    return {std::istreambuf_iterator<char>(input), {}};
}

Json read_json(const fs::path& path) {
    return parse_json(read_text(path),path_name(path));
}

fs::path relative_path(const fs::path& base, const std::string& name) {
    if (name.find('\0') != std::string::npos) throw std::ios_base::failure("NUL byte in path");
    return base / fs::path(std::u8string(name.begin(), name.end()));
}

using Templates = std::map<fs::path, Faction, PathOrder>;
struct Match {
    Config config;
    // The cache outlives every worker. Materialize rules only for active worlds.
    std::vector<std::pair<const Faction*, Json>> slots;
    fs::path replay, summary;
};

Match load_match(const Json& doc, const fs::path& base, Templates& cache) {
    Match match;
    match.config = parse_config(doc, "match");
    for (const auto& slot : doc.at("factions")) {
        auto path = fs::weakly_canonical(relative_path(base, slot.at("strategy_path")));
        auto [it, inserted] = cache.try_emplace(path);
        if (inserted) it->second = compile_strategy(read_json(path), path_name(path));
        match.slots.emplace_back(&it->second, slot);
    }
    return match;
}

void check_outputs(const std::vector<fs::path>& paths, const fs::path& source, const Templates& cache) {
    std::set<fs::path, PathOrder> used;
    std::vector<fs::path> hard_links;
    auto add = [&](const fs::path& path, bool writing) {
        auto key = fs::weakly_canonical(fs::absolute(path));
        if (!used.insert(key).second) {
            if (writing) throw UsageError("output path conflicts with another file");
            return;
        }
        if (fs::exists(key) && fs::is_regular_file(key) && fs::hard_link_count(key) > 1) {
            if (writing && std::any_of(hard_links.begin(), hard_links.end(),
                    [&](const auto& other) { return fs::equivalent(key, other); }))
                throw UsageError("output path aliases another file");
            hard_links.push_back(std::move(key));
        }
    };
    add(source, false);
    for (const auto& entry : cache) add(entry.first, false);
    for (const auto& path : paths) if (!path.empty()) add(path, true);
}

Json execute(Match& match) {
    std::ofstream replay;
    if (!match.replay.empty()) replay=output(match.replay);
    for (const auto& [strategy, slot] : match.slots) bind_faction(match.config, *strategy, slot);
    Json result=simulate(std::move(match.config), replay.is_open() ? &replay : nullptr);
    if (replay.is_open()) replay.close();
    if (!match.summary.empty()) {
        auto report=output(match.summary);
        write_record(report,result);
        report.close();
    }
    return result;
}

void execute_batch(const Options& o) {
    const Json manifest=read_json(o.batch);
    validate_manifest(manifest);
    const auto base=o.batch.parent_path();
    Templates cache;
    std::vector<Match> matches;
    std::vector<fs::path> outputs{o.batch_out};
    for (auto row : manifest.at("matches")) {
        auto take_path = [&](const char* key) -> fs::path {
            if (!row.contains(key)) return {};
            auto path=relative_path(base,row.at(key));
            row.erase(key);
            outputs.push_back(path);
            return path;
        };
        auto replay=take_path("replay_out");
        auto summary_file=take_path("summary_out");
        Json params=manifest.value("rules_params",Json::object());
        if (row.contains("rules_params")) params.update(row.at("rules_params"));
        row["rules_params"]=std::move(params);
        row["schema_version"]="1.0.0";
        auto match=load_match(row,base,cache);
        match.replay=std::move(replay);
        match.summary=std::move(summary_file);
        matches.push_back(std::move(match));
    }
    check_outputs(outputs,o.batch,cache);
    std::vector<Json> results(matches.size());
    std::vector<std::exception_ptr> errors(matches.size());
    std::atomic_size_t next{0};
    auto worker=[&] {
        for (size_t i=next++; i<matches.size(); i=next++) {
            try { results[i]=execute(matches[i]); }
            catch (...) { errors[i]=std::current_exception(); }
        }
    };
    {
        std::vector<std::jthread> threads;
        auto jobs=std::min<size_t>({o.jobs,matches.size(),std::max(1u,std::thread::hardware_concurrency())});
        for (size_t i=1; i<jobs; ++i) threads.emplace_back(worker);
        worker();
    }
    for (const auto& error : errors) if (error) std::rethrow_exception(error);
    std::ofstream file;
    if (!o.batch_out.empty()) file=output(o.batch_out);
    for (const auto& result : results) write_record(file.is_open() ? file : std::cout,result);
    if (file.is_open()) file.close();
}

int run(const std::vector<fs::path>& args) try {
#ifdef _WIN32
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    const auto o=parse(args);
    if (!o.batch.empty()) { execute_batch(o); return 0; }
    if (!o.migrate.empty()) {
        auto result=migrate_strategy_text(read_text(o.migrate));
        check_outputs({o.out},o.migrate,{});
        if (o.out.empty()) std::cout << result << '\n';
        else { auto file=output(o.out); file << result << '\n'; file.close(); }
        return 0;
    }
    Templates cache;
    auto match=load_match(read_json(o.config),o.config.parent_path(),cache);
    if (o.seed) match.config.seed=*o.seed;
    if (o.validate_only) return 0;
    check_outputs({o.summary,o.replay},o.config,cache);
    match.replay=o.replay;
    match.summary=o.summary;
    auto result=execute(match);
    if (o.summary.empty() && o.replay.empty()) write_record(std::cout,result);
    return 0;
} catch (const std::invalid_argument& e) {
    std::cerr<<"validation: "<<e.what()<<'\n'; return 3;
} catch (const UsageError& e) {
    std::cerr<<"arguments: "<<e.what()<<'\n'; return 2;
} catch (const fs::filesystem_error& e) {
    std::cerr<<"filesystem: "<<e.what()<<'\n'; return 2;
} catch (const std::ios_base::failure& e) {
    std::cerr<<"I/O: "<<e.what()<<'\n'; return 2;
} catch (const std::exception& e) {
    std::cerr<<"internal error: "<<e.what()<<'\n'; return 4;
}
}
#ifdef _WIN32
int wmain(int argc,wchar_t** argv) {
#else
int main(int argc,char** argv) {
#endif
    return run(std::vector<std::filesystem::path>(argv+1,argv+argc));
}
