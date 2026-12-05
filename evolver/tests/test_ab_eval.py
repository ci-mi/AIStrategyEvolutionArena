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
