"""Compare independently evolved strategies against the same frozen benchmark."""
import argparse
import json
import math
import random
import statistics
from fractions import Fraction
import os
import re
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath

from .benchmark import Benchmark, Entrant
from .cli import execute, rules_for_options, shared_arguments
from .common import read_json, write_json, write_text
from .llm_config import dotenv, load_config
from .diagnostics import FEATURES, feature_set, rule_usage
from .presets import PRESETS
from .tournament import MASK, seeds_for
from .validator import _keys

ARM_FIELDS = {"id", "label", "mutator", "llm_protocol", "llm_model", "llm_base_url", "api_key_env",
              "llm_temperature", "llm_slots", "input_cost_per_1m", "output_cost_per_1m"}


EVOLUTION_FIELDS = {"population_size", "schedule_mode", "crossover_rate", "map_elites", "strategy_version", "seeds_per_gen",
                    "screening_mode", "preset", "legacy_breeding"}
ARM_FIELDS |= EVOLUTION_FIELDS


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
        population = arm.get("population_size", args.population_size)
        population = len(args.init_strategies) if population is None else population
        if (type(population) is not int or not len(args.init_strategies) <= population <= 64
                or type(arm.get("seeds_per_gen", 1)) is not int or not 1 <= arm.get("seeds_per_gen", 1) <= 500
                or type(arm.get("crossover_rate", 0)) not in (int, float) or not 0 <= arm.get("crossover_rate", 0) <= 1
                or type(arm.get("map_elites", False)) is not bool
                or arm.get("strategy_version") not in (None, "1.0.0", "2.0.0")
                or type(arm.get("legacy_breeding", False)) is not bool
                or arm.get("preset", "standard") not in tuple(PRESETS)
                or arm.get("screening_mode", "single_stage") not in ("single_stage", "two_stage")
                or arm.get("schedule_mode") not in (None, "swiss", "sampled", "round_robin")):
            raise ArmError("实验臂演化参数超出范围")
        if mode == "random" and set(arm) - EVOLUTION_FIELDS - {"id", "label", "mutator"}:
            raise ArmError("随机臂不能指定 LLM 设置")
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
        if fixed:
            result["slot_benchmark_matches"] = fixed.total_matches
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


def feature_audit(root, stats):
    """One observation per surviving generation champion, including the frozen start."""
    counts = {name: dict(rules=0, hits=0) for name in FEATURES}
    samples = rules = decisions = llm_samples = native = adopted = 0
    llm_ids = set()
    observations = []
    for gen in stats["generations"]:
        llm_ids.update(r["strategy_id"] for r in gen["standings"] if r["origin"] == "llm")
        leader = gen["standings"][0]
        if leader["avg_alive_units"] <= 0:
            continue
        usage = rule_usage(read_json(root / leader["strategy_path"]), leader["rule_hit_counts"])
        hits = usage["native_hits"]
        observations.append(dict(generation=gen["generation"], strategy_path=leader["strategy_path"],
                                 strategy_id=leader["strategy_id"], native_hits=hits))
        samples += 1
        native += hits > 0
        adopted += usage["native_rules"] > 0
        llm_samples += leader["strategy_id"] in llm_ids
        rules += usage["rules"]
        decisions += usage["matched_decisions"]
        for name, values in usage["features"].items():
            for key, count in values.items():
                counts[name][key] += count
    for row in counts.values():
        row.update(adoption=row["rules"] / rules if rules else None,
                   hit_share=row["hits"] / decisions if decisions else None)
    return dict(champion_samples=samples, llm_champion_samples=llm_samples, rules=rules,
                native_adopted_champions=adopted, native_hit_champions=native,
                native_hit_rate=native/samples if samples else None, observations=observations,
                matched_decisions=decisions, features=counts)


