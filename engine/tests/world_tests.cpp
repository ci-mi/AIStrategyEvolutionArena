#include "arena.hpp"
#include <iostream>
#include <stdexcept>
using namespace arena;

static void check(bool ok, const char* name) {
    if (!ok) throw std::runtime_error(name);
}

int main() try {
    SplitMix64 rng{0};
    check(rng.next_u64() == 0xe220a8397b1dcdafULL, "SplitMix64 first");
    check(rng.next_u64() == 0x6e789e6aa1b965f4ULL, "SplitMix64 second");
    check(tie_hash(42,4,17,37) == 0x32557df81cdd1cd4ULL, "move contest hash");
    check(tie_hash(UINT64_MAX,8,4999,(123ULL<<32)|456) == 0xebfb5cdbbcc3d960ULL, "attack hash");
    SplitMix64 rejection{3};
    auto reference = rejection;
    const uint64_t bound = (1ULL << 63) + 1;
    check(reference.next_u64() < (0ULL-bound)%bound, "fixture triggers rejection");
    uint64_t draw;
    do { draw = reference.next_u64(); } while (draw < (0ULL-bound)%bound);
    check(rejection.next_range(bound) == draw%bound && reference.state == rejection.state, "unbiased range");

    Config c{}; c.seed=42; c.factions.resize(2);
    c.p.map_width=16; c.p.map_height=16; c.p.resource_cluster_count=1;
    c.p.initial_units_per_faction=2;
    auto w = initialize(c);
    check(w.units.size()==4 && w.units[0].pos==Pos{3,3} && w.units[1].pos==Pos{3,2}
          && w.units[2].pos==Pos{12,12} && w.units[3].pos==Pos{12,11}, "spawn ring, shuffle and row order");
    for (I y=0; y<16; ++y) for (I x=0; x<16; ++x) {
        I d=std::abs(x-3)+std::abs(y-9);
        const I amount=d==0 ? 60 : d==1 ? 35 : d==2 ? 15 : 0;
        check(w.resources[y*16+x]==amount && w.regen[y*16+x]==(amount>=30), "ore profile");
    }
    check(!termination(w).has_value(), "two live factions");
    verify(w);
    auto bad=w;
    bad.units[1].pos=bad.units[0].pos;
    try {verify(bad); throw std::runtime_error("missed collision");} catch(const InvariantError&) {}
    bad=w; bad.resources[0]=-1;
    try {verify(bad); throw std::runtime_error("missed negative ore");} catch(const InvariantError&) {}
    bad=w; bad.units[0].energy=151;
    try {verify(bad); throw std::runtime_error("missed energy cap");} catch(const InvariantError&) {}
    bad=w; bad.units[0].pos.x=-1;
    try {verify(bad); throw std::runtime_error("missed bounds");} catch(const InvariantError&) {}
    bad=w; bad.config.p.max_units_per_faction=1;
    try {verify(bad); throw std::runtime_error("missed faction cap");} catch(const InvariantError&) {}
    w.tick=c.p.max_ticks; // number of fully settled ticks
    check(termination(w)=="MAX_TICKS", "time limit");
    auto j=summary(w,"MAX_TICKS");
    check(j["winner_faction"].is_null() && j["rankings"][1]["rank"]==1, "tied winners");
    w.units.resize(2);
    check(termination(w)=="ELIMINATION", "elimination precedes time limit");
    w.stats[0].kills=3; w.stats[0].total_harvested=19;
    j=summary(w,"ELIMINATION");
    check(j["winner_faction"]==0 && j["rankings"][0]["score"]==911, "winner score terms");
    check(j["rankings"][0]["avg_lifespan_ticks_x100"]==40000, "survivor lifespan");
    return 0;
} catch(const std::exception& e) {std::cerr << e.what() << '\n'; return 1;}
