"""Strict candidate admission. Engine config preflight is managed by tournament."""
import json
from dataclasses import dataclass
from decimal import Decimal

from .common import validator


@dataclass
class ValidationResult:
    valid: bool
    strategy: dict | None
    errors: list[str]


def _number(token):
    value = Decimal(token)
    if not value.is_finite() or value != value.to_integral_value():
        raise ValueError(f"expected a finite integer, got {token}")
    if value.adjusted() > 308:
        raise ValueError(f"number too large: {token}")
    return int(value)


def _keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


class StrategyGatekeeper:
    def validate(self, candidate) -> ValidationResult:
        try:
            if isinstance(candidate, bytes):
                candidate = candidate.decode("utf-8")
            if isinstance(candidate, dict):
                raw = json.dumps(candidate, ensure_ascii=False, allow_nan=False)
            elif isinstance(candidate, str):
                raw = candidate
            else:
                raise ValueError("expected JSON text or object")
            obj = json.loads(raw, parse_float=_number, parse_constant=_number, object_pairs_hook=_keys)
            if not isinstance(obj, dict):
                raise ValueError("root must be an object")
            # Escaped lone surrogates parse in Python but cannot be serialized to UTF-8.
            json.dumps(obj, ensure_ascii=False).encode("utf-8")
            errors = [f"schema @ {err.json_path}: {err.message}"
                      for err in validator("strategy").iter_errors(obj)]
            if not errors:
                seen = set()
                for idx, rule in enumerate(obj["rules"]):
                    rid = rule["id"]
                    if rid in seen:
                        errors.append(f"semantic @ rules[{idx}].id: duplicate rule id {rid!r}")
                    if rid in ("__newborn__", "__fallback_idle__"):
                        errors.append(f"semantic @ rules[{idx}].id: reserved rule id {rid!r}")
                    seen.add(rid)
                # Python regex '$' can match immediately before a final newline.
                ids = [obj["id"], *obj["parent_ids"], *seen]
                if any(rid.endswith("\n") for rid in ids):
                    errors.append("semantic: newline in identifier")
            return ValidationResult(not errors, None if errors else obj, errors)
        except (ValueError, TypeError, RecursionError, OverflowError, ArithmeticError) as exc:
            return ValidationResult(False, None, [f"JSON: {exc}"])

