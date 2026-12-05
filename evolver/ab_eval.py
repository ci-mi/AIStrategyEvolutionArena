"""Compare independently evolved strategies against the same frozen benchmark."""
import argparse
import json
import os
import re
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath

from .benchmark import Benchmark, Entrant
from .cli import execute, shared_arguments
from .common import read_json, write_json, write_text
from .llm_config import dotenv, load_config
from .tournament import seeds_for
from .validator import _keys

ARM_FIELDS = {"id", "label", "mutator", "llm_protocol", "llm_model", "llm_base_url", "api_key_env",
              "llm_temperature", "llm_slots", "input_cost_per_1m", "output_cost_per_1m"}


class ArmError(ValueError):
    """Static public diagnostics; never include raw values from the configuration."""


@contextmanager
def claim_output(root):
    root.mkdir(parents=True, exist_ok=True)
    lock = root / ".ab-running"
    with lock.open("x"):
        pass
    try:
        if any(path != lock for path in root.iterdir()):
            raise ArmError("输出目录须为空或不存在")
        yield
    finally:
        lock.unlink()


def secure_object(pairs):
    if any(k.lower() in ("api_key", "llm_api_key") for k, _ in pairs):
        raise ArmError("禁止明文密钥，请使用 api_key_env")
    return _keys(pairs)


