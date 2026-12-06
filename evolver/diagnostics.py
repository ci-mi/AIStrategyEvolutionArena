"""Pairwise tournament results and bounded-memory sampling of post-tick frames."""
import json
from collections import Counter, defaultdict


FEATURES = ("state_register", "direction", "condition_groups", "multi_group_or", "guard_follow")


def feature_set(rule):
    groups = rule.get("condition_groups", [])
    metrics = {c["metric"] for group in [rule["conditions"], *groups] for c in group}
    flags = (bool(metrics & {"SELF_STATE", "SELF_REG"} or {"set_state", "set_reg"} & rule.keys()),
             any(m.startswith("NEAREST_") and m.endswith("_DIR") for m in metrics),
             bool(groups), len(groups) > 1, rule["action"]["type"] in {"GUARD", "FOLLOW"})
    return {name for name, enabled in zip(FEATURES, flags) if enabled}


def rule_usage(strategy, hits):
    counts = {name: dict(rules=0, hits=0) for name in FEATURES}
    native_hits = native_rules = decisions = 0
    for rule in strategy["rules"]:
        count = hits.get(rule["id"], 0)
        decisions += count
        flags = feature_set(rule)
        if flags - {"condition_groups"}:
            native_rules += 1
            native_hits += count
        for name in flags:
            counts[name]["rules"] += 1
            counts[name]["hits"] += count
    return dict(features=counts, rules=len(strategy["rules"]), matched_decisions=decisions,
                native_rules=native_rules, native_hits=native_hits)


def distance(a, b):
    return abs(a["x"]-b["x"]) + abs(a["y"]-b["y"])


def ratio(n, total):
    return n / total if total else None


class FrameDiagnostics:
    def __init__(self, ids, radius):
        self.radius = radius
        self.stats = {f: Counter() for f in ids}
        self.replies = {f: defaultdict(Counter) for f in ids}
        self.pending = {}
        self.before = {}
        self.previous = {}

    def observe(self, frame):
        tick = frame["tick"]
        units = {u["id"]: u for u in frame["units"]}
        for uid, u in units.items():
            if uid in self.before and uid in self.previous:
                if distance(self.before[uid], self.previous[uid]) and distance(self.previous[uid], u):
                    stats = self.stats[u["faction"]]
                    stats["move_pairs"] += 1
                    stats["returns"] += distance(self.before[uid], u) == 0

        # Combat precedes movement. Starvation follows movement and reproduction.
        deaths = [e for e in frame["events"] if e["type"] in ("KILL", "STARVE")]
        for e in deaths:
            combat = e["type"] == "KILL"
            faction = e["victim_faction"] if combat else e["faction"]
            uid = e["victim_id"] if combat else e["unit_id"]
            peers = self.previous.values() if combat and self.previous else units.values()
            nearby = any(u["id"] != uid and u["faction"] == faction and distance(u, e) <= 2 for u in peers)
            if not nearby and (not combat or not self.previous):
                nearby = any(d is not e and d["type"] == e["type"] and
                             d.get("victim_faction", d.get("faction")) == faction and distance(d, e) <= 2
                             for d in deaths)
            self.stats[faction]["deaths"] += 1
            self.stats[faction]["isolated"] += not nearby

        for signal in frame["signals"]:
            if signal["tick_emitted"] == tick and signal["signal_type"] in ("HELP", "RALLY", "RICH_ORE"):
                self.pending[signal["id"]] = signal
        for sid, signal in list(self.pending.items()):
            if tick <= signal["tick_emitted"]:
                continue
            faction = signal["faction"]
            heard = False
            for uid, ally in units.items():
                if uid == signal["emitter_id"] or ally["faction"] != faction or uid not in self.previous:
                    continue
                prior = distance(self.previous[uid], signal)
                if prior > self.radius:
                    continue
                now = distance(ally, signal)
                if now < prior or (now <= 1 and ally["action"] in ("GUARD", "HARVEST", "ATTACK")):
                    heard = True
                    break
            if heard or tick == signal["expires_at_tick"]:
                self.replies[faction][signal["signal_type"]]["answered" if heard else "unanswered"] += 1
                del self.pending[sid]
        self.before, self.previous = self.previous, units

    def finish(self, data, ids):
        for signal in self.pending.values():
            self.replies[signal["faction"]][signal["signal_type"]]["censored"] += 1
        for faction, sid in ids.items():
            counts = self.stats[faction]
            replies = self.replies[faction]
            answered = sum(c["answered"] for c in replies.values())
            unanswered = sum(c["unanswered"] for c in replies.values())
            data[sid].update(oscillation_rate=ratio(counts["returns"], counts["move_pairs"]),
                             isolated_death_rate=ratio(counts["isolated"], counts["deaths"]),
                             unanswered_signal_summary=dict(by_type=dict(replies), answered=answered,
                                 unanswered=unanswered, rate=ratio(unanswered, answered + unanswered)))


