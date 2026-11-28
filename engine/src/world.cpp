#include "arena.hpp"
#include <algorithm>
#include <cstdlib>
#include <utility>

namespace arena {
namespace {
constexpr std::uint64_t gamma = 0x9E3779B97F4A7C15ULL;
std::uint64_t scramble(std::uint64_t z) {
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31);
}
std::uint64_t mix64(std::uint64_t x) { return scramble(x + gamma); }

void generate_ore(World& w, SplitMix64& rng) {
    const auto& p = w.config.p;
    w.resources.resize(p.map_width * p.map_height);
    for (I i=0; i<p.resource_cluster_count; ++i) {
        const I cx = 2 + static_cast<I>(rng.next_range(p.map_width-4));
        const I cy = 2 + static_cast<I>(rng.next_range(p.map_height-4));
        for (I y=cy-2; y<=cy+2; ++y) {
            for (I x=cx-2; x<=cx+2; ++x) {
                const I d = std::abs(x-cx) + std::abs(y-cy);
                if (d > 2) continue;
                constexpr I deposit[]{60,35,15};
                auto& amount = w.resources[y*p.map_width+x];
                amount = std::min(p.max_cell_resource, amount + deposit[d]);
            }
        }
    }
    w.regen.reserve(w.resources.size());
    for (I amount : w.resources) w.regen.push_back(amount >= p.regen_tile_threshold);
}
void spawn(World& w, SplitMix64& rng) {
    const auto& p = w.config.p;
    const I x0=p.map_width/5, x1=p.map_width-1-x0;
    const I y0=p.map_height/5, y1=p.map_height-1-y0;
    const I rw=x1-x0, rh=y1-y0, perimeter=2*(rw+rh);
    const I offset=static_cast<I>(rng.next_range(perimeter));
    const I count=static_cast<I>(w.config.factions.size());
    std::vector<Pos> anchors;
    for (I f=0; f<count; ++f) {
        const I k=(offset + f*perimeter/count)%perimeter;
        if (k<rw) anchors.push_back({x0+k,y0});
        else if (k<rw+rh) anchors.push_back({x1,y0+k-rw});
        else if (k<2*rw+rh) anchors.push_back({x1-(k-rw-rh),y1});
        else anchors.push_back({x0,y1-(k-2*rw-rh)});
    }
    for (I i=count-1; i>0; --i) std::swap(anchors[i], anchors[static_cast<I>(rng.next_range(i+1))]);
    std::vector<bool> occupied(w.resources.size());
    for (I f=0; f<count; ++f) {
        const auto [ax,ay]=anchors[f];
        I placed=0;
        for (I r=0; placed<p.initial_units_per_faction; ++r) {
            for (I y=std::max(I{0},ay-r); y<=std::min(p.map_height-1,ay+r); ++y) {
                const I dx=r-std::abs(y-ay);
                for (I x : {ax-dx, ax+dx}) {
                    if (placed==p.initial_units_per_faction || x<0 || x>=p.map_width) continue;
                    const I cell=y*p.map_width+x;
                    if (occupied[cell]) continue;
                    occupied[cell]=true;
                    w.units.push_back({w.next_unit_id++, f, {x,y}, p.initial_energy,-1});
                    ++placed;
                }
            }
        }
    }
}
} // namespace

std::uint64_t SplitMix64::next_u64() { return scramble(state += gamma); }
std::uint64_t SplitMix64::next_range(std::uint64_t bound) {
    if (!bound) throw InvariantError("zero PRNG range");
    const auto threshold=(0ULL-bound)%bound;
    for (;;) {
        const auto r=next_u64();
        if (r>=threshold) return r%bound;
    }
}
std::uint64_t tie_hash(std::uint64_t seed,std::uint64_t tag,std::uint64_t tick,std::uint64_t key) {
    return mix64(seed ^ mix64(tag) ^ mix64(tick*0xD6E8FEB86659FD93ULL) ^ mix64(key));
}
World initialize(Config config) {
    World w{};
    w.config=std::move(config);
    SplitMix64 rng{w.config.seed};
    generate_ore(w,rng);
    spawn(w,rng);
    w.stats.resize(w.config.factions.size());
    verify(w);
    return w;
}
void verify(const World& w) {
    const auto& p=w.config.p;
    if (w.resources.size()!=static_cast<size_t>(p.map_width*p.map_height) ||
        w.regen.size()!=w.resources.size()) throw InvariantError("grid size");
    std::vector<bool> occupied(w.resources.size());
    std::vector<I> counts(w.config.factions.size());
    I previous=0;
    for (const auto& u : w.units) {
        if (u.id<=previous) throw InvariantError("unit ID order");
        previous=u.id;
        if (u.pos.x<0 || u.pos.x>=p.map_width || u.pos.y<0 || u.pos.y>=p.map_height)
            throw InvariantError("unit coordinates");
        if (u.energy<1 || u.energy>p.max_energy) throw InvariantError("unit energy");
        if (u.faction<0 || static_cast<size_t>(u.faction)>=counts.size() ||
            ++counts[u.faction]>p.max_units_per_faction) throw InvariantError("faction population");
        const I cell=u.pos.y*p.map_width+u.pos.x;
        if (occupied[cell]) throw InvariantError("duplicate occupied cell");
        occupied[cell]=true;
    }
    for (I amount : w.resources)
        if (amount<0 || amount>p.max_cell_resource) throw InvariantError("cell resource");
}
std::optional<std::string> termination(const World& w) {
    if (w.config.p.stop_on_last_faction_standing &&
        (w.units.empty() || std::all_of(w.units.begin(),w.units.end(),[&](const Unit& u){
            return u.faction==w.units.front().faction;
        }))) return "ELIMINATION";
    if (w.tick>=w.config.p.max_ticks) return "MAX_TICKS";
    return std::nullopt;
}
} // namespace arena
