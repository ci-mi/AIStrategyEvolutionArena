#include "arena.hpp"
#include <array>
#include <iostream>
#include <stdexcept>

namespace {
using namespace arena;

void check(bool value, const std::string& message) {
    if (!value) throw std::runtime_error(message);
}

Unit unit(I id, I faction, Pos pos, I energy = 50) {
    Unit u{};
    u.id = id;
    u.faction = faction;
    u.pos = pos;
    u.energy = energy;
    u.born_tick = -1;
    return u;
}

World board() {
    World w{};
    w.config.seed = 42;
    w.config.p.map_width = 16;
    w.config.p.map_height = 16;
    w.config.p.vision_radius = 3;
    w.config.p.signal_radius = 5;
    w.config.p.reproduce_threshold = 100;
    w.config.p.max_units_per_faction = 4;
    w.config.factions.resize(2);
    w.resources.resize(256);
    w.tick = 4;
    w.units = {unit(1, 0, {3, 3})};
    return w;
}

Rule rule(std::string action) {
    Rule r{};
    r.id = "match";
    r.priority = 1;
    r.weight = 1;
    r.action = action;
    return r;
}

Intent run(World& w, const Rule& r) {
    w.config.factions[0].rules = {r};
    return decide(w).front();
}

void metric(World& w, const std::string& name, I expected) {
    Rule r = rule("IDLE");
    r.conditions = {{name, "EQ", expected}};
    check(run(w, r).rule_id == "match", name + " expected " + std::to_string(expected));
    r.conditions[0].value++;
    check(run(w, r).rule_id == "__fallback_idle__", name + " accepted an incorrect value");
}

void sensors() {
    World w = board();
    for (auto name : {"NEAREST_ENEMY_DIST", "NEAREST_ENEMY_ENERGY", "NEAREST_ALLY_DIST",
                      "NEAREST_RESOURCE_DIST"}) metric(w, name, 999);
    w.units = {unit(1, 0, {0, 0}), unit(2, 0, {0, 1}), unit(3, 1, {1, 0}, 88),
               unit(4, 1, {2, 1}, 11), unit(5, 0, {4, 0}), unit(6, 1, {3, 1})};
    w.resources[0] = 2;
    w.resources[16 * 2 + 1] = 18;
    w.resources[16 * 2 + 2] = 99;
    metric(w, "SELF_ENERGY", 50);
    metric(w, "CELL_RESOURCE", 2);
    metric(w, "TICK", 4);
    metric(w, "FACTION_UNIT_COUNT", 3);
    metric(w, "ADJACENT_FREE_CELLS", 0);
    metric(w, "VISIBLE_ENEMY_COUNT", 2);
    metric(w, "VISIBLE_ALLY_COUNT", 1);
    metric(w, "ADJACENT_ENEMY_COUNT", 1);
    metric(w, "ADJACENT_ALLY_COUNT", 1);
    metric(w, "NEAREST_ENEMY_DIST", 1);
    metric(w, "NEAREST_ENEMY_ENERGY", 88);
    metric(w, "NEAREST_ALLY_DIST", 1);
    metric(w, "NEAREST_RESOURCE_DIST", 0);
    metric(w, "MAX_VISIBLE_RESOURCE", 18);
    w.resources[0] = 0;
    metric(w, "NEAREST_RESOURCE_DIST", 3);
}

Signal signal(I id, I emitter, I faction, Pos pos, std::string type, I emitted, I expires) {
    Signal s{};
    s.id = id;
    s.emitter_id = emitter;
    s.faction = faction;
    s.pos = pos;
    s.signal_type = type;
    s.tick_emitted = emitted;
    s.expires_at_tick = expires;
    return s;
}

void hearing() {
    World w = board();
    for (auto type : {"RICH_ORE", "HELP", "RALLY", "DANGER"}) {
        w.signals = {signal(1, 1, 0, {3,3}, type, 1, 4), // listener's own signal
                     signal(2, 2, 0, {3,3}, type, 1, 4), // another emitter, same cell
                     signal(3, 3, 1, {8,3}, type, 1, 4), // on hearing radius
                     signal(4, 4, 1, {4,3}, type, 3, 5),
                     signal(5, 5, 1, {9,3}, type, 1, 4), // too distant
                     signal(6, 6, 1, {6,3}, type, 4, 7)}; // first heard next tick
        w.tick = 4;
        metric(w, std::string("HEARD_ALLY_SIGNAL_") + type, 1);
        metric(w, std::string("HEARD_ENEMY_SIGNAL_") + type, 2);
        w.tick = 5;
        metric(w, std::string("HEARD_ALLY_SIGNAL_") + type, 0);
        metric(w, std::string("HEARD_ENEMY_SIGNAL_") + type, 2);
        w.tick = 7;
        metric(w, std::string("HEARD_ENEMY_SIGNAL_") + type, 1);
        w.tick = 8;
        metric(w, std::string("HEARD_ENEMY_SIGNAL_") + type, 0);
    }
}

void choices() {
    World w = board();
    Rule a = rule("IDLE"), b = rule("BROADCAST"), c = rule("HARVEST");
    a.id = "z";
    b.id = "a";
    b.signal_type = "HELP";
    b.weight = 3;
    c.priority = 100;
    w.config.factions[0].rules = {c, a, b};
    for (I t = 0; t < 24; ++t) {
        w.tick = t;
        auto intent = decide(w)[0];
        bool expected_a = tie_hash(42, 1, t, 1) % 4 == 0;
        check(intent.rule_id == (expected_a ? "z" : "a"), "weight or array ordering");
        if (!expected_a) check(intent.signal_type == "HELP", "broadcast type");
    }
    w.resources[3 * 16 + 3] = 7;
    check(decide(w)[0].action == "HARVEST", "feasible highest priority");
    a.conditions = {{"SELF_ENERGY", "LT", 51}, {"SELF_ENERGY", "LTE", 50},
                    {"SELF_ENERGY", "EQ", 50}, {"SELF_ENERGY", "NEQ", 49},
                    {"SELF_ENERGY", "GTE", 50}, {"SELF_ENERGY", "GT", 49}};
    check(run(w, a).rule_id == "z", "all six comparisons");
    a.conditions[5].value = 50;
    check(run(w, a).rule_id == "__fallback_idle__", "conditions require AND");
    auto reproduce = rule("REPRODUCE");
    check(run(w, reproduce).action == "IDLE", "low energy");
    w.units[0].energy = 100;
    check(run(w, reproduce).action == "REPRODUCE", "threshold inclusive");
    w.config.p.max_units_per_faction = 1;
    check(run(w, reproduce).action == "IDLE", "faction cap");
    w.config.p.max_units_per_faction = 4;
    w.units[0].pos = {0, 0};
    w.units.push_back(unit(2, 1, {0,1}));
    w.units.push_back(unit(3, 1, {1,0}));
    check(run(w, reproduce).action == "IDLE", "no adjacent free cells");
}

Intent move(World& w, std::string target, std::string type = {}) {
    auto r = rule("MOVE");
    r.move_target = target;
    r.signal_type = type;
    return run(w, r);
}

void movement() {
    auto w = board();
    w.resources[3 * 16 + 3] = 99;
    check(move(w, "TOWARD_NEAREST_RESOURCE").action == "IDLE", "exclude own ore cell");
    w.resources[3 * 16 + 1] = 2;
    w.resources[1 * 16 + 3] = 2;
    w.resources[3 * 16 + 6] = 30;
    check(move(w, "TOWARD_NEAREST_RESOURCE").dst == Pos{3,2}, "ore row-major tie");
    w.resources[3 * 16 + 1] = 3;
    check(move(w, "TOWARD_NEAREST_RESOURCE").dst == Pos{2,3}, "nearest ore richness tie");
    check(move(w, "TOWARD_RICHEST_RESOURCE").dst == Pos{4,3}, "richest ore");
    w.units.push_back(unit(2, 1, {3,1}, 70));
    w.units.push_back(unit(3, 1, {1,3}, 60));
    w.units.push_back(unit(4, 1, {6,3}, 15));
    check(move(w, "TOWARD_NEAREST_ENEMY").dst == Pos{2,3}, "nearest enemy");
    check(move(w, "TOWARD_WEAKEST_ENEMY").dst == Pos{4,3}, "weakest enemy");
    w.units.push_back(unit(5, 0, {3,4}));
    w.units.push_back(unit(6, 0, {4,3}));
    check(move(w, "TOWARD_NEAREST_ALLY").dst == Pos{3,4}, "smallest ally ID tie");
    check(move(w, "AWAY_FROM_NEAREST_ENEMY").dst == Pos{3,2}, "away prefers free cell");
    w = board();
    auto hash = tie_hash(w.config.seed, 3, w.tick, 1);
    check(move(w, "TOWARD_MAP_CENTER").dst == ((hash & 1) ? Pos{3,4} : Pos{4,3}), "axis tie");
    w.units[0].pos = {2,7};
    check(move(w, "TOWARD_MAP_CENTER").dst == Pos{3,7}, "larger axis");
    w.units.push_back(unit(2, 1, {3,7}));
    check(move(w, "TOWARD_MAP_CENTER").dst == Pos{2,8}, "prefer unoccupied smaller axis");
    w.units[0].pos = {8,8};
    check(move(w, "TOWARD_MAP_CENTER").action == "IDLE", "center already reached");
    w.units = {unit(1, 0, {0,0}), unit(2, 1, {1,0})};
    check(move(w, "RANDOM_WALK").dst == Pos{0,1}, "random walk free neighbor");
    w.units.push_back(unit(3, 1, {0,1}));
    auto random_hash = tie_hash(w.config.seed, 2, w.tick, 1);
    check(move(w, "RANDOM_WALK").dst == ((random_hash % 2) ? Pos{0,1} : Pos{1,0}),
          "random walk occupied fallback, direction order");
    w = board();
    w.signals = {signal(1, 2, 0, {2,3}, "HELP", 2, 5), signal(2, 3, 0, {7,3}, "HELP", 3, 6),
                 signal(3, 4, 0, {3,4}, "RALLY", 3, 6), signal(4, 5, 1, {3,2}, "HELP", 3, 6),
                 signal(5, 6, 0, {3,3}, "HELP", 3, 6)};
    check(move(w, "TOWARD_ALLY_SIGNAL", "HELP").dst == Pos{4,3}, "filtered latest ally signal");
    check(move(w, "TOWARD_ALLY_SIGNAL").dst == Pos{3,4}, "untyped nearest latest signal");
    check(move(w, "TOWARD_ENEMY_SIGNAL").dst == Pos{3,2}, "enemy signal target");
}

void attacks() {
    World w = board();
    Rule attack = rule("ATTACK");
    attack.attack_target = "NEAREST_ENEMY";
    check(run(w, attack).action == "IDLE", "attack requires adjacent enemy");
    w.units.push_back(unit(2, 1, {3,2}, 55));
    w.units.push_back(unit(3, 1, {3,4}, 55));
    w.units.push_back(unit(4, 1, {4,3}, 2));
    std::uint64_t base = std::uint64_t{1} << 32;
    auto rank = [&](I id) { return tie_hash(w.config.seed, 8, w.tick, base | id); };
    I high = rank(2) > rank(3) ? 2 : 3;
    check(run(w, attack).target_id == (rank(high) > rank(4) ? high : 4), "adjacent hash tie");
    attack.attack_target = "HIGHEST_ENERGY_ENEMY";
    check(run(w, attack).target_id == high, "highest-energy enemy tie");
    attack.attack_target = "LOWEST_ENERGY_ENEMY";
    check(run(w, attack).target_id == 4, "lowest-energy enemy");
}
} // namespace

int main() {
    try {
        sensors();
        hearing();
        choices();
        movement();
        attacks();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
    return 0;
}
