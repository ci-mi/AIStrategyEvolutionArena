import argparse
import json
import os
import sys
from pathlib import Path

from jsonschema import ValidationError

from .common import BASELINES, ROOT, read_json
from .engine_loop import run
from .strategist import FaultInjectingStrategist, RandomMutator
from .tournament import DEFAULT_ENGINE


def main(argv=None):
    parser = argparse.ArgumentParser(description="AI 策略进化竞技场 · 离线演化")
    parser.add_argument("--generations", type=int, default=5)
    parser.add_argument("--seeds-per-gen", type=int, default=5)
    parser.add_argument("--evolution-seed", type=int, default=2026)
    parser.add_argument("--elite-count", type=int, default=1)
    parser.add_argument("--max-retries", type=int, default=3)
    parser.add_argument("--factions-per-match", type=int)
    parser.add_argument("--init-strategies", type=Path, nargs="+", default=BASELINES)
    parser.add_argument("--engine-bin", type=Path, default=DEFAULT_ENGINE)
    parser.add_argument("--out-dir", type=Path)
    parser.add_argument("--run-id")
    parser.add_argument("--workers", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--no-save-replays", action="store_true")
    parser.add_argument("--no-engine-validation", action="store_true")
    rules = parser.add_mutually_exclusive_group()
    rules.add_argument("--rules-param", action="append", default=[], metavar="KEY=JSON")
    rules.add_argument("--rules-json", type=Path)
    parser.add_argument("--inject-fault", default="none",
                        choices=("none", "retry_once", "always_invalid", *FaultInjectingStrategist.MODES))
    parser.add_argument("--fault-failures", type=int, help="每次繁殖先注入 N 次，再恢复正常")
    args = parser.parse_args(argv)
    pop = len(args.init_strategies)
    try:
        params = read_json(args.rules_json) if args.rules_json else {}
        for entry in args.rules_param:
            key, value = entry.split("=", 1)
            params[key] = json.loads(value)
        config = dict(generations=args.generations, population_size=pop,
                      factions_per_match=min(3, pop) if args.factions_per_match is None else args.factions_per_match,
                      seeds_per_generation=args.seeds_per_gen, elite_count=args.elite_count,
                      max_retries=args.max_retries, rules_params=params)
        run_id = args.run_id if args.run_id is not None else f"offline_{args.evolution_seed}"
        root = args.out_dir if args.out_dir else ROOT / "evolver/runs" / run_id
        strategist = RandomMutator()
        if args.inject_fault != "none":
            mode = {"retry_once": "priority", "always_invalid": "priority"}.get(args.inject_fault, args.inject_fault)
            n = 1 if args.inject_fault == "retry_once" and args.fault_failures is None else args.fault_failures
            strategist = FaultInjectingStrategist(strategist, mode, n)
        stats = run(config=config, seed=args.evolution_seed, run_id=run_id, root=root,
                    initial_paths=args.init_strategies, engine=args.engine_bin.resolve(), workers=args.workers,
                    save_replays=not args.no_save_replays, preflight=not args.no_engine_validation, strategist=strategist)
    except (ValueError, OSError, ValidationError) as exc:
        print(f"演化失败：{exc.message if isinstance(exc, ValidationError) else exc}", file=sys.stderr)
        return 2
    s = stats["summary"]
    print(f"完成 {s['completed_generations']} 代 / {s['total_matches']} 场；"
          f"拦截 {s['total_validation_rejections']} 次，回退 {s['total_fallbacks']} 次；"
          f"最终冠军 {s['final_champion']['strategy_id']}。\n{root.resolve() / 'generation_stats.json'}")
    return 0