def arms_for(args):
    if args.arms_json:
        if args.models or args.protocols:
            raise ArmError("arms-json 与 models/protocols 不能组合")
        arms = json.loads(args.arms_json.read_text(encoding="utf-8-sig"), object_pairs_hook=secure_object)
        if not isinstance(arms, list) or not arms:
            raise ArmError("arms-json 需要非空臂数组")
    else:
        arms = []
        for i, model in enumerate(args.models or [None]):
            for protocol in args.protocols or ["patch"]:
                arms.append(dict(id=f"model{i+1}-{protocol}", label=f"{model or '默认模型'} / {protocol}",
                                 mutator="llm", llm_model=model, llm_protocol=protocol))
    if args.include_random:
        arms.append(dict(id="random", label="随机对照", mutator="random"))
    population = args.population_size if args.population_size is not None else len(args.init_strategies)
    seen = {"ab_report.json", "ab_report.md"}
    for arm in arms:
        if not isinstance(arm, dict) or arm.keys() - ARM_FIELDS:
            raise ArmError("实验臂含不支持的字段")
        sid = arm.get("id")
        if (not isinstance(sid, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", sid)
                or sid.lower() in seen or PureWindowsPath(sid).is_reserved()):
            raise ArmError("实验臂 ID 无效或重复")
        seen.add(sid.lower())
        mode = arm.get("mutator")
        if (mode not in ("random", "llm", "hybrid") or not isinstance(arm.get("label", sid), str)
                or not arm.get("label", sid).strip()):
            raise ArmError("实验臂模式或标签无效")
        if mode == "random" and set(arm) - {"id", "label", "mutator"}:
            raise ArmError("随机臂仅允许 id、label 与 mutator")
        if "llm_slots" in arm:
            slots = arm["llm_slots"]
            if (mode != "hybrid" or not isinstance(slots, list) or not slots or
                    any(type(s) is not int or not 0 <= s < population for s in slots)):
                raise ArmError("混合臂需要合法槽位列表")
        if "api_key_env" in arm and not (isinstance(arm["api_key_env"], str) and
                                         re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", arm["api_key_env"])):
            raise ArmError("api_key_env 须为环境变量名称")
    return arms


def hybrid_comparison(stats, bench, root):
    origin_by_id = {r["strategy_id"]: r["origin"] for r in stats["generations"][0]["standings"]}
    attributed = []
    for g in stats["generations"][1:]:
        gen_rows = []
        for r in g["standings"]:
            effective = origin_by_id.get(r["strategy_id"], r["origin"]) if r["origin"] == "elite" else r["origin"]
            origin_by_id[r["strategy_id"]] = effective
            gen_rows.append((effective, r))
        attributed.append(gen_rows)
    rows = [pair for gen_rows in attributed for pair in gen_rows]
    final_rows = attributed[-1] if attributed else []
    result = {}
    for label, origins in (("llm", {"llm"}), ("random", {"mutated", "crossover"})):
        sample = [r for eff, r in rows if eff in origins]
        n = len(sample)
        best = next((r for eff, r in final_rows if eff in origins), None)
        direct = None
        if bench and best:
            path = best["strategy_path"]
            _, _, metrics = bench.baseline_suites(Entrant.freeze(read_json(root / path), path))
            direct = dict(strategy_id=best["strategy_id"], **metrics)
        result[label] = dict(count=n, avg_win_rate=round(sum(r["win_rate"] for r in sample)/n, 4) if n else None,
                             avg_score=round(sum(r["avg_score"] for r in sample)/n, 2) if n else None,
                             best_rank=min((r["rank"] for r in sample), default=None), primary_benchmark=direct)
    return result


def arm_result(arm, args, root):
    stats = read_json(root / "generation_stats.json")
    bench = read_json(root / "benchmark.json") if args.bench_seeds else None
    usage = read_json(root / "llm_usage.json") if arm["mutator"] != "random" else {}
    summary = bench["summary"] if bench else {}
    result = dict(id=arm["id"], label=arm.get("label", arm["id"]), mutator=arm["mutator"],
                  protocol=usage.get("protocol"), model=usage.get("model"),
                  stats_path=arm["id"] + "/generation_stats.json",
                  best_primary=summary.get("best_by_benchmark"), final_primary=summary.get("final_champion_benchmark"),
                  monotonic_gain=summary.get("monotonic_gain"),
                  **{k: usage.get(k, 0) for k in ("rejection_rate", "avg_completion_tokens", "total_tokens",
                                                  "avg_latency_ms", "estimated_cost")})
    if arm["mutator"] == "hybrid":
        fixed = (Benchmark(args.engine_bin.resolve(), root, stats["config"], args.bench_seed, args.bench_seeds,
                           0, args.workers) if bench else None)
        result["hybrid_slot_comparison"] = hybrid_comparison(stats, fixed, root)
    return result


def markdown(report):
    def interval(m):
        return f"{m['win_rate']:.2%} [{m['win_rate_ci95_low']:.2%}, {m['win_rate_ci95_high']:.2%}]" if m else "无"
    def cell(value):
        return str(value).replace("|", "\\|").replace("\n", " ").replace("\r", " ")
    lines = ["# LLM 策略师同基准评测", "", f"演化种子 {report['shared_config']['evolution_seed']}，各臂使用相同的冻结基线与种子。", "",
             "| 实验臂 | 模式 / 协议 / 模型 | 最终主基准 [95% CI] | 最佳主基准 [95% CI] | 单调增益 | 拒绝率 | 均次补全 Token | 总 Token | 平均耗时 ms | 预估费用 USD |",
             "|---|---|---|---|---:|---:|---:|---:|---:|---:|"]
    for a in report["arms"]:
        values = [a["label"], " / ".join(filter(None, (a["mutator"], a["protocol"], a["model"]))),
                  interval(a["final_primary"]), interval(a["best_primary"]), a["monotonic_gain"],
                  f"{a['rejection_rate']:.2%}", a["avg_completion_tokens"], a["total_tokens"],
                  round(a["avg_latency_ms"], 2), f"{a['estimated_cost']:.6f}"]
        lines.append("| " + " | ".join(map(cell, values)) + " |")
    for a in report["arms"]:
        if "hybrid_slot_comparison" in a:
            lines.extend(["", "## " + cell(a["label"]) + " 槽位对照", ""])
            for label, m in a["hybrid_slot_comparison"].items():
                lines.append(f"- {label}：{m['count']} 个样本，平均胜率 {m['avg_win_rate']}，均分 {m['avg_score']}，"
                             f"最佳排名 {m['best_rank']}，最终代同基准 {interval(m['primary_benchmark'])}")
    return "\n".join(lines) + "\n"


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if any(s.split("=", 1)[0].replace("_", "-").lower() in ("--llm-api-key", "--api-key") for s in argv):
        print("密钥仅允许通过环境变量提供", file=sys.stderr)
        return 2
    parser = argparse.ArgumentParser(description="同种子多臂评测", allow_abbrev=False)
    shared_arguments(parser)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--arms-json", type=Path)
    parser.add_argument("--include-random", action="store_true")
    parser.add_argument("--models", nargs="+")
    parser.add_argument("--protocols", choices=("patch", "full"), nargs="+")
    args = parser.parse_args(argv)
    try:
        arms = arms_for(args)
        root = args.out_dir.resolve()
        if root.exists() and (not root.is_dir() or any(root.iterdir())):
            raise ArmError("输出目录须为空或不存在")
        env = {**(dotenv(args.env_file) if any(a["mutator"] != "random" for a in arms) else {}), **os.environ}
        prepared = []
        secrets = {env.get(a.get("api_key_env", "LLM_API_KEY"), "") for a in arms} - {""}
        for arm in arms:
            if any(secret in json.dumps(arm, ensure_ascii=False) for secret in secrets):
                raise ArmError("实验臂中含明文凭据")
            options = dict(vars(args), run_id=arm["id"], out_dir=root / arm["id"], mutator=arm["mutator"],
                           llm_slots=arm.get("llm_slots"), inject_fault="none", no_engine_validation=False)
            options.update({k: v for k, v in arm.items() if k.startswith("llm_")})
            for k in ("input_cost_per_1m", "output_cost_per_1m"):
                options["llm_" + k] = arm.get(k)
            credentials = {}
            if "api_key_env" in arm:
                key = env.get(arm["api_key_env"])
                if not key:
                    raise ArmError("指定的密钥环境变量未设置")
                credentials["LLM_API_KEY"] = key
            if arm["mutator"] != "random":
                load_config({}, {**{k.upper(): v for k, v in options.items() if k.startswith("llm_")}, **credentials}, env)
            prepared.append((arm, argparse.Namespace(**options), credentials))
        with claim_output(root):
            return run_arms(args, root, prepared)
    except ArmError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except (ValueError, OSError, TypeError, AttributeError):
        print("评测失败，请检查臂配置、环境变量及输出目录。", file=sys.stderr)
        return 2


def run_arms(args, root, prepared):
    results = []
    for arm, options, credentials in prepared:
        if execute(options, credentials):
            return 2
        results.append(arm_result(arm, args, options.out_dir))
    shared = read_json(root / results[0]["stats_path"])["config"]
    shared.pop("llm_model", None)
    shared.update(evolution_seed=args.evolution_seed, bench_seed=args.bench_seed, bench_seeds=args.bench_seeds,
                  benchmark_seeds=seeds_for(args.bench_seed, 0, args.bench_seeds), hall_size=args.hall_size,
                  init_strategies=[read_json(p)["id"] for p in args.init_strategies], workers=args.workers)
    ranked = [a for a in results if a["final_primary"]]
    best = max(ranked, key=lambda a: a["final_primary"]["win_rate"]) if ranked else None
    report = dict(schema_version="1.0.0", report_type="llm_ab_eval",
                  created_at=datetime.now(timezone.utc).isoformat(timespec="seconds"), shared_config=shared,
                  arms=results, summary=dict(arm_count=len(results), best_final_arm=best["id"] if best else None))
    write_text(root / "ab_report.md", markdown(report))
    write_json(root / "ab_report.json", report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
