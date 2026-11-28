#pragma once

#include <cstdint>
#include <filesystem>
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

struct Condition {
    std::string metric, op;
    int32_t value;
};

struct Rule {
    std::string id;
    int32_t priority, weight;
    std::vector<Condition> conditions;
    std::string action, move_target, attack_target, signal_type;
};

struct Faction {
    std::string id, name, color;
    std::vector<Rule> rules;
};

struct Config {
    uint64_t seed;
    Params p;
    std::vector<Faction> factions;
    std::vector<std::filesystem::path> input_paths;
};

Config load_config(const std::filesystem::path& path);
Json params_json(const Params& params);

} // namespace arena
