"""Balanced cyclic scheduling, engine execution and summary validation."""
import json
import math
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

from .diagnostics import replay_diagnostics
from .common import PALETTE, ROOT, validator, write_json

DEFAULT_ENGINE = ROOT / "engine/build" / ("arena_sim.exe" if os.name == "nt" else "arena_sim")
MASK = 2**64 - 1


def groups(population, factions, round_index=0):
    if not 2 <= factions <= min(6, population) or population > 12:
        raise ValueError("expected 2 <= factions <= min(6, population), population <= 12")
    if population == factions:
        return [tuple(range(population))]
    # Anchor slot 0 and rotate the other slots once per seed.
    ring = [0] + [1 + (i + round_index) % (population - 1) for i in range(population - 1)]
    if factions == 2 and population % 2 == 0:
        return [(ring[i], ring[-1-i]) for i in range(population // 2)]
    return [tuple(ring[(start + offset) % population] for offset in range(factions))
            for start in range(0, math.lcm(population, factions), factions)]


def seeds_for(evolution_seed, generation, count):
    # SplitMix64's permutation maps distinct counters to distinct uint64 seeds.
    result = []
    for index in range(generation * count, (generation + 1) * count):
        z = (evolution_seed + (1 + index) * 0x9E3779B97F4A7C15) & MASK
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK
        result.append(z ^ (z >> 31))
    return result


@dataclass
class Match:
    slots: tuple
    summary: dict
    diagnostics: dict | None = None


def invoke(engine, config, *flags, timeout=120):
    try:
        result = subprocess.run([engine, "--config", config, *flags], capture_output=True,
                                encoding="utf-8", errors="replace", timeout=timeout)
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise ValueError(f"{config.name}: engine {exc}") from exc
    if result.returncode:
        raise ValueError(f"{config.name}: engine exit {result.returncode}: {result.stderr.strip()}")
    return result.stdout


def parse_summary(raw, seed, expected_ids):
    summary = json.loads(raw)
    error = next(validator("replay_frame", "summary_record").iter_errors(summary), None)
    if error:
        raise ValueError(f"summary @ {error.json_path}: {error.message}")
    rows = sorted(summary["rankings"], key=lambda row: row["faction_index"])
    winner = summary["winner_faction"]
    if (summary["seed"] != seed or [row["faction_index"] for row in rows] != list(range(len(expected_ids)))
            or [row["strategy_id"] for row in rows] != expected_ids
            or (winner is not None and (winner >= len(rows) or rows[winner]["rank"] != 1))):
        raise ValueError("summary seed, factions or winner differs from match config")
    return summary


def check_replay(path, summary, expected_ids):
    with path.open(encoding="utf-8") as fp:
        header = json.loads(fp.readline())
        error = next(validator("replay_frame", "header_record").iter_errors(header), None)
        if error:
            raise ValueError(f"replay header @ {error.json_path}: {error.message}")
        if (header["seed"] != summary["seed"]
                or [row["strategy_id"] for row in header["factions"]] != expected_ids):
            raise ValueError("replay header differs from match config")
        for tick in range(summary["total_ticks"]):
            frame = json.loads(fp.readline())
            if not isinstance(frame, dict) or frame.get("record_type") != "frame" or frame.get("tick") != tick:
                raise ValueError(f"replay frame {tick} missing or out of order")
        last = fp.readline()
        if not last or json.loads(last) != summary or fp.read().strip():
            raise ValueError("replay summary missing or differs from engine summary")


def evaluate(engine, root, paths, ids, seeds, factions, params, workers, replay, preflight=True, diagnostic_slots=None):
    schedule = [(seed, slots) for index, seed in enumerate(seeds)
                for slots in groups(len(paths), factions, index)]
    with TemporaryDirectory(prefix=".matches-", dir=root) as work:
        scratch = Path(work)

        def match_config(index, seed, slots):
            config = scratch / f"match_{index}_seed_{seed}.json"
            write_json(config, {"schema_version": "1.0.0", "seed": seed, "rules_params": params,
                                "factions": [{"strategy_path": str((root / paths[s]).resolve()),
                                              "color_hint": PALETTE[s % len(PALETTE)]} for s in slots]})
            return config

        if preflight:
            validated = set()
            for index, (seed, slots) in enumerate(schedule):
                if slots not in validated:
                    config = match_config(index, seed, slots)
                    try:
                        invoke(engine, config, "--validate-only")
                    except ValueError as exc:
                        raise ValueError(f"preflight match {index}, seed {seed}, slots {slots}: {exc}") from exc
                    validated.add(slots)

        def play(index_job):
            index, (seed, slots) = index_job
            config = match_config(index, seed, slots)
            try:
                if replay is not None and index == 0:
                    recording, summary_file = scratch / "match.jsonl", scratch / "summary.json"
                    invoke(engine, config, "--replay-out", recording, "--summary-out", summary_file)
                    raw = summary_file.read_text(encoding="utf-8")
                else:
                    raw = invoke(engine, config, "--no-replay")
                expected_ids = [ids[s] for s in slots]
                summary = parse_summary(raw, seed, expected_ids)
                if replay is not None and index == 0:
                    check_replay(recording, summary, expected_ids)
                    replay.parent.mkdir(exist_ok=True)
                    recording.replace(replay)
                return Match(slots, summary)
            except (ValueError, OSError) as exc:
                raise ValueError(f"match {index}, seed {seed}, slots {slots}: {exc}") from exc

        with ThreadPoolExecutor(max_workers=workers) as pool:
            matches = list(pool.map(play, enumerate(schedule)))
        if replay is not None and diagnostic_slots is not None:
            first = matches[0]
            first.diagnostics = replay_diagnostics(replay, first.summary["total_ticks"])
            missing = set(diagnostic_slots(matches)) - set(first.slots) if len(first.slots) < len(paths) else set()
            for index, match in enumerate(matches):
                if missing.intersection(match.slots):
                    sample = scratch / "sample.jsonl"
                    config = match_config(index, schedule[index][0], match.slots)
                    invoke(engine, config, "--replay-out", sample, "--summary-out", scratch / "sample-summary.json")
                    match.diagnostics = replay_diagnostics(sample, match.summary["total_ticks"])
                    missing.difference_update(match.slots)
                    sample.unlink()
                if not missing:
                    break
        return matches

