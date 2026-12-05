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


def dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


def migration():
    original = json.loads(sample.read_bytes())
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        path = root / "match.json"
        for i, slot in enumerate(original["factions"]):
            target = root / f"v2_{i}.json"
            run("--migrate-v2", sample.parent / slot["strategy_path"], "--out", target)
            slot["strategy_path"] = target.name
        dump(path, original)
        expected_hashes = json.loads(Path(__file__).with_name("migration_hashes.json").read_bytes())
        for seed in range(10):
            artifacts = []
            for mode, cfg in [("v1", sample), ("v2", path)]:
                replay_file, summary_file = root / f"{mode}.jsonl", root / f"{mode}.json"
                run("--config", cfg, "--seed", seed, "--replay-out", replay_file, "--summary-out", summary_file)
                artifacts.append([hashlib.sha256(f.read_bytes()).hexdigest() for f in (replay_file, summary_file)])
            assert artifacts[0] == artifacts[1], (seed, artifacts)
            assert artifacts[0] == expected_hashes[seed], (seed, artifacts[0])
            print(f"seed={seed} replay={artifacts[0][0]} summary={artifacts[0][1]}")
        gene = json.loads((sample.parent / "miner_coop.json").read_bytes())
        condition = {"metric":"TICK", "op":"GTE", "value":0}
        gene["generation"] = 10**499 + 7
        for n in (7, 8):
            gene["rules"][0]["conditions"] = [condition] * n
            dump(root / "gene.json",gene)
            result = json.loads(run("--migrate-v2", root / "gene.json"))
            assert result["generation"] == gene["generation"]
            assert result["rules"][0]["condition_groups"] == [[condition] * n]
            dump(root / "v2.json", result)
            assert json.loads(run("--migrate-v2",root / "v2.json")) == result
        result["rules"][0]["condition_groups"][0].append(condition)
        dump(root / "v2.json", result)
        run("--migrate-v2",root / "v2.json",expected=3)
        for key, value in [("set_state",0), ("set_reg",0), ("condition_groups",[[condition]]),
                           ("action",{"type":"GUARD","guard_target":"CURRENT_CELL"}),
                           ("action",{"type":"FOLLOW","follow_target":"NEAREST_ALLY"}),
                           *(("conditions",[{**condition,"metric":m}]) for m in ("SELF_STATE","SELF_REG",
                             "NEAREST_ENEMY_DIR","NEAREST_ALLY_DIR","NEAREST_RESOURCE_DIR","NEAREST_SIGNAL_DIR"))]:
            invalid = json.loads(json.dumps(gene))
            invalid["rules"][0][key] = value
            dump(root/"invalid.json",invalid)
            run("--migrate-v2",root/"invalid.json",expected=3)


def batch():
    genes = [sample.parent / p for p in ("miner_coop.json","raider_aggro.json","nomad_scout.json","v2/sentinel_fsm.json")]
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        rows, summaries, replays = [], [], []
        defaults = {"max_ticks":20, "map_width":24}
        manifest = root / "manifest.json"
        cfg = root / "single.json"
        for i in range(20):
            slots = [{"strategy_path":str(genes[(i+j)%len(genes)])} for j in range(2+i%5)]
            slots[-1]["color_hint"] = "#abcdef"
            overrides = {"max_ticks":10+i}
            row = {"seed":i, "factions":slots, "rules_params":overrides}
            dump(cfg, {**row, "schema_version":"1.0.0", "rules_params":{**defaults,**overrides}})
            run("--config",cfg,"--replay-out",root/"single.jsonl","--summary-out",root/"single-summary.json")
            summaries.append((root/"single-summary.json").read_bytes())
            replays.append(hashlib.sha256((root/"single.jsonl").read_bytes()).digest())
            rows.append({**row,"replay_out":f"{i}.jsonl","summary_out":f"{i}.json"})
        dump(manifest,{"schema_version":"1.0.0","rules_params":defaults,"matches":rows})
        for workers in (1,4):
            output = run("--batch",manifest,"--jobs",workers)
            assert output == b"".join(summaries)
            for i in range(20):
                assert (root/f"{i}.json").read_bytes() == summaries[i]
                assert hashlib.sha256((root/f"{i}.jsonl").read_bytes()).digest() == replays[i]
            print(f"20 matches jobs={workers} summaries={hashlib.sha256(output).hexdigest()} "
                  f"first replay={replays[0].hex()} first summary={hashlib.sha256(summaries[0]).hexdigest()}")
        run("--batch",manifest,"--jobs",4,"--batch-out",root/"batch.jsonl")
        assert (root/"batch.jsonl").read_bytes() == b"".join(summaries)
        for extra in [("--jobs",0),("--jobs",-1),("--seed",1),("--config",sample),("--batch-out",manifest)]:
            run("--batch",manifest,*extra,expected=2)
        for collision in ("same.json", "SAME.JSON") if sys.platform == "win32" else ("same.json",):
            rows[0].update(replay_out="same.json",summary_out=collision)
            dump(manifest,{"schema_version":"1.0.0","matches":rows})
            run("--batch",manifest,expected=2)
            assert not (root/"same.json").exists()
        # Same 200 seeded short matches for both timings, including process startup and JSON I/O.
        row = {"factions":rows[0]["factions"],"rules_params":{"max_ticks":20}}
        dump(cfg,{**row,"schema_version":"1.0.0","seed":0})
        dump(manifest,{"schema_version":"1.0.0","matches":[{**row,"seed":i} for i in range(200)]})
        start = time.perf_counter()
        separate = b"".join(run("--config",cfg,"--seed",i,"--no-replay") for i in range(200))
        mid = time.perf_counter()
        combined = run("--batch",manifest,"--jobs",4)
        end = time.perf_counter()
        assert combined == separate
        speedup = (mid-start)/(end-mid)
        print(f"200 matches: single={mid-start:.4f}s batch={end-mid:.4f}s speedup={speedup:.2f}x "
              f"summaries={hashlib.sha256(combined).hexdigest()}")
        assert speedup >= 10


if __name__ == "__main__":
    mode, executable, config = sys.argv[1:]
    exe, sample = Path(executable).resolve(), Path(config).resolve()
    {"cli": cli, "replay": replay, "stress": stress, "batch": batch, "migration": migration}[mode]()
