import json
from uuid import uuid4

import pytest

from evolver.ab_eval import main
from evolver.common import read_json, validator
from evolver.tests.test_llm import endpoint
from evolver.validator import StrategyGatekeeper


@pytest.mark.parametrize("field", ["api_key", "llm_api_key"])
@pytest.mark.parametrize("nested", [False, True])
def test_no_plaintext(tmp_path,capsys,field,nested):
    key = uuid4().hex
    path, root = tmp_path/"arms.json", tmp_path/"out"
    data = {field:key}
    path.write_text(json.dumps([{"id":"first","nested":data}] if nested else data))
    assert main(["--arms-json",str(path),"--out-dir",str(root)]) == 2
    captured = capsys.readouterr()
    assert key not in captured.out + captured.err and not root.exists()


def test_four_arms(tmp_path,monkeypatch):
    root, path, settings = tmp_path/"out", tmp_path/"arms.json", tmp_path/"empty.env"
    settings.touch()
    key = uuid4().hex
    monkeypatch.setenv("T09_MOCK_KEY",key)
    with endpoint(expected_key=key) as (url, requests):
        arms = [dict(id=sid,mutator=mode,llm_protocol=protocol,llm_model="mock",llm_base_url=url,
                     api_key_env="T09_MOCK_KEY", **({"llm_slots":[1]} if mode=="hybrid" else {}))
                for sid, mode, protocol in (("delta","llm","patch"),("whole","llm","full"),("mix","hybrid","patch"))]
        path.write_text(json.dumps(arms))
        assert main(["--include-random","--arms-json",str(path),"--out-dir",str(root),"--env-file",str(settings),
                     "--generations","3","--seeds-per-gen","2","--bench-seeds","2","--rules-param","max_ticks=15"]) == 0
        assert requests
    report = read_json(root/"ab_report.json")
    assert report["report_type"] == "llm_ab_eval" and len(report["arms"]) == report["summary"]["arm_count"] == 4
    text = (root/"ab_report.md").read_text(encoding="utf8")
    assert "95% CI" in text and "槽位对照" in text
    for a in report["arms"]:
        assert a["id"] in text
        stats = read_json(root/a["stats_path"])
        bench = read_json(root/a["id"]/"benchmark.json")
        validator("generation_stats").validate(stats)
        validator("benchmark_report").validate(bench)
        for strategy in (root/a["id"]).glob("gen_*/strategies/*.json"):
            assert StrategyGatekeeper().validate(strategy.read_bytes()).valid
        assert stats["evolution_seed"] == report["shared_config"]["evolution_seed"]
        assert bench["config"]["benchmark_seeds"] == report["shared_config"]["benchmark_seeds"]
        assert a["best_primary"] == bench["summary"]["best_by_benchmark"]
        if a["mutator"] == "hybrid":
            for origin, group in a["hybrid_slot_comparison"].items():
                candidates = [r for r in stats["generations"][-1]["standings"] if r["origin"] == ("llm" if origin=="llm" else "mutated")]
                direct = group["primary_benchmark"]
                assert candidates and group["count"] > 0
                assert direct["strategy_id"] == candidates[0]["strategy_id"]
                assert direct["win_rate_ci95_low"] <= direct["win_rate"] <= direct["win_rate_ci95_high"]
                assert direct["matches"] == bench["generations"][0]["primary_metrics"]["matches"]
    for artifact in root.rglob("*"):
        if artifact.is_file():
            assert key.encode() not in artifact.read_bytes()


def test_expanded_hybrid_slots_keep_crossover_origin(tmp_path, monkeypatch):
    settings = tmp_path / "empty.env"
    settings.touch()
    key = uuid4().hex
    monkeypatch.setenv("LLM_API_KEY", key)
    with endpoint(expected_key=key) as (url, _):
        arms = tmp_path / "arms.json"
        arms.write_text(json.dumps([dict(id="mix", mutator="hybrid", llm_model="mock",
                                         llm_base_url=url, llm_slots=[7])]))
        root = tmp_path / "out"
        assert main(["--arms-json",str(arms),"--out-dir",str(root),"--env-file",str(settings),
                     "--population-size","8","--crossover-rate","1","--generations","2",
                     "--seeds-per-gen","1","--bench-seeds","0","--rules-param","max_ticks=10"]) == 0
    standings = read_json(root/"mix/generation_stats.json")["generations"][1]["standings"]
    random_rows = [r for r in standings if r["origin"] in {"crossover", "mutated"}]
    assert any(r["origin"] == "crossover" and len(r["parent_ids"]) == 2 for r in random_rows)
    assert read_json(root/"ab_report.json")["arms"][0]["hybrid_slot_comparison"]["random"]["count"] == len(random_rows)


