"""Fixed-seed champion evaluation, independent of the within-generation standings."""
import hashlib
import json
from collections import Counter
from dataclasses import dataclass
from decimal import Context, Decimal, ROUND_HALF_UP, localcontext
from itertools import combinations
from pathlib import Path
from tempfile import TemporaryDirectory

from .common import BASELINES, ROOT, read_json, validator, write_json
from .rules_defaults import resolved_rules_params
from .tournament import evaluate, seeds_for

DEFAULT_BENCHMARK_SEED = 20260808
PRECISION = Context(prec=40, rounding=ROUND_HALF_UP)


def strategy_rules_sha256(strategy: dict) -> str:
    raw = json.dumps(strategy["rules"], ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def rounded(value, places):
    # The JSON boundary accepts numbers. All calculations precede this conversion.
    return float(value.quantize(Decimal(places), rounding=ROUND_HALF_UP))


@dataclass
class Totals:
    wins: int = 0
    ties: int = 0
    losses: int = 0
    score: int = 0
    rank: int = 0

    def add(self, other):
        self.wins += other.wins
        self.ties += other.ties
        self.losses += other.losses
        self.score += other.score
        self.rank += other.rank

    def metrics(self, cached):
        n = self.wins + self.ties + self.losses
        with localcontext(PRECISION):
            p = Decimal(self.wins) / n
            z = Decimal("1.96")
            denom = 1 + z*z/n
            center = (p + z*z/(2*n)) / denom
            margin = z * (p*(1-p)/n + z*z/(4*n*n)).sqrt() / denom
            return dict(matches=n, wins=self.wins, ties=self.ties, losses=self.losses,
                        win_rate=rounded(p, ".0001"), win_rate_ci95_low=rounded(max(Decimal(0), center-margin), ".0001"),
                        win_rate_ci95_high=rounded(min(Decimal(1), center+margin), ".0001"),
                        avg_score=rounded(Decimal(self.score)/n, ".01"),
                        avg_rank=rounded(Decimal(self.rank)/n, ".01"), cached=cached)


@dataclass
class Entrant:
    strategy: dict
    path: str
    digest: str

    @classmethod
    def freeze(cls, strategy, path):
        return cls(strategy, path, strategy_rules_sha256(strategy))

    @property
    def id(self):
        return self.strategy["id"]

    @property
    def name(self):
        return self.strategy["name"]


@dataclass
class HallMember:
    entrant: Entrant
    inducted_generation: int
    primary_win_rate: float
    primary_avg_score: float

    def record(self):
        e = self.entrant
        return dict(inducted_generation=self.inducted_generation, strategy_id=e.id, strategy_name=e.name,
                    strategy_path=e.path, strategy_sha256=e.digest, primary_win_rate=self.primary_win_rate,
                    primary_avg_score=self.primary_avg_score)


class Benchmark:
    def __init__(self, engine, root, config, bench_seed, bench_seeds, hall_size, workers, preflight=True, audit=False):
        self.preflight = preflight
        self.audit = audit
        self.surviving_hits = Counter()
        self.surviving_games = 0
        self.engine, self.root, self.workers = engine, root, workers
        self.seed, self.seeds = bench_seed, seeds_for(bench_seed, 0, bench_seeds)
        self.params = dict(config["rules_params"])
        self.rules_key = tuple(sorted(resolved_rules_params(self.params).items()))
        self.factions = config["factions_per_match"]
        self.capacity = hall_size
        self.baselines = [Entrant.freeze(read_json(path), path.relative_to(ROOT).as_posix()) for path in BASELINES]
        self.hall = []
        self.cache = {}
        self.generations = []
        self.total_matches = self.cached_matchups = 0

    def matchup(self, mode, champion, opponents):
        key = (mode, champion.digest, tuple(o.digest for o in opponents), self.seed, len(self.seeds), self.rules_key)
        if key in self.cache:
            self.cached_matchups += 1
            return self.cache[key], True
        entrants = (champion, *opponents)
        # Each cache miss evaluates its entire seed panel in one native batch.
        # Snapshot the actual rules evaluated, including a possible baseline mirror match.
        with TemporaryDirectory(prefix=".benchmark-", dir=self.root) as work:
            directory = Path(work)
            paths = [directory / f"slot_{i}.json" for i in range(len(entrants))]
            for path, entrant in zip(paths, entrants):
                write_json(path, entrant.strategy)
            matches = evaluate(self.engine, directory, paths, [e.id for e in entrants], self.seeds,
                               len(entrants), self.params, self.workers, None, preflight=self.preflight)
        totals = Totals()
        for match in matches:
            summary = match.summary
            row = next(r for r in summary["rankings"] if r["faction_index"] == 0)
            if self.audit and row["alive_units"] > 0 and mode == (
                    "ffa_baselines" if self.factions >= 3 else "duel_baselines"):
                self.surviving_games += 1
                self.surviving_hits.update(row["rule_hit_counts"])
            won = summary["winner_faction"] == 0
            tied = summary["winner_faction"] is None and row["rank"] == 1
            totals.add(Totals(int(won), int(tied), int(not (won or tied)), row["score"], row["rank"]))
        self.cache[key] = totals
        self.total_matches += len(matches)
        return totals, False

    def suite(self, mode, champion, lineups, row_key):
        total = Totals()
        rows = []
        for opponents, labels in lineups:
            counts, cached = self.matchup(mode, champion, opponents)
            total.add(counts)
            rows.append(dict(**labels, stats=counts.metrics(cached)))
        return {"aggregate": total.metrics(all(r["stats"]["cached"] for r in rows)), row_key: rows}

    def baseline_suites(self, c):
        duel = self.suite("duel_baselines", c, [([b], dict(opponent_id=b.id, opponent_name=b.name))
                                               for b in self.baselines], "by_opponent")
        ffa = None
        primary = duel["aggregate"]
        if self.factions >= 3:
            size = min(self.factions, len(self.baselines) + 1)
            lineups = [(group, dict(opponent_ids=[b.id for b in group]))
                       for group in combinations(self.baselines, size-1)]
            ffa = self.suite("ffa_baselines", c, lineups, "by_lineup")
            ffa["factions_per_match"] = size
            primary = ffa["aggregate"]

        return duel, ffa, primary

    def checkpoint(self, stats, leader, strategy):
        gen = len(self.generations)
        c = Entrant.freeze(strategy, leader["strategy_path"])
        duel, ffa, primary = self.baseline_suites(c)
        history = [m for m in self.hall if m.entrant.digest != c.digest]
        hall_suite = None
        if history:
            lineups = [([m.entrant], dict(inducted_generation=m.inducted_generation,
                                          strategy_id=m.entrant.id, strategy_name=m.entrant.name)) for m in history]
            hall_suite = self.suite("hall_of_fame", c, lineups, "by_opponent")
            hall_suite["regression_alerts"] = [r["strategy_id"] for r in hall_suite["by_opponent"]
                                               if r["stats"]["win_rate_ci95_high"] < 0.5]
        if self.capacity and len(history) == len(self.hall):
            self.hall.append(HallMember(c, gen, primary["win_rate"], primary["avg_score"]))
            if len(self.hall) > self.capacity:
                weakest = min(self.hall, key=lambda m: (m.primary_win_rate, m.primary_avg_score, m.inducted_generation))
                self.hall.remove(weakest)

        record = dict(generation=gen, champion_id=c.id, champion_name=c.name, champion_path=c.path,
                      champion_slot=leader["lineage_slot"], champion_sha256=c.digest, primary_metrics=primary,
                      vs_baselines_duel=duel, vs_baselines_ffa=ffa, vs_hall_of_fame=hall_suite)
        self.generations.append(record)
        self.publish(stats)
        return record

    def publish(self, stats):
        def reference(record):
            metrics = record["primary_metrics"]
            return dict(generation=record["generation"], strategy_id=record["champion_id"],
                        strategy_name=record["champion_name"], strategy_path=record["champion_path"],
                        lineage_slot=record["champion_slot"], **{key: metrics[key] for key in
                        ("win_rate", "win_rate_ci95_low", "win_rate_ci95_high", "avg_score")})

        refs = [reference(g) for g in self.generations]
        best = max(refs, key=lambda r: (r["win_rate"], r["win_rate_ci95_low"], r["avg_score"], -r["generation"]))
        with localcontext(PRECISION):
            gain = rounded(Decimal(str(refs[-1]["win_rate"])) - Decimal(str(refs[0]["win_rate"])), ".0001")
        alert_generations = [g["generation"] for g in self.generations
                             if g["vs_hall_of_fame"] and g["vs_hall_of_fame"]["regression_alerts"]]
        summary = dict(completed_generations=len(refs), total_benchmark_matches=self.total_matches,
                       cached_matchups=self.cached_matchups, best_by_benchmark=best, final_champion_benchmark=refs[-1],
                       monotonic_gain=gain, cycle_alert_generations=alert_generations)
        config = dict(seeds_per_matchup=len(self.seeds), benchmark_seeds=self.seeds, factions_per_match=self.factions,
                      primary_suite="ffa_baselines" if self.factions >= 3 else "duel_baselines",
                      hall_of_fame_capacity=self.capacity, rules_params=self.params,
                      baselines=[dict(strategy_id=b.id, strategy_name=b.name, source_path=b.path,
                                      sha256=b.digest) for b in self.baselines])
        report = {key: stats[key] for key in ("schema_version", "run_id", "created_at", "engine_version")}
        report.update(benchmark_seed=self.seed, config=config, generations=self.generations,
                      hall_of_fame=[m.record() for m in self.hall], summary=summary)
        validator("benchmark_report").validate(report)
        write_json(self.root / "benchmark.json", report)
