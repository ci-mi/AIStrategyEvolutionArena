"""Run the real CLI, validate each replay record, and measure independent seeded matches."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from jsonschema import Draft202012Validator


def run(*args, expected=0):
    proc = subprocess.run([str(exe), *map(str, args)], capture_output=True)
    if proc.returncode != expected:
        raise AssertionError((args, expected, proc.returncode, proc.stderr))
    if expected and not proc.stderr.strip():
        raise AssertionError(f"missing diagnostic for {args}")
    return proc.stdout


def cli():
    for args in [(), ("--config",), ("--unknown",), ("--config", sample, "--no-replay", "--replay-out", "x"),
                 ("--config", sample, "--seed", "-1"), ("--config", sample, "--seed", str(2**64)),
                 ("--config", sample, "--seed", "1x"), ("--config", sample, "--config", sample)]:
        run(*args, expected=2)
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as tmp:
        path = Path(tmp) / "unused.json"
        run("--config", sample, "--validate-only", "--summary-out", path)
        assert not path.exists()
        run("--config", path, expected=2)
        config = json.loads(sample.read_bytes())
        # Exercise alias protection with disposable copies of all inputs.
        scratch_strategy = Path(tmp) / "strategy.json"
        original = (sample.parent/config["factions"][0]["strategy_path"]).read_bytes()
        scratch_strategy.write_bytes(original)
        for faction in config["factions"]:
            faction["strategy_path"] = scratch_strategy.name
        scratch_config = Path(tmp) / "config.json"
        scratch_config.write_text(json.dumps(config), encoding="utf-8")
        run("--config", scratch_config, "--replay-out", scratch_strategy, expected=2)
        assert scratch_strategy.read_bytes() == original
        run("--config", scratch_config, "--replay-out", path, "--summary-out", path, expected=2)
        run("--config", sample, "--no-replay", "--summary-out", path / "invalid", expected=2)
        result = json.loads(run("--config", sample, "--no-replay", "--seed", 2**64-1))
        assert result["seed"] == 2**64-1


def audit(frames, header, summary):
    p = header["rules_params"]
    assert len(frames) == summary["total_ticks"]
    n = len(header["factions"])
    initial = p["initial_units_per_faction"]
    alive = {i+1: (i // initial, 0) for i in range(initial*n)}
    lifespan = [0]*n
    deaths = [[0]*16 for _ in range(n)]
    for tick, frame in enumerate(frames):
        assert frame["tick"] == tick and frame["record_type"] == "frame"
        for event in frame["events"]:
            kind = event["type"]
            if kind == "REPRODUCE":
                alive[event["child_id"]] = event["faction"], tick
            elif kind in ("STARVE", "KILL"):
                f, born = alive.pop(event["unit_id"] if kind == "STARVE" else event["victim_id"])
                lifespan[f] += tick-born
                deaths[f][(event["y"]*4//p["map_height"])*4+event["x"]*4//p["map_width"]] += 1
        units = frame["units"]
        assert [u["id"] for u in units] == sorted(alive)
        assert len({(u["x"], u["y"]) for u in units}) == len(units)
        for u in units:
            assert 0 <= u["x"] < p["map_width"] and 0 <= u["y"] < p["map_height"]
            assert 0 < u["energy"] <= p["max_energy"]
        cells = [(y,x) for x,y,amount in frame["resources"]]
        assert cells == sorted(set(cells))
        assert all(0 < a <= p["max_cell_resource"] for _,_,a in frame["resources"])
        assert all(s["tick_emitted"] <= tick < s["expires_at_tick"] for s in frame["signals"])
    for f, born in alive.values():
        lifespan[f] += len(frames)-born
    for ranking in summary["rankings"]:
        f = ranking["faction_index"]
        energy = sum(u["energy"] for u in frames[-1]["units"] if u["faction"] == f)
        count = sum(faction == f for faction, _ in alive.values())
        assert count == ranking["alive_units"] and energy == ranking["total_alive_energy"]
        assert ranking["death_heatmap_buckets"] == deaths[f] and ranking["deaths"] == sum(deaths[f])
        assert ranking["avg_lifespan_ticks_x100"] == lifespan[f]*100//(initial+ranking["births"])
        score = count*100 + energy + ranking["kills"]*30 + ranking["total_harvested"]//10
        if count and summary["termination_reason"] == "ELIMINATION":
            score += 500
        assert ranking["score"] == score
        assert list(ranking["rule_hit_counts"]) == sorted(ranking["rule_hit_counts"])


def replay():
    # Preserve the two executions under the build tree for the architect's inspection.
    evidence = Path.cwd() / "reproducibility"
    evidence.mkdir(exist_ok=True)
    validator = Draft202012Validator(json.loads((sample.parents[1]/"replay_frame.schema.json").read_bytes()))
    digests = []
    for repeat in (1, 2):
        recording = evidence/f"replay-{repeat}.jsonl"
        report = evidence/f"summary-{repeat}.json"
        run("--config", sample, "--replay-out", recording, "--summary-out", report)
        raw, standalone = recording.read_bytes(), report.read_bytes()
        assert raw.endswith(b"\n") and b"\r" not in raw
        lines = raw.splitlines()
        assert lines[-1]+b"\n" == standalone
        if repeat == 1:
            records = [json.loads(line) for line in lines]
            for record in records:
                validator.validate(record)
            print(f"Draft 2020-12 validated {len(lines)} records")
            audit(records[1:-1], records[0], records[-1])
            assert json.loads(run("--config", sample, "--no-replay")) == records[-1]
        digests.append((hashlib.sha256(raw).hexdigest(), hashlib.sha256(standalone).hexdigest()))
        print(f"run {repeat}: replay={digests[-1][0]} summary={digests[-1][1]}")
    assert digests[0] == digests[1]
    assert (evidence/"replay-1.jsonl").read_bytes() == (evidence/"replay-2.jsonl").read_bytes()
    assert (evidence/"summary-1.json").read_bytes() == (evidence/"summary-2.json").read_bytes()


def stress():
    totals = {}
    draws = ticks = 0
    start = time.perf_counter()
    for seed in range(1, 101):
        result = json.loads(run("--config", sample, "--seed", seed, "--no-replay"))
        assert result["seed"] == seed
        ticks += result["total_ticks"]
        draws += result["winner_faction"] is None
        for r in result["rankings"]:
            row = totals.setdefault(r["strategy_id"], dict(wins=0, harvested=0, attacks=0, broadcasts=0))
            row["wins"] += result["winner_faction"] == r["faction_index"]
            for stat, field in [("harvested","total_harvested"), ("attacks","attacks_made"),
                                ("broadcasts","broadcasts_sent")]:
                row[stat] += r[field]
            assert sum(r["rule_hit_counts"].values()) >= 1
            assert any(count for rule,count in r["rule_hit_counts"].items() if rule != "__fallback_idle__")
    elapsed = time.perf_counter()-start
    assert sum(row["wins"] for row in totals.values()) + draws == 100
    assert len({(r["harvested"],r["attacks"],r["broadcasts"]) for r in totals.values()}) == 3
    print(json.dumps(totals, sort_keys=True))
    print(f"100 seeds, {ticks} ticks, {draws} ties, {elapsed:.3f} s, {elapsed*10:.2f} ms/match (CLI wall time)")


if __name__ == "__main__":
    mode, executable, config = sys.argv[1:]
    exe, sample = Path(executable).resolve(), Path(config).resolve()
    {"cli": cli, "replay": replay, "stress": stress}[mode]()
