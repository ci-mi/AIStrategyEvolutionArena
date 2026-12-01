"""T08 acceptance tests for real engine integration and controlled ranking boundaries."""
import hashlib
import json
import subprocess
import sys
import threading
from copy import deepcopy
from decimal import Decimal
from itertools import combinations
from random import Random

import pytest

from evolver import tournament
from evolver.benchmark import Benchmark, DEFAULT_BENCHMARK_SEED, Totals, strategy_rules_sha256
from evolver.common import BASELINES, ROOT, read_json
from evolver.llm_strategist import system_prompt
from evolver.rules_defaults import DEFAULT_RULES_PARAMS, metric_range, resolved_rules_params, validate_rules_semantics
from evolver.strategist import MutationContext, RandomMutator
from evolver.tournament import DEFAULT_ENGINE, Match, evaluate, seeds_for


def test_defaults_match_real_header(tmp_path):
    replay = tmp_path / "representative.jsonl"
    evaluate(DEFAULT_ENGINE, tmp_path, BASELINES, [read_json(p)["id"] for p in BASELINES],
             [1], 3, {}, 1, replay)
    with replay.open(encoding="utf-8") as fp:
        actual = json.loads(fp.readline())["rules_params"]
    assert len(actual) == 28
    assert {k: (type(v), v) for k, v in actual.items()} == {
        k: (type(v), v) for k, v in DEFAULT_RULES_PARAMS.items()}
    assert len(validate_rules_semantics(dict(initial_units_per_faction=20, max_units_per_faction=1,
                                             initial_energy=200, max_energy=20, reproduce_cost=1))) == 4


def test_parameter_aware_proposals_and_prompt():
    params = dict(max_ticks=50, max_energy=80, vision_radius=1, max_units_per_faction=1,
                  max_cell_resource=12, attack_cost=7, kill_bounty=11, reproduce_cost=60, corpse_drop_max=9)
    assert metric_range("TICK", params) == (0, 49)
    assert metric_range("NEAREST_ENEMY_ENERGY", params) == (0, 80)
    assert metric_range("NEAREST_ENEMY_DIST", params) == (1, 1)
    assert metric_range("MAX_VISIBLE_RESOURCE", params) == (0, 12)
    assert metric_range("ADJACENT_ENEMY_COUNT", params) == (0, 4)
    assert resolved_rules_params()["attack_cost"] == 4
    prompt = system_prompt(params)
    assert all(text in prompt for text in ("2/2/7/2", "成功耗60", "击杀赏金11", "上限9"))
    # Start with no inherited thresholds. Every observed condition was generated under these rules.
    parent = read_json(BASELINES[0])
    for rule in parent["rules"]:
        rule["conditions"] = []
    rng, mutator, seen = Random(2026), RandomMutator(), set()
    for generation in range(1, 1201):
        ctx = MutationContext({"rules_params": params}, 1, parent, [], generation, rng, 1, [])
        parent = mutator.propose(ctx).candidate
        for rule in parent["rules"]:
            for cond in rule["conditions"]:
                low, high = metric_range(cond["metric"], params)
                assert low <= cond["value"] <= high
                seen.add(cond["metric"])
    assert {"TICK", "SELF_ENERGY"} <= seen


