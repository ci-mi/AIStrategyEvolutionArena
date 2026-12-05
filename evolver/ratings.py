"""Simultaneous pairwise Elo updates in match order, with per-lineage history."""
from decimal import Decimal as D, ROUND_HALF_UP, localcontext


def fixed(value):
    return value.quantize(D(".01"), rounding=ROUND_HALF_UP)


class Ratings:
    def __init__(self, size):
        self.scores = [D("1500.00")] * size
        self.history = [[] for _ in range(size)]

    def update(self, match):
        with localcontext() as ctx:
            ctx.prec = 32
            slots = match.slots
            ranks = {row["faction_index"]: row["rank"] for row in match.summary["rankings"]}
            k = D(32) / (len(slots) - 1)
            changes = [D(0)] * len(slots)
            for i, first in enumerate(slots):
                for j in range(i + 1, len(slots)):
                    second = slots[j]
                    expected = 1 / (1 + D(10) ** ((self.scores[second] - self.scores[first]) / 400))
                    actual = D(1) if ranks[i] < ranks[j] else D(0) if ranks[i] > ranks[j] else D(".5")
                    change = k * (actual - expected)
                    changes[i] += change
                    changes[j] -= change
            for slot, delta in zip(slots, changes):
                if match.counted is None or slot in match.counted:
                    self.scores[slot] = fixed(self.scores[slot] + delta)
                    self.history[slot].append(delta)

    def annotate(self, matches, standings):
        for match in matches:
            self.update(match)
        for row in standings:
            slot = row["lineage_slot"]
            deltas = self.history[slot]
            n = len(deltas)
            half_width = D(0)
            if n > 1:
                mean = sum(deltas) / n
                half_width = D("1.96") * (sum((d-mean)**2 for d in deltas) / (n*(n-1))).sqrt()
            row.update(elo=float(self.scores[slot]), elo_ci95=float(fixed(half_width)))
