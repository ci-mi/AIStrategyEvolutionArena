"""Balanced cyclic scheduling, engine execution and summary validation."""
import json
import math
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

from .reporter import build_report
from .diagnostics import replay_diagnostics
from .common import PALETTE, ROOT, validator, write_json

DEFAULT_ENGINE = ROOT / "engine/build" / ("arena_sim.exe" if os.name == "nt" else "arena_sim")
MASK = 2**64 - 1


def groups(population, factions, round_index=0):
    if not 2 <= factions <= min(6, population) or population > 64:
        raise ValueError("expected 2 <= factions <= min(6, population), population <= 64")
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
    counted: frozenset | None = None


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


def shuffled(items, seed):
    """Fisher-Yates with the engine's SplitMix64 sequence and unbiased bounds."""
    items = list(items)
    state = seed
    for i in range(len(items)-1, 0, -1):
        bound = i + 1
        while True:
            z = state = (state + 0x9E3779B97F4A7C15) & MASK
            z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK
            z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK
            value = z ^ (z >> 31)
            if value >= (1 << 64) % bound:
                break
        j = value % bound
        items[i], items[j] = items[j], items[i]
    return items


def sampled_rounds(size, factions, seeds):
    ring = shuffled(range(size), seeds[0])
    tables = (size + factions - 1) // factions
    common = math.gcd(size, factions)
    period = math.lcm(size, factions)
    epoch = -1
    # A continuous ring balances appearances, including remainder tables.
    # At each return to the same starting offset, rotate the seat assignment.
    for r, seed in enumerate(seeds):
        for table in range(tables):
            start = (r*tables + table)*factions
            if start // period != epoch:
                epoch = start // period
                # Shuffle within residue classes so partnerships change while
                # each player still visits every seat once per full cycle.
                for column in range(common):
                    ring[column::common] = shuffled(ring[column::common], seed ^ (epoch << 8) ^ column)
            slots = [ring[(start+j) % size] for j in range(factions)]
            shift = epoch % factions
            yield seed, tuple(slots[shift:] + slots[:shift]), None


def swiss_round(size, factions, points, scores, plays, seed, r):
    ordered = sorted(range(size), key=lambda s: (-points[s], -scores[s], s))
    for start in range(0, size, factions):
        active = ordered[start:start+factions]
        slots = list(active)
        if len(slots) < factions:
            neighbours = sorted(reversed(ordered[:start]), key=lambda s: plays[s])
            slots.extend(neighbours[:factions-len(slots)])
        yield seed, tuple(shuffled(slots, seed ^ r ^ start)), frozenset(active)


def run_batch(engine, manifest, workers, count):
    try:
        proc = subprocess.run([engine, "--batch", manifest, "--jobs", str(workers)], capture_output=True,
                              encoding="utf-8", errors="replace", timeout=max(120, 2*count))
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise ValueError(f"batch engine: {exc}") from exc
    if proc.returncode:
        raise ValueError(f"batch engine exit {proc.returncode}: {proc.stderr.strip()}")
    lines = proc.stdout.splitlines()
    if len(lines) != count:
        raise ValueError(f"batch returned {len(lines)} summaries for {count} matches")
    return lines


