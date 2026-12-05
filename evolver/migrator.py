"""Lossless 1.0 -> 2.0 strategy migration shared by the CLI and evolution loop."""
import argparse
import json
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

from .common import write_text
from .validator import StrategyGatekeeper, _keys, _number


def migrate_v1_to_v2(strategy: dict) -> dict:
    result = StrategyGatekeeper().validate(strategy)
    if not result.valid:
        raise ValueError(" | ".join(result.errors))
    gene = result.strategy
    if gene["schema_version"] == "1.0.0":
        gene["schema_version"] = "2.0.0"
        for rule in gene["rules"]:
            if rule["conditions"]:
                rule["condition_groups"] = [rule["conditions"]]
                rule["conditions"] = []
    return gene


def migrate_text(raw):
    # Keep the unbounded metadata integer compact even for exponent notation.
    doc = json.loads(raw, parse_int=Decimal, parse_float=Decimal, object_pairs_hook=_keys)
    if not isinstance(doc, dict):
        raise ValueError("expected a strategy object")
    generation = doc.get("generation")
    if (not isinstance(generation, Decimal) or not generation.is_finite()
            or generation < 0 or generation != generation.to_integral_value()):
        raise ValueError("generation must be a nonnegative integer")
    doc["generation"] = 0
    gene = migrate_v1_to_v2(json.dumps(doc, default=lambda n: _number(str(n)), allow_nan=False))
    gene["generation"] = None
    text = json.dumps(gene, ensure_ascii=False, indent=2)
    return text.replace('"generation": null', '"generation": ' + str(generation), 1) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("strategy", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    try:
        if args.out and args.out.resolve() == args.strategy.resolve():
            raise ValueError("输入和输出路径必须不同")
        result = migrate_text(args.strategy.read_bytes().decode("utf-8-sig"))
        if args.out:
            write_text(args.out, result)
        else:
            sys.stdout.buffer.write(result.encode("utf-8"))
    except (ValueError, OSError, InvalidOperation, OverflowError) as exc:
        parser.exit(3, str(exc) + "\n")


if __name__ == "__main__":
    main()
