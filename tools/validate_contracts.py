#!/usr/bin/env python3
"""Validate all JSON Schemas and contract example artifacts under contracts/."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from jsonschema import Draft202012Validator


ROOT = Path(__file__).resolve().parent.parent
CONTRACTS_DIR = ROOT / "contracts"
EXAMPLES_DIR = CONTRACTS_DIR / "examples"

V1_METRICS = {
    "SELF_ENERGY",
    "CELL_RESOURCE",
    "TICK",
    "FACTION_UNIT_COUNT",
    "ADJACENT_FREE_CELLS",
    "VISIBLE_ENEMY_COUNT",
    "VISIBLE_ALLY_COUNT",
    "ADJACENT_ENEMY_COUNT",
    "ADJACENT_ALLY_COUNT",
    "NEAREST_ENEMY_DIST",
    "NEAREST_ENEMY_ENERGY",
    "NEAREST_ALLY_DIST",
    "NEAREST_RESOURCE_DIST",
    "MAX_VISIBLE_RESOURCE",
    "HEARD_ALLY_SIGNAL_RICH_ORE",
    "HEARD_ALLY_SIGNAL_HELP",
    "HEARD_ALLY_SIGNAL_RALLY",
    "HEARD_ALLY_SIGNAL_DANGER",
    "HEARD_ENEMY_SIGNAL_RICH_ORE",
    "HEARD_ENEMY_SIGNAL_HELP",
    "HEARD_ENEMY_SIGNAL_RALLY",
    "HEARD_ENEMY_SIGNAL_DANGER",
}
V1_ACTIONS = {"IDLE", "HARVEST", "REPRODUCE", "BROADCAST", "ATTACK", "MOVE"}
RESERVED_RULE_IDS = {"__newborn__", "__fallback_idle__"}


def load_json(path: Path) -> object:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def validate_object(validator: Draft202012Validator, data: object, label: str) -> list[str]:
    errors = sorted(validator.iter_errors(data), key=lambda err: list(err.path))
    messages: list[str] = []
    for err in errors:
        loc = ".".join(str(p) for p in err.absolute_path) or "<root>"
        messages.append(f"{label} @ {loc}: {err.message}")
    return messages


def check_strategy_semantic_invariants(strategy: dict, label: str) -> list[str]:
    errors: list[str] = []
    version = strategy.get("schema_version")
    seen_ids: set[str] = set()
    for idx, rule in enumerate(strategy.get("rules", [])):
        if not isinstance(rule, dict):
            continue
        rid = rule.get("id")
        if rid in seen_ids:
            errors.append(f"{label}: duplicate rule id '{rid}'")
        if rid in RESERVED_RULE_IDS:
            errors.append(f"{label}: reserved rule id '{rid}'")
        if isinstance(rid, str):
            seen_ids.add(rid)
        if version == "1.0.0":
            for v2_key in ("condition_groups", "set_state", "set_reg"):
                if v2_key in rule:
                    errors.append(f"{label} @ rules[{idx}].{v2_key}: v2 field not allowed in schema_version 1.0.0")
            for c_idx, cond in enumerate(rule.get("conditions", [])):
                if isinstance(cond, dict) and cond.get("metric") not in V1_METRICS:
                    errors.append(
                        f"{label} @ rules[{idx}].conditions[{c_idx}].metric: "
                        f"v2 metric '{cond.get('metric')}' not allowed in schema_version 1.0.0"
                    )
            action = rule.get("action")
            if isinstance(action, dict) and action.get("type") not in V1_ACTIONS:
                errors.append(
                    f"{label} @ rules[{idx}].action.type: "
                    f"v2 action '{action.get('type')}' not allowed in schema_version 1.0.0"
                )
    return errors


def _check_rules_params_bounds(params: dict, label: str) -> list[str]:
    errors: list[str] = []
    init_u = params.get("initial_units_per_faction", 6)
    max_u = params.get("max_units_per_faction", 24)
    init_e = params.get("initial_energy", 60)
    max_e = params.get("max_energy", 150)
    repro_cost = params.get("reproduce_cost", 55)
    child_e = params.get("child_initial_energy", 45)

    if init_u > max_u:
        errors.append(f"{label}: initial_units_per_faction ({init_u}) > max_units_per_faction ({max_u})")
    if init_e > max_e:
        errors.append(f"{label}: initial_energy ({init_e}) > max_energy ({max_e})")
    if child_e > repro_cost:
        errors.append(f"{label}: child_initial_energy ({child_e}) > reproduce_cost ({repro_cost})")
    if child_e > max_e:
        errors.append(f"{label}: child_initial_energy ({child_e}) > max_energy ({max_e})")
    return errors


def check_match_config_semantic_invariants(config: dict, config_path: Path) -> list[str]:
    errors = _check_rules_params_bounds(config.get("rules_params", {}), config_path.name)
    for idx, faction in enumerate(config.get("factions", [])):
        sp = Path(faction["strategy_path"])
        resolved = sp if sp.is_absolute() else (config_path.parent / sp)
        if not resolved.is_file():
            errors.append(f"{config_path.name}: factions[{idx}].strategy_path not found: {resolved}")
    return errors


def check_batch_manifest_semantic_invariants(manifest: dict, manifest_path: Path) -> list[str]:
    base_params = manifest.get("rules_params", {})
    errors = _check_rules_params_bounds(base_params, manifest_path.name)
    seen_outputs: set[Path] = set()
    for m_idx, match in enumerate(manifest.get("matches", [])):
        merged = {**base_params, **match.get("rules_params", {})}
        errors.extend(_check_rules_params_bounds(merged, f"{manifest_path.name}#matches[{m_idx}]"))
        for f_idx, faction in enumerate(match.get("factions", [])):
            sp = Path(faction["strategy_path"])
            resolved = (sp if sp.is_absolute() else (manifest_path.parent / sp)).resolve()
            if not resolved.is_file():
                errors.append(
                    f"{manifest_path.name}: matches[{m_idx}].factions[{f_idx}].strategy_path not found: {resolved}"
                )
        for out_key in ("replay_out", "summary_out"):
            if out_key in match:
                out_path = Path(match[out_key])
                resolved_out = (out_path if out_path.is_absolute() else (manifest_path.parent / out_path)).resolve()
                if resolved_out in seen_outputs:
                    errors.append(f"{manifest_path.name}: duplicate output path across batch matches: {resolved_out}")
                seen_outputs.add(resolved_out)
    return errors


def check_generation_stats_semantic_invariants(stats: dict, label: str) -> list[str]:
    errors: list[str] = []
    cfg = stats.get("config", {})
    pop_size = cfg.get("population_size", 0)
    factions_per_match = cfg.get("factions_per_match", 0)
    elite_count = cfg.get("elite_count", 0)
    if factions_per_match > pop_size:
        errors.append(
            f"{label}: config.factions_per_match ({factions_per_match}) > config.population_size ({pop_size})"
        )
    if elite_count > pop_size:
        errors.append(
            f"{label}: config.elite_count ({elite_count}) > config.population_size ({pop_size})"
        )

    generations = stats.get("generations", [])
    summary = stats.get("summary", {})
    if summary.get("completed_generations") != len(generations):
        errors.append(
            f"{label}: summary.completed_generations ({summary.get('completed_generations')}) != len(generations) ({len(generations)})"
        )

    total_matches = 0
    for expected_gen, record in enumerate(generations):
        gen_idx = record.get("generation")
        if gen_idx != expected_gen:
            errors.append(f"{label}: generations[{expected_gen}].generation must be {expected_gen}, got {gen_idx}")
        total_matches += int(record.get("matches_played", 0))
        standings = record.get("standings", [])
        if len(standings) != pop_size:
            errors.append(
                f"{label}: generation {gen_idx} standings count ({len(standings)}) != config.population_size ({pop_size})"
            )
        seen_ids: set[str] = set()
        seen_slots: set[int] = set()
        for entry in standings:
            sid = entry.get("strategy_id")
            slot = entry.get("lineage_slot")
            if sid in seen_ids:
                errors.append(f"{label}: generation {gen_idx} duplicate strategy_id '{sid}'")
            seen_ids.add(sid)
            if slot in seen_slots:
                errors.append(f"{label}: generation {gen_idx} duplicate lineage_slot {slot}")
            seen_slots.add(slot)
            if isinstance(slot, int) and slot >= pop_size:
                errors.append(f"{label}: generation {gen_idx} lineage_slot {slot} >= population_size ({pop_size})")
            if entry.get("wins", 0) + entry.get("ties", 0) > entry.get("matches", 0):
                errors.append(f"{label}: generation {gen_idx} strategy '{sid}' wins+ties > matches")
        mutations = record.get("mutations", [])
        if expected_gen == 0 and mutations:
            errors.append(f"{label}: generation 0 mutations must be empty")
        if expected_gen > 0 and len(mutations) != pop_size:
            errors.append(
                f"{label}: generation {gen_idx} mutations count ({len(mutations)}) != config.population_size ({pop_size})"
            )

    if summary.get("total_matches") != total_matches:
        errors.append(
            f"{label}: summary.total_matches ({summary.get('total_matches')}) != sum(matches_played) ({total_matches})"
        )
    return errors


def _check_matchup_stats_invariants(stats: dict, where: str) -> list[str]:
    errors: list[str] = []
    matches = stats.get("matches", 0)
    wins = stats.get("wins", 0)
    ties = stats.get("ties", 0)
    losses = stats.get("losses", 0)
    if wins + ties + losses != matches:
        errors.append(f"{where}: wins+ties+losses ({wins + ties + losses}) != matches ({matches})")
    wr = stats.get("win_rate", 0)
    lo = stats.get("win_rate_ci95_low", 0)
    hi = stats.get("win_rate_ci95_high", 0)
    if not (0 <= lo <= wr <= hi <= 1):
        errors.append(f"{where}: invalid CI ordering lo={lo}, win_rate={wr}, hi={hi}")
    return errors


def check_benchmark_report_semantic_invariants(report: dict, label: str) -> list[str]:
    errors: list[str] = []
    cfg = report.get("config", {})
    seeds = cfg.get("benchmark_seeds", [])
    spm = cfg.get("seeds_per_matchup", 0)
    if len(seeds) != spm:
        errors.append(f"{label}: len(config.benchmark_seeds) ({len(seeds)}) != seeds_per_matchup ({spm})")
    if len(set(seeds)) != len(seeds):
        errors.append(f"{label}: config.benchmark_seeds contains duplicates")
    fpm = cfg.get("factions_per_match", 2)
    primary_suite = cfg.get("primary_suite")
    if fpm == 2 and primary_suite != "duel_baselines":
        errors.append(f"{label}: factions_per_match=2 requires primary_suite='duel_baselines'")
    if fpm >= 3 and primary_suite != "ffa_baselines":
        errors.append(f"{label}: factions_per_match={fpm} requires primary_suite='ffa_baselines'")

    baselines = cfg.get("baselines", [])
    baseline_ids = [b.get("strategy_id") for b in baselines]
    if len(set(baseline_ids)) != len(baseline_ids):
        errors.append(f"{label}: config.baselines contains duplicate strategy_id")

    generations = report.get("generations", [])
    summary = report.get("summary", {})
    if summary.get("completed_generations") != len(generations):
        errors.append(
            f"{label}: summary.completed_generations ({summary.get('completed_generations')}) != len(generations) ({len(generations)})"
        )

    hof_cap = cfg.get("hall_of_fame_capacity", 0)
    hof = report.get("hall_of_fame", [])
    if len(hof) > hof_cap:
        errors.append(f"{label}: len(hall_of_fame) ({len(hof)}) > hall_of_fame_capacity ({hof_cap})")

    alert_gens: list[int] = []
    for expected_gen, rec in enumerate(generations):
        gen_idx = rec.get("generation")
        prefix = f"{label}: generations[{expected_gen}]"
        if gen_idx != expected_gen:
            errors.append(f"{prefix}.generation must be {expected_gen}, got {gen_idx}")
        errors.extend(_check_matchup_stats_invariants(rec.get("primary_metrics", {}), f"{prefix}.primary_metrics"))

        duel = rec.get("vs_baselines_duel", {})
        errors.extend(_check_matchup_stats_invariants(duel.get("aggregate", {}), f"{prefix}.vs_baselines_duel.aggregate"))
        duel_opps = duel.get("by_opponent", [])
        if [o.get("opponent_id") for o in duel_opps] != baseline_ids:
            errors.append(f"{prefix}.vs_baselines_duel.by_opponent ids do not match config.baselines")
        for idx, opp in enumerate(duel_opps):
            errors.extend(_check_matchup_stats_invariants(opp.get("stats", {}), f"{prefix}.vs_baselines_duel.by_opponent[{idx}]"))

        ffa = rec.get("vs_baselines_ffa")
        if fpm == 2 and ffa is not None:
            errors.append(f"{prefix}.vs_baselines_ffa must be null when factions_per_match == 2")
        if fpm >= 3:
            if ffa is None:
                errors.append(f"{prefix}.vs_baselines_ffa must not be null when factions_per_match >= 3")
            else:
                errors.extend(_check_matchup_stats_invariants(ffa.get("aggregate", {}), f"{prefix}.vs_baselines_ffa.aggregate"))
                for idx, lineup in enumerate(ffa.get("by_lineup", [])):
                    errors.extend(_check_matchup_stats_invariants(lineup.get("stats", {}), f"{prefix}.vs_baselines_ffa.by_lineup[{idx}]"))

        expected_primary = duel.get("aggregate") if primary_suite == "duel_baselines" else (ffa or {}).get("aggregate")
        if expected_primary is not None and rec.get("primary_metrics") != expected_primary:
            errors.append(f"{prefix}.primary_metrics does not equal {primary_suite}.aggregate")

        vs_hof = rec.get("vs_hall_of_fame")
        if vs_hof is not None:
            errors.extend(_check_matchup_stats_invariants(vs_hof.get("aggregate", {}), f"{prefix}.vs_hall_of_fame.aggregate"))
            hof_opp_ids = [o.get("strategy_id") for o in vs_hof.get("by_opponent", [])]
            for idx, opp in enumerate(vs_hof.get("by_opponent", [])):
                errors.extend(_check_matchup_stats_invariants(opp.get("stats", {}), f"{prefix}.vs_hall_of_fame.by_opponent[{idx}]"))
            alerts = vs_hof.get("regression_alerts", [])
            if any(aid not in hof_opp_ids for aid in alerts):
                errors.append(f"{prefix}.vs_hall_of_fame.regression_alerts contains unknown opponent id")
            if alerts:
                alert_gens.append(gen_idx)

    if summary.get("cycle_alert_generations") != alert_gens:
        errors.append(
            f"{label}: summary.cycle_alert_generations ({summary.get('cycle_alert_generations')}) != {alert_gens}"
        )
    return errors


def check_map_elites_semantic_invariants(archive: dict, label: str) -> list[str]:
    errors: list[str] = []
    shape = archive.get("grid_shape", [0, 0])
    bins_x, bins_y = int(shape[0]), int(shape[1])
    axes = archive.get("axes", {})
    if axes.get("x", {}).get("bins") != bins_x or axes.get("y", {}).get("bins") != bins_y:
        errors.append(f"{label}: axes bins do not match grid_shape {shape}")
    for axis_key in ("x", "y"):
        ax = axes.get(axis_key, {})
        if ax.get("min_value", 0) >= ax.get("max_value", 0):
            errors.append(f"{label}: axes.{axis_key}.min_value must be < max_value")
    cells = archive.get("cells", [])
    seen_bins: set[tuple[int, int]] = set()
    cell_ids: set[str] = set()
    for idx, cell in enumerate(cells):
        bx, by = cell.get("bin_x", -1), cell.get("bin_y", -1)
        if not (0 <= bx < bins_x and 0 <= by < bins_y):
            errors.append(f"{label}: cells[{idx}] bin ({bx}, {by}) out of grid_shape {shape}")
        if (bx, by) in seen_bins:
            errors.append(f"{label}: duplicate cell coordinate ({bx}, {by})")
        seen_bins.add((bx, by))
        cell_ids.add(str(cell.get("strategy_id", "")))
    summary = archive.get("summary", {})
    if summary.get("total_cells") != bins_x * bins_y:
        errors.append(f"{label}: summary.total_cells != {bins_x * bins_y}")
    if summary.get("filled_cells") != len(cells):
        errors.append(f"{label}: summary.filled_cells ({summary.get('filled_cells')}) != len(cells) ({len(cells)})")
    if summary.get("top_elite_id") not in cell_ids:
        errors.append(f"{label}: summary.top_elite_id '{summary.get('top_elite_id')}' not present in cells")
    for expected_gen, rec in enumerate(archive.get("generations", [])):
        if rec.get("generation") != expected_gen:
            errors.append(f"{label}: generations[{expected_gen}].generation must be {expected_gen}")
        if rec.get("filled_cells", 0) > bins_x * bins_y:
            errors.append(f"{label}: generations[{expected_gen}].filled_cells exceeds total_cells")
    return errors


def validate_replay_file(validator: Draft202012Validator, path: Path) -> list[str]:
    errors: list[str] = []
    lines = [line for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    if len(lines) < 3:
        return [f"{path.name}: expected at least 3 JSONL lines (header + frame + summary), got {len(lines)}"]
    record_types: list[str] = []
    for lineno, raw in enumerate(lines, start=1):
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError as exc:
            errors.append(f"{path.name}:{lineno}: invalid JSON: {exc}")
            continue
        errors.extend(validate_object(validator, obj, f"{path.name}:{lineno}"))
        if isinstance(obj, dict):
            record_types.append(str(obj.get("record_type", "")))
    if record_types and record_types[0] != "header":
        errors.append(f"{path.name}: first record must be 'header', got '{record_types[0]}'")
    if record_types and record_types[-1] != "summary":
        errors.append(f"{path.name}: last record must be 'summary', got '{record_types[-1]}'")
    if any(rt != "frame" for rt in record_types[1:-1]):
        errors.append(f"{path.name}: middle records must all be 'frame'")
    return errors


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Validate contract schemas, examples, and optional artifacts.")
    parser.add_argument("--replay", type=Path, help="Additional replay.jsonl file to validate against replay_frame.schema.json")
    parser.add_argument("--strategy", type=Path, help="Additional strategy JSON file to validate against strategy.schema.json")
    parser.add_argument(
        "--batch-manifest",
        type=Path,
        help="Additional batch manifest JSON file to validate against batch_manifest.schema.json",
    )
    parser.add_argument(
        "--generation-stats",
        type=Path,
        help="Additional generation_stats.json file to validate against generation_stats.schema.json",
    )
    parser.add_argument(
        "--benchmark-report",
        type=Path,
        help="Additional benchmark.json file to validate against benchmark_report.schema.json",
    )
    parser.add_argument(
        "--map-elites",
        type=Path,
        help="Additional map_elites.json file to validate against map_elites.schema.json",
    )
    args = parser.parse_args()

    schema_files = {
        "strategy": CONTRACTS_DIR / "strategy.schema.json",
        "match_config": CONTRACTS_DIR / "match_config.schema.json",
        "batch_manifest": CONTRACTS_DIR / "batch_manifest.schema.json",
        "replay_frame": CONTRACTS_DIR / "replay_frame.schema.json",
        "generation_stats": CONTRACTS_DIR / "generation_stats.schema.json",
        "benchmark_report": CONTRACTS_DIR / "benchmark_report.schema.json",
        "map_elites": CONTRACTS_DIR / "map_elites.schema.json",
    }

    validators: dict[str, Draft202012Validator] = {}
    all_errors: list[str] = []

    for name, spath in schema_files.items():
        schema = load_json(spath)
        Draft202012Validator.check_schema(schema)
        validators[name] = Draft202012Validator(schema)
        print(f"[OK] Schema syntax valid (Draft 2020-12): {spath.relative_to(ROOT)}")

    strategy_examples = [
        EXAMPLES_DIR / "miner_coop.json",
        EXAMPLES_DIR / "raider_aggro.json",
        EXAMPLES_DIR / "nomad_scout.json",
        *sorted((EXAMPLES_DIR / "v2").glob("*.json")),
        *sorted((EXAMPLES_DIR / "champions").glob("*.json")),
    ]
    for template in ("sentinel_fsm", "desert_fsm_miner", "signal_squad_guard"):
        if EXAMPLES_DIR / "v2" / f"{template}.json" not in strategy_examples:
            all_errors.append(f"Missing v2 example: {template}")
    for champion in ("t13_swiss", "t13_llm", "t15_qd_best", "t15_qd_second"):
        if EXAMPLES_DIR / "champions" / f"{champion}.json" not in strategy_examples:
            all_errors.append(f"Missing curated champion: {champion}")
    for sfile in strategy_examples:
        data = load_json(sfile)
        errs = validate_object(validators["strategy"], data, str(sfile.relative_to(ROOT)))
        if isinstance(data, dict):
            errs.extend(check_strategy_semantic_invariants(data, str(sfile.relative_to(ROOT))))
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] Strategy example valid: {sfile.relative_to(ROOT)}")

    match_cfg_file = EXAMPLES_DIR / "sample_match_config.json"
    match_cfg = load_json(match_cfg_file)
    errs = validate_object(validators["match_config"], match_cfg, str(match_cfg_file.relative_to(ROOT)))
    if isinstance(match_cfg, dict):
        errs.extend(check_match_config_semantic_invariants(match_cfg, match_cfg_file))
    if errs:
        all_errors.extend(errs)
    else:
        print(f"[OK] Match config example valid: {match_cfg_file.relative_to(ROOT)}")

    batch_file = EXAMPLES_DIR / "sample_batch_manifest.json"
    batch_cfg = load_json(batch_file)
    errs = validate_object(validators["batch_manifest"], batch_cfg, str(batch_file.relative_to(ROOT)))
    if isinstance(batch_cfg, dict):
        errs.extend(check_batch_manifest_semantic_invariants(batch_cfg, batch_file))
    if errs:
        all_errors.extend(errs)
    else:
        print(f"[OK] Batch manifest example valid: {batch_file.relative_to(ROOT)}")

    replay_file = EXAMPLES_DIR / "sample_replay.jsonl"
    errs = validate_replay_file(validators["replay_frame"], replay_file)
    if errs:
        all_errors.extend(errs)
    else:
        print(f"[OK] Replay example valid: {replay_file.relative_to(ROOT)}")

    gen_stats_file = EXAMPLES_DIR / "sample_generation_stats.json"
    gen_stats_data = load_json(gen_stats_file)
    errs = validate_object(validators["generation_stats"], gen_stats_data, str(gen_stats_file.relative_to(ROOT)))
    if isinstance(gen_stats_data, dict):
        errs.extend(check_generation_stats_semantic_invariants(gen_stats_data, str(gen_stats_file.relative_to(ROOT))))
    if errs:
        all_errors.extend(errs)
    else:
        print(f"[OK] Generation stats example valid: {gen_stats_file.relative_to(ROOT)}")

    bench_file = EXAMPLES_DIR / "sample_benchmark_report.json"
    bench_data = load_json(bench_file)
    errs = validate_object(validators["benchmark_report"], bench_data, str(bench_file.relative_to(ROOT)))
    if isinstance(bench_data, dict):
        errs.extend(check_benchmark_report_semantic_invariants(bench_data, str(bench_file.relative_to(ROOT))))
    if errs:
        all_errors.extend(errs)
    else:
        print(f"[OK] Benchmark report example valid: {bench_file.relative_to(ROOT)}")

    qd_file = EXAMPLES_DIR / "sample_map_elites.json"
    qd_data = load_json(qd_file)
    errs = validate_object(validators["map_elites"], qd_data, str(qd_file.relative_to(ROOT)))
    if isinstance(qd_data, dict):
        errs.extend(check_map_elites_semantic_invariants(qd_data, str(qd_file.relative_to(ROOT))))
    if errs:
        all_errors.extend(errs)
    else:
        print(f"[OK] MAP-Elites example valid: {qd_file.relative_to(ROOT)}")

    if args.replay is not None:
        errs = validate_replay_file(validators["replay_frame"], args.replay)
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] Replay file valid: {args.replay}")

    if args.strategy is not None:
        data = load_json(args.strategy)
        errs = validate_object(validators["strategy"], data, str(args.strategy))
        if isinstance(data, dict):
            errs.extend(check_strategy_semantic_invariants(data, str(args.strategy)))
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] Strategy file valid: {args.strategy}")

    if args.batch_manifest is not None:
        data = load_json(args.batch_manifest)
        errs = validate_object(validators["batch_manifest"], data, str(args.batch_manifest))
        if isinstance(data, dict):
            errs.extend(check_batch_manifest_semantic_invariants(data, args.batch_manifest))
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] Batch manifest file valid: {args.batch_manifest}")

    if args.generation_stats is not None:
        data = load_json(args.generation_stats)
        errs = validate_object(validators["generation_stats"], data, str(args.generation_stats))
        if isinstance(data, dict):
            errs.extend(check_generation_stats_semantic_invariants(data, str(args.generation_stats)))
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] Generation stats file valid: {args.generation_stats}")

    if args.benchmark_report is not None:
        data = load_json(args.benchmark_report)
        errs = validate_object(validators["benchmark_report"], data, str(args.benchmark_report))
        if isinstance(data, dict):
            errs.extend(check_benchmark_report_semantic_invariants(data, str(args.benchmark_report)))
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] Benchmark report file valid: {args.benchmark_report}")

    if args.map_elites is not None:
        data = load_json(args.map_elites)
        errs = validate_object(validators["map_elites"], data, str(args.map_elites))
        if isinstance(data, dict):
            errs.extend(check_map_elites_semantic_invariants(data, str(args.map_elites)))
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] MAP-Elites file valid: {args.map_elites}")

    # Negative smoke checks
    bad_strategy = {
        "schema_version": "1.0.0",
        "id": "Bad ID!",
        "name": "Invalid",
        "generation": -1,
        "parent_ids": [],
        "rules": [],
    }
    if not list(validators["strategy"].iter_errors(bad_strategy)):
        all_errors.append("Negative smoke test failed: invalid strategy was not rejected!")
    else:
        print("[OK] Negative smoke test passed: invalid strategy rejected as expected")

    v1_with_v2_feature = {
        "schema_version": "1.0.0",
        "id": "v1_sneak_v2",
        "name": "Sneaky",
        "generation": 0,
        "parent_ids": [],
        "rules": [
            {
                "id": "r1",
                "priority": 50,
                "weight": 10,
                "conditions": [{"metric": "SELF_STATE", "op": "EQ", "value": 1}],
                "action": {"type": "GUARD", "guard_target": "CURRENT_CELL"},
                "set_state": 1,
            }
        ],
    }
    if not check_strategy_semantic_invariants(v1_with_v2_feature, "v1_sneak_v2"):
        all_errors.append("Negative smoke test failed: v1 strategy with v2 features was not rejected!")
    else:
        print("[OK] Negative smoke test passed: v1 strategy with v2 features rejected as expected")

    bad_benchmark = {
        "schema_version": "1.0.0",
        "run_id": "bad bench!",
        "benchmark_seed": -1,
    }
    if not list(validators["benchmark_report"].iter_errors(bad_benchmark)):
        all_errors.append("Negative smoke test failed: invalid benchmark report was not rejected!")
    else:
        print("[OK] Negative smoke test passed: invalid benchmark report rejected as expected")

    if all_errors:
        print("\nValidation FAILED:", file=sys.stderr)
        for msg in all_errors:
            print(f"  - {msg}", file=sys.stderr)
        return 1

    print("\nAll contract schemas and examples validated successfully.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
