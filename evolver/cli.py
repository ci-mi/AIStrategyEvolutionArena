import argparse
import json
import os
import sys
from pathlib import Path

from jsonschema import ValidationError

from .benchmark import DEFAULT_BENCHMARK_SEED
from .common import BASELINES, ROOT, read_json, validator
from .presets import PRESETS, preset_rules
from .rules_defaults import validate_rules_semantics
from .engine_loop import run
from .llm_config import dotenv, load_config
from .llm_client import OpenAICompatClient, redact
from .llm_strategist import LLMStrategist, HybridStrategist
from .strategist import FaultInjectingStrategist, RandomMutator
from .tournament import DEFAULT_ENGINE


def shared_arguments(parser):
    parser.add_argument("--preset", choices=PRESETS, default="standard")
    parser.add_argument("--screening-mode", choices=("single_stage", "two_stage"), default="single_stage")
    parser.add_argument("--population-size", type=int)
    parser.add_argument("--schedule-mode", choices=("swiss","round_robin","sampled"))
    parser.add_argument("--crossover-rate", type=float)
    parser.add_argument("--map-elites", "--enable-qd", action="store_true")
    parser.add_argument("--enable-ratings", action="store_true")
    parser.add_argument("--strategy-version", choices=("1.0.0","2.0.0"))
    parser.add_argument("--generations", type=int, default=5)
    parser.add_argument("--seeds-per-gen", type=int, default=12)
    parser.add_argument("--bench-seeds", type=int, default=16, help="每组固定基准种子数，0 关闭（0..500）")
    parser.add_argument("--bench-seed", type=int, default=DEFAULT_BENCHMARK_SEED, help="固定基准种子（uint64）")
    parser.add_argument("--hall-size", type=int, default=8, help="历代冠军名人堂容量（0..32）")
    parser.add_argument("--evolution-seed", type=int, default=2026)
    parser.add_argument("--elite-count", type=int, default=1)
    parser.add_argument("--max-retries", type=int, default=3)
    parser.add_argument("--factions-per-match", type=int)
    parser.add_argument("--init-strategies", type=Path, nargs="+", default=BASELINES)
    parser.add_argument("--engine-bin", type=Path, default=DEFAULT_ENGINE)
    parser.add_argument("--workers", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--no-save-replays", action="store_true")
    parser.add_argument("--env-file", type=Path)
    rules = parser.add_mutually_exclusive_group()
    rules.add_argument("--rules-param", action="append", default=[], metavar="KEY=JSON")
    rules.add_argument("--rules-json", type=Path)


def main(argv=None):
    parser = argparse.ArgumentParser(description="AI 策略进化竞技场离线演化", allow_abbrev=False)
    shared_arguments(parser)
    parser.add_argument("--out-dir", type=Path)
    parser.add_argument("--run-id")
    parser.add_argument("--no-engine-validation", action="store_true")
    parser.add_argument("--inject-fault", default="none",
                        choices=("none", "retry_once", "always_invalid", *FaultInjectingStrategist.MODES))
    parser.add_argument("--fault-failures", type=int, help="每次繁殖先注入 N 次，再恢复正常")
    parser.add_argument("--mutator", choices=("random", "llm", "hybrid"), default="random")
    parser.add_argument("--llm-base-url")
    parser.add_argument("--llm-model")
    parser.add_argument("--llm-timeout", dest="llm_timeout_sec")
    parser.add_argument("--llm-max-tokens")
    parser.add_argument("--llm-temperature")
    parser.add_argument("--llm-max-total-tokens")
    parser.add_argument("--llm-json-mode", choices=("auto", "on", "off"))
    parser.add_argument("--llm-http-retries")
    parser.add_argument("--llm-protocol", choices=("patch", "full"))
    parser.add_argument("--llm-input-cost-per-1m")
    parser.add_argument("--llm-output-cost-per-1m")
    parser.add_argument("--llm-slots", type=int, nargs="+")
    argv = sys.argv[1:] if argv is None else argv
    if any(arg.split("=", 1)[0].replace("_", "-").lower() in ("--llm-api-key", "--api-key") for arg in argv):
        print("请通过环境变量或 .env 提供 LLM_API_KEY", file=sys.stderr)
        return 2
    return execute(parser.parse_args(argv))


def rules_for_options(args, preset):
    overrides = read_json(args.rules_json) if args.rules_json else {}
    for entry in args.rules_param:
        key, value = entry.split("=", 1)
        overrides[key] = json.loads(value)
    params = preset_rules(preset, overrides)
    error = next(validator("match_config", "rules_params_partial").iter_errors(params), None)
    if error:
        raise ValueError(f"rules_params {error.json_path}: {error.message}")
    errors = validate_rules_semantics(params)
    if errors:
        raise ValueError("，".join(errors))
    return params


def execute(args, credentials=None):
    pop = args.population_size if args.population_size is not None else len(args.init_strategies)
    llm = None
    try:
        if args.llm_slots and (args.mutator != "hybrid" or any(s < 0 or s >= pop for s in args.llm_slots)):
            raise ValueError("--llm-slots 仅适用于 hybrid，编号须在种群范围内")
        settings = dotenv(args.env_file) if args.env_file or args.mutator != "random" else {}
        if args.mutator != "random":
            options = {k.upper(): v for k, v in vars(args).items() if k.startswith("llm_")}
            llm = load_config(settings, {**options, **(credentials or {})})
        params = rules_for_options(args, args.preset)
        config = dict(generations=args.generations, population_size=pop,
                      factions_per_match=min(3, pop) if args.factions_per_match is None else args.factions_per_match,
                      seeds_per_generation=args.seeds_per_gen, elite_count=args.elite_count,
                      max_retries=args.max_retries, rules_params=params)
        if args.schedule_mode or pop > 12:
            config["schedule_mode"] = args.schedule_mode or "swiss"
        run_id = args.run_id if args.run_id is not None else f"offline_{args.evolution_seed}"
        root = args.out_dir if args.out_dir else ROOT / "evolver/runs" / run_id
        strategist = RandomMutator()
        if llm:
            strategist = LLMStrategist(OpenAICompatClient(llm), root)
            if args.mutator == "hybrid":
                strategist = HybridStrategist(strategist, args.llm_slots)
        if args.inject_fault != "none":
            if llm:
                raise ValueError("--inject-fault 仅适用于 random，LLM 故障由 Mock 服务模拟")
            mode = {"retry_once": "priority", "always_invalid": "priority"}.get(args.inject_fault, args.inject_fault)
            n = 1 if args.inject_fault == "retry_once" and args.fault_failures is None else args.fault_failures
            strategist = FaultInjectingStrategist(strategist, mode, n)
        stats = run(mutator_mode=args.mutator, llm_model=llm.model if llm else None, config=config, seed=args.evolution_seed, run_id=run_id, root=root,
                    initial_paths=args.init_strategies, engine=args.engine_bin.resolve(), workers=args.workers,
                    bench_seeds=args.bench_seeds, bench_seed=args.bench_seed, hall_size=args.hall_size,
                    screening_mode=args.screening_mode, legacy_breeding=getattr(args, "legacy_breeding", False),
                    map_elites=args.map_elites, enable_ratings=args.enable_ratings, strategy_version=args.strategy_version,
                    crossover_rate=args.crossover_rate if args.crossover_rate is not None else (0.35 if args.map_elites else 0),
                    save_replays=not args.no_save_replays, preflight=not args.no_engine_validation, strategist=strategist)
    except (ValueError, OSError, ValidationError) as exc:
        message = exc.message if isinstance(exc, ValidationError) else str(exc)
        print("演化失败：" + redact(message, llm.api_key if llm else ""), file=sys.stderr)
        return 2
    s = stats["summary"]
    print(f"完成 {s['completed_generations']} 代 / {s['total_matches']} 场；"
          f"拦截 {s['total_validation_rejections']} 次，回退 {s['total_fallbacks']} 次；"
          f"最终冠军 {s['final_champion']['strategy_id']}。\ngeneration_stats.json")
    if args.bench_seeds:
        best = read_json(root / "benchmark.json")["summary"]["best_by_benchmark"]
        print(f"基准最佳 {best['strategy_id']}（Gen {best['generation']}），主基准胜率 {best['win_rate']:.2%}，"
              f"95% CI [{best['win_rate_ci95_low']:.2%}, {best['win_rate_ci95_high']:.2%}]。\nbenchmark.json")
    if llm:
        usage = read_json(root / "llm_usage.json")
        print(f"拒绝率 {usage['rejection_rate']:.2%}，均次补全 {usage['avg_completion_tokens']:.2f} Token，"
              f"预计费用 USD {usage['estimated_cost']:.6f}。")
        print(f"请求 {usage['total_requests']} 次，累计 {usage['total_tokens']} Token。llm_usage.json")
    return 0
