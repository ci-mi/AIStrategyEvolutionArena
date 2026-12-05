"""Assemble LLM proposals without repairing tactical data."""
import json
from functools import partial
from copy import deepcopy

from .strategist import available_id
from .validator import StrategyGatekeeper, _keys, _number


def parse_object(raw, *, integer_tokens=False):
    try:
        if isinstance(raw, dict):
            raw = json.dumps(raw, ensure_ascii=False, allow_nan=False)
        obj = json.loads(raw, object_pairs_hook=_keys, parse_float=partial(_number, integer_token=integer_tokens),
                         parse_constant=_number)
    except (ValueError, ArithmeticError) as exc:
        raise ValueError(f"JSON: {exc}") from exc
    if not isinstance(obj, dict):
        raise ValueError("JSON: expected an object")
    return obj


def check_keys(obj, allowed):
    if not isinstance(obj, dict) or obj.keys() - allowed:
        raise ValueError(f"expected object with allowed keys={sorted(allowed)}, got {obj!r}")


def candidate_id(ctx):
    banned = ctx.unavailable_ids | {r["strategy_id"] for r in ctx.report["standings"]}
    return available_id(f"s{ctx.lineage_slot}_g{ctx.next_generation:02d}", banned)


def assemble(ctx, obj):
    parent = ctx.parent
    obj.update(schema_version=parent["schema_version"], id=candidate_id(ctx), generation=ctx.next_generation)
    if obj.get("name", "") == "":
        obj["name"] = parent["name"]
    if "tags" in parent:
        obj.setdefault("tags", deepcopy(parent["tags"]))
    parents = obj.get("parent_ids", [])
    if not isinstance(parents, list) or not all(isinstance(s, str) for s in parents):
        raise ValueError("parent_ids: expected list of strategy IDs")
    allowed = {e["id"] for e in ctx.elite_pool} - {parent["id"]}
    others = list(dict.fromkeys(s for s in parents if s != parent["id"]))
    if set(others) - allowed:
        raise ValueError(f"parent_ids/inspired_by invalid: got {others!r}; allowed={sorted(allowed)}")
    obj["parent_ids"] = [parent["id"], *others]
    result = StrategyGatekeeper().validate(obj)
    if not result.valid:
        raise ValueError(" | ".join(result.errors))
    if obj["rules"] == parent["rules"]:
        raise ValueError(f"unchanged primary parent rules: expected a rule change to {parent['id']!r}")
    return result.strategy


def assemble_full_candidate(ctx, raw):
    obj = parse_object(raw)
    parents = obj.get("parent_ids")
    if isinstance(parents, list) and parents:
        # The first position is owned by Python. Preserve a known elite if the model
        # put it first, and validate every explicitly supplied secondary source.
        elite_ids = [e["id"] for e in ctx.elite_pool]
        if parents[0] not in elite_ids:
            parents[0] = ctx.parent["id"]
    if isinstance(obj.get("rationale"), str):
        obj["rationale"] = obj["rationale"][:1000]
    return assemble(ctx, obj)


def apply_patch(ctx, raw):
    patch = parse_object(raw, integer_tokens=True)
    if "rules" in patch and "operations" not in patch:
        raise ValueError("当前为 patch 补丁协议，请输出 {rationale, operations:[...]} 而非完整 rules 数组")
    check_keys(patch, {"name", "tags", "inspired_by", "rationale", "operations"})
    rationale = patch.get("rationale")
    if not isinstance(rationale, str) or not rationale.strip():
        raise ValueError("rationale: expected nonempty string")
    ops = patch.get("operations")
    if not isinstance(ops, list) or not 1 <= len(ops) <= 8:
        got = len(ops) if isinstance(ops, list) else type(ops).__name__
        raise ValueError(f"operations: expected list of 1..8 operations, got {got}")
    rules = deepcopy(ctx.parent["rules"])
    for operation in ops:
        op = operation.get("op") if isinstance(operation, dict) else None
        ids = [r["id"] for r in rules]
        if op == "add":
            check_keys(operation, {"op", "rule"})
            rule = operation.get("rule")
            if not isinstance(rule, dict) or not isinstance(rule.get("id"), str):
                raise ValueError("add: expected rule with string id")
            rid = rule["id"]
            if rid in ids:
                raise ValueError(f"规则 {rid!r} 已存在，请改用 op=modify 或更换新 id")
            if rid in ("__newborn__", "__fallback_idle__"):
                raise ValueError(f"reserved rule id {rid!r}")
            result = StrategyGatekeeper().validate(dict(ctx.parent, rules=[rule]))
            if not result.valid:
                raise ValueError(" | ".join(result.errors))
            rules.append(rule)
        elif op in ("remove", "modify"):
            fields = {"priority", "weight", "conditions", "action"} if op == "modify" else set()
            if op == "modify" and ctx.parent["schema_version"] == "2.0.0":
                fields.update(("condition_groups", "set_state", "set_reg"))
            check_keys(operation, {"op", "rule_id"} | fields)
            rid = operation.get("rule_id")
            if rid not in ids:
                raise ValueError(f"rule_id {rid!r} unavailable; allowed={ids!r}")
            index = ids.index(rid)
            if op == "remove":
                rules.pop(index)
            else:
                updates = {k: operation[k] for k in fields if k in operation}
                if not updates:
                    raise ValueError(f"modify: expected at least one field in {sorted(fields)}")
                rules[index].update(updates)
                result = StrategyGatekeeper().validate(dict(ctx.parent, rules=[rules[index]]))
                if not result.valid:
                    raise ValueError(" | ".join(result.errors))
        else:
            raise ValueError(f"expected op in ['add', 'remove', 'modify'], got {op!r}")
    obj = {"tags": patch["tags"]} if "tags" in patch else {}
    if isinstance(patch.get("name"), str) and patch["name"].strip():
        obj["name"] = patch["name"][:64]
    obj.update(rationale=rationale[:1000], rules=rules, parent_ids=patch.get("inspired_by", []))
    return assemble(ctx, obj)
