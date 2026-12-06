"""Offline strategy proposal protocol and deterministic reference implementations."""
import json
from abc import ABC, abstractmethod
from copy import deepcopy
from dataclasses import dataclass, field
from random import Random

from .common import schema
from .crossover import crossover
from .rules_defaults import metric_range


@dataclass
class MutationContext:
    report: dict
    lineage_slot: int
    parent: dict | None
    elite_pool: list[dict]
    next_generation: int
    rng: Random
    attempt: int
    previous_errors: list[str]
    unavailable_ids: frozenset[str] = frozenset()


@dataclass
class Proposal:
    candidate: dict | str
    rationale: str
    metadata: dict = field(default_factory=dict)


class BaseStrategist(ABC):
    @abstractmethod
    def propose(self, context: MutationContext) -> Proposal:
        """Return a new candidate. The first parent ID identifies the primary parent."""


def _enum(name):
    return schema("strategy")["$defs"][name]["enum"]


def _adjust(rng, old, low, high, step):
    if low == high:
        return low
    center = min(high, max(low, old))
    return rng.choice([v for v in range(max(low, center-step), min(high, center+step)+1) if v != old])


def _condition(rng, params, v2=False):
    metric = rng.choice(_enum("metric_v2" if v2 else "metric"))
    return {"metric": metric, "op": rng.choice(_enum("operator")),
            "value": rng.randint(*metric_range(metric, params))}


def _action(rng, old=None, v2=False):
    branches = schema("strategy")["$defs"]["action_v2" if v2 else "action"]["oneOf"]
    choices = [b["properties"] for b in branches
               if old is None or b["properties"]["type"]["const"] != old["type"]]
    properties = rng.choice(choices)
    action = {"type": properties["type"]["const"]}
    for key, spec in properties.items():
        if "$ref" in spec:
            action[key] = rng.choice(_enum(spec["$ref"].split("/")[-1]))
    return action


def _unused_id(taken):
    return next(f"rule_{n}" for n in range(len(taken) + 1) if f"rule_{n}" not in taken)


def available_id(stem, unavailable):
    sid = stem
    suffix = 0
    while sid in unavailable:
        suffix += 1
        sid = f"{stem}_{suffix}"
    return sid


def select_donor(context, donors):
    niches = context.report.get("niches", [])
    candidates = {s["id"]: s for s in donors}
    occupied = [cell for cell in niches if cell[2] in candidates]
    if not occupied:
        return context.rng.choice(donors)
    origins = [(x, y) for x, y, sid, _ in niches if sid == context.parent["id"]]
    ranked = sorted(occupied, key=lambda cell: cell[3])
    weights = [rank * (1 + min((abs(x-a) + abs(y-b) for a, b in origins), default=0))
               for rank, (x, y, _, _) in enumerate(ranked, 1)]
    draw = context.rng.randrange(sum(weights))
    for cell, weight in zip(ranked, weights):
        draw -= weight
        if draw < 0:
            return candidates[cell[2]]