def wilcoxon_p(deltas):
    """Two-sided signed-rank test with Wilcox zeros and averaged tied ranks."""
    values = sorted((d for d in deltas if d), key=abs)
    n = len(values)
    if not n:
        return 1.0
    doubled = []
    start = 0
    while start < n:
        end = start + 1
        while end < n and abs(values[end]) == abs(values[start]):
            end += 1
        doubled.extend([start + 1 + end] * (end - start))
        start = end
    positive = sum(rank for rank, d in zip(doubled, values) if d > 0)
    total = sum(doubled)
    if n <= 16:
        sums = [0]
        for rank in doubled:
            sums.extend([s + rank for s in sums])
        return sum(abs(2*s-total) >= abs(2*positive-total) for s in sums) / len(sums)
    # Rank doubling scales the ordinary half-unit continuity correction to 1.
    # Var(W+) = sum(midrank**2)/4 automatically accounts for tied ranks.
    sd = math.sqrt(sum(r*r for r in doubled)) / 2
    z = max(0, abs(positive - total/2) - 1) / sd
    return math.erfc(z/math.sqrt(2))


def evolution_panel(args):
    if args.evolution_seeds is None:
        panel = [args.evolution_seed]
    else:
        tokens = [s.strip() for s in args.evolution_seeds.split(",")]
        if not 1 <= len(tokens) <= 32 or any(not re.fullmatch(r"[0-9]+", s) for s in tokens):
            raise ArmError("evolution-seeds 需要 1–32 个十进制 uint64")
        panel = [int(s) for s in tokens]
    if len(set(panel)) != len(panel) or any(not 0 <= s <= MASK for s in panel):
        raise ArmError("演化种子须为互不重复的 uint64")
    if (not 0 <= args.bench_seed <= MASK or not 0 <= args.holdout_bench_seed <= MASK
            or not 0 <= args.bench_seeds <= 500 or not 0 <= args.holdout_bench_seeds <= 500
            or not 1 <= args.bootstrap_samples <= 100000):
        raise ArmError("基准种子须为 uint64，组大小 0..500，Bootstrap 次数 1..100000")
    return panel


def check_holdout(args, prepared, panel):
    holdout = set(seeds_for(args.holdout_bench_seed, 0, args.holdout_bench_seeds))
    if not holdout:
        return
    if not holdout.isdisjoint(seeds_for(args.bench_seed, 0, args.bench_seeds)):
        raise ArmError("留出集与固定基准种子重叠")
    for _, options, _ in prepared:
        if not (1 <= options.generations <= 1000 and 1 <= options.seeds_per_gen <= 500):
            raise ArmError("代数或每代种子数超出范围")
        for seed in panel:
            for gen in range(options.generations):
                if not holdout.isdisjoint(seeds_for(seed, gen, options.seeds_per_gen)):
                    raise ArmError("留出集与训练种子重叠")


def paired_stats(deltas, samples):
    rng = random.Random(0)
    n = len(deltas)
    boot = sorted(statistics.fmean(rng.choices(deltas, k=n)) for _ in range(samples))
    def percentile(q):
        pos = (samples - 1) * q
        lo = math.floor(pos)
        return boot[lo] + (pos-lo) * (boot[math.ceil(pos)] - boot[lo])
    low, high = percentile(.025), percentile(.975)
    wins = sum(d > 0 for d in deltas)
    losses = sum(d < 0 for d in deltas)
    m = wins + losses
    p = min(1., 2 * sum(math.comb(m, i) for i in range(min(wins, losses)+1)) / (2**m))
    conclusion = "无显著差异"
    signed_rank = wilcoxon_p(deltas)
    if signed_rank < .05 and low > 0:
        conclusion = "显著提升"
    elif signed_rank < .05 and high < 0:
        conclusion = "显著退化"
    return dict(n=n, positive=wins, negative=losses, ties=n-m, mean=statistics.fmean(deltas),
                ci95=[low, high], sign_p=p, wilcoxon_p=signed_rank, conclusion=conclusion)


def fixed_primary(options, root, stats):
    # Disable cross-generation caching so both random arms actually play the same budget.
    matches = 0
    records = []
    for gen in stats["generations"]:
        bench = Benchmark(options.engine_bin.resolve(), root, stats["config"], options.bench_seed,
                          options.bench_seeds, 0, options.workers)
        leader = gen["standings"][0]
        path = leader["strategy_path"]
        _, _, metrics = bench.baseline_suites(Entrant.freeze(read_json(root / path), path))
        records.append(dict(generation=gen["generation"], strategy_id=leader["strategy_id"],
                            strategy_path=path, **metrics))
        matches += bench.total_matches
    return records, matches


