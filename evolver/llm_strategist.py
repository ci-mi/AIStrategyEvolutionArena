"""Report-driven proposals and per-generation transport audit."""
import json
import re
from pathlib import Path

from .common import schema, write_json
from .llm_client import redact
from .rules_defaults import resolved_rules_params
from .strategist import BaseStrategist, Proposal, RandomMutator, available_id
from .validator import _keys, _number


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def system_prompt(rules_params=None):
    p = resolved_rules_params(rules_params)
    defs = schema("strategy")["$defs"]
    enums = [key + "=" + "|".join(spec["enum"]) for key, spec in defs.items() if "enum" in spec]
    actions = []
    for branch in defs["action"]["oneOf"]:
        fields = []
        for name, spec in branch["properties"].items():
            value = spec.get("const") or spec["$ref"].split("/")[-1]
            optional = "?" if name not in branch["required"] else ""
            fields.append(f"{name}{optional}={value}")
        actions.append(",".join(fields))
    return "\n".join([
        f"你是竞技场策略师。每 Tick 代谢{p['upkeep_cost']}，新生当 Tick 豁免。"
        f"移动/采集/攻击/广播分别耗{p['move_cost']}/{p['harvest_cost']}/{p['attack_cost']}/{p['broadcast_cost']}，"
        f"能量达{p['reproduce_threshold']}可繁殖，成功耗{p['reproduce_cost']}。"
        f"击杀赏金{p['kill_bounty']}分给攻击者，仅存活者到账；尸体掉落受击前能量一半，"
        f"上限{p['corpse_drop_max']}且受格容量限制。公开广播敌我均能听见。终分=存活数×100+总存活能量+击杀×30+总采集量整除10"
        "+淘汰终局存活奖励500。优先级最高的可行规则按权重抽取。以本局参数覆盖默认值。",
        "规则1..32条，id 唯一且禁用 __newborn__/__fallback_idle__，priority 0..100，weight 1..100，"
        "conditions 至多8个 {metric,op,value}，value 为 -1000..10000 整数。对象禁止额外字段。",
        *enums, "action 仅接受以下字段组合（? 为可选，additionalProperties:false）", *actions])


def messages_for(ctx):
    parent = ctx.parent
    standings = ctx.report["standings"]
    fields = ("rank", "lineage_slot", "strategy_id", "avg_score", "win_rate", "total_kills", "total_deaths",
              "total_births", "total_harvested", "total_attacks", "total_broadcasts", "avg_alive_units", "avg_lifespan_ticks")
    current = next(r for r in standings if r["lineage_slot"] == ctx.lineage_slot)
    elites = [e for e in ctx.elite_pool if e["id"] != parent["id"]]
    banned = sorted(ctx.unavailable_ids | {s["strategy_id"] for s in standings})
    sid = available_id(f"s{ctx.lineage_slot}_g{ctx.next_generation:02d}", banned)
    behavior = ctx.report["behavior"][parent["id"]]
    lines = [
        "仅输出一个策略 JSON 对象，schema_version=1.0.0。增删改至少一条主父代规则。"
        "用不超过1000字的中文 rationale 说明本代弱点和改动。parent_ids 首位为主父代，其余仅限给定精英。",
        "目标=" + compact(dict(generation=ctx.next_generation, lineage_slot=ctx.lineage_slot, id=sid, unavailable_ids=banned)),
        "排行列=名次,槽位,策略ID,均分,胜率,击杀,死亡,繁殖,采集,攻击,广播,平均存活数,平均寿命(Tick)",
        compact([[r[k] for k in fields] for r in standings]),
        "参数覆盖=" + compact(ctx.report.get("rules_params", {})),
        "主父代=" + compact(parent),
        "高频前5=" + compact([[r["id"], r["hits"]] for r in behavior["top_rules"]]),
        "休眠=" + compact(behavior["dormant_rules"]),
        "__fallback_idle__占比=" + str(round(behavior["fallback_idle_ratio"], 4)),
        "死亡热区(4×4行优先)=" + compact(current["death_heatmap_buckets"]),
        "精英规则列=id,priority,weight,条件(metric/op/value),action",
    ]
    for elite in elites:
        lines.append(elite["id"])
        for rule in elite["rules"]:
            conditions = "&".join(f"{c['metric']} {c['op']} {c['value']}" for c in rule["conditions"])
            action = rule["action"]
            action_fields = [action[k] for k in ("type", "attack_target", "move_target", "signal_type") if k in action]
            lines.append(f"{rule['id']} {rule['priority']} {rule['weight']} [{conditions}] {' '.join(action_fields)}")
    if ctx.attempt > 1 and ctx.previous_errors:
        lines.extend(["previous_errors 逐条定向修复：", *ctx.previous_errors])
    return [dict(role="system", content=system_prompt(ctx.report.get("rules_params"))), dict(role="user", content="\n".join(lines))]


