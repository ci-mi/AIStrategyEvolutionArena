from collections import Counter
from copy import deepcopy
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
import subprocess
import sys

from evolver.cli import main
from evolver.common import BASELINES, ROOT, read_json, validator
from evolver.crossover import crossover
from evolver.ratings import Ratings
from evolver.tournament import Match, sampled_rounds


def test_sampled_balance_seats_and_opponents():
    for size, factions in [(32,4),(32,3),(64,6),(5,4)]:
        games = list(sampled_rounds(size,factions,range(1,65)))
        seats = [Counter() for _ in range(size)]
        opponents = set()
        for _,group,_ in games:
            assert len(set(group)) == factions
            if 0 in group:
                opponents.update(group)
            for seat,slot in enumerate(group):
                seats[slot][seat] += 1
        plays = [sum(count.values()) for count in seats]
        assert max(plays)-min(plays) <= 1
        assert all(max(c[i] for i in range(factions))-min(c[i] for i in range(factions)) <= 1 for c in seats)
        assert len(opponents)>factions


def test_crossover_and_fixed_elo():
    first, second = map(read_json,BASELINES[:2])
    second["rules"][-1]["id"] = first["rules"][0]["id"]
    child = crossover(first,second)
    validator("strategy").validate(child)
    assert child["parent_ids"] == [first["id"],second["id"]]
    assert len(set(r["id"] for r in child["rules"])) == len(child["rules"])
    match = Match((0,1,2),{"rankings":[{"faction_index":i,"rank":i+1} for i in range(3)]})
    ratings = Ratings(3)
    ratings.update(match)
    assert ratings.scores == list(map(Decimal,("1516","1500","1484")))
    rows = [{"lineage_slot":i} for i in range(3)]
    ratings.annotate([match], rows)
    assert rows[0]["elo"] > 1516 and rows[2]["elo"] < 1484 and rows[0]["elo_ci95"] > 0


def test_32_swiss_qd_reproducible(tmp_path):
    snapshots = []
    for workers in (1,4):
        root = tmp_path/str(workers)
        code = main(["--out-dir",str(root),"--run-id","swiss_qd","--population-size","32",
                     "--schedule-mode","swiss","--crossover-rate","0.65","--map-elites","--strategy-version","2.0.0",
                     "--generations","2","--seeds-per-gen","2","--bench-seeds","2","--rules-param","max_ticks=16",
                     "--workers",str(workers)])
        assert code == 0
        stats = read_json(root/"generation_stats.json")
        rows=stats["generations"][-1]["standings"]
        assert len(rows)==32 and {r["matches"] for r in rows}=={2}
        assert all("elo" in r for r in rows) and any(r["origin"]=="crossover" for r in rows)
        assert stats["summary"]["total_matches"]==44
        archive=read_json(root/"map_elites.json")
        for cell in archive["cells"]:
            assert sha256((root/cell["strategy_path"]).read_bytes()).hexdigest()==cell["strategy_sha256"]
        for strategy in root.glob("gen_*/strategies/*.json"):
            gene=read_json(strategy)
            validator("strategy").validate(gene)
            assert gene["schema_version"]=="2.0.0"
        subprocess.run([sys.executable,"-B",ROOT/"tools/validate_contracts.py",
                        "--map-elites",root/"map_elites.json","--generation-stats",root/"generation_stats.json",
                        "--benchmark-report",root/"benchmark.json","--replay",root/"replays/gen_001.jsonl"],check=True)
        snapshots.append({p.relative_to(root):sha256(p.read_bytes()).hexdigest() for p in root.rglob("*") if p.is_file()})
    assert snapshots[0] == snapshots[1]
