#include "arena.hpp"

#include <algorithm>
#include <array>
#include <cstdlib>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string_view>
#include <tuple>

namespace arena {
namespace {

constexpr std::uint64_t rule_weight_tag = 1, random_walk_tag = 2, move_axis_tag = 3, attack_tie_tag = 8;
constexpr std::array<Pos, 4> directions{{{0,-1}, {1,0}, {0,1}, {-1,0}}};
constexpr std::array<std::string_view, 4> signal_types{"RICH_ORE", "HELP", "RALLY", "DANGER"};

enum Metric : std::size_t {
    SelfEnergy, CellResource, Tick, FactionCount, AdjacentFree, VisibleEnemies, VisibleAllies,
    AdjacentEnemies, AdjacentAllies, NearestEnemyDist, NearestEnemyEnergy, NearestAllyDist,
    NearestResourceDist, MaxResource, AllyOre, AllyHelp, AllyRally, AllyDanger,
    EnemyOre, EnemyHelp, EnemyRally, EnemyDanger, MetricCount
};

constexpr std::array<std::string_view, MetricCount> metric_names{
    "SELF_ENERGY", "CELL_RESOURCE", "TICK", "FACTION_UNIT_COUNT", "ADJACENT_FREE_CELLS",
    "VISIBLE_ENEMY_COUNT", "VISIBLE_ALLY_COUNT", "ADJACENT_ENEMY_COUNT", "ADJACENT_ALLY_COUNT",
    "NEAREST_ENEMY_DIST", "NEAREST_ENEMY_ENERGY", "NEAREST_ALLY_DIST", "NEAREST_RESOURCE_DIST",
    "MAX_VISIBLE_RESOURCE", "HEARD_ALLY_SIGNAL_RICH_ORE", "HEARD_ALLY_SIGNAL_HELP",
    "HEARD_ALLY_SIGNAL_RALLY", "HEARD_ALLY_SIGNAL_DANGER", "HEARD_ENEMY_SIGNAL_RICH_ORE",
    "HEARD_ENEMY_SIGNAL_HELP", "HEARD_ENEMY_SIGNAL_RALLY", "HEARD_ENEMY_SIGNAL_DANGER"
};

I distance(Pos a, Pos b) {
    return std::abs(a.x - b.x) + std::abs(a.y - b.y);
}

struct Target {
    std::optional<Pos> pos;
    std::tuple<I, I, I> rank;
    void consider(Pos next, std::tuple<I, I, I> next_rank) {
        if (!pos || next_rank < rank) {
            pos = next;
            rank = next_rank;
        }
    }
};

struct Neighbor {
    Pos pos;
    bool free;
};

struct Perception {
    std::array<I, MetricCount> metrics{};
    std::array<Neighbor, 4> neighbors{};
    I neighbor_count = 0;
    std::array<const Unit*, 4> adjacent_enemies{};
    Target nearest_enemy, weakest_enemy, nearest_ally, nearest_ore, richest_ore;
    // [ally/enemy][signal type, or index 4 for any type]
    std::array<std::array<Target, 5>, 2> signal_targets{};
};

std::size_t signal_index(std::string_view name) {
    auto it = std::find(signal_types.begin(), signal_types.end(), name);
    if (it == signal_types.end()) throw std::logic_error("invalid signal type in snapshot");
    return static_cast<std::size_t>(it - signal_types.begin());
}

Perception sense(const World& w, const Unit& u, const std::vector<bool>& occupied,
                 I faction_count) {
    const auto& p = w.config.p;
    Perception view{};
    auto& m = view.metrics;
    m[SelfEnergy] = u.energy;
    m[CellResource] = w.resources[u.pos.y * p.map_width + u.pos.x];
    m[Tick] = w.tick;
    m[FactionCount] = faction_count;
    m[NearestEnemyDist] = m[NearestEnemyEnergy] = m[NearestAllyDist] = m[NearestResourceDist] = 999;
    for (Pos delta : directions) {
        Pos pos{u.pos.x + delta.x, u.pos.y + delta.y};
        if (pos.x < 0 || pos.x >= p.map_width || pos.y < 0 || pos.y >= p.map_height) continue;
        bool free = !occupied[pos.y * p.map_width + pos.x];
        view.neighbors[view.neighbor_count++] = {pos, free};
        if (free) ++m[AdjacentFree];
    }
    for (const auto& other : w.units) {
        I d = distance(u.pos, other.pos);
        if (other.id == u.id || d > p.vision_radius) continue;
        if (other.faction == u.faction) {
            ++m[VisibleAllies];
            if (d == 1) ++m[AdjacentAllies];
            view.nearest_ally.consider(other.pos, {d, other.id, 0});
            m[NearestAllyDist] = std::min(m[NearestAllyDist], d);
        } else {
            ++m[VisibleEnemies];
            if (d == 1) view.adjacent_enemies[m[AdjacentEnemies]++] = &other;
            view.nearest_enemy.consider(other.pos, {d, other.energy, other.id});
            view.weakest_enemy.consider(other.pos, {other.energy, d, other.id});
        }
    }
    if (view.nearest_enemy.pos) {
        m[NearestEnemyDist] = std::get<0>(view.nearest_enemy.rank);
        m[NearestEnemyEnergy] = std::get<1>(view.nearest_enemy.rank);
    }
    // Scan the clipped Manhattan diamond in row-major order. Equal ranks keep its first cell.
    for (I y = std::max(0, u.pos.y - p.vision_radius); y <= std::min(p.map_height - 1, u.pos.y + p.vision_radius); ++y) {
        I reach = p.vision_radius - std::abs(y - u.pos.y);
        for (I x = std::max(0, u.pos.x - reach); x <= std::min(p.map_width - 1, u.pos.x + reach); ++x) {
            I amount = w.resources[y * p.map_width + x];
            if (amount == 0) continue;
            Pos cell{x, y};
            I d = distance(cell, u.pos);
            m[MaxResource] = std::max(m[MaxResource], amount);
            m[NearestResourceDist] = std::min(m[NearestResourceDist], d);
            if (d > 0) {
                view.nearest_ore.consider(cell, {d, -amount, 0});
                view.richest_ore.consider(cell, {-amount, d, 0});
            }
        }
    }
    for (const auto& signal : w.signals) {
        I d = distance(signal.pos, u.pos);
        if (signal.emitter_id == u.id || signal.tick_emitted >= w.tick ||
            signal.expires_at_tick < w.tick || d > p.signal_radius) continue;
        bool enemy = signal.faction != u.faction;
        auto type = signal_index(signal.signal_type);
        ++m[(enemy ? EnemyOre : AllyOre) + type];
        if (d > 0) {
            auto rank = std::tuple{-signal.tick_emitted, d, signal.id};
            view.signal_targets[enemy][type].consider(signal.pos, rank);
            view.signal_targets[enemy][4].consider(signal.pos, rank);
        }
    }
    return view;
}

bool matches(const Condition& condition, const Perception& view) {
    auto it = std::find(metric_names.begin(), metric_names.end(), condition.metric);
    if (it == metric_names.end()) throw std::logic_error("invalid strategy metric");
    I value = view.metrics[static_cast<std::size_t>(it - metric_names.begin())];
    if (condition.op == "LT") return value < condition.value;
    if (condition.op == "LTE") return value <= condition.value;
    if (condition.op == "EQ") return value == condition.value;
    if (condition.op == "NEQ") return value != condition.value;
    if (condition.op == "GTE") return value >= condition.value;
    if (condition.op == "GT") return value > condition.value;
    throw std::logic_error("invalid comparison operator");
}

std::optional<Pos> move_target(const Params& p, const Perception& v, const Rule& rule) {
    const auto& target = rule.move_target;
    if (target == "TOWARD_NEAREST_RESOURCE") return v.nearest_ore.pos;
    if (target == "TOWARD_RICHEST_RESOURCE") return v.richest_ore.pos;
    if (target == "TOWARD_NEAREST_ENEMY" || target == "AWAY_FROM_NEAREST_ENEMY") return v.nearest_enemy.pos;
    if (target == "TOWARD_WEAKEST_ENEMY") return v.weakest_enemy.pos;
    if (target == "TOWARD_NEAREST_ALLY") return v.nearest_ally.pos;
    if (target == "TOWARD_MAP_CENTER") return Pos{p.map_width / 2, p.map_height / 2};
    if (target == "TOWARD_ALLY_SIGNAL" || target == "TOWARD_ENEMY_SIGNAL") {
        auto type = rule.signal_type.empty() ? signal_types.size() : signal_index(rule.signal_type);
        return v.signal_targets[target == "TOWARD_ENEMY_SIGNAL"][type].pos;
    }
    throw std::logic_error("invalid move target");
}

std::optional<Pos> next_step(const World& w, const Unit& u, const Rule& rule, const Perception& v) {
    const bool walk = rule.move_target == "RANDOM_WALK";
    const bool away = rule.move_target == "AWAY_FROM_NEAREST_ENEMY";
    std::optional<Pos> target;
    if (!walk) {
        target = move_target(w.config.p, v, rule);
        if (!target || *target == u.pos) return std::nullopt;
    }
    // Rank neighbors by the action's distance policy, then by availability. Store ties in NESW order.
    std::array<Pos, 4> choices{};
    I count = 0;
    std::pair<I, bool> best{};
    for (I i = 0; i < v.neighbor_count; ++i) {
        auto [pos, free] = v.neighbors[i];
        I score = 0;
        if (!walk) {
            I d = distance(pos, *target);
            if (!away && d >= distance(u.pos, *target)) continue;
            score = away ? d : -d;
        }
        auto rank = std::pair{score, free};
        if (count == 0 || rank > best) {
            best = rank;
            count = 0;
        }
        if (rank == best) choices[count++] = pos;
    }
    if (count == 0) return std::nullopt;
    if (count == 1) return choices[0];
    auto hash = tie_hash(w.config.seed, walk ? random_walk_tag : move_axis_tag, w.tick, u.id);
    if (walk || away) return choices[hash % static_cast<std::uint64_t>(count)];
    I dx = std::abs(target->x - u.pos.x), dy = std::abs(target->y - u.pos.y);
    bool horizontal = dx == dy ? (hash & 1) == 0 : dx > dy;
    return ((choices[0].x != u.pos.x) == horizontal) ? choices[0] : choices[1];
}

I attack_target(const World& w, const Unit& u, const Rule& r, const Perception& v) {
    I id = 0;
    std::pair<I, std::uint64_t> best{};
    for (I i = 0; i < v.metrics[AdjacentEnemies]; ++i) {
        const auto& enemy = *v.adjacent_enemies[i];
        auto key = (static_cast<std::uint64_t>(u.id) << 32) | static_cast<std::uint64_t>(enemy.id);
        I strength = 0;
        if (r.attack_target == "LOWEST_ENERGY_ENEMY") strength = -enemy.energy;
        if (r.attack_target == "HIGHEST_ENERGY_ENEMY") strength = enemy.energy;
        auto rank = std::pair{strength, tie_hash(w.config.seed, attack_tie_tag, w.tick, key)};
        if (id == 0 || rank > best) {
            id = enemy.id;
            best = rank;
        }
    }
    return id;
}

std::optional<Intent> resolve(const World& w, const Unit& u, const Rule& r, const Perception& v) {
    Intent intent;
    if (r.action == "MOVE") {
        auto dst = next_step(w, u, r, v);
        if (!dst) return std::nullopt;
        intent.dst = *dst;
    } else if (r.action == "ATTACK") {
        intent.target_id = attack_target(w, u, r, v);
        if (intent.target_id == 0) return std::nullopt;
    } else if (r.action == "HARVEST") {
        if (v.metrics[CellResource] == 0) return std::nullopt;
    } else if (r.action == "REPRODUCE") {
        if (u.energy < w.config.p.reproduce_threshold || v.metrics[AdjacentFree] == 0 ||
            v.metrics[FactionCount] >= w.config.p.max_units_per_faction) return std::nullopt;
    } else if (r.action == "BROADCAST") {
        intent.signal_type = r.signal_type;
    } else if (r.action != "IDLE") {
        throw std::logic_error("invalid strategy action");
    }
    intent.action = r.action;
    intent.rule_id = r.id;
    return intent;
}

struct Candidate {
    I weight;
    Intent intent;
};

} // namespace

std::vector<Intent> decide(const World& w) {
    std::vector<bool> occupied(w.resources.size());
    std::vector<I> faction_count(w.config.factions.size());
    for (const auto& u : w.units) {
        occupied[u.pos.y * w.config.p.map_width + u.pos.x] = true;
        ++faction_count[u.faction];
    }
    std::vector<Intent> result;
    result.reserve(w.units.size());
    std::vector<Candidate> candidates;
    for (const auto& u : w.units) {
        auto view = sense(w, u, occupied, faction_count[u.faction]);
        I highest = -1, weight_sum = 0;
        candidates.clear();
        for (const auto& r : w.config.factions[u.faction].rules) {
            if (r.priority < highest || !std::all_of(r.conditions.begin(), r.conditions.end(),
                [&](const Condition& c) { return matches(c, view); })) continue;
            auto intent = resolve(w, u, r, view);
            if (!intent) continue;
            if (r.priority > highest) {
                highest = r.priority;
                candidates.clear();
                weight_sum = 0;
            }
            candidates.push_back({r.weight, std::move(*intent)});
            weight_sum += r.weight;
        }
        if (candidates.empty()) {
            result.emplace_back();
            continue;
        }
        I pick = 0;
        if (candidates.size() > 1) {
            pick = static_cast<I>(tie_hash(w.config.seed, rule_weight_tag, w.tick, u.id) %
                                  static_cast<std::uint64_t>(weight_sum));
        }
        for (auto& candidate : candidates) {
            if (pick < candidate.weight) {
                result.push_back(std::move(candidate.intent));
                break;
            }
            pick -= candidate.weight;
        }
    }
    return result;
}

} // namespace arena
