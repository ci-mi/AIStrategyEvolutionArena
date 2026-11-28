#include "arena.hpp"
#include <charconv>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <set>

namespace {
namespace fs = std::filesystem;
using namespace arena;
struct UsageError : std::runtime_error {using std::runtime_error::runtime_error;};
struct Options {
    fs::path config, replay, summary;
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
        if (key!="--config" && key!="--replay-out" && key!="--summary-out" && key!="--seed")
            throw UsageError("unknown option: "+key.string());
        if (++i==args.size() || args[i].empty() || args[i].native().starts_with(fs::path("--").native()))
            throw UsageError("missing value for "+key.string());
        if (key=="--config") o.config=args[i];
        else if (key=="--replay-out") o.replay=args[i];
        else if (key=="--summary-out") o.summary=args[i];
        else {
            const auto value=args[i].string();
            std::uint64_t parsed{};
            auto [end,err]=std::from_chars(value.data(),value.data()+value.size(),parsed);
            if (end!=value.data()+value.size() || err!=std::errc{}) throw UsageError("invalid uint64 --seed");
            o.seed=parsed;
        }
    }
    if (o.config.empty()) throw UsageError("--config is required");
    if (o.no_replay && !o.replay.empty()) throw UsageError("--no-replay conflicts with --replay-out");
    return o;
}
bool same_file(const fs::path& a,const fs::path& b) {
    if (a.empty() || b.empty()) return false;
    if (fs::exists(a) && fs::exists(b)) return fs::equivalent(a,b);
    return fs::weakly_canonical(fs::absolute(a))==fs::weakly_canonical(fs::absolute(b));
}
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
int run(const std::vector<fs::path>& args) try {
    const auto o=parse(args);
    auto config=load_config(o.config);
    if (o.seed) config.seed=*o.seed;
    if (o.validate_only) return 0;
    if (same_file(o.replay,o.summary))
        throw UsageError("replay and summary paths must be distinct");
    for (const auto& input : config.input_paths)
        if (same_file(input,o.replay) || same_file(input,o.summary))
            throw UsageError("output path conflicts with an input file");
    auto w=initialize(std::move(config));
    std::ofstream replay;
    std::ofstream report;
    if (!o.replay.empty()) replay=output(o.replay);
    // Opening a previously missing path also reveals aliases on case-insensitive volumes.
    if (same_file(o.replay,o.summary)) throw UsageError("replay and summary paths refer to the same file");
    if (!o.summary.empty()) report=output(o.summary);
    if (replay.is_open()) write_record(replay,header(w));
    std::optional<std::string> reason;
    do {
        auto intents=decide(w);
        Json events;
        settle(w,intents,replay.is_open()? &events : nullptr);
        verify(w);
        if (replay.is_open()) write_record(replay,frame(w,events));
        ++w.tick;
        reason=termination(w);
    } while (!reason);
    const auto result=summary(w,*reason);
    if (replay.is_open()) {write_record(replay,result); replay.close();}
    if (report.is_open()) {
        write_record(report,result);
        report.close();
    } else if (o.replay.empty()) {
        write_record(std::cout,result);
    }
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
