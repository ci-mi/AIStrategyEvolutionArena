"""Strict candidate admission. Engine config preflight is managed by tournament."""
import json
from dataclasses import dataclass
from decimal import Decimal

from .common import schema, validator


@dataclass
class ValidationResult:
    valid: bool
    strategy: dict | None
    errors: list[str]


def _number(token, *, integer_token=False):
    value = Decimal(token)
    if integer_token or not value.is_finite() or value != value.to_integral_value():
        raise ValueError(f"expected a finite integer, got {token}")
    # Bound expansion for object APIs. The migration CLI preserves large exponents as text.
    if value and value.adjusted() >= 4300:
        raise ValueError(f"number too large: {token}")
    return int(value)


def _keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def format_error(err):
    prefix = f"schema @ {err.json_path}: "
    if err.validator in ("minimum", "maximum"):
        lo, hi = err.schema.get("minimum", "-inf"), err.schema.get("maximum", "+inf")
        return prefix + f"expected integer in [{lo}, {hi}], got {err.instance!r}"
    if err.validator == "enum":
        return prefix + f"expected one of {err.validator_value}, got {err.instance!r}"
    if err.validator == "oneOf" and list(err.path)[-1:] == ["action"]:
        defs = schema("strategy")["$defs"]
        action = err.instance if isinstance(err.instance, dict) else {}
        branches = err.validator_value
        matching = [b for b in branches if b["properties"]["type"]["const"] == action.get("type")]
        if not matching:
            types = sorted({b["properties"]["type"]["const"] for b in branches})
            return prefix + f"expected action type in {types}, got {err.instance!r}"
        if action.get("type") in ("MOVE", "GUARD"):
            target = "move_target" if action["type"] == "MOVE" else "guard_target"
            selected = [b for b in matching if action.get(target) in
                        defs[b["properties"][target]["$ref"].split("/")[-1]]["enum"]]
            matching = selected or matching
        descriptions = []
        for branch in matching:
            enums = {k: defs[v["$ref"].split("/")[-1]]["enum"]
                     for k, v in branch["properties"].items() if "$ref" in v}
            descriptions.append(f"required={branch['required']}, allowed={list(branch['properties'])}, enums={enums}")
        return prefix + " or ".join(descriptions) + f", got {err.instance!r}"
    return prefix + err.message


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
            errors = [format_error(err)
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
                    if obj["schema_version"] == "1.0.0":
                        extras = set(rule) & {"condition_groups","set_state","set_reg"}
                        if extras or rule["action"]["type"] in ("FOLLOW","GUARD") or any(
                                c["metric"] not in schema("strategy")["$defs"]["metric"]["enum"] for c in rule["conditions"]):
                            errors.append(f"semantic @ rules[{idx}]: v2 features require schema_version 2.0.0")
                # Python regex '$' can match immediately before a final newline.
                ids = [obj["id"], *obj["parent_ids"], *seen]
                if any(rid.endswith("\n") for rid in ids):
                    errors.append("semantic: newline in identifier")
            return ValidationResult(not errors, None if errors else obj, errors)
        except (ValueError, TypeError, RecursionError, OverflowError, ArithmeticError) as exc:
            return ValidationResult(False, None, [f"JSON: {exc}"])
