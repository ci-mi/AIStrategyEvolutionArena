#pragma once
#include "config.hpp"
#include <array>
#include <cstdint>
#include <map>
#include <optional>
#include <ostream>
#include <stdexcept>

namespace arena {
using I = std::int32_t;
struct Pos {
    I x{}, y{};
    bool operator==(const Pos&) const = default;
};
struct Unit {
    I id{}, faction{};
    Pos pos{};
    I energy{}, born_tick{};
    std::string action = "IDLE", matched_rule_id = "__fallback_idle__";
    I state{}, reg{};
};
struct Signal {
    I id{}, emitter_id{}, faction{};
    Pos pos{};
    std::string signal_type;
    I tick_emitted{}, expires_at_tick{};
};
struct Stats {
    std::int64_t kills{}, deaths{}, births{}, total_harvested{}, attacks_made{}, broadcasts_sent{}, lifespan{};
    std::map<std::string, std::int64_t> rule_hit_counts;
    std::array<std::int64_t, 16> death_heatmap_buckets{};
};
struct World {
    Config config;
    // Tick to execute, or the number of completed ticks when producing a summary.
    I tick=0, next_unit_id=1, next_signal_id=1;
    std::vector<I> resources;
    std::vector<bool> regen;
    std::vector<Unit> units;
    std::vector<Signal> signals;
    std::vector<Stats> stats;
};
struct Intent {
    std::string action="IDLE", rule_id="__fallback_idle__", signal_type;
    Pos dst{};
    I target_id=0;
    bool formation_move=false;
    std::optional<I> next_state, next_reg;
};
struct SplitMix64 {
    std::uint64_t state;
    std::uint64_t next_u64();
    std::uint64_t next_range(std::uint64_t bound);
};
std::uint64_t tie_hash(std::uint64_t seed, std::uint64_t tag, std::uint64_t tick, std::uint64_t key);
class InvariantError : public std::logic_error {public: using std::logic_error::logic_error;};
World initialize(Config config);
std::vector<Intent> decide(const World&);
void settle(World&, const std::vector<Intent>&, Json* events);
void verify(const World&);
std::optional<std::string> termination(const World&);
Json simulate(Config config, std::ostream* replay);
Json header(const World&);
Json frame(const World&, const Json& events);
Json summary(const World&, const std::string& reason);
} // namespace arena
