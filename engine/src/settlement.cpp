#include "arena.hpp"

#include <algorithm>
#include <array>
#include <utility>
#include <stdexcept>
#include <vector>

namespace arena {
namespace {
constexpr std::uint64_t move_contest_tag = 4;
constexpr std::uint64_t bounty_remainder_tag = 5;
constexpr std::uint64_t reproduction_order_tag = 6;
constexpr std::uint64_t reproduction_direction_tag = 7;
constexpr std::array<Pos,4> directions = {Pos{0,-1}, Pos{1,0}, Pos{0,1}, Pos{-1,0}};

I tile(const World& w, Pos pos) {
    return pos.y * w.config.p.map_width + pos.x;
}

bool in_bounds(const World& w, Pos pos) {
    return pos.x >= 0 && pos.x < w.config.p.map_width && pos.y >= 0 && pos.y < w.config.p.map_height;
}

void record_death(World& w, const Unit& victim) {
    auto& stats = w.stats[victim.faction];
    ++stats.deaths;
    stats.lifespan += w.tick - std::max(I{0}, victim.born_tick);
    const I bx = std::min(I{3}, victim.pos.x * 4 / w.config.p.map_width);
    const I by = std::min(I{3}, victim.pos.y * 4 / w.config.p.map_height);
    ++stats.death_heatmap_buckets[by * 4 + bx];
}

void broadcast(World& w, const std::vector<Intent>& intents, Json* events) {
    for (std::size_t i = 0; i < w.units.size(); ++i) {
        auto& u = w.units[i];
        u.action = intents[i].action;
        u.matched_rule_id = intents[i].rule_id;
        ++w.stats[u.faction].rule_hit_counts[u.matched_rule_id];
        if (u.action != "BROADCAST") continue;
        u.energy -= w.config.p.broadcast_cost;
        Signal s{w.next_signal_id++, u.id, u.faction, u.pos, intents[i].signal_type,
                 w.tick, w.tick + w.config.p.signal_ttl};
        if (events) events->push_back({
            {"type","BROADCAST"}, {"signal_id",s.id}, {"emitter_id",u.id}, {"faction",u.faction},
            {"x",u.pos.x}, {"y",u.pos.y}, {"signal_type",s.signal_type}
        });
        w.signals.push_back(std::move(s));
        ++w.stats[u.faction].broadcasts_sent;
    }
}

// Retain the snapshot's unit indices through reproduction. Combat casualties cannot
// act again, while an unhit attacker's negative post-cost energy may recover from bounty.
std::vector<bool> combat(World& w, const std::vector<Intent>& intents, Json* events) {
    const auto& p = w.config.p;
    std::vector<std::vector<I>> attackers(w.units.size());
    for (I i = 0; i < static_cast<I>(w.units.size()); ++i) {
        auto& u = w.units[i];
        if (u.action != "ATTACK" && !(u.action == "GUARD" && intents[i].target_id != 0)) continue;
        const I target_id = intents[i].target_id;
        const auto target = std::lower_bound(w.units.begin(), w.units.end(), target_id,
            [](const Unit& candidate, I id) { return candidate.id < id; });
        if (target == w.units.end() || target->id != target_id)
            throw InvariantError("attack target is absent from tick snapshot");
        u.energy -= p.attack_cost;
        ++w.stats[u.faction].attacks_made;
        attackers[static_cast<std::size_t>(target - w.units.begin())].push_back(i);
        if (events) events->push_back({
            {"type","ATTACK"}, {"attacker_id",u.id}, {"target_id",target->id},
            {"attacker_faction",u.faction}, {"target_faction",target->faction},
            {"x",target->pos.x}, {"y",target->pos.y}, {"damage",p.attack_damage}
        });
    }

    std::vector<bool> killed(w.units.size(), false);
    std::vector<I> drop_added(w.units.size());
    for (std::size_t i = 0; i < w.units.size(); ++i) {
        if (attackers[i].empty()) continue;
        auto& victim = w.units[i];
        const I before = victim.energy;
        victim.energy -= static_cast<I>(attackers[i].size()) * p.attack_damage;
        if (victim.energy > 0) continue;
        killed[i] = true;
        record_death(w, victim);
        I& resource = w.resources[tile(w, victim.pos)];
        const I drop = std::min(std::max(I{0}, before) / 2, p.corpse_drop_max);
        drop_added[i] = std::min(drop, p.max_cell_resource - resource);
        resource += drop_added[i];
    }

    // All victims are known before any attacker can receive energy.
    for (std::size_t i = 0; i < killed.size(); ++i) {
        if (!killed[i]) continue;
        auto& contributors = attackers[i];
        auto priority = [&](I index) {
            return tie_hash(w.config.seed, bounty_remainder_tag, w.tick, w.units[index].id);
        };
        std::sort(contributors.begin(), contributors.end(), [&](I a, I b) {
            const auto left = priority(a), right = priority(b);
            return left != right ? left > right : w.units[a].id < w.units[b].id;
        });
        const I count = static_cast<I>(contributors.size());
        const I base = p.kill_bounty / count;
        const I remainder = p.kill_bounty % count;
        I actual_bounty = 0;
        for (I rank = 0; rank < count; ++rank) {
            const I index = contributors[rank];
            if (killed[index]) continue;
            auto& recipient = w.units[index];
            const I share = base + (rank < remainder ? 1 : 0);
            const I gained = std::min(share, p.max_energy - recipient.energy);
            recipient.energy += gained;
            actual_bounty += gained;
        }
        const auto& killer = w.units[contributors.front()];
        const auto& victim = w.units[i];
        ++w.stats[killer.faction].kills;
        if (events) events->push_back({
            {"type","KILL"}, {"killer_id",killer.id}, {"killer_faction",killer.faction},
            {"victim_id",victim.id}, {"victim_faction",victim.faction}, {"x",victim.pos.x},
            {"y",victim.pos.y}, {"corpse_drop",drop_added[i]}, {"bounty",actual_bounty}
        });
    }
    return killed;
}

// occupant maps live snapshot positions to unit indices. During arbitration the
// positions stay fixed: only the moving mask changes until the fixed point.
void movement(World& w, const std::vector<Intent>& intents, const std::vector<bool>& killed,
              std::vector<I>& occupant) {
    const I count = static_cast<I>(w.units.size());
    std::vector<bool> moving(count, false);
    std::vector<I> movers;
    for (I i = 0; i < count; ++i) {
        if (killed[i]) continue;
        auto& u = w.units[i];
        occupant[tile(w,u.pos)] = i;
        if (u.action != "MOVE" && !intents[i].formation_move) continue;
        if (!in_bounds(w, intents[i].dst)) throw InvariantError("move destination outside grid");
        u.energy -= w.config.p.move_cost;
        movers.push_back(i);
        moving[i] = true;
    }
    if (movers.empty()) return;
    for (const I i : movers) {
        const I j = occupant[tile(w,intents[i].dst)];
        if (j >= 0 && moving[j] && intents[j].dst == w.units[i].pos) {
            moving[i] = false;
            moving[j] = false;
        }
    }
    std::vector<I> winner(occupant.size(), -1);
    auto outranks = [&](I a, I b) {
        const auto& ua = w.units[a];
        const auto& ub = w.units[b];
        if (ua.energy != ub.energy) return ua.energy > ub.energy;
        return tie_hash(w.config.seed, move_contest_tag, w.tick, ua.id) >
               tie_hash(w.config.seed, move_contest_tag, w.tick, ub.id);
    };
    bool changed;
    do {
        changed = false;
        for (const I i : movers) {
            if (!moving[i]) continue;
            const I dest = tile(w,intents[i].dst);
            winner[dest] = -1;
            const I j = occupant[dest];
            if (j >= 0 && !moving[j]) {
                moving[i] = false;
                changed = true;
            }
        }
        for (const I i : movers) {
            if (!moving[i]) continue;
            I& best = winner[tile(w,intents[i].dst)];
            if (best == -1) {
                best = i;
                continue;
            }
            if (outranks(i,best)) {
                moving[best] = false;
                best = i;
            } else {
                moving[i] = false;
            }
            changed = true;
        }
    } while (changed);
    for (const I i : movers) {
        if (moving[i]) occupant[tile(w,w.units[i].pos)] = -1;
    }
    for (const I i : movers) {
        if (!moving[i]) continue;
        w.units[i].pos = intents[i].dst;
        occupant[tile(w,w.units[i].pos)] = i;
    }
}

void harvest(World& w, const std::vector<bool>& killed) {
    const auto& p = w.config.p;
    for (std::size_t i = 0; i < w.units.size(); ++i) {
        auto& u = w.units[i];
        if (killed[i] || u.action != "HARVEST") continue;
        u.energy -= p.harvest_cost;
        I& resource = w.resources[tile(w,u.pos)];
        const I gained = std::min(p.harvest_amount, resource);
        resource -= gained;
        u.energy = std::min(p.max_energy, u.energy + gained);
        w.stats[u.faction].total_harvested += gained;
    }
}

void reproduce(World& w, const std::vector<bool>& killed, std::vector<I>& occupant, Json* events) {
    const auto& p = w.config.p;
    std::vector<I> faction_counts(w.stats.size());
    std::vector<I> parents;
    for (I i = 0; i < static_cast<I>(w.units.size()); ++i) {
        if (killed[i]) continue;
        const auto& u = w.units[i];
        ++faction_counts[u.faction];
        if (u.action == "REPRODUCE" && u.energy >= p.reproduce_threshold) parents.push_back(i);
    }
    auto priority = [&](I i) { return tie_hash(w.config.seed, reproduction_order_tag, w.tick, w.units[i].id); };
    std::sort(parents.begin(), parents.end(), [&](I a, I b) {
        const auto left = priority(a), right = priority(b);
        return left != right ? left > right : w.units[a].id < w.units[b].id;
    });
    for (I i : parents) {
        auto& parent = w.units[i];
        if (faction_counts[parent.faction] >= p.max_units_per_faction) continue;
        const I start = static_cast<I>(tie_hash(w.config.seed, reproduction_direction_tag, w.tick, parent.id) % 4);
        for (I k = 0; k < 4; ++k) {
            const auto dir = directions[(start + k) % 4];
            const Pos pos{parent.pos.x + dir.x, parent.pos.y + dir.y};
            if (!in_bounds(w,pos) || occupant[tile(w,pos)] >= 0) continue;
            parent.energy -= p.reproduce_cost;
            Unit child{w.next_unit_id++, parent.faction, pos, p.child_initial_energy, w.tick, "IDLE", "__newborn__"};
            ++faction_counts[parent.faction];
            ++w.stats[parent.faction].births;
            if (events) events->push_back({
                {"type","REPRODUCE"}, {"parent_id",parent.id}, {"child_id",child.id},
                {"faction",parent.faction}, {"x",pos.x}, {"y",pos.y}
            });
            occupant[tile(w,pos)] = static_cast<I>(w.units.size());
            w.units.push_back(std::move(child));
            break;
        }
    }
}

void metabolize(World& w, const std::vector<bool>& killed, Json* events) {
    const auto& p = w.config.p;
    for (std::size_t i = 0; i < w.units.size(); ++i) {
        if (i < killed.size() && killed[i]) continue;
        auto& u = w.units[i];
        if (u.born_tick < w.tick) u.energy -= p.upkeep_cost;
        u.energy = std::min(u.energy, p.max_energy);
        if (u.energy > 0) continue;
        record_death(w,u);
        if (events) events->push_back({
            {"type","STARVE"}, {"unit_id",u.id}, {"faction",u.faction}, {"x",u.pos.x}, {"y",u.pos.y}
        });
    }
    std::erase_if(w.units, [](const Unit& u) { return u.energy <= 0; });
    if ((w.tick + 1) % p.regen_interval == 0) {
        for (std::size_t i = 0; i < w.resources.size(); ++i) {
            if (w.regen[i]) w.resources[i] = std::min(p.max_cell_resource, w.resources[i] + p.regen_amount);
        }
    }
    std::erase_if(w.signals, [&](const Signal& s) { return s.expires_at_tick <= w.tick; });
}
} // namespace

void settle(World& w, const std::vector<Intent>& intents, Json* events) {
    if (intents.size() != w.units.size()) throw InvariantError("missing tick intent");
    if (events) *events = Json::array();
    for (size_t i = 0; i < intents.size(); ++i) {
        if (intents[i].next_state) w.units[i].state = *intents[i].next_state;
        if (intents[i].next_reg) w.units[i].reg = *intents[i].next_reg;
    }
    broadcast(w,intents,events);
    const auto killed = combat(w,intents,events);
    std::vector<I> occupant(w.resources.size(), -1);
    movement(w,intents,killed,occupant);
    harvest(w,killed);
    reproduce(w,killed,occupant,events);
    metabolize(w,killed,events);
}
} // namespace arena
