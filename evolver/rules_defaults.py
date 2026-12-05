"""Effective match parameters shared by the Studio and strategy generators."""
DEFAULT_RULES_PARAMS: dict[str, int | bool] = {
    "map_width": 32, "map_height": 32, "max_ticks": 400,
    "stop_on_last_faction_standing": True,
    "initial_units_per_faction": 6, "max_units_per_faction": 24,
    "initial_energy": 60, "max_energy": 150,
    "vision_radius": 5, "signal_radius": 10, "signal_ttl": 3,
    "upkeep_cost": 1, "move_cost": 2, "harvest_cost": 2, "harvest_amount": 14,
    "attack_cost": 4, "attack_damage": 28, "kill_bounty": 20, "corpse_drop_max": 30,
    "broadcast_cost": 2, "reproduce_threshold": 100, "reproduce_cost": 55,
    "child_initial_energy": 45, "resource_cluster_count": 8, "max_cell_resource": 100,
    "regen_tile_threshold": 30, "regen_interval": 5, "regen_amount": 2,
}


def resolved_rules_params(overrides: dict | None = None) -> dict[str, int | bool]:
    return {**DEFAULT_RULES_PARAMS, **(overrides or {})}


def validate_rules_semantics(params: dict) -> list[str]:
    effective = resolved_rules_params(params)
    constraints = (("initial_units_per_faction", "max_units_per_faction"),
                   ("initial_energy", "max_energy"), ("child_initial_energy", "reproduce_cost"),
                   ("child_initial_energy", "max_energy"))
    return [f"{low} 不能超过 {high}" for low, high in constraints if effective[low] > effective[high]]


def metric_range(metric: str, params: dict | None = None) -> tuple[int, int]:
    p = resolved_rules_params(params)
    if metric == "SELF_STATE":
        return 0, 7
    if metric == "SELF_REG":
        return -100, 1000
    if metric.endswith("_DIR"):
        return -1, 4
    if metric == "TICK":
        return 0, max(1, p["max_ticks"] - 1)
    if "ENERGY" in metric:
        return 0, p["max_energy"]
    if metric in ("CELL_RESOURCE", "MAX_VISIBLE_RESOURCE"):
        return 0, p["max_cell_resource"]
    if metric.endswith("_DIST"):
        return 1, p["vision_radius"]
    if metric == "FACTION_UNIT_COUNT":
        return 1, p["max_units_per_faction"]
    if metric.startswith("ADJACENT_"):
        return 0, 4
    return 0, 10
