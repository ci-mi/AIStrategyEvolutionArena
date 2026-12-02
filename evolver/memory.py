"""Lineage outcomes are attributed to the actual primary parent of each proposal."""
from .common import write_json
from .reporter import rank_key


LABELS = {"improved": "有效", "regressed": "退化", "flat": "持平", "fallback": "回退", "elite_kept": "精英"}


def verdict(outcome, origin, score, win):
    if outcome.startswith("fallback_"):
        return "fallback"
    if origin == "elite":
        return "elite_kept"
    if score >= 30 or win >= .05:
        return "improved"
    if score <= -30 or win <= -.05:
        return "regressed"
    return "flat"


class LineageMemory:
    def __init__(self, root):
        self.path = root / "lineage_memory.json"
        self.slots = {}
        self.previous = {}
        self.previous_by_slot = {}
        self.best = self.best_key = None

    def evaluate(self, generation, report, benchmark):
        rows = report["standings"]
        leader = rows[0]
        if self.best_key is None or rank_key(leader) < self.best_key:
            self.best_key = rank_key(leader)
            self.best = {k: leader[k] for k in ("strategy_id", "lineage_slot", "avg_score", "win_rate")}
            self.best["generation"] = generation
        mutations = {m["lineage_slot"]: m for m in report["mutations"]}
        for row in rows:
            slot = row["lineage_slot"]
            entries = self.slots.setdefault(str(slot), [])
            if slot not in mutations:
                continue
            m = mutations[slot]
            parent_id = m["parent_ids"][0]
            parent = self.previous.get(parent_id) or self.previous_by_slot[slot]
            diff = m["diff_summary"]
            score = round(row["avg_score"] - parent["avg_score"], 2)
            win = round(row["win_rate"] - parent["win_rate"], 4)
            entries.append(dict(generation=generation, strategy_id=row["strategy_id"], parent_id=parent_id,
                                origin=row["origin"], outcome=m["outcome"], diff_summary=diff["summary_text"],
                                changed_rules=[prefix + rid for field, prefix in (("added", "+"), ("modified", "~"), ("removed", "-"))
                                               for rid in diff[field + "_rules"]], rationale_brief=row["rationale"][:160],
                                score_before=round(parent["avg_score"], 2), score_after=round(row["avg_score"], 2), score_delta=score,
                                win_rate_before=parent["win_rate"], win_rate_after=row["win_rate"], win_rate_delta=win,
                                benchmark_win_rate=benchmark["primary_metrics"]["win_rate"] if benchmark and benchmark["champion_id"] == row["strategy_id"] else None,
                                verdict=verdict(m["outcome"], row["origin"], score, win)))
        self.previous = {r["strategy_id"]: r for r in rows}
        self.previous_by_slot = {r["lineage_slot"]: r for r in rows}
        write_json(self.path, dict(schema_version="1.0.0", run_id=report["run_id"], slots=self.slots, best_snapshot=self.best))

    def window(self, slot):
        lines = [f"历史最佳={self.best}" if self.best else "历史最佳暂无"]
        for entry in self.slots.get(str(slot), [])[-5:]:
            lines.append(f"Gen {entry['generation']} [{LABELS[entry['verdict']]}] {','.join(entry['changed_rules'])} "
                         f"均分变化 {entry['score_delta']} 胜率变化 {entry['win_rate_delta']} {entry['rationale_brief']}")
        return "\n".join(lines)
