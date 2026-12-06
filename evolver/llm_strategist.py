"""Report-driven proposals and per-generation transport audit."""
import json
import re
from pathlib import Path
from decimal import Decimal, ROUND_HALF_UP, localcontext

from .common import schema, write_json
from .llm_client import redact
from .rules_defaults import resolved_rules_params
from .strategist import BaseStrategist, Proposal, RandomMutator
from .memory import LineageMemory
from .rule_patch import apply_patch, assemble_full_candidate, candidate_id, parse_object


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def tactical_focus(p):
    if p["upkeep_cost"] >= 2 and p["resource_cluster_count"] <= 3:
        return "资源荒漠中远距离逐矿容易耗尽能量。优先利用脚下矿脉，按能量滞回切换采集与撤离。"
    if p["broadcast_cost"] == 0 and p["signal_radius"] >= 20:
        return "免费广域广播也会暴露矿点。用状态限制重复广播，听到己方召集后再派护卫靠近。"
    if p["initial_units_per_faction"] >= 15:
        return "大军团出生密集，通路与矿点容易拥堵。让分散的小队优先占矿，避免全员跟随同一友军。"
    return "均衡地图上优先保住采集与繁殖循环。让邻敌守卫或低能撤离接替盲目游走。"


def system_prompt(rules_params=None, protocol="patch", version="1.0.0"):
    p = resolved_rules_params(rules_params)
    defs = schema("strategy")["$defs"]
    v2 = version == "2.0.0"
    hidden = {"metric"} if v2 else {"metric_v2","follow_target","non_signal_guard_target","signal_guard_target"}
    enums = [key + "=" + "|".join(spec["enum"]) for key, spec in defs.items() if "enum" in spec and key not in hidden]
    actions = []
    for branch in defs["action_v2" if v2 else "action"]["oneOf"]:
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
        *([ '仅输出单个 JSON 对象 {rationale,operations,name?,tags?,inspired_by?}，禁止额外字段。'
            'operations 严格 1..8 项（建议 2..5 项小步精调）；modify 须扁平写 rule_id 与待改字段（priority/weight/conditions/action），禁止嵌套 rule 对象。操作示例：',
            '{"op":"modify","rule_id":"mine","weight":12}',
            '{"op":"remove","rule_id":"mine"}',
            '{"op":"add","rule":{"id":"rest","priority":0,"weight":1,"conditions":[],"action":{"type":"IDLE"}}}'
        ] if protocol == "patch" else ["输出一个完整策略 JSON，保留未修改的规则。"]),
        *(["2.0.0：conditions 全真且至少一个可选 OR 组全真。每组 1..8 个条件，1..4 组。"
           "modify 可更新 condition_groups/set_state/set_reg。仅中选规则写 state 0..7 和 reg -100..1000。"
           "方向 -1 无目标、0 同格、1 北、2 东、3 南、4 西。FOLLOW 靠近友军，GUARD 守卫锚点并反击。",
           "为本次提案选择可在高频实战分支触发的原生战术，保留有效采集和繁殖规则。"
           "例如在矿格采集时 set_state=1，SELF_STATE EQ 1 且邻敌时 GUARD CURRENT_CELL，"
           "脱离矿脉时切回状态0；以 NEAREST_RESOURCE_DIR EQ 0 识别脚下矿脉。"
           "需驰援时 FOLLOW LOWEST_ENERGY_ALLY；两组 OR 可分别检测 HELP 和 RALLY。"
           "优先完善已命中的主规则，让状态、方位或协同行动实际参与决策。", tactical_focus(p)] if v2 else []),
        *(["补丁根对象默认只写 rationale 和 operations。照这个完整形状输出，rule_id 换成主父代现有 ID："
           '{"rationale":"使采集后的下个决策进入警戒态","operations":[{"op":"modify","rule_id":"mine","set_state":1}]}'
           "根对象禁止 type、response_format、schema_version、id、generation、parent_ids。"
           "省略 inspired_by，由 Python 记录主父本。若确需标记借鉴，inspired_by 必须是字符串数组，"
           "每个 ID 必须逐字来自「可借鉴精英」，排行或对手列表中的其他 ID 无效。"]
          if v2 and protocol == "patch" else []),
        *enums, "action 仅接受以下字段组合（? 为可选，additionalProperties:false）", *actions])


