#pragma once

#include <cstdint>
#include <array>
#include <optional>
#include <string_view>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

namespace arena {

using Json = nlohmann::json;

struct Params {
    int32_t map_width = 32;
    int32_t map_height = 32;
    int32_t max_ticks = 400;
    bool stop_on_last_faction_standing = true;
    int32_t initial_units_per_faction = 6;
    int32_t max_units_per_faction = 24;
    int32_t initial_energy = 60;
    int32_t max_energy = 150;
    int32_t vision_radius = 5;
    int32_t signal_radius = 10;
    int32_t signal_ttl = 3;
    int32_t upkeep_cost = 1;
    int32_t move_cost = 2;
    int32_t harvest_cost = 2;
    int32_t harvest_amount = 14;
    int32_t attack_cost = 4;
    int32_t attack_damage = 28;
    int32_t kill_bounty = 20;
    int32_t corpse_drop_max = 30;
    int32_t broadcast_cost = 2;
    int32_t reproduce_threshold = 100;
    int32_t reproduce_cost = 55;
    int32_t child_initial_energy = 45;
    int32_t resource_cluster_count = 8;
    int32_t max_cell_resource = 100;
    int32_t regen_tile_threshold = 30;
    int32_t regen_interval = 5;
    int32_t regen_amount = 2;
};

enum Metric : uint8_t {
    SelfEnergy, CellResource, Tick, FactionCount, AdjacentFree, VisibleEnemies, VisibleAllies,
    AdjacentEnemies, AdjacentAllies, NearestEnemyDist, NearestEnemyEnergy, NearestAllyDist,
    NearestResourceDist, MaxResource, AllyOre, AllyHelp, AllyRally, AllyDanger,
    EnemyOre, EnemyHelp, EnemyRally, EnemyDanger, SelfState, SelfReg, EnemyDir, AllyDir, ResourceDir, SignalDir, MetricCount
};

inline constexpr std::array<std::string_view, MetricCount> metric_names{
    "SELF_ENERGY", "CELL_RESOURCE", "TICK", "FACTION_UNIT_COUNT", "ADJACENT_FREE_CELLS",
    "VISIBLE_ENEMY_COUNT", "VISIBLE_ALLY_COUNT", "ADJACENT_ENEMY_COUNT", "ADJACENT_ALLY_COUNT",
    "NEAREST_ENEMY_DIST", "NEAREST_ENEMY_ENERGY", "NEAREST_ALLY_DIST", "NEAREST_RESOURCE_DIST",
    "MAX_VISIBLE_RESOURCE", "HEARD_ALLY_SIGNAL_RICH_ORE", "HEARD_ALLY_SIGNAL_HELP",
    "HEARD_ALLY_SIGNAL_RALLY", "HEARD_ALLY_SIGNAL_DANGER", "HEARD_ENEMY_SIGNAL_RICH_ORE",
    "HEARD_ENEMY_SIGNAL_HELP", "HEARD_ENEMY_SIGNAL_RALLY", "HEARD_ENEMY_SIGNAL_DANGER",
    "SELF_STATE", "SELF_REG", "NEAREST_ENEMY_DIR", "NEAREST_ALLY_DIR", "NEAREST_RESOURCE_DIR", "NEAREST_SIGNAL_DIR"
};

enum class Op : uint8_t { LT, LTE, EQ, NEQ, GTE, GT };
enum class Action : uint8_t { IDLE, HARVEST, REPRODUCE, BROADCAST, ATTACK, MOVE, FOLLOW, GUARD };
Action action_id(std::string_view name);
std::string_view action_name(Action action);
struct Condition {
    Metric metric;
    Op op;
    Condition(std::string_view metric_name, std::string_view op_name, int32_t threshold);
    int32_t value;
};

struct Rule {
    std::string id;
    int32_t priority, weight;
    std::vector<Condition> conditions;
    Action action = Action::IDLE;
    std::string move_target, attack_target, signal_type, guard_target, follow_target;
    std::vector<std::vector<Condition>> groups;
    std::optional<int32_t> next_state, next_reg;
};

struct Faction {
    std::string id, name, color;
    std::vector<Rule> rules;
};

struct Config {
    uint64_t seed;
    Params p;
    std::vector<Faction> factions;
};

Json parse_json(std::string_view text, const std::string& where);
Faction compile_strategy(const Json& strategy, const std::string& where);
std::string migrate_strategy_text(std::string_view strategy);
Config parse_config(const Json& doc, const std::string& where);
void bind_faction(Config& config, Faction strategy, const Json& slot);
void validate_manifest(const Json& manifest);
Json params_json(const Params& params);

} // namespace arena
