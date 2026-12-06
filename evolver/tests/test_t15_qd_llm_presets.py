import hashlib
import math

import pytest

from evolver.ab_eval import main as ab_eval, wilcoxon_p
from evolver.cli import main
from evolver.common import BASELINES, ROOT, read_json, validator
from evolver.crossover import crossover
from evolver.diagnostics import FrameDiagnostics, rule_usage
from evolver.presets import PRESETS, preset_rules
from evolver.rules_defaults import validate_rules_semantics
from evolver.tests.test_llm import endpoint
from evolver.tournament import seeds_for


@pytest.mark.parametrize("deltas, expected", [
    ([], 1), ([0, 0], 1), ([1, 1, -1, 0], 1), ([-1, 2, 3, 4], .25),
    ([1] * 16, 2 / 65536),
    ([1] * 17, math.erfc((17*9/2 - .5) / (9*math.sqrt(17)/2) / math.sqrt(2))),
])
def test_signed_rank(deltas, expected):
    assert wilcoxon_p(deltas) == pytest.approx(expected)
    assert wilcoxon_p([-d for d in deltas]) == pytest.approx(expected)


@pytest.mark.parametrize("mode", ["swiss", "round_robin", "sampled"])
def test_equal_budget_and_workers(tmp_path, mode):
    reports = {}
    for screening, workers in [("single_stage", 1), ("two_stage", 1), ("two_stage", 4)]:
        dest = tmp_path / f"{screening}-{workers}"
        assert main(["--out-dir", str(dest), "--screening-mode", screening, "--schedule-mode", mode,
                     "--workers", str(workers), "--generations", "2", "--seeds-per-gen", "3",
                     "--population-size", "13", "--map-elites", "--bench-seeds", "1",
                     "--strategy-version", "2.0.0", "--rules-param", "max_ticks=10"]) == 0
        report = read_json(dest / "generation_stats.json")
        assert "screening_mode" not in report["config"]
        reports[screening, workers] = [g["matches_played"] for g in report["generations"]]
        for gen in report["generations"]:
            assert gen["seeds"] == seeds_for(2026, gen["generation"], 3)
        if screening == "two_stage":
            for name in ("generation_stats", "benchmark", "map_elites"):
                raw = (dest / (name + ".json")).read_bytes()
                assert hashlib.sha256(raw).digest() == hashlib.sha256(
                    (tmp_path / "two_stage-1" / (name + ".json")).read_bytes()).digest()
            if mode != "round_robin":
                games = sorted(r["matches"] for r in report["generations"][0]["standings"])
                assert games[0] == 1 and games[-1] > 3
    assert reports["single_stage", 1] == reports["two_stage", 1]


def test_protected_crossover():
    first, second = [read_json(p) for p in BASELINES[:2]]
    first_core = min(first["rules"], key=lambda rule: rule["priority"])
    second_core = max(second["rules"], key=lambda rule: rule["priority"])
    child = crossover(first, second, {first_core["id"]: 30}, {second_core["id"]: 25})
    assert first_core in child["rules"] and second_core in child["rules"]


def test_diagnostic_windows_and_signal_expiry():
    motion = FrameDiagnostics({0: "a", 1: "b"}, radius=2)
    def unit(uid, x, action="MOVE"):
        return dict(id=uid, x=x, y=0, faction=0, action=action)
    def signal(sid, x, end):
        return dict(id=sid, x=x, y=0, faction=0, emitter_id=1, signal_type="HELP",
                    tick_emitted=0, expires_at_tick=end)
    signals = [signal(1, 0, 2), signal(2, 8, 1), signal(3, 12, 4)]
    for tick, position in enumerate((2, 1, 2)):
        events = [dict(type="STARVE", faction=0, unit_id=4, x=8, y=0)] if tick == 2 else []
        motion.observe(dict(tick=tick, units=[unit(1, 0), unit(2, position)],
                            signals=signals if tick == 0 else [], events=events))
    data = {"a": {}, "b": {}}
    motion.finish(data, {0: "a", 1: "b"})
    assert data["a"]["oscillation_rate"] == data["a"]["isolated_death_rate"] == 1
    replies = data["a"]["unanswered_signal_summary"]
    assert replies["by_type"]["HELP"] == dict(answered=1, unanswered=1, censored=1)
    assert replies["rate"] == .5
    assert data["b"]["oscillation_rate"] is None