def panel_result(arm, options, root, settings):
    stats = read_json(root / "generation_stats.json")
    result = arm_result(arm, options, root)
    validation_matches = 0
    if settings.fixed_budget:
        records, validation_matches = fixed_primary(settings, root, stats)
        result["primary_history"] = records
        result["final_primary"] = records[-1]
        result["best_primary"] = max(records, key=lambda r: (r["wins"], r["avg_score"]))
    elif options.bench_seeds:
        bench = read_json(root / "benchmark.json")
        validation_matches = bench["summary"]["total_benchmark_matches"] + result.get("slot_benchmark_matches", 0)
        for target in ("final_primary", "best_primary"):
            ref = result[target]
            ref.update(bench["generations"][ref["generation"]]["primary_metrics"])
    result["stats_path"] = f"seed_{options.evolution_seed}/{arm['id']}/generation_stats.json"
    holdout_matches = 0
    result["holdout"] = {}
    if settings.holdout_bench_seeds:
        for label, ref in (("final", result["final_primary"] or stats["summary"]["final_champion"]),
                           ("best", result["best_primary"])):
            if ref is None:
                continue
            # Deliberately rerun coincident finalists and validation winners for equal budgets.
            path = ref["strategy_path"]
            gene = read_json(root / path)
            environments = {}
            for name in settings.eval_presets or [None]:
                config = stats["config"]
                if name is not None:
                    config = dict(config, rules_params=rules_for_options(options, name))
                bench = Benchmark(options.engine_bin.resolve(), root, config, settings.holdout_bench_seed,
                                  settings.holdout_bench_seeds, 0, options.workers, audit=True)
                _, _, score = bench.baseline_suites(Entrant.freeze(gene, path))
                holdout_matches += bench.total_matches
                environments[name or options.preset] = score
                usage = rule_usage(gene, bench.surviving_hits)
                result.setdefault("holdout_feature_audit", {}).setdefault(label, {})[name or options.preset] = dict(
                    strategy_id=gene["id"], surviving_games=bench.surviving_games, **usage)
            if settings.eval_presets:
                result.setdefault("by_preset", {})[label] = environments
                wins = sum(r["wins"] for r in environments.values())
                matches = sum(r["matches"] for r in environments.values())
                score = dict(wins=wins, matches=matches, win_rate=wins/matches,
                             avg_score=statistics.fmean(r["avg_score"] for r in environments.values()))
            result["holdout"][label] = dict(strategy_id=ref["strategy_id"], strategy_path=path, **score)
    result["budget"] = dict(training=stats["summary"]["total_matches"], validation=validation_matches,
                            holdout=holdout_matches)
    result["qd_coverage"] = (read_json(root / "map_elites.json")["summary"]["coverage"]
                             if options.map_elites else None)
    if arm["mutator"] != "random":
        usage = read_json(root / "llm_usage.json")
        result["usage"] = {k: usage[k] for k in ("total_requests", "successes", "transport_errors",
                            "validation_rejections", "completion_tokens", "first_try_accepts",
                            "retried_accepts", "fallbacks", "proposals_total")}
        result["usage"]["attempts"] = sum(m["attempts"] for gen in stats["generations"] for m in gen["mutations"])
    result["feature_audit"] = feature_audit(root, stats)
    result["feature_audit"]["holdout"] = result.pop("holdout_feature_audit", {})
    return result


def metrics(row):
    final = row["final_primary"] or {}
    hold = row["holdout"].get("final", {})
    return dict(primary=Fraction(final["wins"],final["matches"]) if final else None,
                holdout=Fraction(hold["wins"],hold["matches"]) if hold else None,
                avg_score=final.get("avg_score"), holdout_avg_score=hold.get("avg_score"),
                qd_coverage=row["qd_coverage"],
                **{"holdout_" + name: Fraction(r["wins"], r["matches"])
                   for name, r in row.get("by_preset", {}).get("final", {}).items()},
                **{k: row[k] if "usage" in row else None for k in
                   ("rejection_rate", "avg_completion_tokens", "total_tokens")})


