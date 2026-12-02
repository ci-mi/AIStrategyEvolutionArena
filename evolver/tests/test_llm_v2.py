import json
import random
from collections import Counter
from copy import deepcopy
from decimal import Decimal, ROUND_HALF_UP

import pytest

from evolver.cli import main
from evolver.common import BASELINES, read_json, write_json
from evolver.engine_loop import breed
from evolver.llm_config import load_config
from evolver.llm_strategist import HybridStrategist, LLMStrategist
from evolver.memory import verdict
from evolver.mock_server import completion, proposal
from evolver.rule_patch import apply_patch, assemble_full_candidate
from evolver.strategist import MutationContext, Proposal, RandomMutator
from evolver.tests.test_llm import endpoint
from evolver.validator import StrategyGatekeeper


@pytest.fixture
def ctx():
    parent, elite = map(read_json, BASELINES[:2])
    return MutationContext({"standings": [{"strategy_id": parent["id"]}, {"strategy_id": elite["id"]}]},
                           1, parent, [elite], 2, random.Random(0), 1, [])


def patch(*ops, **extra):
    return dict(rationale="针对饥饿死亡提高采集权重", operations=list(ops), **extra)


def test_order_and_metadata(ctx):
    original = deepcopy(ctx.parent)
    rule = dict(original["rules"][0], id="ambush")
    child = apply_patch(ctx, patch({"op": "add", "rule": rule}, {"op": "modify", "rule_id": "ambush", "priority": 50},
                                  {"op": "remove", "rule_id": original["rules"][0]["id"]},
                                  inspired_by=[ctx.elite_pool[0]["id"], original["id"], ctx.elite_pool[0]["id"]]))
    assert child["rules"][-1] == dict(rule, priority=50)
    assert child["parent_ids"] == [original["id"], ctx.elite_pool[0]["id"]]
    assert ctx.parent == original
    full = dict(child, id="bad", schema_version=False, generation=-1, name="", parent_ids=child["parent_ids"][::-1])
    assert assemble_full_candidate(ctx, full) == child
    assert child["name"] == original["name"] and child["id"] == "s1_g02" and child["generation"] == 2
    assert child["schema_version"] == "1.0.0" and child.get("tags") == original.get("tags")
    del full["parent_ids"]
    assert assemble_full_candidate(ctx, full)["parent_ids"] == [original["id"]]
    assert assemble_full_candidate(ctx, dict(full, parent_ids=["obsolete_primary"]))["parent_ids"] == [original["id"]]
    with pytest.raises(ValueError, match="allowed="):
        assemble_full_candidate(ctx, dict(full, parent_ids=["obsolete_primary", "not_elite"]))
    with pytest.raises(ValueError, match="surprise"):
        assemble_full_candidate(ctx, dict(full, surprise=True))


@pytest.mark.parametrize("case,fragment", [
    ("rules", "patch"), ("top", "allowed keys"), ("unknown", "expected op"), ("dup", "op=modify"),
    ("absent", "allowed="), ("empty", "1..8"), ("many", "1..8"), ("same", "unchanged"),
    ("reserved", "reserved"), ("elite", "allowed="), ("no_fields", "conditions"), ("bad_field", "priority"),
    ("duplicate_json", "duplicate"), ("fraction", "integer"), ("integral_float", "integer"), ("nan", "integer"), ("tags", "tags"),
])
def test_patch_rejections(ctx, case, fragment):
    rule = ctx.parent["rules"][0]
    mod = {"op": "modify", "rule_id": rule["id"], "weight": rule["weight"] % 100 + 1}
    values = {"rules": {"rules": []}, "top": patch(mod, schema_version="1.0.0"), "unknown": patch({"op": "reset"}),
              "dup": patch({"op": "add", "rule": rule}), "absent": patch(dict(mod,rule_id="missing")),
              "empty": patch(), "many": patch(*[mod]*9), "same": patch(dict(mod,weight=rule["weight"])),
              "reserved": patch({"op":"add", "rule":dict(rule,id="__newborn__")}), "elite": patch(mod,inspired_by=["x"]),
              "no_fields": patch({"op":"modify","rule_id":rule["id"]}), "bad_field": patch(dict(mod, typo=3)),
              "duplicate_json": '{"operations":[],"operations":[]}', "fraction": '{"operations":1.25}',
              "integral_float": '{"operations":1.0}', "nan": '{"operations":NaN}', "tags": patch(mod,tags=None)}
    with pytest.raises(ValueError) as exc:
        apply_patch(ctx, values[case])
    assert fragment in str(exc.value)
    if case == "absent":
        assert all(r["id"] in str(exc.value) for r in ctx.parent["rules"])
    if case == "elite":
        assert ctx.elite_pool[0]["id"] in str(exc.value)


