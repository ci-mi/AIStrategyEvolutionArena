"""Exercise the public CLI with the real input contracts and small mutations."""

import copy
from decimal import Decimal
import json
from pathlib import Path
import sys
import subprocess
import tempfile


def main():
    exe, sample = (Path(arg).resolve() for arg in sys.argv[1:])
    base = json.loads(sample.read_text(encoding="utf-8"))
    source = sample.parent / base["factions"][0]["strategy_path"]
    strategy = json.loads(source.read_text(encoding="utf-8"))
    checks = 0

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        cfg_path = root / "match.json"
        strategy_path = root / "策略.json"
        base["factions"] = [{"strategy_path": strategy_path.name}] * 2

        def write(path, obj):
            path.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")

        def check(label, expected, *args):
            nonlocal checks
            result = subprocess.run(
                [str(exe), "--config", str(cfg_path), *args],
                capture_output=True,
                cwd=sample.parent,
            )
            if result.returncode != expected or (expected != 0 and not result.stderr.strip()):
                raise AssertionError(f"{label}: expected {expected}, got "
                                     f"{result.returncode}, stderr={result.stderr!r}")
            checks += 1

        write(strategy_path, strategy)
        write(cfg_path, base)
        check("validate and resolve Unicode strategy relative to match file", 0, "--validate-only")
        # These literals exercise the exact source number, without Python float conversion.
        max_seed = 2**64 - 1
        for literal, value in [("0", 0), (str(2**63), 2**63), (str(max_seed), max_seed),
                               (f"{max_seed}.000", max_seed), ("100e-2", 1),
                               ("-0.00e999", 0)]:
            raw = json.dumps({**base, "seed": "numeric_seed",
                              "rules_params": {"max_ticks": 10}})
            cfg_path.write_text(raw.replace('"numeric_seed"', literal), encoding="utf-8")
            replay = root / "replay.jsonl"
            check(f"seed {literal}", 0, "--replay-out", str(replay))
            with replay.open(encoding="utf-8") as stream:
                header = json.loads(stream.readline())
            if header["seed"] != value:
                raise AssertionError(f"{literal} became {header['seed']}")
            if [f["color_hint"] for f in header["factions"]] != ["#2E86AB", "#D64933"]:
                raise AssertionError("default palette does not follow faction order")

        # Every field in the authoritative partial-parameter schema must round-trip
        # into the replay's complete, resolved parameter object.
        contract_dir = sample.parent.parent
        schema = json.loads((contract_dir / "match_config.schema.json").read_text(encoding="utf-8"))
        fields = schema["$defs"]["rules_params_partial"]["properties"]
        overrides = {key: field.get("minimum", False) for key, field in fields.items()}
        write(cfg_path, {**base, "rules_params": overrides})
        replay = root / "complete.jsonl"
        check("round-trip all explicit parameter values", 0, "--replay-out", str(replay))
        with replay.open(encoding="utf-8") as stream:
            params = json.loads(stream.readline())["rules_params"]
        if params != overrides:
            raise AssertionError(f"expected {overrides}, got {params}")

        for literal in ["-1", str(2**64), "1e9999", "false", "0.01",
                        "18446744073709551615.000001", "1e", "00"]:
            raw = json.dumps({**base, "seed": "numeric_seed"})
            cfg_path.write_text(raw.replace('"numeric_seed"', literal), encoding="utf-8")
            check(f"reject seed {literal}", 3, "--validate-only")

        # Compare the original number lexeme to Python's independent JSON lexer
        # and exact decimal arithmetic, including malformed token boundaries.
        numeric_tokens = [
            "-0", "1e+00", "2.000", "200e-2", "0e-999999", "1.0e+18",
            "184467440737095516150e-1", "184467440737095516160e-1", "1.00000000000000001",
            "+0", "01.0", "-00", "--0", "- 0", "-.1", ".0", "0.", "1.e2",
            "0e", "1e+-0", "1Ee3", "0x0", "0_0", "1 0", "0false", "1+1",
            "٠", "０", "NaN", "Infinity", "-Infinity", '"1"', "null",
        ]
        for token in numeric_tokens:
            try:
                number = json.loads(token, parse_int=Decimal, parse_float=Decimal,
                                    parse_constant=lambda _: None)
                accepted = (isinstance(number, Decimal) and 0 <= number <= max_seed
                            and number == number.to_integral_value())
            except json.JSONDecodeError:
                accepted = False
            raw = json.dumps({**base, "seed": "numeric_seed"})
            cfg_path.write_text(raw.replace('"numeric_seed"', token), encoding="utf-8")
            check(f"numeric token {token}", 0 if accepted else 3, "--validate-only")

        def changed(obj, keys, replacement):
            out = copy.deepcopy(obj)
            parent = out
            for key in keys[:-1]:
                parent = parent[key]
            parent[keys[-1]] = replacement
            return out

        config_cases = [
            (["extra"], 1), (["schema_version"], "2.0"), (["match_id"], "甲" * 65),
            (["rules_params", "unknown"], 1), (["rules_params", "map_width"], 15),
            (["rules_params", "max_ticks"], 5001), (["rules_params", "signal_ttl"], True),
            (["rules_params", "stop_on_last_faction_standing"], 1),
            (["rules_params"], {"max_units_per_faction": 5}),
            (["rules_params"], {"max_energy": 50}),
            (["rules_params"], {"reproduce_cost": 44}),
            (["rules_params"], {"max_energy": 40, "initial_energy": 30}),
            (["factions"], [{}]), (["factions"], [{}] * 7),
            (["factions", 0, "label"], ""), (["factions", 0, "color_hint"], "#fffffx"),
            (["factions", 0, "unknown"], True),
        ]
        for keys, value in config_cases:
            write(cfg_path, changed(base, keys, value))
            check(f"config {keys} = {value}", 3, "--validate-only")

        write(cfg_path, base)
        first = strategy["rules"][0]
        strategy_cases = [
            (["unknown"], 0), (["id"], "Bad id"), (["name"], "😀" * 65),
            (["generation"], -1), (["parent_ids"], ["a"]), (["tags"], ["a"] * 9),
            (["rules"], []), (["rules"], [first] * 2),
            (["rules", 0, "id"], " "), (["rules", 0, "priority"], 101),
            (["rules", 0, "weight"], 0), (["rules", 0, "unknown"], 1),
            (["rules", 0, "conditions"], [{"op": "EQ", "value": 1}]),
            (["rules", 0, "conditions"], [{"metric": "TICK", "op": "BAD", "value": 0}]),
            (["rules", 0, "conditions"], [{"metric": "BAD", "op": "EQ", "value": 0}]),
            (["rules", 0, "conditions"], [{"metric": "TICK", "op": "EQ", "value": 10001}]),
            (["rules", 0, "action"], {"type": "ATTACK"}),
            (["rules", 0, "action"], {"type": "ATTACK", "attack_target": "WEAKEST"}),
            (["rules", 0, "action"], {"type": "BROADCAST", "signal_type": "BAD"}),
            (["rules", 0, "action"], {"type": "IDLE", "signal_type": "HELP"}),
            (["rules", 0, "action"], {"type": "MOVE", "move_target": "RANDOM_WALK",
                                       "signal_type": "HELP"}),
            (["rules", 0, "action"], {"type": "MOVE", "move_target": "INVALID"}),
        ]
        for keys, value in strategy_cases:
            write(strategy_path, changed(strategy, keys, value))
            check(f"strategy {keys} = {value}", 3, "--validate-only")

        write(strategy_path, {**strategy, "generation": 10**500, "name": "😀" * 64})
        check("accept unbounded generation and 64 Unicode code points", 0, "--validate-only")
        strategy_path.write_bytes(b'{"broken":')
        check("malformed strategy", 3, "--validate-only")
        cfg_path.write_bytes(b"{} trailing")
        check("malformed config", 3, "--validate-only")
        cfg_path.write_bytes(json.dumps(base).encode() + b"\x00garbage")
        check("NUL before trailing data", 3, "--validate-only")
        write(cfg_path, {**base, "factions": [{"strategy_path": "missing.json"}] * 2})
        check("missing referenced file", 2, "--validate-only")

    print(f"{checks} CLI contract cases passed")


if __name__ == "__main__":
    main()
