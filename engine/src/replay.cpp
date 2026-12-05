#include "arena.hpp"
#include <algorithm>
#include <tuple>

namespace arena {
Json header(const World& w) {
    Json factions=Json::array(), tiles=Json::array();
    for (size_t i=0; i<w.config.factions.size(); ++i) {
        const auto& f=w.config.factions[i];
        factions.push_back({{"faction_index",i},{"strategy_id",f.id},{"strategy_name",f.name},{"color_hint",f.color}});
    }
    const I width=w.config.p.map_width;
    for (I y=0; y<w.config.p.map_height; ++y)
        for (I x=0; x<width; ++x)
            if (w.regen[y*width+x]) tiles.push_back({x,y});
    return {{"record_type","header"},{"schema_version","1.0.0"},{"engine_version","0.1.0"},
            {"seed",w.config.seed},{"rules_params",params_json(w.config.p)},
            {"factions",std::move(factions)},{"initial_regen_tiles",std::move(tiles)}};
}
Json frame(const World& w,const Json& events) {
    Json units=Json::array(), resources=Json::array(), signals=Json::array();
    for (const auto& u : w.units) {
        units.push_back({{"id",u.id},{"faction",u.faction},{"x",u.pos.x},{"y",u.pos.y},
                         {"energy",u.energy},{"action",u.action},{"matched_rule_id",u.matched_rule_id}});
        if (u.state) units.back()["state"] = u.state;
        if (u.reg) units.back()["reg"] = u.reg;
    }
    const I width=w.config.p.map_width;
    for (I y=0; y<w.config.p.map_height; ++y) {
        for (I x=0; x<width; ++x) {
            const I amount=w.resources[y*width+x];
            if (amount>0) resources.push_back({x,y,amount});
        }
    }
    for (const auto& s : w.signals) {
        signals.push_back({{"id",s.id},{"emitter_id",s.emitter_id},{"faction",s.faction},
                           {"x",s.pos.x},{"y",s.pos.y},{"signal_type",s.signal_type},
                           {"tick_emitted",s.tick_emitted},{"expires_at_tick",s.expires_at_tick}});
    }
    return {{"record_type","frame"},{"tick",w.tick},{"units",std::move(units)},
            {"resources",std::move(resources)},{"signals",std::move(signals)},{"events",events}};
}
Json summary(const World& w,const std::string& reason) {
    struct Result {
        I faction{};
        std::int64_t score{}, alive{}, energy{}, kills{}, harvested{}, lifespan{};
        auto key() const {return std::tie(score,alive,energy,kills,harvested);}
    };
    std::vector<Result> results(w.stats.size());
    for (const auto& u : w.units) {
        auto& r=results[u.faction];
        ++r.alive;
        r.energy+=u.energy;
        r.lifespan+=w.tick-std::max(I{0},u.born_tick);
    }
    for (size_t i=0; i<results.size(); ++i) {
        auto& r=results[i];
        const auto& s=w.stats[i];
        r.faction=static_cast<I>(i);
        r.kills=s.kills;
        r.harvested=s.total_harvested;
        r.lifespan+=s.lifespan;
        r.score=r.alive*100+r.energy+r.kills*30+r.harvested/10;
        if (reason=="ELIMINATION" && r.alive>0) r.score+=500;
    }
    // Input is already in faction_index order, including completely tied teams.
    std::stable_sort(results.begin(),results.end(),[](const Result& a,const Result& b){
        return a.key()>b.key();
    });
    Json rankings=Json::array();
    size_t rank=1;
    for (size_t i=0; i<results.size(); ++i) {
        const auto& r=results[i];
        const auto& s=w.stats[r.faction];
        if (i && results[i-1].key()!=r.key()) rank=i+1;
        const auto spawned=w.config.p.initial_units_per_faction+s.births;
        rankings.push_back({{"faction_index",r.faction},{"strategy_id",w.config.factions[r.faction].id},
            {"rank",rank},{"score",r.score},{"alive_units",r.alive},{"total_alive_energy",r.energy},
            {"kills",r.kills},{"deaths",s.deaths},{"births",s.births},{"total_harvested",r.harvested},
            {"attacks_made",s.attacks_made},{"broadcasts_sent",s.broadcasts_sent},
            {"avg_lifespan_ticks_x100",r.lifespan*100/spawned},{"rule_hit_counts",s.rule_hit_counts},
            {"death_heatmap_buckets",s.death_heatmap_buckets}});
    }
    Json winner=nullptr;
    if (results[0].key()!=results[1].key()) winner=results[0].faction;
    return {{"record_type","summary"},{"schema_version","1.0.0"},{"seed",w.config.seed},{"total_ticks",w.tick},
            {"termination_reason",reason},{"winner_faction",winner},{"rankings",std::move(rankings)}};
}
Json simulate(Config config, std::ostream* replay) {
    auto w = initialize(std::move(config));
    auto write = [&](const Json& record) {
        *replay << record.dump() << '\n';
        if (!*replay) throw std::ios_base::failure("writing replay failed");
    };
    if (replay) write(header(w));
    std::optional<std::string> reason;
    do {
        Json events;
        settle(w, decide(w), replay ? &events : nullptr);
        verify(w);
        if (replay) write(frame(w, events));
        ++w.tick;
        reason = termination(w);
    } while (!reason);
    Json result = summary(w, *reason);
    if (replay) write(result);
    return result;
}
} // namespace arena
