"""Per-lineage accounting and generation reports."""
from collections import Counter, defaultdict

from .common import PALETTE


def rule_diff(parent, child):
    old, new = ({r["id"]: r for r in s["rules"]} for s in (parent, child))
    added = sorted(new.keys() - old.keys())
    removed = sorted(old.keys() - new.keys())
    modified = sorted(k for k in old.keys() & new.keys() if old[k] != new[k])
    text = f"新增 {len(added)} 条，删除 {len(removed)} 条，修改 {len(modified)} 条规则。"
    return dict(added_rules=added, removed_rules=removed, modified_rules=modified, summary_text=text)


def rank_key(row):
    return (-row["avg_score"], -row["win_rate"], -row["total_kills"], -row["total_harvested"], row["lineage_slot"])


def analyze(strategy, hits, buckets):
    ids = [r["id"] for r in strategy["rules"]]
    top = sorted((rid for rid in ids if hits.get(rid, 0)), key=lambda rid: (-hits[rid], rid))[:5]
    peak = max(buckets)
    return {"top_rules": [{"id": rid, "hits": hits[rid]} for rid in top],
            "dormant_rules": sorted(rid for rid in ids if not hits.get(rid)),
            "fallback_idle_ratio": hits.get("__fallback_idle__", 0) / max(1, sum(hits.values())),
            "death_hotspots": [{"x": i % 4, "y": i // 4, "deaths": peak}
                              for i, deaths in enumerate(buckets) if deaths == peak and peak]}


def build_report(generation, strategies, paths, origins, matches, mutations):
    by_slot = defaultdict(list)
    for match in matches:
        for row in match.summary["rankings"]:
            slot = match.slots[row["faction_index"]]
            if strategies[slot]["id"] != row["strategy_id"]:
                raise ValueError("summary strategy_id does not match lineage slot")
            if match.counted is not None and slot not in match.counted:
                continue
            by_slot[slot].append((row, match.summary["winner_faction"]))

    standings, behavior = [], {}
    for slot, strategy in enumerate(strategies):
        games = by_slot[slot]
        n = len(games)
        hits = Counter()
        buckets = [0] * 16
        totals = Counter()
        wins = ties = 0
        for row, winner in games:
            wins += winner == row["faction_index"]
            ties += winner is None and row["rank"] == 1
            for key in ("score", "rank", "kills", "deaths", "births", "total_harvested", "attacks_made",
                        "broadcasts_sent", "alive_units", "avg_lifespan_ticks_x100"):
                totals[key] += row[key]
            hits.update(row["rule_hit_counts"])
            for i, deaths in enumerate(row["death_heatmap_buckets"]):
                buckets[i] += deaths
        standings.append(dict(
            strategy_id=strategy["id"], strategy_name=strategy["name"], strategy_path=paths[slot],
            lineage_slot=slot, color_hint=PALETTE[slot % len(PALETTE)], origin=origins[slot],
            rationale=strategy.get("rationale", ""), parent_ids=strategy["parent_ids"],
            matches=n, wins=wins, ties=ties, win_rate=round(wins / n, 4), total_score=totals["score"],
            avg_score=totals["score"] / n, avg_rank=totals["rank"] / n,
            total_kills=totals["kills"], total_deaths=totals["deaths"], total_births=totals["births"],
            total_harvested=totals["total_harvested"], total_attacks=totals["attacks_made"],
            total_broadcasts=totals["broadcasts_sent"], avg_alive_units=totals["alive_units"] / n,
            avg_lifespan_ticks=totals["avg_lifespan_ticks_x100"] / (100 * n),
            rule_hit_counts=dict(sorted(hits.items())), death_heatmap_buckets=buckets))
        behavior[strategy["id"]] = analyze(strategy, hits, buckets)
    standings.sort(key=rank_key)
    for rank, row in enumerate(standings, 1):
        row["rank"] = rank
    return dict(generation=generation, standings=standings, behavior=behavior, mutations=mutations)


def markdown(report):
    lines = [f"# 第 {report['generation']} 代战报", "",
             "| 名次 | 流派（策略 ID） | 场次 | 胜 / 平 | 胜率 | 均分 |",
             "|---:|---|---:|---:|---:|---:|"]
    for row in report["standings"]:
        name = row["strategy_name"].replace("|", "\\|").replace("\n", " ")
        lines.append(f"| {row['rank']} | {name}（{row['strategy_id']}） | {row['matches']} | "
                     f"{row['wins']} / {row['ties']} | {row['win_rate']:.2%} | {row['avg_score']:.2f} |")
    for sid, details in report["behavior"].items():
        top = "、".join(f"{r['id']}（{r['hits']} 次）" for r in details["top_rules"])
        hot = "、".join(f"({h['x']},{h['y']}) {h['deaths']} 次" for h in details["death_hotspots"])
        lines.extend(["", f"## {sid}", "", f"- 高频规则：{top or '无'}",
                      f"- 休眠规则：{'、'.join(details['dormant_rules']) or '无'}",
                      f"- 回退待机占全部命中：{details['fallback_idle_ratio']:.2%}",
                      f"- 死亡最多的区域（4×4 网格，从左上角 0,0 起）：{hot or '无死亡'}"])
    return "\n".join(lines) + "\n"