def evaluate(engine, root, paths, ids, seeds, factions, params, workers, replay, preflight=True,
             diagnostic_slots=None, schedule_mode=None, screening_mode="single_stage", elite_count=1):
    size = len(paths)
    mode = schedule_mode or ("swiss" if size > 12 else "round_robin")
    if mode not in {"swiss","round_robin","sampled"} or not 2 <= factions <= min(6,size) or size > 64:
        raise ValueError("invalid schedule mode, factions or population")
    if screening_mode not in ("single_stage", "two_stage") or not seeds:
        raise ValueError("invalid screening mode or empty seed panel")
    split = max(1, len(seeds) // 2) if screening_mode == "two_stage" else len(seeds)
    opening = seeds[:split]
    with TemporaryDirectory(prefix=".matches-", dir=root) as work:
        scratch = Path(work)
        entries = [{"strategy_path": str((root / path).resolve()), "color_hint": PALETTE[s % len(PALETTE)]}
                   for s, path in enumerate(paths)]
        matches, schedule, validated = [], [], set()
        recording = scratch / "match.jsonl"
        sampled_slots = set()
        diagnostic_replays = {}

        def match_config(index, seed, slots):
            config = scratch / f"match_{index}_seed_{seed}.json"
            write_json(config, dict(schema_version="1.0.0", seed=seed, rules_params=params,
                                    factions=[entries[s] for s in slots]))
            return config

        def play_round(jobs):
            jobs = list(jobs)
            for offset in range(0,len(jobs),10000):
                part = jobs[offset:offset+10000]
                rows = []
                for seed, slots, _ in part:
                    index = len(schedule)
                    schedule.append((seed,slots))
                    # Preserve the explicit small-population preflight diagnostic.
                    # At scale the batch CLI validates the whole manifest before any worker starts.
                    if preflight and size <= 12 and slots not in validated:
                        try:
                            invoke(engine, match_config(index,seed,slots), "--validate-only")
                        except ValueError as exc:
                            raise ValueError(f"preflight match {index}, seed {seed}, slots {slots}: {exc}") from exc
                        validated.add(slots)
                    row = dict(seed=seed,factions=[entries[s] for s in slots])
                    if replay is not None and index == 0:
                        row["replay_out"] = str(recording)
                        sampled_slots.update(slots)
                    elif replay is not None and diagnostic_slots is not None and not sampled_slots.issuperset(slots):
                        sample = scratch / f"sample_{index}.jsonl"
                        row["replay_out"] = str(sample)
                        diagnostic_replays[index] = sample
                        sampled_slots.update(slots)
                    rows.append(row)
                manifest = scratch / "batch.json"
                write_json(manifest,dict(schema_version="1.0.0",rules_params=params,matches=rows))
                raw = run_batch(engine,manifest,workers,len(part))
                def parse(item):
                    line, (seed, slots, counted) = item
                    return Match(slots, parse_summary(line,seed,[ids[s] for s in slots]), counted=counted)
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    matches.extend(pool.map(parse,zip(raw,part)))

        if mode == "swiss":
            points, scores, plays = [0]*size, [0]*size, [0]*size
            for r, seed in enumerate(opening):
                start = len(matches)
                play_round(swiss_round(size,factions,points,scores,plays,seed,r))
                for game in matches[start:]:
                    for row in game.summary["rankings"]:
                        slot = game.slots[row["faction_index"]]
                        plays[slot] += 1
                        if slot in game.counted:
                            points[slot] += factions - row["rank"]
                            scores[slot] += row["score"]
        elif mode == "sampled":
            play_round(sampled_rounds(size,factions,opening))
        else:
            play_round((seed,slots,None) for r,seed in enumerate(opening) for slots in groups(size,factions,r))
        if split < len(seeds):
            # Rank using the same counted appearances and tie breaks as the final report.
            genes = [json.loads((root / path).read_text(encoding="utf-8")) for path in paths]
            standings = build_report(0, genes, paths, ["initial"] * size, matches, [])["standings"]
            top_k = min(size, max(elite_count + 2, 6, size // 4))
            finalists = [row["lineage_slot"] for row in standings[:top_k]]
            tables = len(matches) // split
            def retests():
                for seed in seeds[split:]:
                    ring = shuffled(finalists, seed)
                    for table in range(tables):
                        start = table * factions
                        seats = [ring[(start + j) % top_k] for j in range(factions)]
                        yield seed, tuple(shuffled(seats, seed ^ table)), None
            play_round(retests())
        if replay is not None:
            check_replay(recording,matches[0].summary,[ids[s] for s in matches[0].slots])
            replay.parent.mkdir(exist_ok=True)
            recording.replace(replay)
        if replay is not None and diagnostic_slots is not None:
            first = matches[0]
            first.diagnostics = replay_diagnostics(replay, first.summary["total_ticks"])
            missing = set(diagnostic_slots(matches)) - set(first.slots) if len(first.slots) < len(paths) else set()
            for index, sample in diagnostic_replays.items():
                match = matches[index]
                if missing.intersection(match.slots):
                    match.diagnostics = replay_diagnostics(sample, match.summary["total_ticks"])
                    missing.difference_update(match.slots)
                if not missing:
                    break
        return matches
