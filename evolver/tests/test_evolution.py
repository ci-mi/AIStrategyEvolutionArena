import json
import os
import random
import subprocess
import sys
from collections import Counter
from copy import deepcopy
from pathlib import Path

import pytest

from evolver.reporter import rule_diff
from evolver.strategist import MutationContext, RandomMutator
from evolver.tournament import groups, seeds_for
from evolver.validator import StrategyGatekeeper

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / "contracts/examples/miner_coop.json"


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


@pytest.mark.parametrize(("case", "fragment"), [
    ("missing", "name"), ("extra", "surprise"), ("priority", "priority"),
    ("action", "WARP"), ("move", "signal_type"), ("duplicate", "duplicate"),
    ("__newborn__", "reserved"), ("__fallback_idle__", "reserved"),
    ("broken", "JSON"), ("bytes", "utf-8"), ("array", "object"), ("empty", "rules")
])
def test_gate(case, fragment):
    gate = StrategyGatekeeper()
    s = read(BASE)
    assert gate.validate(s).valid and gate.validate(json.dumps(s)).valid
    r = s["rules"][0]
    if case == "missing":
        del s["name"]
    elif case == "extra":
        s["surprise"] = True
    elif case == "priority":
        r["priority"] = 999
    elif case == "action":
        r["action"] = {"type": "WARP"}
    elif case == "move":
        r["action"] = {"type": "MOVE", "move_target": "RANDOM_WALK", "signal_type": "HELP"}
    elif case == "duplicate":
        s["rules"].append(deepcopy(r))
    elif case.startswith("__"):
        r["id"] = case
    elif case == "empty":
        s["rules"] = []
    else:
        s = {"array": "[]", "broken": "{", "bytes": b"\xff"}[case]
    result = gate.validate(s)
    assert not result.valid and result.strategy is None
    assert fragment in " ".join(result.errors)


def test_mutation_chain():
    parent = read(BASE)
    elite = read(ROOT / "contracts/examples/raider_aggro.json")
    gate, mutator, rng = StrategyGatekeeper(), RandomMutator(), random.Random(337)
    for gen in range(1, 251):
        before = deepcopy(parent)
        context = MutationContext({}, 2, parent, [elite], gen, rng, 1, [])
        child = mutator.propose(context).candidate
        assert parent == before
        assert gate.validate(child).valid and child["rules"] != parent["rules"]
        assert child["parent_ids"][0] == parent["id"] and child["generation"] == gen
        old, new = ({r["id"]: r for r in s["rules"]} for s in (parent, child))
        diff = rule_diff(parent, child)
        assert diff["added_rules"] == sorted(new.keys() - old.keys())
        assert diff["removed_rules"] == sorted(old.keys() - new.keys())
        assert diff["modified_rules"] == sorted(k for k in new.keys() & old.keys() if new[k] != old[k])
        assert 1 <= sum(len(diff[k]) for k in ("added_rules", "removed_rules", "modified_rules")) <= 2
        parent = child


def test_balanced_schedule_and_unsigned_seeds():
    for p in range(2, 13):
        for m in range(2, min(p, 6) + 1):
            rounds = groups(p, m)
            assert all(len(set(group)) == m for group in rounds)
            appearances = Counter(slot for group in rounds for slot in group)
            assert len(appearances) == p and len(set(appearances.values())) == 1
            if p == m:
                assert len(rounds) == 1
    seeds = [s for g in range(20) for s in seeds_for(2**64 - 1, g, 5)]
    assert len(set(seeds)) == 100 and min(seeds) >= 0 and max(seeds) < 2**64


def cli(out, *args):
    result = subprocess.run([sys.executable, "-B", "-m", "evolver", "--out-dir", str(out),
                             "--run-id", "test", "--bench-seeds", "0", "--rules-param", "max_ticks=10", *args],
                            capture_output=True, cwd=ROOT, encoding="utf-8",
                            env=dict(os.environ, PYTHONIOENCODING="utf-8"))
    assert result.returncode == 0, result.stderr
    return read(out / "generation_stats.json")


@pytest.mark.parametrize(("mode", "outcome", "count", "fragment"), [
    ("retry_once", "retried_accepted", 1, "priority"),
    ("broken_json", "fallback_parent", 2, "JSON"),
    ("always_invalid", "fallback_parent", 2, "priority"),
    ("duplicate_id", "fallback_parent", 2, "duplicate"),
    ("exception", "fallback_parent", 2, "RuntimeError"),
])
def test_fault_run(tmp_path, mode, outcome, count, fragment):
    stats = cli(tmp_path, "--generations", "3", "--seeds-per-gen", "1", "--max-retries", "1",
                "--inject-fault", mode, "--no-save-replays")
    assert stats["summary"]["total_validation_rejections"] == 4 * count
    assert stats["summary"]["total_fallbacks"] == (4 if outcome == "fallback_parent" else 0)
    for gen in stats["generations"][1:]:
        for mutation in gen["mutations"]:
            if mutation["outcome"] != "elite_kept":
                assert mutation["outcome"] == outcome and mutation["attempts"] == 2
                assert all(fragment in reason for reason in mutation["rejection_reasons"])
                if outcome == "fallback_parent":
                    assert all(not mutation["diff_summary"][k] for k in ("added_rules", "modified_rules", "removed_rules"))


def test_four_lineages_rotate_opponents(tmp_path):
    paths = [ROOT / "contracts/examples" / name
             for name in ("miner_coop.json", "raider_aggro.json", "nomad_scout.json")]
    extra = read(paths[0])
    extra["id"] = "fourth"
    custom = tmp_path / "fourth.json"
    custom.write_text(json.dumps(extra), encoding="utf-8")
    paths.append(custom)
    common = ["--generations", "2", "--seeds-per-gen", "3", "--factions-per-match", "2",
              "--init-strategies", *map(str, paths)]
    a = cli(tmp_path / "serial", *common, "--workers", "1")
    b = cli(tmp_path / "parallel", *common, "--workers", "4")
    assert a == b and a["summary"]["total_matches"] == 12
    assert all(r["matches"] == 3 for g in a["generations"] for r in g["standings"])
    pairings = {tuple(sorted(group)) for i in range(3) for group in groups(4, 2, i)}
    assert len(pairings) == 6


def test_real_twenty_generations(tmp_path):
    a, b = tmp_path / "one", tmp_path / "four"
    runs = [cli(path, "--workers", str(workers), "--generations", "20", "--seeds-per-gen", "3")
            for path, workers in ((a, 1), (b, 4))]
    stats = runs[0]
    assert stats == runs[1] and stats["summary"]["completed_generations"] == 20
    assert stats["summary"]["total_matches"] == 60 and stats["summary"]["total_fallbacks"] == 0
    files = lambda path: {f.relative_to(path) for f in path.rglob("*") if f.is_file()}
    assert not (a / "benchmark.json").exists()
    assert files(a) == files(b)
    for f in files(a):
        assert (a / f).read_bytes() == (b / f).read_bytes(), f
    gate = StrategyGatekeeper()
    for gen in stats["generations"]:
        assert (a / gen["representative_replay"]).is_file()
        for row in gen["standings"]:
            assert gate.validate(read(a / row["strategy_path"])).valid
    subprocess.run([sys.executable, "-B", "tools/validate_contracts.py", "--generation-stats",
                    a / "generation_stats.json", "--replay", a / stats["generations"][-1]["representative_replay"]],
                   cwd=ROOT, check=True)