def panel_markdown(report):
    lines = ["# 配对演化评测", "", "每个演化种子贡献一对观测。独胜率以百分比表示，差值以百分点表示。",
             "", "|种子|实验臂|末代主基准|末代留出|基准最佳的留出|训练 / 验证 / 留出场数|",
             "|---:|---|---:|---:|---:|---|"]
    def rate(m):
        return f"{m['wins']}/{m['matches']} ({m['wins']/m['matches']:.2%})" if m else "—"
    for run in report["runs"]:
        for row in run["arms"]:
            budget = " / ".join(str(v) for v in row["budget"].values())
            lines.append(f"|{run['evolution_seed']}|{row['id']}|{rate(row['final_primary'])}|"
                         f"{rate(row['holdout'].get('final'))}|{rate(row['holdout'].get('best'))}|{budget}|")
    lines += ["", "|臂|指标|均值|样本标准差|", "|---|---|---:|---:|"]
    for arm, values in report["aggregates"].items():
        for key, v in values.items():
            sd = "—" if v["sd"] is None else f"{v['sd']:.6g}"
            lines.append(f"|{arm}|{key}|{v['mean']:.6g}|{sd}|")
    lines += ["", "|实验臂 − 基线臂|指标|差值 pp|Bootstrap 95% CI (pp)|Wilcoxon p|双侧符号检验 p|结论|",
              "|---|---|---:|---|---:|---:|---|"]
    for pair in report["paired"]:
        for key, stat in pair["metrics"].items():
            lo, hi = stat["ci95"]
            lines.append(f"|{pair['arm']} − {pair['baseline']}|{key}|{100*stat['mean']:+.2f}|"
                         f"[{100*lo:+.2f}, {100*hi:+.2f}]|{stat['wilcoxon_p']:.6g}|{stat['sign_p']:.6g}|{stat['conclusion']}|")
    lines += ["", "双侧 Wilcoxon p < 0.05 且 Bootstrap 95% CI 同向排除零时判为显著。"]
    if report.get("eval_presets"):
        lines += ["", "|种子|臂|冠军|留出环境|独胜 / 对局|", "|---:|---|---|---|---:|"]
        for run in report["runs"]:
            for arm in run["arms"]:
                for label, environments in arm["by_preset"].items():
                    for name, score in environments.items():
                        lines.append(f"|{run['evolution_seed']}|{arm['id']}|{label}|{name}|{rate(score)}|")
    llm_rows = [(run["evolution_seed"], r) for run in report["runs"] for r in run["arms"] if "usage" in r]
    if llm_rows:
        lines += ["", "|种子|臂|校验拒绝 / 尝试|成功 / HTTP 请求|均次补全 Token|回退|",
                  "|---:|---|---:|---:|---:|---:|"]
        for seed, row in llm_rows:
            u = row["usage"]
            lines.append(f"|{seed}|{row['id']}|{u['validation_rejections']}/{u['attempts']}|"
                         f"{u['successes']}/{u['total_requests']}|{row['avg_completion_tokens']}|{u['fallbacks']}|")
        lines += ["", "采纳按规则计数，命中按引擎实际选中规则的次数计数。单组条件可来自无损迁移。",
                  "", "|种子|臂|特性|采纳数 / 规则数|命中数 / 策略规则总命中数|", "|---:|---|---|---:|---:|"]
        for seed, row in llm_rows:
            audit = row["feature_audit"]
            for name, counts in audit["features"].items():
                lines.append(f"|{seed}|{row['id']}|{name}|{counts['rules']}/{audit['rules']}|"
                             f"{counts['hits']}/{audit['matched_decisions']}|")
    return "\n".join(lines) + "\n"