@pytest.mark.parametrize("field,value,expect", [
    ("action", {"type":"WARP"}, ["IDLE","MOVE","ATTACK","REPRODUCE","BROADCAST","HARVEST","WARP"]),
    ("action", {"type":"ATTACK"}, ["required","attack_target","LOWEST_ENERGY_ENEMY"]),
    ("action", {"type":"MOVE","move_target":"RANDOM_WALK","signal_type":"HELP"}, ["signal_type","RANDOM_WALK","allowed"]),
    ("conditions", [{"metric":"WRONG","op":"EQ","value":1}], ["SELF_ENERGY","WRONG"]),
    ("priority", 999, ["[0, 100]","999"]),
])
def test_tactical_errors(ctx, field, value, expect):
    ctx.parent["rules"][0][field] = value
    errors = " ".join(StrategyGatekeeper().validate(ctx.parent).errors)
    assert all(term in errors for term in expect)


def test_breed_expected(ctx):
    class WrongGeneration:
        def propose(self, c):
            return Proposal(dict(c.parent,generation=17), "", {"origin":"llm"})
    rows = [dict(lineage_slot=i,strategy_id=p["id"]) for i,p in enumerate([ctx.parent,*ctx.elite_pool])]
    _, _, records = breed([ctx.parent,*ctx.elite_pool], {"standings":rows}, WrongGeneration(), 1, 2, 1, 0, StrategyGatekeeper())
    assert "expected 2, got 17" in records[1]["rejection_reasons"][0]


@pytest.mark.parametrize("outcome,origin,score,win,expected", [
    ("accepted","llm",30,0,"improved"), ("accepted","llm",0,-.05,"regressed"),
    ("accepted","llm",29,.049,"flat"), ("fallback_parent","fallback_parent",70,.3,"fallback"),
    ("elite_kept","elite",-50,-.1,"elite_kept")])
def test_verdict(outcome, origin, score, win, expected):
    assert verdict(outcome,origin,score,win) == expected


