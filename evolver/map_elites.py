"""Historical best strategies in the combat/economy behavior grid."""
from decimal import Decimal as D
from hashlib import sha256

from .common import validator, write_json


class MapElites:
    def __init__(self, root):
        self.root = root
        self.cells = {}
        self.generations = []
        self.snapshots = {}
        self.hits = {}

    def update(self, stats, rows, genes, generation):
        for row in rows:
            n = D(row["matches"])
            x = min(D(1), (D(row["total_attacks"])/40 + D(row["total_kills"])/8)/(2*n))
            y = min(D(1), (D(row["total_harvested"])/300 + D(row["total_births"])/10)/(2*n))
            key = min(7, int(8*x)), min(7, int(8*y))
            quality = (D(row["total_score"])/n, D(row["wins"])/n, -generation)
            previous = self.cells.get(key)
            if previous is not None and previous[0] >= quality:
                continue
            slot = row["lineage_slot"]
            path = row["strategy_path"]
            cell = dict(bin_x=key[0], bin_y=key[1], generation=generation, lineage_slot=slot,
                        strategy_id=row["strategy_id"], strategy_name=row["strategy_name"],
                        strategy_path=path, strategy_sha256=sha256((self.root/path).read_bytes()).hexdigest(),
                        descriptor_x=float(x), descriptor_y=float(y), fitness=float(quality[0]),
                        win_rate=float(quality[1]), elo=row["elo"])
            self.cells[key] = quality, cell
            self.snapshots[key] = genes[slot]
            self.hits[row["strategy_id"]] = row["rule_hit_counts"]
        self.hits = {s["id"]: self.hits[s["id"]] for s in self.snapshots.values()}
        ordered = [self.cells[k] for k in sorted(self.cells, key=lambda k: (k[1],k[0]))]
        best = max(ordered, key=lambda pair: pair[0])
        summary = dict(filled_cells=len(ordered), coverage=len(ordered)/64,
                       qd_score=float(sum(item[0][0] for item in ordered)))
        self.generations.append(dict(generation=generation, **summary, max_fitness=best[1]["fitness"]))
        axes = {key: dict(name=name, label=label, min_value=0, max_value=1, bins=8)
                for key,name,label in (("x","combat_intensity","战斗烈度"),("y","economy_expansion","采集扩张度"))}
        doc = {k: stats[k] for k in ("schema_version","run_id","created_at","engine_version")}
        doc.update(grid_shape=[8,8], axes=axes, cells=[cell for _,cell in ordered],
                   generations=self.generations, summary=dict(total_cells=64, top_elite_id=best[1]["strategy_id"], **summary))
        validator("map_elites").validate(doc)
        write_json(self.root/"map_elites.json",doc)

    def niches(self):
        return [(x, y, cell["strategy_id"], cell["fitness"])
                for (x, y), (_, cell) in sorted(self.cells.items())]

    def parents(self):
        return [self.snapshots[k] for k in sorted(self.snapshots)]
