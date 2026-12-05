#include "arena.hpp"
#include <charconv>
#include <sstream>
#include <emscripten/emscripten.h>

namespace {
using namespace arena;

uint64_t parse_seed(std::string_view text) {
    uint64_t value{};
    const auto end = text.data() + text.size();
    auto [next, error] = std::from_chars(text.data(), end, value);
    if (error != std::errc{} || next != end) throw std::invalid_argument("invalid decimal uint64 seed");
    return value;
}

Config load(Json doc, const std::vector<Faction>& strategies, uint64_t seed) {
    if (!doc.is_object()) throw std::invalid_argument("config must be an object");
    doc["seed"] = seed;
    Config cfg = parse_config(doc, "config");
    if (doc.at("factions").size() != strategies.size()) throw std::invalid_argument("one strategy required per slot");
    for (const auto& slot : doc.at("factions")) bind_faction(cfg, strategies.at(cfg.factions.size()), slot);
    return cfg;
}

template<class Fn>
const char* respond(Fn fn) {
    static std::string response;
    try { response = Json{{"result",fn()}}.dump(); }
    catch (const std::exception& error) { response = Json{{"error",error.what()}}.dump(); }
    return response.c_str();
}

std::vector<Faction> compile_slots(const Json& genes) {
    if (!genes.is_array() || genes.size() < 2 || genes.size() > 6) throw std::invalid_argument("expected 2..6 faction strategies");
    std::vector<Faction> result;
    for (const auto& gene : genes) result.push_back(compile_strategy(gene,"strategy"));
    return result;
}
}

extern "C" {
EMSCRIPTEN_KEEPALIVE const char* arena_validate(const char* gene) {
    return respond([&] { compile_strategy(parse_json(gene,"strategy"),"strategy"); return true; });
}
EMSCRIPTEN_KEEPALIVE const char* arena_migrate(const char* gene) {
    return respond([&] { return migrate_strategy_text(gene); });
}
EMSCRIPTEN_KEEPALIVE const char* arena_match(const char* config, const char* genes, const char* decimal_seed) {
    return respond([&] {
        auto cfg = load(parse_json(config,"config"),compile_slots(parse_json(genes,"strategies")),parse_seed(decimal_seed));
        std::ostringstream replay;
        auto result = simulate(std::move(cfg), &replay);
        return Json{{"replay",replay.str()},{"summary",result.dump()+"\n"}};
    });
}
EMSCRIPTEN_KEEPALIVE const char* arena_batch(const char* config, const char* genes, const char* decimal_seeds) {
    return respond([&] {
        auto seeds=parse_json(decimal_seeds,"seeds");
        if (!seeds.is_array()) throw std::invalid_argument("expected an array of decimal string seeds");
        Config cfg=load(parse_json(config,"config"),compile_slots(parse_json(genes,"strategies")),0);
        Json results=Json::array();
        for (const auto& seed : seeds) {
            cfg.seed=parse_seed(seed.get_ref<const std::string&>());
            results.push_back(simulate(cfg,nullptr).dump()+"\n");
        }
        return results;
    });
}
}