def test_hybrid_comparison_preserves_elite_creator_attribution():
    from evolver.ab_eval import hybrid_comparison
    def row(slot, sid, rank, origin, score, win):
        return dict(lineage_slot=slot, strategy_id=sid, rank=rank, origin=origin,
                    avg_score=score, win_rate=win, strategy_path=f"gen/slot_{slot}.json")
    stats = {"generations": [
        {"standings": [row(0, "base0", 1, "initial", 100.0, 0.5), row(1, "base1", 2, "initial", 80.0, 0.2)]},
        {"standings": [row(1, "s1_g01", 1, "llm", 200.0, 0.8), row(0, "s0_g01", 2, "mutated", 90.0, 0.2)]},
        {"standings": [row(1, "s1_g01", 1, "elite", 220.0, 0.9), row(0, "s0_g02", 2, "mutated", 95.0, 0.1)]},
    ]}
    comp = hybrid_comparison(stats, None, None)
    assert comp["llm"]["count"] == 2 and comp["llm"]["best_rank"] == 1 and comp["llm"]["avg_score"] == 210.0
    assert comp["random"]["count"] == 2 and comp["random"]["best_rank"] == 2

@pytest.mark.parametrize("values, expected", [
    ([0., 0.], (0, 0, 2, 1., "无显著差异")),
    ([.25], (1, 0, 0, 1., "无显著差异")),
    ([.25]*5, (5, 0, 0, .0625, "无显著差异")),
    ([.25]*6 + [0.], (6, 0, 1, .03125, "显著提升")),
    ([-.25]*6, (0, 6, 0, .03125, "显著退化")),
    ([.5, -.5], (1, 1, 0, 1., "无显著差异")),
])
def test_paired_statistics(values, expected):
    from evolver.ab_eval import paired_stats
    observed = paired_stats(values, 2000)
    assert observed == paired_stats(values, 2000)
    assert tuple(observed[k] for k in ("positive", "negative", "ties", "sign_p", "conclusion")) == expected
    assert observed["ci95"][0] <= observed["mean"] <= observed["ci95"][1]
    if len(set(values)) == 1:
        assert observed["ci95"] == [values[0], values[0]]


@pytest.mark.parametrize("flags", [
    ["--evolution-seeds", s] for s in ("", "1,", "1,01", "-1", "1.5", str(2**64),
                                       ",".join(map(str, range(33))))
] + [["--holdout-bench-seeds", "501"], ["--holdout-bench-seed", "-1"],
     ["--bootstrap-samples", "0"], ["--bootstrap-samples", "100001"],
     ["--evolution-seed", "-1"], ["--baseline-arm", "missing"],
     ["--holdout-bench-seeds", "3", "--holdout-bench-seed", "20260808"],
     ["--holdout-bench-seeds", "1", "--holdout-bench-seed", "2026"],
     ["--holdout-bench-seeds", "1", "--holdout-bench-seed", str((2026+0x9E3779B97F4A7C15)%(2**64))]])
def test_panel_rejects_invalid_before_training(tmp_path, flags):
    arms = tmp_path/"arms.json"
    arms.write_text('[{"id":"r","mutator":"random"}]')
    dest = tmp_path/"out"
    assert main(["--out-dir",str(dest),"--arms-json",str(arms),*flags]) == 2
    assert not dest.exists()


def test_panel_native_determinism_and_holdout(tmp_path):
    from evolver.tournament import MASK, seeds_for
    arms = tmp_path/"arms.json"
    arms.write_text(json.dumps([dict(id=k, mutator="random", strategy_version=v)
                                for k,v in (("v1","1.0.0"), ("v2","2.0.0"))]))
    reports = []
    for workers in (1, 4):
        dest = tmp_path/str(workers)
        assert main(["--arms-json",str(arms),"--out-dir",str(dest),"--workers",str(workers),
                     "--evolution-seeds",f"0,{MASK}","--baseline-arm","v2","--fixed-budget",
                     "--bench-seeds","1","--holdout-bench-seeds","2","--generations","2",
                     "--seeds-per-gen","1","--rules-param","max_ticks=10"]) == 0
        report = read_json(dest/"ab_report.json")
        assert report["evolution_seeds"] == [0,MASK]
        assert report["paired"][0]["baseline"] == "v2"
        assert "Bootstrap 95% CI" in (dest/"ab_report.md").read_text(encoding="utf8")
        for run in report["runs"]:
            for row in run["arms"]:
                stats = read_json(dest/row["stats_path"])
                assert stats["evolution_seed"] == run["evolution_seed"]
                assert row["budget"] == dict(training=2,validation=12,holdout=24)
                assert set(row["holdout"]) == {"best","final"}
                assert row["holdout"]["best"]["strategy_path"] == row["best_primary"]["strategy_path"]
                assert row["holdout"]["final"]["matches"] == 6
                for gen in stats["generations"]:
                    assert set(gen["seeds"]).isdisjoint(report["holdout_seeds"])
        assert report["holdout_seeds"] == seeds_for(20261205,0,2)
        assert set(report["benchmark_seeds"]).isdisjoint(report["holdout_seeds"])
        reports.append((report,(dest/"ab_report.md").read_bytes()))
    assert reports[0] == reports[1]


