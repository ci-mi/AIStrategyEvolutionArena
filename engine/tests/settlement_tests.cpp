#include "arena.hpp"

#include <algorithm>
#include <iostream>
#include <stdexcept>
#include <string_view>

namespace {
using namespace arena;

void check(bool condition, const char* description) {
    if (!condition) throw std::runtime_error(description);
}

World fixture() {
    World w{};
    w.config.seed = 19;
    w.config.p.map_width = 16;
    w.config.p.map_height = 16;
    w.config.p.upkeep_cost = 0;
    w.config.p.move_cost = 2;
    w.config.p.attack_cost = 4;
    w.config.p.attack_damage = 28;
    w.config.p.max_energy = 150;
    w.config.p.max_cell_resource = 100;
    w.config.p.regen_interval = 5;
    w.resources.resize(256);
    w.regen.resize(256);
    w.stats.resize(3);
    w.config.factions.resize(3);
    return w;
}

void add(World& w, Pos pos, I energy = 60, I faction = 0) {
    w.units.push_back(Unit{w.next_unit_id++, faction, pos, energy, -1, "IDLE", "initial"});
}

Intent move_to(Pos dst) {
    Intent i;
    i.action = "MOVE";
    i.dst = dst;
    return i;
}

Intent act(std::string action, I target = 0) {
    Intent i;
    i.rule_id = action;
    i.action = std::move(action);
    i.target_id = target;
    return i;
}

void movement() {
    {
        auto w = fixture();
        add(w, {0,0});
        add(w, {1,0});
        settle(w, {move_to({1,0}), move_to({0,0})}, nullptr);
        check(w.units[0].pos == Pos{0,0} && w.units[1].pos == Pos{1,0}, "head-on swap");
        check(w.units[0].energy == 58 && w.units[1].energy == 58, "cancelled moves pay cost");
    }
    for (bool tied : {false, true}) {
        auto w = fixture();
        add(w, {0,1});
        add(w, {2,1}, tied ? 60 : 85);
        add(w, {1,0}, 30);
        settle(w, {move_to({1,1}), move_to({1,1}), move_to({1,1})}, nullptr);
        const bool first = tied && tie_hash(19,4,0,1) > tie_hash(19,4,0,2);
        check(w.units[0].pos == (first ? Pos{1,1} : Pos{0,1}), "contestant one");
        check(w.units[1].pos == (first ? Pos{2,1} : Pos{1,1}), "contestant two");
        check(w.units[2].pos == Pos{1,0}, "lowest energy contestant loses");
    }
    {
        auto w = fixture();
        for (I x = 0; x < 3; ++x) add(w, {x,1});
        add(w, {3,0}, 100);
        settle(w, {move_to({1,1}), move_to({2,1}), move_to({3,1}), move_to({3,1})}, nullptr);
        for (I x = 0; x < 3; ++x) check(w.units[x].pos == Pos{x,1}, "contest blocks upstream chain");
        check(w.units[3].pos == Pos{3,1}, "contest winner moves");
    }
    {
        auto w = fixture();
        add(w, {0,0}); add(w, {1,0}); add(w, {1,1}); add(w, {0,1});
        settle(w, {move_to({1,0}), move_to({1,1}), move_to({0,1}), move_to({0,0})}, nullptr);
        check(w.units[0].pos == Pos{1,0} && w.units[1].pos == Pos{1,1} &&
              w.units[2].pos == Pos{0,1} && w.units[3].pos == Pos{0,0}, "four-cycle commits together");
    }
}

void combat() {
    {
        auto w = fixture();
        w.tick = 7;
        w.config.p.corpse_drop_max = 30;
        w.config.p.kill_bounty = 100;
        add(w, {7,7}, 20);
        add(w, {8,7}, 20, 1);
        add(w, {7,8});
        Json events;
        settle(w, {act("ATTACK",2), act("ATTACK",1), move_to({7,7})}, &events);
        check(w.units.size() == 1 && w.units[0].id == 3 && w.units[0].pos == Pos{7,7},
              "mutual kill vacates both cells for movement before upkeep");
        check(w.resources[7*16+7] == 8 && w.resources[7*16+8] == 8, "drops use post-action energy");
        check(w.stats[0].kills == 1 && w.stats[1].kills == 1 && w.stats[0].deaths == 1 &&
              w.stats[1].deaths == 1 && w.stats[1].lifespan == 7, "posthumous kill credit and lifespan");
        check(w.stats[0].death_heatmap_buckets[5] == 1 && w.stats[1].death_heatmap_buckets[6] == 1,
              "death heatmap bucket boundaries");
        check(events.size() == 4 && events[0]["attacker_id"] == 1 && events[1]["attacker_id"] == 2 &&
              events[2]["victim_id"] == 1 && events[3]["victim_id"] == 2 &&
              events[2]["bounty"] == 0 && events[3]["bounty"] == 0, "ordered attack and kill events");
    }
    {
        auto w = fixture();
        w.config.p.kill_bounty = 11;
        w.config.p.corpse_drop_max = 9;
        w.resources[17] = 96;
        add(w, {0,1}, 50, 0); add(w, {2,1}, 50, 1); add(w, {1,1}, 55, 2);
        Json events;
        settle(w, {act("ATTACK",3), act("ATTACK",3), act("IDLE")}, &events);
        const bool first = tie_hash(19,5,0,1) > tie_hash(19,5,0,2);
        check(w.units.size() == 2 && w.units[0].energy == 51 + first &&
              w.units[1].energy == 52 - first, "bounty remainder awarded by descending hash");
        check(w.stats[first ? 0 : 1].kills == 1 && events[2]["killer_id"] == (first ? 1 : 2),
              "bounty priority determines killer faction");
        check(w.resources[17] == 100 && events[2]["corpse_drop"] == 4 && events[2]["bounty"] == 11,
              "drop capped before addition and tile clamped afterwards");
    }
    {
        auto w = fixture();
        w.config.p.kill_bounty = 13;
        add(w,{0,1},149); add(w,{1,1},20,1);
        Json events;
        settle(w,{act("ATTACK",2),act("IDLE")},&events);
        check(w.units[0].energy == 150 && events[1]["bounty"] == 5, "event uses actual capped bounty");
    }
    {
        auto w = fixture();
        w.config.p.kill_bounty = 10;
        add(w,{0,1},12); add(w,{1,0},2,1); add(w,{1,1},26,2);
        settle(w,{act("ATTACK",3),act("ATTACK",3),act("ATTACK",1)},nullptr);
        check(w.units.size() == 1 && w.units[0].id == 2 && w.units[0].energy == 3,
              "living attacker can recover post-cost deficit, dead attacker's share is forfeited");
    }
}

void reproduction() {
    auto reproducing = [] {
        auto w = fixture();
        w.config.p.upkeep_cost = 3;
        w.config.p.reproduce_threshold = 100;
        w.config.p.reproduce_cost = 55;
        w.config.p.child_initial_energy = 45;
        w.config.p.max_units_per_faction = 3;
        return w;
    };
    {
        auto w = reproducing();
        add(w, {3,3}, 100); add(w, {12,12}, 100);
        w.units[0].state=w.units[1].state=7;
        w.units[0].reg=w.units[1].reg=-30;
        Json events;
        settle(w, {act("REPRODUCE"), act("REPRODUCE")}, &events);
        const I winner = tie_hash(19,6,0,1) > tie_hash(19,6,0,2) ? 0 : 1;
        check(w.units.size() == 3 && events.size() == 1 && events[0]["parent_id"] == winner + 1,
              "hash order chooses final faction slot");
        check(w.units[winner].energy == 42 && w.units[1-winner].energy == 97, "charge only successful parent");
        const Pos pos = w.units[winner].pos;
        const std::array<Pos,4> offsets = {Pos{0,-1}, Pos{1,0}, Pos{0,1}, Pos{-1,0}};
        const auto delta = offsets[tie_hash(19,7,0,winner+1) % 4];
        check(w.units[2].pos == Pos{pos.x + delta.x, pos.y + delta.y}, "reproduction starts in hashed direction");
        check(w.units[2].state==0 && w.units[2].reg==0, "newborn registers initialized independently");
        check(w.units[2].energy == 45 && w.units[2].born_tick == 0 && w.stats[0].births == 1 &&
              w.stats[0].rule_hit_counts.at("REPRODUCE") == 2 && w.stats[0].rule_hit_counts.size() == 1,
              "newborn receives neither upkeep nor rule hit");
        ++w.tick;
        settle(w, std::vector<Intent>(3), nullptr);
        check(w.units[2].energy == 42, "newborn pays upkeep from next tick");
    }
    {
        auto w = reproducing();
        add(w, {0,0}, 100); add(w, {0,1}, 100, 1); add(w, {2,0}, 100, 1);
        settle(w, {act("REPRODUCE"), act("IDLE"), move_to({1,0})}, nullptr);
        check(w.units.size() == 3 && w.units[0].energy == 97 && w.stats[0].births == 0,
              "mover fills final free neighbour, failed parent pays no reproduction cost");
    }
    {
        auto w = reproducing();
        add(w, {0,0}, 100); add(w, {1,0}, 100, 1);
        settle(w, {act("REPRODUCE"),act("ATTACK",1)}, nullptr);
        check(w.units.size() == 2 && w.units[0].energy == 69, "reproduction rechecks post-combat threshold");
    }
}

void resources_and_signals() {
    auto w = fixture();
    w.config.p.signal_ttl = 2;
    w.config.p.broadcast_cost = 2;
    w.config.p.harvest_amount = 14;
    w.config.p.harvest_cost = 2;
    w.config.p.regen_interval = 2;
    w.config.p.regen_amount = 6;
    add(w, {1,0}, 2); add(w, {0,0}, 149, 1);
    w.regen[0] = true;
    w.resources[0] = 13;
    w.resources[1] = 99;
    w.regen[2] = true;
    w.resources[2] = 99;
    auto broadcast = act("BROADCAST");
    broadcast.signal_type = "RICH_ORE";
    Json events;
    settle(w, {broadcast, act("HARVEST")}, &events);
    check(w.signals.size() == 1 && w.signals[0].tick_emitted == 0 && w.signals[0].expires_at_tick == 2 &&
          w.signals[0].emitter_id == 1 && w.stats[0].broadcasts_sent == 1, "signal survives emitter starvation");
    check(events.size() == 2 && events[0]["type"] == "BROADCAST" && events[1]["type"] == "STARVE" &&
          w.resources[1] == 99, "starvation generates neither corpse drop nor kill");
    check(w.resources[0] == 0 && w.units[0].energy == 150 && w.stats[1].total_harvested == 13,
          "harvest counts extracted ore even at energy cap");
    w.tick = 1;
    settle(w, {act("IDLE")}, nullptr);
    check(w.signals.size() == 1 && w.resources[0] == 6 && w.resources[1] == 99 && w.resources[2] == 100,
          "regeneration runs only on due tiles and obeys cell capacity");
    w.tick = 2;
    settle(w, {act("IDLE")}, nullptr);
    check(w.signals.empty(), "signal expires after final audible tick");
}
} // namespace

int main(int argc, char** argv) {
    try {
        const std::string_view test = argc > 1 ? argv[1] : "all";
        if (test == "movement" || test == "all") movement();
        if (test == "combat" || test == "all") combat();
        if (test == "reproduction" || test == "all") reproduction();
        if (test == "resources_signals" || test == "all") resources_and_signals();
        check(test == "all" || test == "movement" || test == "combat" || test == "reproduction" ||
              test == "resources_signals", "unknown case");
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