def messages_for(ctx, protocol="patch", memory="", benchmark=None):
    parent = ctx.parent
    standings = ctx.report["standings"]
    fields = ("rank", "lineage_slot", "strategy_id", "avg_score", "win_rate", "total_kills", "total_deaths",
              "total_births", "total_harvested", "total_attacks", "total_broadcasts", "avg_alive_units", "avg_lifespan_ticks")
    current = next(r for r in standings if r["lineage_slot"] == ctx.lineage_slot)
    elites = [e for e in ctx.elite_pool if e["id"] != parent["id"]]
    behavior = ctx.report["behavior"][parent["id"]]
    diagnostic = ctx.report.get("diagnostics", {}).get(parent["id"], {})
    sample = diagnostic.get("sample")
    threat = "未抽样回放，死因未知" if not sample else (
        "公开广播可能被以下对手追踪：" + "、".join(sample["eavesdropping_risk"])
        if sample["eavesdropping_risk"] else "样本中未发现匹配的窃听风险")
    lines = [
        "协议=" + protocol,
        "增删改至少一条主父代规则，rationale 用不超过1000字的中文说明弱点、经验和改动。",
        "目标=" + compact(dict(generation=ctx.next_generation, lineage_slot=ctx.lineage_slot, id=candidate_id(ctx))),
        "可借鉴精英=" + compact([e["id"] for e in elites]),
        "排行列=名次,槽位,策略ID,均分,胜率,击杀,死亡,繁殖,采集,攻击,广播,平均存活数,平均寿命(Tick)",
        compact([[r[k] for k in fields] for r in standings]),
        "参数覆盖=" + compact(ctx.report.get("rules_params", {})),
        "主父代=" + compact(parent),
        "主父代规则命中=" + compact({r["id"]: current["rule_hit_counts"].get(r["id"], 0) for r in parent["rules"]}),
        "休眠=" + compact(behavior["dormant_rules"]),
        "__fallback_idle__占比=" + str(round(behavior["fallback_idle_ratio"], 4)),
        "死亡热区(4×4行优先)=" + compact(current["death_heatmap_buckets"]),
        "战局诊断=" + compact(diagnostic), threat,
        "跨代经验（最近5代）=" + memory,
    ]
    if ctx.report.get("niches"):
        cells = ctx.report["niches"]
        filled = {(x, y) for x, y, _, _ in cells}
        adjacent = sorted({(x+dx, y+dy) for x, y in filled for dx, dy in ((1,0),(-1,0),(0,1),(0,-1))
                           if 0 <= x+dx < 8 and 0 <= y+dy < 8} - filled)
        lines.append("MAP-Elites 战斗/经济格与代表均分=" + compact([[x,y,s,round(f,1)] for x,y,s,f in cells]))
        lines.append("邻近空格=" + compact(adjacent[:12]) + "；保持主战力，选择一个空格并说明探索方向。")
    nemesis = diagnostic.get("nemesis")
    rule_sets = ctx.report.get("population_rules", {})
    opponents = {e["id"]: e["rules"] for e in elites}
    if nemesis in rule_sets:
        opponents[nemesis] = rule_sets[nemesis]
    for opponent, rules in opponents.items():
        hits = next((row["rule_hit_counts"] for row in standings if row["strategy_id"] == opponent), {})
        active = sorted((r for r in rules if hits.get(r["id"], 0)), key=lambda r: (-hits[r["id"]], r["id"]))[:6]
        lines.append("实战规则 " + opponent + "=" + compact([[hits[r["id"]], r] for r in active]))
    if benchmark:
        duels = benchmark["vs_baselines_duel"]["by_opponent"]
        weakest = min(duels, key=lambda duel: duel["stats"]["win_rate"])
        lines.append("本代冠军1v1短板=" + compact([benchmark["champion_id"], weakest["opponent_id"], weakest["stats"]["win_rate"]]))
    if ctx.attempt > 1 and ctx.previous_errors:
        lines.extend(["previous_errors 逐条定向修复：", *ctx.previous_errors])
    return [dict(role="system", content=system_prompt(ctx.report.get("rules_params"), protocol, parent["schema_version"])), dict(role="user", content="\n".join(lines))]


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
        self.memory = LineageMemory(self.root)
        self.generations = {}
        self.benchmark = None
        self.attempts = 0
        self.usage = dict(total_requests=0, successes=0, transport_errors=0, budget_blocks=0, endpoint_blocks=0,
                          prompt_tokens=0, completion_tokens=0, total_tokens=0, total_latency_ms=0,
                          proposals_total=0, first_try_accepts=0, retried_accepts=0, fallbacks=0, validation_rejections=0)

    def generation(self, number):
        return self.generations.setdefault(number, dict(generation=number, requests=0, rejections=0,
                                          prompt_tokens=0, completion_tokens=0, total_tokens=0, latency_ms=0))

    def on_generation_evaluated(self, generation, report, benchmark_record):
        self.memory.evaluate(generation, report, benchmark_record)
        self.generation(generation)
        self.benchmark = benchmark_record

    def on_generation_bred(self, generation, mutations):
        row = self.generation(generation)
        for m in mutations:
            if not m["attempts"]:
                continue
            rejected = len(m["rejection_reasons"])
            self.attempts += m["attempts"]
            self.usage["proposals_total"] += 1
            self.usage["validation_rejections"] += rejected
            row["rejections"] += rejected
            self.usage["first_try_accepts"] += m["outcome"] == "accepted"
            self.usage["retried_accepts"] += m["outcome"] == "retried_accepted"
            self.usage["fallbacks"] += m["outcome"].startswith("fallback_")

    def checkpoint(self):
        u, cfg = self.usage, self.client.config
        n = max(1, u["total_requests"])
        def cost(row):
            with localcontext() as context:
                context.prec = 350
                amount = (row["prompt_tokens"] * Decimal(str(cfg.input_cost_per_1m)) +
                          row["completion_tokens"] * Decimal(str(cfg.output_cost_per_1m))) / 1_000_000
                return float(amount.quantize(Decimal(".000001"), rounding=ROUND_HALF_UP))
        rows = [dict(row, estimated_cost=cost(row)) for row in self.generations.values()]
        write_json(self.root / "llm_usage.json", dict(u, protocol=cfg.protocol, model=cfg.model,
                   avg_latency_ms=u["total_latency_ms"] / n, avg_prompt_tokens=round(u["prompt_tokens"] / n, 2),
                   avg_completion_tokens=round(u["completion_tokens"] / n, 2), estimated_cost=cost(u),
                   pricing=dict(currency="USD", input_per_1m=cfg.input_cost_per_1m, output_per_1m=cfg.output_cost_per_1m),
                   rejection_rate=round(u["validation_rejections"] / max(1, self.attempts), 4),
                   first_try_accept_rate=round(u["first_try_accepts"] / max(1, u["proposals_total"]), 4), by_generation=rows))

    def record(self, ctx, row):
        trace = self.root / f"gen_{ctx.next_generation:03d}" / "llm_trace.jsonl"
        trace.parent.mkdir(parents=True, exist_ok=True)
        record = dict(generation=ctx.next_generation, lineage_slot=ctx.lineage_slot, attempt=ctx.attempt, **row)
        with trace.open("a", encoding="utf-8", newline="\n") as fp:
            fp.write(compact(record) + "\n")
        status = row["status"]
        generation = self.generation(ctx.next_generation)
        generation["requests"] += status in ("success", "transport_error")
        generation["latency_ms"] += row["latency_ms"]
        self.usage["total_requests"] += status in ("success", "transport_error")
        counter = {"success": "successes", "budget_blocked": "budget_blocks",
                   "endpoint_blocked": "endpoint_blocks", "transport_error": "transport_errors"}
        self.usage[counter[status]] += 1
        for field in ("prompt_tokens", "completion_tokens", "total_tokens"):
            self.usage[field] += row[field]
            generation[field] += row[field]
        self.usage["total_latency_ms"] += row["latency_ms"]

    def propose(self, context):
        protocol = self.client.config.protocol
        messages = messages_for(context, protocol, self.memory.window(context.lineage_slot), self.benchmark)
        content, finish = self.client.complete(messages, lambda row: self.record(context, row))
        if finish == "length":
            raise ValueError("输出被 max_tokens 截断（finish_reason=length）")
        key = self.client.config.api_key
        text = extract(content)
        if key and key in text:
            raise ValueError("模型输出包含凭据，候选已拦截")
        obj = parse_object(text, integer_tokens=protocol == "patch")
        if key and key in compact(obj):
            raise ValueError("模型输出包含凭据，候选已拦截")
        assemble = apply_patch if protocol == "patch" else assemble_full_candidate
        child = assemble(context, obj)
        return Proposal(child, child.get("rationale", ""), {"origin": "llm"})

    def safe_error(self, text):
        return redact(text, self.client.config.api_key)


class HybridStrategist(BaseStrategist):
    def __init__(self, llm, slots=None):
        self.llm, self.slots, self.random = llm, slots, RandomMutator()

    def assigned_slots(self, standings):
        return set(self.slots) if self.slots is not None else {standings[-1]["lineage_slot"]}

    def on_generation_evaluated(self, generation, report, benchmark_record):
        self.active = self.assigned_slots(report["standings"])
        self.llm.on_generation_evaluated(generation, report, benchmark_record)

    def on_generation_bred(self, generation, mutations):
        self.llm.on_generation_bred(generation, [m for m in mutations if m["lineage_slot"] in self.active])

    def propose(self, context):
        if context.lineage_slot in self.assigned_slots(context.report["standings"]):
            return self.llm.propose(context)
        return self.random.propose(context)

    def checkpoint(self):
        self.llm.checkpoint()

    def safe_error(self, text):
        return self.llm.safe_error(text)