def test_preflight_before_pool_in_first_seen_order(tmp_path, monkeypatch):
    paths = [*BASELINES, BASELINES[0]]
    # Distinct paths make every slot order observable, even with identical strategy rules.
    paths[-1] = tmp_path / "fourth.json"
    paths[-1].write_bytes(paths[0].read_bytes())
    ids = [read_json(p)["id"] for p in paths]
    seeds = [12, 13, 14, 15, 16]
    first = {}
    for i, seed in enumerate(seeds):
        for slots in tournament.groups(4, 2, i):
            first.setdefault(tuple(str(paths[s]) for s in slots), seed)
    events = []
    real_invoke, real_pool = tournament.invoke, tournament.ThreadPoolExecutor

    def tracked(engine, config, *flags):
        if "--validate-only" in flags:
            cfg = read_json(config)
            assert threading.current_thread() is threading.main_thread()
            events.append((tuple(f["strategy_path"] for f in cfg["factions"]), cfg["seed"]))
        return real_invoke(engine, config, *flags)

    def pool(**kwargs):
        events.append("pool")
        return real_pool(**kwargs)

    monkeypatch.setattr(tournament, "invoke", tracked)
    monkeypatch.setattr(tournament, "ThreadPoolExecutor", pool)
    def run(params, preflight):
        return evaluate(DEFAULT_ENGINE, tmp_path, paths, ids, seeds, 2, params, 4, None, preflight)
    assert len(run({"max_ticks": 10}, True)) == 10
    assert events == [*first.items(), "pool"]
    events.clear()
    run({"max_ticks": 10}, False)
    assert events == ["pool"]
    events.clear()
    with pytest.raises(ValueError, match="preflight match 0.*engine exit 3"):
        run({"max_energy": 20}, True)
    assert len(events) == 1 and "pool" not in events


@pytest.mark.parametrize(("wins", "expected"), [(0, ("0", "0.2775")), (5, ("0.2366", "0.7634")),
                                                 (10, ("0.7225", "1"))])
def test_wilson_limits(wins, expected):
    m = Totals(wins, 0, 10-wins, 119, 21).metrics(False)
    low, high = [Decimal(str(m[k])) for k in ("win_rate_ci95_low", "win_rate_ci95_high")]
    assert (low, high) == tuple(map(Decimal, expected))
    assert 0 <= low <= Decimal(str(m["win_rate"])) <= high <= 1
    assert (m["avg_score"], m["avg_rank"]) == (11.9, 2.1)
    assert Totals(1, 0, 31, 33, 36).metrics(False)["avg_rank"] == 1.13


