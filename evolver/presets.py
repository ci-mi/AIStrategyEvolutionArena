"""T14 tactical environments. Keep sparse overrides in run artifacts."""
PRESETS = {
    "standard": {},
    "resource_desert": dict(resource_cluster_count=3, upkeep_cost=2, move_cost=4, regen_interval=3),
    "high_freq_signal": dict(signal_radius=20, signal_ttl=8, broadcast_cost=0),
    "large_army": dict(map_width=64, map_height=64, initial_units_per_faction=20,
                       max_units_per_faction=80, max_ticks=800),
}


def preset_rules(name, overrides):
    if not isinstance(name, str) or name not in PRESETS:
        raise ValueError("未知战术预设")
    if not isinstance(overrides, dict):
        raise ValueError("规则参数必须是对象")
    return {**PRESETS[name], **overrides}