class RandomMutator(BaseStrategist):
    def propose(self, context):
        parent, rng = context.parent, context.rng
        params = context.report.get("rules_params")
        v2 = parent["schema_version"] == "2.0.0"
        rate = context.report.get("crossover_rate", 0)
        if rate and rng.random() < rate:
            donors = [s for s in context.elite_pool if s["id"] != parent["id"] and s["rules"] != parent["rules"]]
            if donors:
                donor = select_donor(context, donors)
                hits = context.report.get("parent_hits", {})
                child = crossover(parent, donor, hits.get(parent["id"]), hits.get(donor["id"]))
                if hits:
                    rationale = f"按实战命中保留 {parent['id']} 与 {donor['id']} 的核心规则"
                else:
                    rationale = f"组合 {parent['id']} 的高优先级规则与 {donor['id']} 的中低优先级规则"
                stem = f"s{context.lineage_slot}_g{context.next_generation:02d}"
                child.update(id=available_id(stem, context.unavailable_ids | set(child["parent_ids"])),
                             generation=context.next_generation, rationale=rationale)
                return Proposal(child,rationale,{"origin":"crossover"})
        child = deepcopy(parent)
        rules = child["rules"]
        parents = [parent["id"]]
        touched, notes = set(), []
        for _ in range(rng.randint(1, 2)):
            available = [r for r in rules if r["id"] not in touched]
            options = []
            if available:
                rule = rng.choice(available)
                conditions = rule["conditions"]
                options.extend(["调整权重或优先级", "切换动作"])
                if v2:
                    options.extend(["设置状态","设置寄存器","编辑 OR 组"])
                if conditions:
                    options.extend(["调整条件", "删除条件"])
                if len(conditions) < 8:
                    options.append("添加条件")
                if len(rules) > 1:
                    options.append("删除规则")
            if len(rules) < 32:
                options.append("新增规则")
                if any(v2 or e["schema_version"] == "1.0.0" for e in context.elite_pool):
                    options.append("引入精英规则")
            op = rng.choice(options)
            if op in ("新增规则", "引入精英规则"):
                taken = touched | {r["id"] for r in rules}
                if op == "新增规则":
                    rule = {"id": _unused_id(taken), "priority": rng.randrange(101),
                            "weight": rng.randint(1, 100), "conditions": [], "action": _action(rng, v2=v2)}
                else:
                    pool = [e for e in context.elite_pool if v2 or e["schema_version"] == "1.0.0"]
                    elite = select_donor(context, pool)
                    rule = deepcopy(rng.choice(elite["rules"]))
                    if rule["id"] in taken:
                        rule["id"] = _unused_id(taken)
                    if elite["id"] not in parents:
                        parents.append(elite["id"])
                rules.append(rule)
            elif op == "删除规则":
                rules.remove(rule)
            elif op == "切换动作":
                rule["action"] = _action(rng, rule["action"], v2)
            elif op == "调整权重或优先级":
                key = rng.choice(["weight", "priority"])
                rule[key] = _adjust(rng, rule[key], int(key == "weight"), 100, 10)
            elif op == "添加条件":
                conditions.append(_condition(rng, params, v2))
            elif op == "设置状态":
                rule["set_state"] = rng.randrange(8)
            elif op == "设置寄存器":
                rule["set_reg"] = rng.randint(-100,1000)
            elif op == "编辑 OR 组":
                groups = rule.setdefault("condition_groups", [])
                group = [_condition(rng, params, True) for _ in range(rng.randint(1,3))]
                if len(groups) < 4:
                    groups.append(group)
                else:
                    groups[rng.randrange(4)] = group
            elif op == "删除条件":
                conditions.pop(rng.randrange(len(conditions)))
            else:
                cond = rng.choice(conditions)
                if rng.randrange(2):
                    cond["op"] = rng.choice([v for v in _enum("operator") if v != cond["op"]])
                else:
                    low, high = metric_range(cond["metric"], params)
                    cond["value"] = _adjust(rng, cond["value"], low, high, 5)
            touched.add(rule["id"])
            notes.append(f"{op}（{rule['id']}）")
        rationale = "，".join(notes)
        stem = f"s{context.lineage_slot}_g{context.next_generation:02d}"
        child.update(id=available_id(stem, context.unavailable_ids | set(parents)),
                     generation=context.next_generation, parent_ids=parents, rationale=rationale)
        return Proposal(child, rationale)


class FaultInjectingStrategist(BaseStrategist):
    MODES = ("broken_json", "priority", "duplicate_id", "empty_rules", "reserved",
             "unknown_action", "extra_field", "invalid_move", "exception")

    def __init__(self, wrapped, mode, failures=None):
        if mode not in self.MODES or failures is not None and failures < 0:
            raise ValueError("unknown fault mode or negative failure count")
        self.wrapped, self.mode, self.failures = wrapped, mode, failures

    def propose(self, context):
        proposal = self.wrapped.propose(context)
        if self.failures is not None and context.attempt > self.failures:
            return proposal
        if self.mode == "exception":
            raise RuntimeError("injected strategist exception")
        if self.mode == "broken_json":
            return Proposal('{"rules":', "注入损坏 JSON")
        s = deepcopy(proposal.candidate)
        if isinstance(s, str):
            s = json.loads(s)
        rule = s["rules"][0]
        if self.mode == "duplicate_id":
            if len(s["rules"]) == 1:
                s["rules"].append(deepcopy(rule))
            else:
                s["rules"][1]["id"] = rule["id"]
        elif self.mode == "priority":
            rule["priority"] = 999
        elif self.mode == "reserved":
            rule["id"] = "__newborn__"
        elif self.mode == "empty_rules":
            s["rules"] = []
        elif self.mode == "unknown_action":
            rule["action"] = {"type": "WARP"}
        elif self.mode == "extra_field":
            s["unexpected"] = True
        elif self.mode == "invalid_move":
            rule["action"] = {"type": "MOVE", "move_target": "RANDOM_WALK", "signal_type": "HELP"}
        return Proposal(s, f"故障注入 {self.mode}")