def head_to_head(matches):
    pairs = defaultdict(lambda: defaultdict(Counter))
    for match in matches:
        rows = match.summary["rankings"]
        for row in rows:
            for other in rows:
                if other is row:
                    continue
                c = pairs[row["strategy_id"]][other["strategy_id"]]
                c["matches"] += 1
                c["wins"] += row["rank"] < other["rank"]
                c["losses"] += row["rank"] > other["rank"]
                c["score_gap"] += row["score"] - other["score"]
    result = {}
    for sid, opponents in pairs.items():
        for counts in opponents.values():
            counts["avg_score_gap"] = round(counts.pop("score_gap") / counts["matches"], 2)
        nemesis = min(opponents, key=lambda s: (opponents[s]["avg_score_gap"], -opponents[s]["losses"], s))
        result[sid] = dict(head_to_head=dict(opponents), nemesis=nemesis)
    return result


def replay_diagnostics(path, total_ticks):
    with path.open(encoding="utf-8") as fp:
        header = json.loads(next(fp))
        ids = {f["faction_index"]: f["strategy_id"] for f in header["factions"]}
        cost = header["rules_params"]["broadcast_cost"]
        targets = [0, total_ticks // 3, 2 * total_ticks // 3, total_ticks - 1]
        data = {sid: dict(seed=header["seed"], starve_deaths=0, combat_deaths=0, killed_by=Counter(),
                          kills_against=Counter(), broadcasts={}, survival_curve=[], key_losses={})
                for sid in ids.values()}
        motion = FrameDiagnostics(ids, header["rules_params"]["signal_radius"])
        previous = {}
        for line in fp:
            frame = json.loads(line)
            if frame["record_type"] == "summary":
                break
            motion.observe(frame)
            tick, units = frame["tick"], frame["units"]
            current = {u["id"]: u["matched_rule_id"] for u in units}
            if tick in targets:
                for faction, sid in ids.items():
                    own = [u for u in units if u["faction"] == faction]
                    point = dict(tick=tick, alive_units=len(own), total_energy=sum(u["energy"] for u in own))
                    data[sid]["survival_curve"].extend([point] * targets.count(tick))
            losses = defaultdict(list)
            for event in frame["events"]:
                kind = event["type"]
                if kind == "BROADCAST":
                    counts = data[ids[event["faction"]]]["broadcasts"].setdefault(event["signal_type"], dict(count=0, energy=0))
                    counts["count"] += 1
                    counts["energy"] += cost
                    continue
                if kind == "KILL":
                    victim, killer = ids[event["victim_faction"]], ids[event["killer_faction"]]
                    data[victim]["combat_deaths"] += 1
                    data[victim]["killed_by"][killer] += 1
                    data[killer]["kills_against"][victim] += 1
                    uid = event["victim_id"]
                elif kind == "STARVE":
                    victim, uid = ids[event["faction"]], event["unit_id"]
                    data[victim]["starve_deaths"] += 1
                else:
                    continue
                point = dict(tick=tick, cause=kind, unit_id=uid, matched_rule_id=current.get(uid, previous.get(uid)))
                data[victim]["key_losses"].setdefault(kind, point)
                losses[victim].append(point)
            for sid, points in losses.items():
                snapshots = data[sid]["key_losses"]
                if len(points) > snapshots.get("peak", {}).get("count", 0):
                    snapshots["peak"] = dict(points[0], count=len(points), kind="peak")
            previous = current
    motion.finish(data, ids)
    for row in data.values():
        row["key_losses"] = list(row["key_losses"].values())
    return data


def diagnose(matches, population, standings=None):
    results = head_to_head(matches)
    strategies = {s["id"]: s for s in population}
    for match in matches:
        for sid, sample in (match.diagnostics or {}).items():
            if "sample" in results[sid]:
                continue
            threats = {results[sid]["nemesis"]}
            killers = sample["killed_by"]
            if killers:
                threats.update(k for k, count in killers.items() if count == max(killers.values()))
            exposed = {"RICH_ORE", "HELP"} & sample["broadcasts"].keys()
            sample["eavesdropping_risk"] = sorted(k for k in threats if any(
                a.get("move_target") == "TOWARD_ENEMY_SIGNAL" and
                (a.get("signal_type") in exposed or (exposed and "signal_type" not in a))
                for a in (r["action"] for r in strategies[k]["rules"])))
            results[sid]["sample"] = sample
    for row in standings or ():
        sid = row["strategy_id"]
        usage = rule_usage(strategies[sid], row["rule_hit_counts"])
        for counts in usage["features"].values():
            counts["hit_share"] = ratio(counts["hits"], usage["matched_decisions"])
        results[sid]["v2_feature_usage"] = usage
    return results