@pytest.mark.parametrize("mutator", ["llm", "hybrid"])
def test_qd_llm_tactical_prompt_and_mock(tmp_path, mutator, monkeypatch):
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    root = tmp_path / "run"
    settings = tmp_path / "empty.env"
    settings.touch()
    with endpoint() as (url, requests):
        assert main(["--mutator", mutator, "--map-elites", "--strategy-version", "2.0.0",
                     "--preset", "resource_desert", "--rules-param", "max_ticks=10",
                     "--llm-base-url", url, "--llm-model", "mock", "--env-file", str(settings),
                     "--out-dir", str(root), "--generations", "2", "--bench-seeds", "0",
                     "--seeds-per-gen", "1"]) == 0
        assert requests
        for request in requests:
            system, user = request["messages"]
            assert "资源荒漠" in system["content"] and "SELF_STATE" in system["content"]
            assert "默认只写 rationale 和 operations" in system["content"]
            assert "inspired_by 必须是字符串数组" in system["content"]
            assert "邻近空格=" in user["content"] and "v2_feature_usage" in user["content"]
    stats = read_json(root / "generation_stats.json")
    assert stats["summary"]["total_fallbacks"] == 0
    llm = next(r for r in stats["generations"][1]["standings"] if r["origin"] == "llm")
    gene = read_json(root / llm["strategy_path"])
    assert {r["action"]["type"] for r in gene["rules"]} >= {"GUARD", "FOLLOW"}
    assert rule_usage(gene, llm["rule_hit_counts"])["native_rules"] >= 2


def test_four_presets_and_templates(tmp_path):
    assert set(PRESETS) == {"standard", "resource_desert", "high_freq_signal", "large_army"}
    for name in PRESETS:
        params = preset_rules(name, {"max_ticks": 10})
        assert params["max_ticks"] == 10 and not validate_rules_semantics(params)
        validator("match_config", "rules_params_partial").validate(params)
    assert PRESETS["large_army"]["initial_units_per_faction"] == 20
    templates = ROOT / "contracts/examples/v2"
    assert main(["--init-strategies", str(templates / "desert_fsm_miner.json"),
                 str(templates / "signal_squad_guard.json"), "--out-dir", str(tmp_path / "engine"),
                 "--preset", "high_freq_signal", "--generations", "1", "--seeds-per-gen", "1",
                 "--bench-seeds", "0"]) == 0
    arms = tmp_path / "arms.json"
    arms.write_text('[{"id":"r","mutator":"random","preset":"resource_desert"}]')
    root = tmp_path / "panel"
    assert ab_eval(["--out-dir", str(root), "--arms-json", str(arms), "--eval-presets", ",".join(PRESETS),
                    "--holdout-bench-seeds", "1", "--bench-seeds", "0", "--seeds-per-gen", "1",
                    "--generations", "1", "--rules-param", "max_ticks=10"]) == 0
    report = read_json(root / "ab_report.json")
    row = report["runs"][0]["arms"][0]
    assert all("holdout_" + name in report["aggregates"]["r"] for name in PRESETS)
    assert set(row["feature_audit"]["holdout"]["final"]) == set(PRESETS)
    assert set(row["by_preset"]["final"]) == set(PRESETS)
    assert row["budget"]["holdout"] == 24
    assert row["holdout"]["final"]["wins"] == sum(v["wins"] for v in row["by_preset"]["final"].values())