def test_patch_version_panel_and_audit(tmp_path,monkeypatch):
    from evolver.ab_eval import feature_set
    assert feature_set({"conditions":[{"metric":"SELF_STATE"}],"condition_groups":[
        [{"metric":"NEAREST_ENEMY_DIR"}], [{"metric":"SELF_REG"}]],"action":{"type":"FOLLOW"}}) == {
        "state_register","direction","condition_groups","multi_group_or","guard_follow"}
    assert feature_set({"conditions":[],"condition_groups":[[{"metric":"SELF_ENERGY"}]],
                        "action":{"type":"MOVE"}}) == {"condition_groups"}
    root = tmp_path/"output"
    key = uuid4().hex
    monkeypatch.setenv("LLM_API_KEY",key)
    with endpoint(expected_key=key) as (url, requests):
        arms = [dict(id="llm-"+n,mutator="llm",strategy_version=n+".0.0",llm_protocol="patch",
                     llm_model="mock",llm_base_url=url) for n in ("1","2")]
        path = tmp_path/"arms.json"
        path.write_text(json.dumps(arms))
        assert main(["--arms-json",str(path),"--out-dir",str(root),"--evolution-seed","0",
                     "--holdout-bench-seeds","1","--bench-seeds","1","--generations","2",
                     "--seeds-per-gen","1","--rules-param","max_ticks=10"]) == 0
        assert requests
    report = read_json(root/"ab_report.json")
    assert report["evolution_seeds"] == [0]
    for row in report["runs"][0]["arms"]:
        assert row["usage"]["successes"] > 0 and row["usage"]["completion_tokens"] > 0
        audit = row["feature_audit"]
        assert audit["champion_samples"] == 1 and audit["matched_decisions"] > 0
        assert all(0 <= f["hit_share"] <= 1 for f in audit["features"].values())
    assert key not in (root/"ab_report.json").read_text(encoding="utf8")


def test_audit_uses_executed_rule_counts_and_checks_survival(tmp_path):
    from evolver.ab_eval import feature_audit
    gene = {"rules":[{"id":"escort","conditions":[{"metric":"SELF_STATE"}],
                      "condition_groups":[[{"metric":"NEAREST_ALLY_DIR"}], [{"metric":"SELF_REG"}]],
                      "action":{"type":"FOLLOW"}},
                     {"id":"stay","conditions":[],"action":{"type":"IDLE"}}]}
    (tmp_path/"gene.json").write_text(json.dumps(gene))
    leader = {"strategy_id":"lead","origin":"llm","strategy_path":"gene.json"}
    generations = [{}]
    for i, alive in enumerate((0, 1)):
        replay = f"gen{i}.jsonl"
        header = {"factions":[{"strategy_id":"lead","faction_index":2}]}
        summary = {"rankings":[{"faction_index":2,"alive_units":alive,
                                "rule_hit_counts":{"escort":3,"stay":7,"__fallback_idle__":2}}]}
        (tmp_path/replay).write_text(json.dumps(header)+"\n"+json.dumps(summary)+"\n")
        generations.append({"representative_replay":replay,"standings":[leader]})
    audit = feature_audit(tmp_path, {"generations":generations})
    assert audit["llm_champion_samples"] == audit["champion_samples"] == 1
    assert audit["matched_decisions"] == 10
    assert all(v == {"rules":1,"hits":3,"adoption":.5,"hit_share":.3}
               for v in audit["features"].values())


def test_holdout_without_validation_only_evaluates_final(tmp_path):
    path, root = tmp_path/"arms.json", tmp_path/"out"
    path.write_text('[{"id":"r","mutator":"random"}]')
    assert main(["--arms-json",str(path),"--out-dir",str(root),"--generations","1","--seeds-per-gen","1",
                 "--bench-seeds","0","--holdout-bench-seeds","1","--rules-param","max_ticks=10"]) == 0
    row = read_json(root/"ab_report.json")["runs"][0]["arms"][0]
    assert row["final_primary"] is None and row["best_primary"] is None
    assert set(row["holdout"]) == {"final"} and row["budget"]["holdout"] == 6
