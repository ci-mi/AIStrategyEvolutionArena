"""Recombine priority bands, preserving rule order within each parent's band."""
from copy import deepcopy
from .migrator import migrate_v1_to_v2


def crossover(first, second):
    if first["id"] == second["id"]:
        raise ValueError("two distinct parents required")
    if first["schema_version"] != second["schema_version"]:
        first, second = migrate_v1_to_v2(first), migrate_v1_to_v2(second)
    def band(parent, high):
        rules = parent["rules"]
        ranked = sorted(range(len(rules)), key=lambda i: -rules[i]["priority"])
        count = max(1, (len(rules) + 1) // 2) if high else max(1, len(rules) // 2)
        keep = set(ranked[:count] if high else ranked[-count:])
        return [deepcopy(rule) for i, rule in enumerate(rules) if i in keep]

    rules = (band(first, True) + band(second, False))[:32]
    taken = set()
    for rule in rules:
        stem = rule["id"]
        suffix = 1
        while rule["id"] in taken:
            tail = "_" + str(suffix)
            rule["id"] = stem[:32-len(tail)] + tail
            suffix += 1
        taken.add(rule["id"])
    return {**deepcopy(first), "rules": rules, "parent_ids": [first["id"], second["id"]]}
