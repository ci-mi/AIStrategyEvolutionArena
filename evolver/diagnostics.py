"""Pairwise tournament results and bounded-memory sampling of post-tick frames."""
import json
from collections import Counter, defaultdict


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
        previous = {}
        for line in fp:
            frame = json.loads(line)
            if frame["record_type"] == "summary":
                break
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
    for row in data.values():
        row["key_losses"] = list(row["key_losses"].values())
    return data


def diagnose(matches, population):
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
    return results