def extract(text):
    # Only strip wrappers outside the JSON object; rationale strings may contain markup.
    text = text.strip()
    while text.startswith("<think>") and "</think>" in text:
        text = text.split("</think>", 1)[1].strip()
    match = re.fullmatch(r"`{3}(?:json)?\s*(.*?)\s*`{3}", text, re.I | re.S)
    return match[1] if match else text


class LLMStrategist(BaseStrategist):
    def __init__(self, client, root):
        self.client = client
        self.root = Path(root)
        self.usage = dict(total_requests=0, successes=0, transport_errors=0, budget_blocks=0, endpoint_blocks=0,
                          prompt_tokens=0, completion_tokens=0, total_tokens=0, total_latency_ms=0)

    def checkpoint(self):
        n = self.usage["total_requests"]
        write_json(self.root / "llm_usage.json",
                   dict(self.usage, avg_latency_ms=self.usage["total_latency_ms"] / n if n else 0))

    def record(self, ctx, row):
        trace = self.root / f"gen_{ctx.next_generation:03d}" / "llm_trace.jsonl"
        trace.parent.mkdir(parents=True, exist_ok=True)
        record = dict(generation=ctx.next_generation, lineage_slot=ctx.lineage_slot, attempt=ctx.attempt, **row)
        with trace.open("a", encoding="utf-8", newline="\n") as fp:
            fp.write(compact(record) + "\n")
        status = row["status"]
        self.usage["total_requests"] += status in ("success", "transport_error")
        counter = {"success": "successes", "budget_blocked": "budget_blocks",
                   "endpoint_blocked": "endpoint_blocks", "transport_error": "transport_errors"}
        self.usage[counter[status]] += 1
        for field in ("prompt_tokens", "completion_tokens", "total_tokens"):
            self.usage[field] += row[field]
        self.usage["total_latency_ms"] += row["latency_ms"]

    def propose(self, context):
        content, finish = self.client.complete(messages_for(context), lambda row: self.record(context, row))
        if finish == "length":
            raise ValueError("输出被 max_tokens 截断（finish_reason=length）")
        key = self.client.config.api_key
        text = extract(content)
        rationale = ""
        try:
            obj = json.loads(text, object_pairs_hook=_keys, parse_float=_number, parse_constant=_number)
        except (ValueError, ArithmeticError, RecursionError):
            obj = None
        if key and (key in text or key in compact(obj)):
            raise ValueError("模型输出包含凭据，候选已拦截")
        if isinstance(obj, dict) and isinstance(obj.get("rationale"), str):
            rationale = obj["rationale"][:1000]
            if rationale != obj["rationale"]:
                obj["rationale"] = rationale
                text = compact(obj)
        return Proposal(text, rationale, {"origin": "llm"})

    def safe_error(self, text):
        return redact(text, self.client.config.api_key)


class HybridStrategist(BaseStrategist):
    def __init__(self, llm, slots=None):
        self.llm, self.slots, self.random = llm, slots, RandomMutator()

    def propose(self, context):
        slots = self.slots
        if slots is None:
            slots = {context.report["standings"][-1]["lineage_slot"]}
        if context.lineage_slot in slots:
            return self.llm.propose(context)
        proposal = self.random.propose(context)
        proposal.metadata["origin"] = "mutated"
        return proposal

    def checkpoint(self):
        self.llm.checkpoint()

    def safe_error(self, text):
        return self.llm.safe_error(text)
