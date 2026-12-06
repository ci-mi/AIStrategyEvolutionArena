"""Evaluate a generation, breed from its report, then publish the next checkpoint."""
import hashlib
import json
import random
import re
from copy import deepcopy
from pathlib import Path
from datetime import datetime, timezone

from .benchmark import Benchmark, DEFAULT_BENCHMARK_SEED
from .diagnostics import diagnose
from .ratings import Ratings
from .map_elites import MapElites
from .migrator import migrate_v1_to_v2
from .common import BASELINES, read_json, validator, write_json, write_text
from .reporter import build_report, markdown, rank_key, rule_diff
from .strategist import MutationContext, RandomMutator, available_id
from .tournament import evaluate, seeds_for
from .validator import StrategyGatekeeper


def require_valid(candidate, gate):
    result = gate.validate(candidate)
    if not result.valid:
        raise ValueError(" | ".join(result.errors))
    return result.strategy


def safe_fallback(gate, slot, generation, parent, used):
    result = gate.validate(parent)
    origin = "fallback_parent" if result.valid else "fallback_baseline"
    source = result.strategy if result.valid else require_valid(read_json(BASELINES[slot % len(BASELINES)]), gate)
    child = deepcopy(source)
    stem = f"s{slot}_g{generation:02d}_fb"
    sid = available_id(stem, used | {source["id"]})
    child.update(id=sid, generation=generation, parent_ids=[source["id"]],
                 rationale=f"候选未通过校验，沿用已校验策略 {source['id']} 的规则。")
    return require_valid(child, gate), source, origin


def breed(population, report, strategist, seed, next_gen, elite_count, retries, gate, archive_parents=()):
    elite_slots = [row["lineage_slot"] for row in report["standings"][:elite_count]]
    elites = [population[slot] for slot in elite_slots]
    used = {s["id"] for s in elites}
    elites = list({s["id"]: s for s in [*archive_parents, *elites]}.values())
    children, origins, records = [], [], []
    for slot, parent in enumerate(population):
        errors, previous = [], []
        attempts = 0
        primary = parent
        if slot in elite_slots:
            child, outcome, origin = deepcopy(parent), "elite_kept", "elite"
            parent_ids = [parent["id"]]
        else:
            for attempts in range(1, retries + 2):
                rng = random.Random(f"{seed}/{next_gen}/{slot}/{attempts}")
                ctx = MutationContext(deepcopy(report), slot, deepcopy(parent), deepcopy(elites),
                                      next_gen, rng, attempts, previous.copy(), frozenset(used))
                try:
                    proposal = strategist.propose(ctx)
                    origin = proposal.metadata.get("origin", "mutated")
                    if origin not in ("llm", "mutated", "crossover"):
                        raise ValueError(f"unknown proposal origin {origin!r}; allowed=['llm', 'mutated', 'crossover']")
                    candidate = require_valid(proposal.candidate, gate)
                    if candidate["generation"] != next_gen:
                        raise ValueError(f"incorrect child generation: expected {next_gen}, got {candidate['generation']!r}")
                    if candidate["id"] in used:
                        raise ValueError(f"duplicate strategy_id {candidate['id']!r}; unavailable={sorted(used)}")
                    sources = {s["id"]: s for s in (parent, *elites) if s}
                    if not candidate["parent_ids"] or any(sid not in sources for sid in candidate["parent_ids"]):
                        raise ValueError(f"parent_ids invalid: got {candidate['parent_ids']!r}; allowed={sorted(sources)}, first must be {parent['id']!r}")
                    if origin == "llm":
                        if candidate["parent_ids"][0] != parent["id"]:
                            raise ValueError(f"first parent_ids entry must be {parent['id']!r}, got {candidate['parent_ids'][0]!r}")
                        if candidate["id"] in {r["strategy_id"] for r in report["standings"]}:
                            raise ValueError(f"child ID collides with previous generation; unavailable={sorted(r['strategy_id'] for r in report['standings'])}")
                        diff = rule_diff(parent, candidate)
                        if not any(diff[k] for k in ("added_rules", "removed_rules", "modified_rules")):
                            raise ValueError(f"unchanged primary parent rules: expected add, remove or modify for {parent['id']!r}")
                    primary = sources[candidate["parent_ids"][0]]
                    if candidate["rules"] == primary["rules"]:
                        raise ValueError(f"unchanged primary parent rules: expected add, remove or modify for {primary['id']!r}")
                    candidate["rationale"] = proposal.rationale
                    child = require_valid(candidate, gate)
                except Exception as exc:
                    # The strategy plugin is an isolation boundary. Record one rejection per proposal.
                    message = f"{type(exc).__name__}: {exc}"
                    if hasattr(strategist, "safe_error"):
                        message = strategist.safe_error(message)
                    previous = message.split(" | ")
                    errors.append(f"attempt {attempts}: {message}"[:500])
                    continue
                outcome = "accepted" if attempts == 1 else "retried_accepted"
                break
            else:
                child, primary, origin = safe_fallback(gate, slot, next_gen, parent, used)
                outcome = origin
            used.add(child["id"])
            parent_ids = child["parent_ids"]
        records.append(dict(lineage_slot=slot, parent_ids=parent_ids, resulting_strategy_id=child["id"],
                            outcome=outcome, attempts=attempts, rejection_reasons=errors,
                            diff_summary=rule_diff(primary, child)))
        children.append(child)
        origins.append(origin)
    return children, origins, records


