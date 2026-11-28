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
    seen_ids: set[str] = set()
    for rule in strategy.get("rules", []):
        rid = rule.get("id")
        if rid in seen_ids:
            errors.append(f"{label}: duplicate rule id '{rid}'")
        seen_ids.add(rid)
    return errors


def check_match_config_semantic_invariants(config: dict, config_path: Path) -> list[str]:
    errors: list[str] = []
    params = config.get("rules_params", {})
    init_u = params.get("initial_units_per_faction", 6)
    max_u = params.get("max_units_per_faction", 24)
    init_e = params.get("initial_energy", 60)
    max_e = params.get("max_energy", 150)
    repro_cost = params.get("reproduce_cost", 55)
    child_e = params.get("child_initial_energy", 45)

    if init_u > max_u:
        errors.append(f"{config_path.name}: initial_units_per_faction ({init_u}) > max_units_per_faction ({max_u})")
    if init_e > max_e:
        errors.append(f"{config_path.name}: initial_energy ({init_e}) > max_energy ({max_e})")
    if child_e > repro_cost:
        errors.append(f"{config_path.name}: child_initial_energy ({child_e}) > reproduce_cost ({repro_cost})")
    if child_e > max_e:
        errors.append(f"{config_path.name}: child_initial_energy ({child_e}) > max_energy ({max_e})")

    for idx, faction in enumerate(config.get("factions", [])):
        sp = Path(faction["strategy_path"])
        resolved = sp if sp.is_absolute() else (config_path.parent / sp)
        if not resolved.is_file():
            errors.append(f"{config_path.name}: factions[{idx}].strategy_path not found: {resolved}")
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

    parser = argparse.ArgumentParser(description="Validate contract schemas, examples, and optional replay files.")
    parser.add_argument("--replay", type=Path, help="Additional replay.jsonl file to validate against replay_frame.schema.json")
    parser.add_argument("--strategy", type=Path, help="Additional strategy JSON file to validate against strategy.schema.json")
    parser.add_argument(
        "--generation-stats",
        type=Path,
        help="Additional generation_stats.json file to validate against generation_stats.schema.json",
    )
    args = parser.parse_args()

    schema_files = {
        "strategy": CONTRACTS_DIR / "strategy.schema.json",
        "match_config": CONTRACTS_DIR / "match_config.schema.json",
        "replay_frame": CONTRACTS_DIR / "replay_frame.schema.json",
        "generation_stats": CONTRACTS_DIR / "generation_stats.schema.json",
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
    ]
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

    if args.generation_stats is not None:
        data = load_json(args.generation_stats)
        errs = validate_object(validators["generation_stats"], data, str(args.generation_stats))
        if isinstance(data, dict):
            errs.extend(check_generation_stats_semantic_invariants(data, str(args.generation_stats)))
        if errs:
            all_errors.extend(errs)
        else:
            print(f"[OK] Generation stats file valid: {args.generation_stats}")

    # Negative smoke check: ensure invalid strategy is actually rejected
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

    if all_errors:
        print("\nValidation FAILED:", file=sys.stderr)
        for msg in all_errors:
            print(f"  - {msg}", file=sys.stderr)
        return 1

    print("\nAll contract schemas and examples validated successfully.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