def run_panel(settings, root, prepared, panel):
    runs = []
    by_arm = {arm["id"]: [] for arm, _, _ in prepared}
    for seed in panel:
        rows = []
        for arm, template, credentials in prepared:
            dest = root / f"seed_{seed}" / arm["id"]
            options = argparse.Namespace(**vars(template))
            options.evolution_seed, options.out_dir = seed, dest
            if settings.fixed_budget:
                options.bench_seeds = 0
            if execute(options, credentials):
                return 2
            row = panel_result(arm, options, dest, settings)
            rows.append(row)
            by_arm[arm["id"]].append(metrics(row))
        if settings.fixed_budget and any(row["budget"] != rows[0]["budget"] for row in rows):
            raise ArmError("实际训练、验证或留出场数不同，等预算实验无效")
        runs.append(dict(evolution_seed=seed, arms=rows))
    aggregates = {}
    paired = []
    baseline = settings.baseline_arm or next(iter(by_arm))
    for arm, values in by_arm.items():
        aggregates[arm] = {}
        for key in values[0]:
            series = [m[key] for m in values]
            if None not in series:
                aggregates[arm][key] = dict(mean=statistics.fmean(series),
                                            sd=statistics.stdev(series) if len(series)>1 else None)
        if arm != baseline:
            comparisons = {}
            for key in ("primary", "holdout"):
                pairs = [(a[key], b[key]) for a, b in zip(values, by_arm[baseline])]
                if all(x is not None and y is not None for x, y in pairs):
                    comparisons[key] = paired_stats([x-y for x, y in pairs], settings.bootstrap_samples)
            paired.append(dict(arm=arm, baseline=baseline, metrics=comparisons))
    report = dict(report_type="paired_evolution_ab", evolution_seeds=panel, baseline_arm=baseline,
                  fixed_budget=settings.fixed_budget, bootstrap_samples=settings.bootstrap_samples,
                  bootstrap_seed=0, bench_seed=settings.bench_seed, holdout_bench_seed=settings.holdout_bench_seed,
                  benchmark_seeds=seeds_for(settings.bench_seed,0,settings.bench_seeds),
                  holdout_seeds=seeds_for(settings.holdout_bench_seed,0,settings.holdout_bench_seeds),
                  runs=runs, aggregates=aggregates, paired=paired)
    if settings.eval_presets:
        report["eval_presets"] = settings.eval_presets
    write_json(root / "ab_report.json", report)
    write_text(root / "ab_report.md", panel_markdown(report))
    return 0


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if any(s.split("=", 1)[0].replace("_", "-").lower() in ("--llm-api-key", "--api-key") for s in argv):
        print("密钥仅允许通过环境变量提供", file=sys.stderr)
        return 2
    parser = argparse.ArgumentParser(description="同种子多臂评测", allow_abbrev=False)
    shared_arguments(parser)
    parser.add_argument("--eval-presets", help="逗号分隔的留出环境名称")
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--arms-json", type=Path)
    parser.add_argument("--include-random", action="store_true")
    parser.add_argument("--models", nargs="+")
    parser.add_argument("--protocols", choices=("patch", "full"), nargs="+")
    parser.add_argument("--evolution-seeds")
    parser.add_argument("--holdout-bench-seeds", type=int, default=0)
    parser.add_argument("--holdout-bench-seed", type=int, default=20261205)
    parser.add_argument("--bootstrap-samples", type=int, default=2000)
    parser.add_argument("--baseline-arm", help="配对差值的参照臂，默认首臂")
    parser.add_argument("--fixed-budget", action="store_true", help="离线随机臂逐代重新评测冠军并核对实际场数")
    args = parser.parse_args(argv)
    try:
        if args.eval_presets is not None:
            args.eval_presets = [name.strip() for name in args.eval_presets.split(",")]
            if (any(name not in PRESETS for name in args.eval_presets) or
                    len(set(args.eval_presets)) != len(args.eval_presets) or not args.holdout_bench_seeds):
                raise ArmError("多场景评测需要互异的有效预设及正数留出种子")
        panel = evolution_panel(args)
        arms = arms_for(args)
        if args.baseline_arm and args.baseline_arm not in [a["id"] for a in arms]:
            raise ArmError("基线臂未定义")
        if args.fixed_budget and (not args.bench_seeds or any(a["mutator"] != "random" for a in arms)):
            raise ArmError("等预算模式需要随机臂及正数基准种子")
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
            options.update({k: arm[k] for k in EVOLUTION_FIELDS & arm.keys()})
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
        # Fail before a paid arm starts if explicit overrides invalidate any environment.
        for _, options, _ in prepared:
            for preset in (options.preset, *(args.eval_presets or ())):
                rules_for_options(options, preset)
        check_holdout(args, prepared, panel)
        with claim_output(root):
            if (args.evolution_seeds is not None or args.holdout_bench_seeds or args.fixed_budget
                    or any(s.split("=", 1)[0] == "--bootstrap-samples" for s in argv)
                    or args.baseline_arm or any(EVOLUTION_FIELDS & a.keys() for a in arms)):
                return run_panel(args, root, prepared, panel)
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
