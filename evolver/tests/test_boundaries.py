import json
import subprocess
from copy import deepcopy

import pytest

from evolver.common import BASELINES, read_json
from evolver.engine_loop import breed, safe_fallback
from evolver.reporter import build_report
from evolver.strategist import BaseStrategist, Proposal, RandomMutator
from evolver.tournament import Match, invoke, parse_summary
from evolver.validator import StrategyGatekeeper


def test_precise_lossless_json_and_decoding():
    gate = StrategyGatekeeper()
    obj = read_json(BASELINES[0])
    raw = json.dumps(obj)
    assert not gate.validate(raw.replace('"generation": 0', '"generation": 1.00000000000000000001')).valid
    for bad in (raw.replace('"generation": 0', '"generation": 0, "generation": 1'),
                raw.replace('"generation": 0', '"generation": NaN'),
                dict(obj, name="\ud800"), dict(obj, id="ab\n")):
        assert not gate.validate(bad).valid


def test_id_collisions_with_legal_custom_strategies():
    parent, elite = map(read_json, BASELINES[:2])
    elite["id"] = "s0_g01"
    report = {"standings": [{"lineage_slot": 1}, {"lineage_slot": 0}]}
    result, _, records = breed([parent, elite], report, RandomMutator(), 42, 1, 1, 1, StrategyGatekeeper())
    assert records[0]["outcome"] == "accepted"
    assert result[0]["id"] != result[1]["id"] and result[1] == elite


class RecoveringStrategist(BaseStrategist):
    def propose(self, ctx):
        if ctx.attempt == 1:
            ctx.parent.clear()
            ctx.report.clear()
            ctx.elite_pool.clear()
            return Proposal("{}", "注入缺失字段")
        assert "required" in " ".join(ctx.previous_errors)
        return RandomMutator().propose(ctx)


def test_retry_feedback_isolated_and_safe_baseline():
    population = [read_json(p) for p in BASELINES]
    original = deepcopy(population)
    report = {"standings": [{"lineage_slot": i} for i in range(3)]}
    gate = StrategyGatekeeper()
    _, _, records = breed(population, report, RecoveringStrategist(), 1, 1, 1, 1, gate)
    assert population == original and len(report["standings"]) == 3
    assert [r["outcome"] for r in records] == ["elite_kept", "retried_accepted", "retried_accepted"]
    child, source, origin = safe_fallback(gate, 1, 2, None, {"s1_g02_fb"})
    assert origin == "fallback_baseline" and gate.validate(child).valid
    assert source == population[1] and child["rules"] == source["rules"] and child["id"] == "s1_g02_fb_1"


def test_aggregate_faction_indexes_ties_hotspots_and_units():
    strategies = [read_json(path) for path in BASELINES[:2]]
    matches = []
    for slots, winner in [((1, 0), None), ((0, 1), 0)]:
        rankings = []
        for idx, slot in enumerate(slots):
            sid = strategies[slot]["id"]
            rule = strategies[slot]["rules"][0]["id"]
            rankings.append(dict(faction_index=idx, strategy_id=sid, rank=1 if winner in (None, idx) else 2,
                                 score=15-slot, kills=2, deaths=3, births=4, total_harvested=5,
                                 attacks_made=6, broadcasts_sent=7, alive_units=3, avg_lifespan_ticks_x100=125,
                                 rule_hit_counts={rule: 3, "__fallback_idle__": 1}, death_heatmap_buckets=[0]*15+[3]))
        matches.append(Match(slots, dict(winner_faction=winner, rankings=rankings[::-1])))
    report = build_report(2, strategies, ["a", "b"], ["initial"]*2, matches, [])
    a, b = report["standings"]
    assert (a["wins"], a["ties"], b["wins"], b["ties"]) == (1, 1, 0, 1)
    assert (a["avg_score"], a["win_rate"], b["avg_rank"], b["avg_lifespan_ticks"]) == (15, .5, 1.5, 1.25)
    assert [a[k] for k in ("total_kills", "total_deaths", "total_births", "total_harvested",
                            "total_attacks", "total_broadcasts")] == [4, 6, 8, 10, 12, 14]
    behavior = report["behavior"][a["strategy_id"]]
    rule_ids = [r["id"] for r in strategies[0]["rules"]]
    assert behavior["top_rules"] == [{"id": rule_ids[0], "hits": 6}]
    assert behavior["dormant_rules"] == sorted(rule_ids[1:])
    assert behavior["fallback_idle_ratio"] == .25
    assert behavior["death_hotspots"] == [{"x": 3, "y": 3, "deaths": 6}]


def test_truncated_replay_does_not_publish(tmp_path):
    from evolver.tournament import check_replay
    replay = tmp_path / "truncated.jsonl"
    sample = (BASELINES[0].parent / "sample_replay.jsonl").read_text(encoding="utf-8").splitlines()
    summary = json.loads(sample[-1])
    ids = [row["strategy_id"] for row in json.loads(sample[0])["factions"]]
    replay.write_text("\n".join(sample[:-1]), encoding="utf-8")
    with pytest.raises(ValueError, match="summary"):
        check_replay(replay, summary, ids)


def test_engine_diagnostics(tmp_path, monkeypatch):
    from evolver.tournament import DEFAULT_ENGINE
    cfg = tmp_path / "config.json"
    cfg.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="engine exit 3"):
        invoke(DEFAULT_ENGINE, cfg, "--validate-only")
    with pytest.raises(ValueError, match="rankings|required"):
        parse_summary('{"record_type":"summary"}', 1, [])
    with pytest.raises(ValueError, match="Expecting"):
        parse_summary("broken", 1, [])
    def timeout(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd, 120)
    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(ValueError, match="timed out"):
        invoke(DEFAULT_ENGINE, cfg, "--no-replay")