def champion(generation, row):
    keys = ("strategy_id", "strategy_name", "strategy_path", "lineage_slot", "avg_score", "win_rate")
    return {"generation": generation, **{key: row[key] for key in keys}}


def run(*, config, seed, run_id, root, initial_paths, engine, workers, save_replays=True,
        preflight=True, strategist=None, mutator_mode: str = "random", llm_model: str | None = None,
        created_at: str | None = None, bench_seeds: int = 0,
        bench_seed: int = DEFAULT_BENCHMARK_SEED, hall_size: int = 8,
        crossover_rate=0.0, map_elites=False, enable_ratings=False, strategy_version=None,
        screening_mode="single_stage", legacy_breeding=False):
    for name, value, maximum in (("bench_seeds", bench_seeds, 500), ("bench_seed", bench_seed, 2**64-1),
                                 ("hall_size", hall_size, 32)):
        if type(value) is not int or not 0 <= value <= maximum:
            raise ValueError(f"{name} 须为 0..{maximum} 的整数")
    if mutator_mode not in ("random", "llm", "hybrid"):
        raise ValueError("未知演化模式")
    config = dict(config)
    if mutator_mode != "random":
        if strategist is None or not isinstance(llm_model, str) or not llm_model.strip():
            raise ValueError("LLM 演化需要已配置的策略师与模型")
        config["llm_model"] = llm_model
    elif "llm_model" in config:
        config["llm_model"] = None
    if created_at is None:
        created_at = ("1970-01-01T00:00:00Z" if mutator_mode == "random" else
                      datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"))
    validator("generation_stats", "run_config").validate(config)
    p = config["population_size"]
    if strategy_version not in (None, "1.0.0", "2.0.0") or not 0 <= crossover_rate <= 1:
        raise ValueError("invalid strategy version or crossover rate")
    if (not 2 <= len(initial_paths) <= p or config["factions_per_match"] > p or config["elite_count"] > p
            or not 0 <= seed < 2**64 or workers < 1):
        raise ValueError("invalid population, factions, elites, workers or uint64 seed")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}", run_id):
        raise ValueError("invalid run_id")
    if not engine.is_file():
        raise ValueError(f"engine not found: {engine}")
    gate = StrategyGatekeeper()
    population = []
    for path in initial_paths:
        try:
            population.append(require_valid(path.read_bytes(), gate))
        except ValueError as exc:
            raise ValueError(f"{path}: {exc}") from exc
    if strategy_version == "2.0.0":
        population = [migrate_v1_to_v2(s) for s in population]
    elif strategy_version and any(s["schema_version"] != strategy_version for s in population):
        raise ValueError("2.0.0 策略无法降级为 1.0.0")
    if len({s["id"] for s in population}) != len(population):
        raise ValueError("duplicate strategy_id in initial population")
    initial = list(population)
    initial_ids = {s["id"] for s in population}
    for slot in range(len(initial), p):
        parent = initial[slot % len(initial)]
        ctx = MutationContext({"rules_params":config["rules_params"]},slot,parent,initial,0,
                              random.Random(f"{seed}/initial/{slot}"),1,[],frozenset(initial_ids))
        variant = require_valid(RandomMutator().propose(ctx).candidate, gate)
        population.append(variant)
        initial_ids.add(variant["id"])
    root = Path(root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    if any(root.iterdir()):
        raise ValueError(f"output directory must be empty: {root}")
    (root / "gen_000").mkdir()  # Exclusive claim, including when a second run races this one.
    origins, mutations = ["initial"] * p, []
    strategist = strategist or RandomMutator()
    summary = dict(completed_generations=0, total_matches=0, total_mutations_attempted=0,
                   total_validation_rejections=0, total_fallbacks=0)
    # Reproducible creation epoch. Operational wall-clock times do not enter the run.
    stats = dict(schema_version="1.0.0", run_id=run_id, created_at=created_at,
                 engine_version="sha256-" + hashlib.sha256(engine.read_bytes()).hexdigest()[:32],
                 mutator_mode=mutator_mode, evolution_seed=seed, config=config, generations=[], summary=summary)
    benchmark = None
    if bench_seeds:
        benchmark = Benchmark(engine, root, config, bench_seed, bench_seeds, hall_size, workers, preflight)
    ratings = Ratings(p) if enable_ratings or map_elites or p > 12 else None
    archive = MapElites(root) if map_elites else None
    best_key = None
    for gen in range(config["generations"]):
        dirname = f"gen_{gen:03d}"
        # Slot-based filenames also support valid IDs such as 'con' on Windows.
        paths = [f"{dirname}/strategies/slot_{s:02d}.json" for s in range(p)]
        for path, strategy in zip(paths, population):
            write_json(root / path, strategy)
        seeds = seeds_for(seed, gen, config["seeds_per_generation"])
        replay = f"replays/{dirname}.jsonl" if save_replays else None
        def diagnostic_slots(played):
            if mutator_mode == "llm":
                return range(p)
            rows = build_report(gen, population, paths, origins, played, mutations)["standings"]
            return strategist.assigned_slots(rows)

        matches = evaluate(engine, root, paths, [s["id"] for s in population], seeds,
                           config["factions_per_match"], config["rules_params"], workers,
                           root / replay if replay else None, preflight,
                           diagnostic_slots if mutator_mode != "random" else None, schedule_mode=config.get("schedule_mode"),
                           screening_mode=screening_mode, elite_count=config["elite_count"])
        if gen == 0 and replay:
            with (root / replay).open(encoding="utf-8") as fp:
                stats["engine_version"] = json.loads(fp.readline())["engine_version"]
        report = build_report(gen, population, paths, origins, matches, mutations)
        if ratings:
            ratings.annotate(matches, report["standings"])
        if archive:
            archive.update(stats, report["standings"], population, gen)
        if mutator_mode != "random":
            report["diagnostics"] = diagnose(matches, population, report["standings"])
        record = dict(generation=gen, seeds=seeds, matches_played=len(matches), representative_replay=replay,
                      standings=report["standings"], mutations=mutations)
        leader = record["standings"][0]
        key = rank_key(leader)
        summary["final_champion"] = champion(gen, leader)
        if best_key is None or key < best_key:
            best_key = key
            summary["best_overall"] = summary["final_champion"]
        summary["completed_generations"] += 1
        summary["total_matches"] += len(matches)
        summary["total_mutations_attempted"] += sum(m["attempts"] for m in mutations)
        summary["total_validation_rejections"] += sum(len(m["rejection_reasons"]) for m in mutations)
        summary["total_fallbacks"] += sum(m["outcome"].startswith("fallback_") for m in mutations)
        stats["generations"].append(record)
        # Earlier records are immutable. Validate changes before publishing each checkpoint.
        if gen in (0, config["generations"] - 1):
            validator("generation_stats").validate(stats)
        else:
            validator("generation_stats", "generation_record").validate(record)
            validator("generation_stats", "run_summary").validate(summary)
        write_json(root / dirname / "report.json", report)
        write_text(root / dirname / "report.md", markdown(report))
        write_json(root / "generation_stats.json", stats)
        benchmark_record = benchmark.checkpoint(stats, leader, population[leader["lineage_slot"]]) if benchmark else None
        if hasattr(strategist, "on_generation_evaluated"):
            strategist.on_generation_evaluated(gen, dict(report, run_id=run_id), benchmark_record)
        if gen + 1 < config["generations"]:
            report = dict(report, rules_params=config["rules_params"], crossover_rate=crossover_rate)
            if not legacy_breeding and (archive or crossover_rate):
                report["parent_hits"] = archive.hits.copy() if archive else {}
                report["parent_hits"].update({r["strategy_id"]: r["rule_hit_counts"] for r in report["standings"]})
                if archive:
                    report["niches"] = archive.niches()
            if mutator_mode != "random":
                report["population_rules"] = {s["id"]: s["rules"] for s in population}
            population, origins, mutations = breed(population, report, strategist, seed, gen + 1,
                                                   config["elite_count"], config["max_retries"], gate,
                                                   archive.parents() if archive else ())
            if hasattr(strategist, "on_generation_bred"):
                strategist.on_generation_bred(gen + 1, mutations)
        if hasattr(strategist, "checkpoint"):
            strategist.checkpoint()
    return stats