def test_protocols_cost_memory_and_retries(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", "")
    settings = tmp_path / "empty.env"
    settings.touch()
    usage = {}
    for protocol in ("patch", "full"):
        root = tmp_path / protocol
        def reply(payload, n):
            child = proposal(payload)
            if n == 1:
                if protocol == "patch":
                    child["operations"][0]["priority"] = 999
                else:
                    child["rules"][0]["priority"] = 999
            return 200, {}, completion(json.dumps(child, ensure_ascii=False))
        with endpoint(reply) as (url, requests):
            assert main(["--mutator","llm","--env-file",str(settings),"--llm-protocol",protocol,
                         "--llm-base-url",url,"--llm-model","mock","--generations","8","--seeds-per-gen","1",
                         "--bench-seeds","0","--rules-param","max_ticks=10","--llm-input-cost-per-1m","0.215",
                         "--llm-output-cost-per-1m","1.321","--out-dir",str(root)]) == 0
        u = usage[protocol] = read_json(root / "llm_usage.json")
        assert (u["validation_rejections"],u["retried_accepts"],u["first_try_accepts"],u["fallbacks"]) == (1,1,13,0)
        assert u["rejection_rate"] == round(1/15,4) and u["first_try_accept_rate"] == round(13/14,4)
        cost = (Decimal(".215")*u["prompt_tokens"] + Decimal("1.321")*u["completion_tokens"]) / 1_000_000
        assert Decimal(str(u["estimated_cost"])) == cost.quantize(Decimal(".000001"), rounding=ROUND_HALF_UP)
        assert sum(g["total_tokens"] for g in u["by_generation"]) == u["total_tokens"]
        assert "[0, 100]" in requests[1]["messages"][-1]["content"]
        prompt = requests[-1]["messages"][-1]["content"]
        window = prompt.split("跨代经验（最近5代）=")[1].split("实战规则")[0]
        assert "历史最佳" in window and "Gen 1 [" not in window and window.count("Gen ") == 5
        m = read_json(root / "lineage_memory.json")
        assert all(len(entries) == 7 for entries in m["slots"].values())
        assert m["best_snapshot"]["strategy_id"] == read_json(root/"generation_stats.json")["summary"]["best_overall"]["strategy_id"]
        assert not list(root.glob("tmp*"))
    ratio = usage["patch"]["avg_completion_tokens"] / usage["full"]["avg_completion_tokens"]
    print("MOCK completion_tokens patch={} full={} reduction={:.2%}".format(
        usage["patch"]["avg_completion_tokens"],usage["full"]["avg_completion_tokens"],1-ratio))
    assert ratio <= .6


def test_memory_atomic_checkpoint(tmp_path, monkeypatch):
    from evolver import common
    from evolver.memory import LineageMemory

    memory = LineageMemory(tmp_path)
    row = dict(strategy_id="initial", lineage_slot=0, avg_score=10, win_rate=1, total_kills=2, total_harvested=3)
    report = dict(standings=[row], mutations=[], run_id="test")
    memory.evaluate(0, report, None)
    original = memory.path.read_bytes()
    def interrupted(temp, destination):
        assert destination == memory.path and temp.parent == destination.parent
        assert read_json(temp)["run_id"] == "next"
        raise OSError("simulated filesystem interruption")
    monkeypatch.setattr(common.os, "replace", interrupted)
    with pytest.raises(OSError):
        memory.evaluate(0,dict(report,run_id="next"),None)
    assert memory.path.read_bytes() == original and list(tmp_path.iterdir()) == [memory.path]


def test_hybrid_filters_random_failure(tmp_path):
    class Client:
        config = load_config({}, {"LLM_BASE_URL":"http://localhost","LLM_MODEL":"mock"}, {})
    llm = LLMStrategist(Client(),tmp_path)
    hybrid = HybridStrategist(llm)
    hybrid.active = hybrid.assigned_slots([{"lineage_slot":0},{"lineage_slot":2},{"lineage_slot":1}])
    def record(slot, attempts, reasons, outcome):
        return dict(lineage_slot=slot, attempts=attempts, rejection_reasons=reasons, outcome=outcome)
    hybrid.on_generation_bred(1,[record(0,0,[],"elite_kept"),record(1,1,[],"accepted"),
                                 record(2,3,["bad"]*3,"fallback_parent")])
    hybrid.checkpoint()
    u = read_json(tmp_path / "llm_usage.json")
    assert u["proposals_total"] == u["first_try_accepts"] == 1
    assert u["rejection_rate"] == u["fallbacks"] == u["by_generation"][0]["rejections"] == 0


def test_hybrid_random_fallback_in_real_loop(tmp_path, monkeypatch):
    def fail_random(self, ctx):
        raise ValueError("random test fault")
    monkeypatch.setattr(RandomMutator, "propose", fail_random)
    monkeypatch.setenv("LLM_API_KEY", "")
    settings = tmp_path / "empty.env"
    settings.touch()
    root = tmp_path / "mixed"
    with endpoint() as (url, _):
        assert main(["--mutator","hybrid","--llm-model","mock","--llm-base-url",url,"--env-file",str(settings),
                     "--generations","3","--seeds-per-gen","1","--rules-param","max_ticks=10","--bench-seeds","0",
                     "--max-retries","1","--out-dir",str(root)]) == 0
    s = read_json(root / "generation_stats.json")["summary"]
    u = read_json(root / "llm_usage.json")
    assert (s["total_validation_rejections"], s["total_fallbacks"]) == (4,2)
    assert (u["proposals_total"],u["first_try_accepts"],u["validation_rejections"],u["fallbacks"]) == (2,2,0,0)


def test_live_replay_attribution_and_absent_slots(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_API_KEY","")
    settings = tmp_path / "settings.env"
    settings.touch()
    base = read_json(BASELINES[0])
    def rule(name, priority, **action):
        return dict(id=name,priority=priority,weight=1,conditions=[],action=action)
    hunter = [rule("hit",90,type="ATTACK",attack_target="LOWEST_ENERGY_ENEMY"),
              rule("listen",60,type="MOVE",move_target="TOWARD_ENEMY_SIGNAL"),
              rule("hunt",10,type="MOVE",move_target="TOWARD_NEAREST_ENEMY")]
    paths = []
    for i, rules in enumerate(([rule("call",10,type="BROADCAST",signal_type="HELP")], hunter,
                               [rule("wait",1,type="IDLE")], hunter)):
        path = tmp_path / f"input{i}.json"
        write_json(path,dict(base,id=f"team{i}",rules=rules))
        paths.append(str(path))
    root = tmp_path / "run"
    with endpoint() as (url, _):
        assert main(["--mutator","llm","--env-file",str(settings),"--llm-base-url",url,"--llm-model","mock",
                     "--out-dir",str(root),"--bench-seeds","0","--generations","1","--seeds-per-gen","2",
                     "--init-strategies",*paths,"--rules-param","max_ticks=90","--rules-param","map_width=16",
                     "--rules-param","map_height=16","--rules-param","vision_radius=20","--rules-param","signal_radius=30",
                     "--rules-param","attack_damage=100","--rules-param","stop_on_last_faction_standing=false"]) == 0
    report = read_json(root/"gen_000/report.json")
    samples = report["diagnostics"]
    assert all(len(row["sample"]["survival_curve"]) == 4 and len(row["head_to_head"]) == 3 for row in samples.values())
    assert list(root.rglob("*.jsonl")) == [root/"replays/gen_000.jsonl"]
    with (root/"replays/gen_000.jsonl").open(encoding="utf8") as fp:
        frames = list(map(json.loads,fp))
    header, summary = frames[0], frames[-1]
    ids = [f["strategy_id"] for f in header["factions"]]
    ticks = summary["total_ticks"]
    kinds = Counter(e["type"] for f in frames[1:-1] for e in f["events"])
    assert all(kinds[k] > 0 for k in ("STARVE","KILL","BROADCAST"))
    for i, sid in enumerate(ids):
        d = samples[sid]["sample"]
        events = [e for f in frames[1:-1] for e in f["events"]]
        assert d["starve_deaths"] == sum(e["type"] == "STARVE" and e["faction"] == i for e in events)
        killed = Counter(ids[e["killer_faction"]] for e in events if e["type"] == "KILL" and e["victim_faction"] == i)
        assert d["killed_by"] == killed and d["combat_deaths"] == sum(killed.values())
        assert d["kills_against"] == Counter(ids[e["victim_faction"]] for e in events if e["type"]=="KILL" and e["killer_faction"]==i)
        assert [p["tick"] for p in d["survival_curve"]] == [0,ticks//3,2*ticks//3,ticks-1]
        for p in d["survival_curve"]:
            own = [u for u in frames[p["tick"]+1]["units"] if u["faction"] == i]
            assert (p["alive_units"],p["total_energy"]) == (len(own),sum(u["energy"] for u in own))
        assert len(d["key_losses"]) <= 3
        for snap in d["key_losses"]:
            previous = frames[snap["tick"]].get("units", [])
            assert snap["matched_rule_id"] == next((u["matched_rule_id"] for u in previous if u["id"]==snap["unit_id"]),None)
    calling = samples["team0"]["sample"]
    assert calling["broadcasts"]["HELP"] == dict(count=kinds["BROADCAST"],energy=2*kinds["BROADCAST"])
    assert "team1" in calling["eavesdropping_risk"]


def test_memory_fallback_baseline_does_not_crash(tmp_path):
    from evolver.memory import LineageMemory
    mem = LineageMemory(tmp_path)
    diff = dict(added_rules=[], removed_rules=[], modified_rules=[], summary_text="无变化")
    def row(slot, sid, score, win, origin):
        return dict(lineage_slot=slot, strategy_id=sid, avg_score=score, win_rate=win,
                    total_kills=0, total_harvested=0, origin=origin, rationale="测试")
    mem.evaluate(0, dict(run_id="r", standings=[row(0, "s0_g00", 100.0, 0.5, "initial"),
                                                row(1, "s1_g00", 80.0, 0.2, "initial")], mutations=[]), None)
    mem.evaluate(1, dict(run_id="r", standings=[row(0, "s0_g00", 110.0, 0.6, "elite"),
                                                row(1, "s1_g01_fb", 90.0, 0.3, "fallback_baseline")],
                         mutations=[dict(lineage_slot=0, parent_ids=["s0_g00"], outcome="elite_kept", diff_summary=diff),
                                    dict(lineage_slot=1, parent_ids=["raider_aggro_v1"], outcome="fallback_baseline", diff_summary=diff)]), None)
    entry = mem.slots["1"][0]
    assert entry["parent_id"] == "raider_aggro_v1" and entry["verdict"] == "fallback" and entry["score_delta"] == 10.0


def test_system_prompt_contains_json_keyword_for_json_object_mode():
    from evolver.llm_strategist import system_prompt
    for protocol in ("patch", "full"):
        prompt = system_prompt(protocol=protocol)
        assert "json" in prompt.lower()
    assert "禁止嵌套 rule" in system_prompt(protocol="patch")