@pytest.mark.parametrize(("factions", "capacity"), [(2, 0), (3, 2), (4, 2), (6, 2)])
def test_suites_hall_alert_eviction_and_cache(tmp_path, monkeypatch, factions, capacity):
    config = dict(factions_per_match=factions, rules_params={"max_ticks": 10})
    validate_match = factions != 2
    bench = Benchmark(DEFAULT_ENGINE, tmp_path, config, 17, 8, capacity, 1, preflight=validate_match)
    meta = dict(run_id="fixture", created_at="epoch", engine_version="test", schema_version="1.0.0")
    calls = []
    def play(engine, root, paths, ids, seeds, n, params, workers, replay, preflight):
        assert preflight is validate_match
        assert seeds == seeds_for(17, 0, 8)
        calls.append(tuple(ids))
        games = []
        for i, seed in enumerate(seeds):
            if ids[1].startswith("candidate"):
                winner, rank = 1, 2  # A deterministic regression against every previous champion.
            else:
                winner, rank = (0, 1) if i < 3 else (None, 1) if i == 3 else (1, 2)
            games.append(Match(tuple(range(n)), dict(winner_faction=winner, rankings=[
                dict(faction_index=0, rank=rank, score=101+i)])))
        return games
    monkeypatch.setattr("evolver.benchmark.evaluate", play)
    def checkpoint(index, variant):
        s = read_json(BASELINES[0])
        s["id"] = f"candidate_{index}"
        s["rules"][0]["priority"] = variant
        bench.checkpoint(meta, dict(strategy_path=f"gen_{index}/slot_1.json", lineage_slot=1), s)
        return read_json(tmp_path / "benchmark.json")

    first = checkpoint(0, 1)
    g = first["generations"][0]
    assert g["vs_hall_of_fame"] is None
    ids = [read_json(path)["id"] for path in BASELINES]
    assert [r["opponent_id"] for r in g["vs_baselines_duel"]["by_opponent"]] == ids
    assert g["vs_baselines_duel"]["aggregate"] == Totals(9, 3, 12, 2508, 36).metrics(False)
    if factions == 2:
        assert g["vs_baselines_ffa"] is None and g["primary_metrics"] == g["vs_baselines_duel"]["aggregate"]
    else:
        ffa = g["vs_baselines_ffa"]
        assert ffa["factions_per_match"] == min(factions, 4)
        assert [r["opponent_ids"] for r in ffa["by_lineup"]] == [list(t) for t in combinations(ids, min(factions-1, 3))]
        assert g["primary_metrics"] == ffa["aggregate"]
    initial_calls = len(calls)
    repeat = checkpoint(1, 1)
    assert len(calls) == initial_calls and repeat["summary"]["cached_matchups"] == initial_calls
    assert repeat["summary"]["total_benchmark_matches"] == initial_calls * 8
    assert repeat["generations"][1]["primary_metrics"]["cached"]
    assert repeat["generations"][1]["vs_hall_of_fame"] is None
    checkpoint(2, 2)
    final = checkpoint(3, 3)
    assert final["summary"]["best_by_benchmark"]["generation"] == 0
    assert final["summary"]["monotonic_gain"] == 0
    assert final["summary"]["total_benchmark_matches"] == 8*len(calls)
    if capacity:
        assert [r["inducted_generation"] for r in final["hall_of_fame"]] == [2, 3]
        hall = final["generations"][-1]["vs_hall_of_fame"]
        assert hall["regression_alerts"] == ["candidate_0", "candidate_2"]
        assert hall["aggregate"] == Totals(0, 0, 16, 1672, 32).metrics(False)
        assert final["summary"]["cycle_alert_generations"] == [2, 3]
        # Hall [B,C] -> [C,D] -> [D,A]. Returning C has faced A but never D.
        checkpoint(4, 4)
        checkpoint(5, 1)
        mixed = checkpoint(6, 3)["generations"][-1]["vs_hall_of_fame"]
        assert {r["stats"]["cached"] for r in mixed["by_opponent"]} == {True, False}
        assert not mixed["aggregate"]["cached"]
    else:
        assert not final["hall_of_fame"] and final["generations"][-1]["vs_hall_of_fame"] is None


def test_rules_hash_and_reproducible_cli(tmp_path):
    s = read_json(BASELINES[0])
    changed = deepcopy(s)
    changed.update(id="renamed", generation=1)
    changed["rules"][0] = dict(reversed(list(changed["rules"][0].items())))
    assert strategy_rules_sha256(s) == strategy_rules_sha256(changed)
    changed["rules"].reverse()
    assert strategy_rules_sha256(s) != strategy_rules_sha256(changed)
    paths = []
    for workers in (1, 4):
        root = tmp_path / str(workers)
        subprocess.run([sys.executable, "-B", "-m", "evolver", "--out-dir", root, "--run-id", "repro",
                        "--workers", str(workers), "--generations", "3", "--seeds-per-gen", "2",
                        "--bench-seeds", "4", "--rules-param", "max_ticks=25"], cwd=ROOT, check=True)
        report = read_json(root / "benchmark.json")
        stats = read_json(root / "generation_stats.json")
        assert report["benchmark_seed"] == DEFAULT_BENCHMARK_SEED
        assert report["created_at"] == stats["created_at"] and report["engine_version"] == stats["engine_version"]
        assert report["config"]["benchmark_seeds"] == seeds_for(DEFAULT_BENCHMARK_SEED, 0, 4)
        paths.append(root)
    for name in ("generation_stats.json", "benchmark.json"):
        assert len({hashlib.sha256((root/name).read_bytes()).digest() for root in paths}) == 1
    subprocess.run([sys.executable, "-B", "tools/validate_contracts.py", "--benchmark-report", paths[0]/"benchmark.json"],
                   cwd=ROOT, check=True)
