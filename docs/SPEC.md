# AI 策略进化竞技场 — 引擎与规则规范（SPEC.md）

**规范版本**：`2.0.0`（支持策略契约 `schema_version = "1.0.0"` 与 `"2.0.0"`；所有 `1.0.0` 规则语义与回放字节流 100% 向后兼容）  
**适用范围**：`engine/`（C++20 确定性内核及 WASM 目标）、`evolver/`（Python 锦标赛与演化器）、`viewer/`（Web Canvas 回放器与共创工坊）。

本文档为系统唯一规则真相源。任何未明确说明的随机行为均视为 Bug；相同输入配置与随机种子必须产生 **SHA256 字节级一致** 的回放与结算结果。

---

## 1. 确定性铁律与 PRNG 算法

### 1.1 整数算术约束
- 仿真主循环、地图生成、出生点分布、规则评估、目标选择、冲突仲裁、结算评分与统计指标（含 `avg_lifespan_ticks_x100`）**全部使用定宽整数**（`int32_t` / `int64_t` / `uint64_t`），严禁使用 `float` / `double`。
- JSON 输出中对象键按固定顺序输出（动态映射如 `rule_hit_counts` 须按 key 字典序升序输出），确保跨运行字节级一致。

### 1.2 规范 PRNG（`SplitMix64`）与无状态哈希（`tie_hash`）
`engine/` 必须使用以下完全一致的参考算法（严禁使用 `std::mt19937` / `std::uniform_int_distribution`）：

```cpp
struct SplitMix64 {
    uint64_t state;
    explicit SplitMix64(uint64_t seed) : state(seed) {}

    uint64_t next_u64() {
        uint64_t z = (state += 0x9E3779B97F4A7C15ULL);
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
        z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
        return z ^ (z >> 31);
    }

    // 返回 [0, bound - 1] 均匀分布整数（bound > 0）
    uint64_t next_range(uint64_t bound) {
        uint64_t threshold = (0ULL - bound) % bound;
        while (true) {
            uint64_t r = next_u64();
            if (r >= threshold) return r % bound;
        }
    }
};

inline uint64_t mix64(uint64_t x) {
    x += 0x9E3779B97F4A7C15ULL;
    x = (x ^ (x >> 30)) * 0xBF58476D1CE4E5B9ULL;
    x = (x ^ (x >> 27)) * 0x94D049BB133111EBULL;
    return x ^ (x >> 31);
}

inline uint64_t tie_hash(uint64_t seed, uint64_t tag, uint64_t tick, uint64_t key) {
    return mix64(seed ^ mix64(tag) ^ mix64(tick * 0xD6E8FEB86659FD93ULL) ^ mix64(key));
}
```

固定 `tag` 常量：
- `TAG_RULE_WEIGHT = 1`
- `TAG_RANDOM_WALK = 2`
- `TAG_MOVE_AXIS = 3`
- `TAG_MOVE_CONTEST = 4`
- `TAG_BOUNTY_REM = 5`
- `TAG_REPRO_ORDER = 6`
- `TAG_REPRO_DIR = 7`
- `TAG_ATTACK_TIE = 8`
- `TAG_GUARD_TIE = 9`（规则语言 `2.0.0` 守卫动作近战反击平局打破专用，不影响 `1..8`）

---

## 2. 世界模型与默认数值参数

### 2.1 网格与距离
- 地图为 `map_width × map_height` 有界矩形网格（无环绕），左上角为 `(0, 0)`，`x ∈ [0, map_width - 1]`，`y ∈ [0, map_height - 1]`。
- 四邻域方向固定序号：`0: N (0, -1)`、`1: E (+1, 0)`、`2: S (0, +1)`、`3: W (-1, 0)`。
- 所有距离统一采用 **曼哈顿距离**：`dist((x1, y1), (x2, y2)) = |x1 - x2| + |y1 - y2|`。
- **独占格不变量**：任意 Tick 结束时，每个网格单元 `(x, y)` 至多被 **1** 个存活单位占据。

### 2.2 默认规则参数（可在 `match_config.json` 的 `rules_params` 中覆盖）

| 参数名 | 默认值 | 合法范围 | 含义 |
| :--- | :---: | :---: | :--- |
| `map_width` | `32` | `16..128` | 地图宽度 |
| `map_height` | `32` | `16..128` | 地图高度 |
| `max_ticks` | `400` | `10..5000` | 最大仿真 Tick 数 |
| `stop_on_last_faction_standing` | `true` | bool | 仅剩 ≤1 个流派有存活单位时提前结束 |
| `initial_units_per_faction` | `6` | `1..20` | 每个流派初始单位数（须 ≤ `max_units_per_faction`） |
| `max_units_per_faction` | `24` | `1..100` | 单流派同时存活单位上限 |
| `initial_energy` | `60` | `10..500` | 初始单位能量（须 ≤ `max_energy`） |
| `max_energy` | `150` | `20..1000` | 单单位能量上限 |
| `vision_radius` | `5` | `1..20` | 局部视觉曼哈顿半径 `R` |
| `signal_radius` | `10` | `1..40` | 公开广播听觉曼哈顿半径 `B` |
| `signal_ttl` | `3` | `1..20` | 广播信号有效持续 Tick 数 |
| `upkeep_cost` | `1` | `0..20` | 每 Tick 基础代谢耗能 |
| `move_cost` | `2` | `0..50` | `MOVE` 行动耗能 |
| `harvest_cost` | `2` | `0..50` | `HARVEST` 行动耗能 |
| `harvest_amount` | `14` | `1..100` | 单次采集上限 |
| `attack_cost` | `4` | `0..50` | `ATTACK` 行动耗能 |
| `attack_damage` | `28` | `1..200` | 单次近战伤害 |
| `kill_bounty` | `20` | `0..200` | 击杀奖励能量 |
| `corpse_drop_max` | `30` | `0..200` | 击杀掉落格内资源的上限 |
| `broadcast_cost` | `2` | `0..50` | `BROADCAST` 行动耗能 |
| `reproduce_threshold` | `100` | `10..1000` | 触发繁殖所需最低能量 |
| `reproduce_cost` | `55` | `1..500` | 繁殖父体消耗能量 |
| `child_initial_energy` | `45` | `1..500` | 子代出生能量（约束：`≤ reproduce_cost` 且 `≤ max_energy`） |
| `resource_cluster_count` | `8` | `1..64` | 初始富矿簇数量 |
| `max_cell_resource` | `100` | `10..1000` | 单格资源容量上限 |
| `regen_tile_threshold` | `30` | `1..1000` | 初始资源 ≥ 该阈值的格子永久标记为再生矿脉格 |
| `regen_interval` | `5` | `1..100` | 再生矿脉格每多少 Tick 再生一次 |
| `regen_amount` | `2` | `0..50` | 每次再生的资源量 |

---

## 3. 确定性地图生成与公平出生算法

使用对局主 PRNG `SplitMix64 rng(seed)` 顺序执行：

### 3.1 富矿簇生成
1. 所有格初始 `resource = 0`，`is_regen_tile = false`。
2. 循环 `resource_cluster_count` 次：
   - 采样中心 `cx = 2 + rng.next_range(map_width - 4)`，`cy = 2 + rng.next_range(map_height - 4)`。
   - 对曼哈顿距离 `d = |x - cx| + |y - cy| <= 2` 且在边界内的格子增加资源：
     - `d == 0`：`+60`
     - `d == 1`：`+35`
     - `d == 2`：`+15`
   - 每次累加后截断至 `[0, max_cell_resource]`。
3. 遍历全部网格（行优先 `(y, x)`）：若 `resource >= regen_tile_threshold`，标记 `is_regen_tile = true`。

### 3.2 对称矩形环流派出生（零三角函数）
设参战流派数为 `F`（`2 <= F <= 6`），流派下标 `0 .. F - 1`：
1. 计算内缩出生矩形：
   - `margin_x = map_width / 5`，`margin_y = map_height / 5`
   - `x0 = margin_x`，`x1 = map_width - 1 - margin_x`
   - `y0 = margin_y`，`y1 = map_height - 1 - margin_y`
   - `rw = x1 - x0`，`rh = y1 - y0`，周长 `P = 2 * (rw + rh)`。
2. 顺时针周长映射函数 `perim_point(p)`（`p ∈ [0, P - 1]`）：
   - `p < rw`：`(x0 + p, y0)`
   - `p < rw + rh`：`(x1, y0 + (p - rw))`
   - `p < 2 * rw + rh`：`(x1 - (p - rw - rh), y1)`
   - 否则：`(x0, y1 - (p - 2 * rw - rh))`
3. 采样随机起点 `offset = rng.next_range(P)`，生成 `F` 个均匀锚点 `anchors[k] = perim_point((offset + (k * P) / F) % P)`（`k = 0..F-1`）。
4. 对 `anchors[0..F-1]` 执行标准 Fisher-Yates 洗牌（`i` 从 `F - 1` 递减至 `1`，`j = rng.next_range(i + 1)`，交换 `anchors[i]` 与 `anchors[j]`）。
5. 依次为流派 `f = 0 .. F - 1` 生成 `initial_units_per_faction` 个初始单位：
   - 围绕锚点 `anchors[f] = (ax, ay)`，按曼哈顿距离环 `r = 0, 1, 2, ...` 从小到大扫描，同一 `r` 内按 `(y, x)` 行优先升序寻找合法且未被占用的格子放置单位。
   - 单位 ID 从 `1` 开始严格单调递增（`next_unit_id = 1`），`energy = initial_energy`，`born_tick = -1`。

---

## 4. 策略基因评估语义（Sensors & Actions）

### 4.1 感知指标（22 个整数传感器）
每个 Tick 开始时，所有存活单位仅能读取**Tick 起始只读快照**（`snapshot`），含当日所有存活单位、格内资源、以及所有活跃信号（满足 `tick_emitted < t` 且 `expires_at_tick >= t`）。

对单位 `u`（位置 `(ux, uy)`，流派 `uf`）：
- **自身与全局**：
  - `SELF_ENERGY`：`u.energy`
  - `CELL_RESOURCE`：当前格 `(ux, uy)` 的资源量
  - `TICK`：当前 Tick 编号 `t`（`0 .. max_ticks - 1`）
  - `FACTION_UNIT_COUNT`：快照中本流派存活单位总数
  - `ADJACENT_FREE_CELLS`：4 邻域中在边界内且快照无单位占据的格数（`0..4`）
- **局部视野（`dist <= vision_radius`）**：
  - `VISIBLE_ENEMY_COUNT`：视野内敌方存活单位数
  - `VISIBLE_ALLY_COUNT`：视野内己方其他存活单位数（不含 `u` 自身）
  - `ADJACENT_ENEMY_COUNT`：曼哈顿距离 `== 1` 的敌方存活单位数
  - `ADJACENT_ALLY_COUNT`：曼哈顿距离 `== 1` 的己方存活单位数
  - `NEAREST_ENEMY_DIST`：最近可见敌人的曼哈顿距离；无可见敌人时为 `999`
  - `NEAREST_ENEMY_ENERGY`：最近可见敌人的能量（同距离取能量最低，再取 `id` 最小）；无可见敌人时为 `999`
  - `NEAREST_ALLY_DIST`：最近可见友军（不含自身）的曼哈顿距离；无可见友军时为 `999`
  - `NEAREST_RESOURCE_DIST`：视野内 `resource > 0` 的最近格曼哈顿距离（当前格有矿则为 `0`）；视野内无矿时为 `999`
  - `MAX_VISIBLE_RESOURCE`：视野内所有格的最大 `resource`（无矿则为 `0`）
- **公开广播听觉（`dist <= signal_radius`，且 `emitter_id != u.id`）**：
  - `HEARD_ALLY_SIGNAL_RICH_ORE` / `HEARD_ALLY_SIGNAL_HELP` / `HEARD_ALLY_SIGNAL_RALLY` / `HEARD_ALLY_SIGNAL_DANGER`：听觉半径内来自己方其他单位、匹配对应类型的活跃信号条数
  - `HEARD_ENEMY_SIGNAL_RICH_ORE` / `HEARD_ENEMY_SIGNAL_HELP` / `HEARD_ENEMY_SIGNAL_RALLY` / `HEARD_ENEMY_SIGNAL_DANGER`：听觉半径内来自敌方单位、匹配对应类型的活跃信号条数

比较运算符 `op`：`LT (<)`、`LTE (<=)`、`EQ (==)`、`NEQ (!=)`、`GTE (>=)`、`GT (>)`。  
规则内 `conditions` 为逻辑 **AND**（空数组恒为真）。

### 4.2 动作可行性判定与目标解析
只有**条件全部成立**且**动作可行**的规则才进入候选集：

1. `IDLE`：恒可行。
2. `HARVEST`：可行当且仅当快照中当前格 `CELL_RESOURCE > 0`。
3. `BROADCAST`：恒可行（广播类型 `signal_type ∈ {RICH_ORE, HELP, RALLY, DANGER}`）。
4. `ATTACK`：可行当且仅当快照中 `ADJACENT_ENEMY_COUNT >= 1`。目标选择：
   - `LOWEST_ENERGY_ENEMY`：相邻敌人中 `energy` 最小者；平局取 `tie_hash(seed, TAG_ATTACK_TIE, tick, (u.id << 32) | target.id)` 最大者。
   - `HIGHEST_ENERGY_ENEMY`：相邻敌人中 `energy` 最大者；同上打破平局。
   - `NEAREST_ENEMY`：相邻敌人中 `tie_hash` 最大者（因所有相邻敌人距离均为 1）。
5. `REPRODUCE`：可行当且仅当快照中 `u.energy >= reproduce_threshold` 且 `ADJACENT_FREE_CELLS >= 1` 且 `FACTION_UNIT_COUNT < max_units_per_faction`。
6. `MOVE`：根据 `move_target` 解析目标坐标 `(tx, ty)`，若不存在目标则该规则**不可行**（自动顺延尝试低优先级规则）：
   - `TOWARD_NEAREST_RESOURCE`：视野内 `resource > 0` 且 `(x, y) != (ux, uy)` 的格，取 `dist` 最小，平局取 `resource` 最大，再取 `(y, x)` 行优先最小。
   - `TOWARD_RICHEST_RESOURCE`：视野内 `resource > 0` 且 `(x, y) != (ux, uy)` 的格，取 `resource` 最大，平局取 `dist` 最小，再取 `(y, x)` 行优先最小。
   - `TOWARD_NEAREST_ENEMY`：视野内敌人取 `dist` 最小，平局取 `energy` 最小，再取 `id` 最小。
   - `TOWARD_WEAKEST_ENEMY`：视野内敌人取 `energy` 最小，平局取 `dist` 最小，再取 `id` 最小。
   - `AWAY_FROM_NEAREST_ENEMY`：按 `TOWARD_NEAREST_ENEMY` 选定威胁坐标 `(tx, ty)`。
   - `TOWARD_NEAREST_ALLY`：视野内其他友军取 `dist` 最小，平局取 `id` 最小。
   - `TOWARD_ALLY_SIGNAL`：听觉半径内 `s.faction == uf`、`s.emitter_id != u.id`、`(s.x, s.y) != (ux, uy)`，且若规则指定了 `signal_type` 则须匹配；取 `tick_emitted` 最大（最新），平局取 `dist` 最小，再取 `s.id` 最小。
   - `TOWARD_ENEMY_SIGNAL`：同上，限定 `s.faction != uf`。
   - `TOWARD_MAP_CENTER`：`(map_width / 2, map_height / 2)`（若单位已在该格则不可行）。
   - `RANDOM_WALK`：恒可行。候选为所有在边界内且快照无单位占据的 4 邻域格；若 4 邻域均被占据则退化为所有在边界内的 4 邻域格；按方向序 `N, E, S, W` 排列并用 `tie_hash(seed, TAG_RANDOM_WALK, tick, u.id) % count` 选择目标格。

   **步进方向解析（针对非 `RANDOM_WALK`）**：
   - `TOWARD_*`：取所有在边界内且**严格缩短**到 `(tx, ty)` 曼哈顿距离的 4 邻域格（1 或 2 个）。若存在快照空闲格则仅保留空闲格；若仍有 2 个候选，优先选择 `|tx - ux|` 与 `|ty - uy|` 较大者对应的轴向；若两轴差值相等，用 `tie_hash(seed, TAG_MOVE_AXIS, tick, u.id) & 1` 选择（`0` 选水平，`1` 选垂直）。
   - `AWAY_FROM_NEAREST_ENEMY`：取所有在边界内的 4 邻域格，计算新距离 `d_new = dist(n, (tx, ty))`。先筛选出最大化 `d_new` 的候选集（须满足 `d_new >= dist(u, (tx, ty))`；若无则保留所有在边界内邻域中 `d_new` 最大者）；若其中存在快照空闲格则仅保留空闲格；仍平局时按 `N, E, S, W` 排列并用 `tie_hash(seed, TAG_MOVE_AXIS, tick, u.id) % count` 择一。

### 4.3 优先级与权重选择规则
对每个存活单位 `u`：
1. 收集所有**条件满足且动作可行**的规则。
2. 若候选集为空，执行兜底动作 `IDLE`，记 `matched_rule_id = "__fallback_idle__"`。
3. 否则找出候选集中的最高 `priority = P_max`，仅保留 `priority == P_max` 的规则（保持其在策略数组中的原始顺序）。
4. 若仅 1 条，直接命中；若多条同优先级规则并存，设权重和 `W = sum(rule.weight)`，计算 `pick = tie_hash(seed, TAG_RULE_WEIGHT, tick, u.id) % W`，按原始顺序累加权重落入首个区间对应的规则即为命中规则。

### 4.4 规则语言 `2.0.0` 扩展语义与 `1.0.0 -> 2.0.0` 无损迁移

当策略基因 `schema_version == "2.0.0"` 时，在完整保留 §4.1–§4.3 全部传感器、动作与权重抽签规则的基础上，启用以下确定性扩展（`schema_version == "1.0.0"` 的策略严禁使用任何 `2.0.0` 专属字段、传感器或动作）：

1. **单位状态寄存器与通用计数器（FSM）**：
   - 每个存活单位维护两个定宽整数寄存器：`state ∈ [0, 7]` 与 `reg ∈ [-100, 1000]`；初始出生（`spawn`）与繁殖新生子代（`REPRODUCE`）均初始化为 `state = 0`、`reg = 0`。
   - 新增只读快照传感器（读取 Tick 起始快照值，同 Tick 内不受其他单位或前序候选规则影响）：
     - `SELF_STATE`：快照中 `u.state`（`0..7`）
     - `SELF_REG`：快照中 `u.reg`（`-100..1000`）
   - 规则可选后置写入字段 `set_state`（`0..7`）与 `set_reg`（`-100..1000`）：**仅当该规则在 Phase 1 最终命中（成为单位本 Tick 执行意图）**时，在 Phase 1 结束、进入 Phase 2 之前同步更新 `u.state = rule.set_state` 及/或 `u.reg = rule.set_reg`；未命中或因动作不可行而顺延的候选规则严禁产生任何寄存器副作用。
2. **纯整数相对方位传感器（零三角函数）**：
   - 设单位快照位置为 `(ux, uy)`，目标位置为 `(tx, ty)`，令 `dx = tx - ux`，`dy = ty - uy`。方向编码函数 `dir_code(dx, dy)` 定义为：
     - 无对应目标：`-1`
     - `dx == 0 && dy == 0`（同格）：`0`
     - `dy < 0 && |dy| >= |dx|`（北主象限 `N`）：`1`
     - `dx > 0 && |dx| > |dy|`（东主象限 `E`）：`2`
     - `dy > 0 && |dy| >= |dx|`（南主象限 `S`）：`3`
     - `dx < 0 && |dx| > |dy|`（西主象限 `W`）：`4`
   - 新增 4 个方位传感器：
     - `NEAREST_ENEMY_DIR`：锁定视野内最近可见敌人（平局取 `energy` 最小，再取 `id` 最小），无可见敌人返回 `-1`；
     - `NEAREST_ALLY_DIR`：锁定视野内最近其他存活友军（平局取 `id` 最小），无可见友军返回 `-1`；
     - `NEAREST_RESOURCE_DIR`：锁定视野内 `resource > 0` 的最近矿格（**含当前格 `dist == 0`**；同距离取 `resource` 最大，再取 `(y, x)` 行优先最小），视野内无矿返回 `-1`；
     - `NEAREST_SIGNAL_DIR`：锁定听觉半径内 `emitter_id != u.id` 的活跃信号（取 `tick_emitted` 最大，平局取 `dist` 最小，再取 `s.id` 最小，含同格 `dist == 0`），无活跃信号返回 `-1`。
3. **条件 OR 组（`condition_groups`）**：
   - `2.0.0` 规则除 `conditions`（AND 列表，长度 `0..8`，空数组恒真）外，可附带可选字段 `condition_groups`（长度 `1..4` 的数组，每项为长度 `1..8` 的 `condition_v2` 数组）。
   - 规则条件总判定公式：`all_of(conditions) && (condition_groups 未提供 || any_of(group -> all_of(group), condition_groups))`。
4. **编队跟随（`FOLLOW`）与据点守卫（`GUARD`）动作**：
   - **`FOLLOW`**（必填 `follow_target ∈ {NEAREST_ALLY, LOWEST_ENERGY_ALLY, HIGHEST_ENERGY_ALLY}`）：
     - 可行性：快照视野内存在至少 1 名其他存活友军（`VISIBLE_ALLY_COUNT >= 1`）。目标友军分别按 `(dist, id)`、`(energy, dist, id)`、`(-energy, dist, id)` 升序最小锁定。
     - 结算语义：设与目标友军的快照曼哈顿距离为 `d`。若 `d > 1`，按 §4.2 `TOWARD_*` 步进解析目标邻格（若不存在缩短距离的边界内邻格则该规则不可行），汇入 Phase 4 `movement` 扣除 `move_cost` 并参与碰撞仲裁；若 `d == 1`，该规则可行且单位本 Tick 原地护卫（不进入 `moving`、不扣 `move_cost`）。帧快照 `unit.action` 记为 `"FOLLOW"`。
   - **`GUARD`**（必填 `guard_target ∈ {CURRENT_CELL, NEAREST_RESOURCE, ALLY_SIGNAL}`；仅当 `guard_target == "ALLY_SIGNAL"` 时可选 `signal_type`）：
     - 锚点解析：`CURRENT_CELL` 恒取 `(ux, uy)`；`NEAREST_RESOURCE` 取视野内 `resource > 0`（含当前格 `dist == 0`）按 `(dist, -resource, y * map_width + x)` 最小的矿格；`ALLY_SIGNAL` 取听觉半径内 `s.faction == uf` 且 `s.emitter_id != u.id`（含同格 `dist == 0`，若指定 `signal_type` 则须匹配）按 `(-tick_emitted, dist, s.id)` 最小的信号格。无锚点则规则不可行。
     - 结算语义：设单位与锚点的快照距离为 `d`。若 `d > 1`，按 §4.2 `TOWARD_*` 步进解析目标邻格（无合法邻格则不可行），汇入 Phase 4 `movement` 扣除 `move_cost`；若已在守卫圈内（`d <= 1`）：当快照 `ADJACENT_ENEMY_COUNT >= 1` 时，选定相邻敌人中 `energy` 最小者（平局取 `tie_hash(seed, TAG_GUARD_TIE, tick, (u.id << 32) | target.id)` 最大者），汇入 Phase 3 近战结算（扣除 `attack_cost`、累加 `attack_damage`、计入 `attacks_made++` 并发出 `ATTACK`/`KILL` 事件）；当 `ADJACENT_ENEMY_COUNT == 0` 时原地警戒（零行动耗能）。存活单位本帧 `unit.action` 统一记为 `"GUARD"`。
5. **标准无损迁移函数（`1.0.0 -> 2.0.0`）**：
   - 对任意合法 `1.0.0` 策略对象，标准迁移 `migrate_v1_to_v2` 输出等价 `2.0.0` 策略：`schema_version` 设为 `"2.0.0"`；保持顶层元数据与 `rules` 顺序不变；对每条规则，若原 `conditions` 非空则置 `"conditions": []` 且 `"condition_groups": [old_conditions]`，若原 `conditions` 为 `[]` 则保留 `"conditions": []` 且不生成 `condition_groups`。
   - **字节级等价不变量**：任意 `1.0.0` 策略组合与其经 `migrate_v1_to_v2` 转换后的 `2.0.0` 策略组合，在相同 `seed` 与 `rules_params` 下运行产出的 `replay.jsonl` 与 `summary.json` 必须 **SHA256 100% 相同**。

---

## 5. 七阶段确定性 Tick 结算顺序

每个 Tick `t`（从 `0` 开始）严格按以下 7 个阶段顺序执行：

### Phase 1 — 感知与决策（Sense & Decide）
- 冻结 Tick 起始快照；按 `unit_id` 升序为所有存活单位评估策略，确定每个单位的意图动作、目标与 `matched_rule_id`，累加对应流派的 `rule_hit_counts[matched_rule_id]`。

### Phase 2 — 公开广播（Broadcast）
- 按 `unit_id` 升序处理所有意图为 `BROADCAST` 的单位：
  - `u.energy -= broadcast_cost`
  - 分配单调递增信号 ID `next_signal_id++`，创建信号 `{id, emitter_id: u.id, faction: u.faction, x: u.x, y: u.y, signal_type, tick_emitted: t, expires_at_tick: t + signal_ttl}`，写入活跃信号池（在 `t + 1 .. t + signal_ttl` 期间对其他单位可见）。
  - 记录 `BROADCAST` 事件与流派 `broadcasts_sent++`。

### Phase 3 — 近战结算（Combat / Attack）
- 收集所有意图为 `ATTACK` 的单位（按 `unit_id` 升序）：
  - 扣除 `u.energy -= attack_cost`，流派 `attacks_made++`。
  - 累计对目标单位 `target` 的总伤害 `pending_damage[target.id] += attack_damage`，并记录攻击者列表 `attackers_of[target.id].push_back(u.id)`，同时发出 `ATTACK` 事件。
- **同步结算伤害与击杀**（按被攻击目标 `target.id` 升序）：
  - 记录 `pre_hit_energy = target.energy`（注意：若目标本 Tick 自身也发动了攻击或广播，这里指 Phase 3 扣除伤害前该目标当前的剩余能量，且最小截断为 `0` 用于掉落计算）。
  - `target.energy -= pending_damage[target.id]`。
  - 若 `target.energy <= 0`：
    - 标记 `target` 死亡（移出存活列表与网格占位），记入流派 `deaths++`、死亡热区桶、累计寿命 `t - max(0, target.born_tick)`（初始单位在 Tick 0 死亡贡献 `0`）。
    - **尸体资源掉落**：设 `drop = min(max(0, pre_hit_energy) / 2, corpse_drop_max)`，将 `drop` 加到 `(target.x, target.y)` 格内并截断至 `max_cell_resource`；`KILL.corpse_drop` 记录该格资源的实际增加量。
    - **击杀赏金分配**：设 `k = attackers_of[target.id].size()`，基础份额 `base = kill_bounty / k`，余数 `rem = kill_bounty % k`。将攻击者按 `tie_hash(seed, TAG_BOUNTY_REM, t, attacker_id)` 降序排列，前 `rem` 名获得 `base + 1`，其余获得 `base`（仅发给本阶段结算后仍存活的攻击者，且截断至 `max_energy`）；`KILL.bounty` 记录所有存活攻击者经上限截断后实际到账的赏金总和（同步互杀时到账为 `0`），同时将 `kills++` 计入排序首位的击杀归属攻击者所在流派，发出 `KILL` 事件。

### Phase 4 — 移动与碰撞不动点仲裁（Movement）
仅针对 Phase 3 之后仍存活的单位集合 `S`：
1. 所有意图为 `MOVE` 的存活单位扣除 `u.energy -= move_cost`，加入集合 `moving`（并记录意图目标格 `dst[u]`）；其余存活单位为 `stationary`（占据 `pos[u]`）。
2. **对撞取消**：若存在 `u, v ∈ moving` 满足 `dst[u] == pos[v]` 且 `dst[v] == pos[u]`，则同时将 `u` 和 `v` 移入 `stationary`。
3. **不动点迭代**（重复直至一整轮无变化）：
   - 规则 A（撞静态单位）：任何 `u ∈ moving`，若 `dst[u]` 等于任意 `s ∈ stationary` 的 `pos[s]`，则将 `u` 移入 `stationary`。
   - 规则 B（同格争夺）：对所有被 `>= 2` 个 `moving` 单位同时瞄准的目标格 `c`，选出唯一胜者（`u.energy` 最大者优先；平局取 `tie_hash(seed, TAG_MOVE_CONTEST, t, u.id)` 最大者），其余争夺者全部移入 `stationary`。
4. **同步提交**：剩余所有 `u ∈ moving` 同步更新 `pos[u] = dst[u]`。

### Phase 5 — 资源采集（Harvest）
- 按 `unit_id` 升序处理 Phase 3 后仍存活且意图为 `HARVEST` 的单位：
  - `u.energy -= harvest_cost`
  - 实际采集量 `gained = min(harvest_amount, grid[u.y][u.x].resource)`
  - `grid[u.y][u.x].resource -= gained`
  - `u.energy = min(max_energy, u.energy + gained)`
  - 流派 `total_harvested += gained`。

### Phase 6 — 繁殖（Reproduce）
- 收集 Phase 3 后仍存活、意图为 `REPRODUCE` 且当前 `u.energy >= reproduce_threshold` 的单位。
- 按 `tie_hash(seed, TAG_REPRO_ORDER, t, u.id)` 降序排列；依次处理：
  - 若本流派当前存活数 `>= max_units_per_faction`，跳过（不扣能）。
  - 计算起始方向 `d0 = tie_hash(seed, TAG_REPRO_DIR, t, u.id) % 4`，依次检查 `(d0 + k) % 4`（`k = 0..3`）对应的 4 邻域格，选择首个在边界内且当前无存活单位占据的格 `(cx, cy)`。
  - 若无空邻格，跳过（不扣能）。
  - 否则：`u.energy -= reproduce_cost`，生成新单位 `{id: next_unit_id++, faction: u.faction, x: cx, y: cy, energy: child_initial_energy, born_tick: t}`（出生帧中记录为 `action = "IDLE"`、`matched_rule_id = "__newborn__"`，不计入 `rule_hit_counts`，从下一 Tick 起参与决策与代谢），流派 `births++`，发出 `REPRODUCE` 事件。

### Phase 7 — 基础代谢、饥饿死亡、矿脉再生与终局判定
1. **代谢与饥饿**（按 `unit_id` 升序遍历全部存活单位）：
   - 仅 `u.born_tick < t` 的单位扣除 `u.energy -= upkeep_cost`（当 Tick 刚出生的子代免本 Tick 代谢，以 `child_initial_energy` 进入下一 Tick）。
   - 将能量截断至 `<= max_energy`。
   - 若 `u.energy <= 0`：标记死亡并移出网格，流派 `deaths++`、记录死亡热区桶与寿命，发出 `STARVE` 事件（无击杀赏金、无尸体掉落）。
2. **矿脉再生**：若 `(t + 1) % regen_interval == 0`，遍历所有 `is_regen_tile == true` 的格，执行 `resource = min(max_cell_resource, resource + regen_amount)`。
3. **信号过期清理**：移除 `expires_at_tick <= t` 的信号（注意：Tick `t` 决策阶段已完整听取 `expires_at_tick >= t` 的信号；本 Tick 新发出的信号 `expires_at_tick = t + signal_ttl > t`，保留供下一 Tick 使用）。
4. **帧记录**：写出本 Tick `t` 的 `record_type: "frame"`（反映 Tick `t` 结算结束后的存活单位、非零资源格、本 Tick 结束后仍未过期即 `expires_at_tick > t` 的活跃信号及本 Tick 产生的事件列表）。
5. **终局判定**：
   - 统计当前有存活单位的流派数 `alive_factions`。
   - 若 `stop_on_last_faction_standing == true` 且 `alive_factions <= 1`：以 `termination_reason = "ELIMINATION"` 结束对局。
   - 否则若 `t + 1 >= max_ticks`：以 `termination_reason = "MAX_TICKS"` 结束对局。

---

## 6. 结算评分与排名规则

对局结束时（总经历 Tick 数 `total_ticks = last_tick + 1`），为每个流派 `f` 计算整数指标与总分：
- `alive_units`：终局存活单位数
- `total_alive_energy`：终局所有存活单位能量总和
- `sole_survivor_bonus`：若 `termination_reason == "ELIMINATION"` 且 `alive_units > 0`，为 `500`，否则为 `0`
- `score = alive_units * 100 + total_alive_energy + kills * 30 + (total_harvested / 10) + sole_survivor_bonus`
- `avg_lifespan_ticks_x100`：
  - 每个存活至终局的单位贡献寿命 `total_ticks - max(0, born_tick)`；已死亡单位在其死亡 Tick `t_d` 贡献 `t_d - max(0, born_tick)`（确保 `>= 0`）。
  - `total_spawned = initial_units_per_faction + births`。
  - `avg_lifespan_ticks_x100 = (sum_lifespan * 100) / total_spawned`。
- `death_heatmap_buckets`：长度为 16 的整数数组（`4 × 4` 空间桶，行优先），死亡坐标 `(x, y)` 落入桶 `by * 4 + bx`，其中 `bx = min(3, (x * 4) / map_width)`，`by = min(3, (y * 4) / map_height)`。

**排名排序键（降序）**：
1. `score` 降序
2. `alive_units` 降序
3. `total_alive_energy` 降序
4. `kills` 降序
5. `total_harvested` 降序
6. `faction_index` 升序（仅作稳定输出顺序；若前 5 项与前一名完全相同，则共享相同 `rank`，且若多个流派并列第 1 名则 `winner_faction = null`）。

---

## 7. `arena_sim` CLI 契约

可执行文件名：`arena_sim`（Windows 下为 `arena_sim.exe`）。

### 命令行参数
- `--config <path>`（必填）：对局配置文件路径（符合 `contracts/match_config.schema.json`）。配置中相对路径形式的 `factions[].strategy_path` **一律相对于该 `match_config.json` 所在目录解析**；若某流派未提供 `color_hint`，按 `faction_index` 依次使用默认色板：`["#2E86AB", "#D64933", "#2CA58D", "#F4A261", "#7B2CBF", "#E76F51"]`。
- `--replay-out <path>`（可选）：输出完整回放流 JSONL 路径（每行符合 `contracts/replay_frame.schema.json`）。
- `--summary-out <path>`（可选）：单独输出终局摘要 JSON 路径（等同于回放流最后一行 `record_type: "summary"`）。
- `--no-replay`（可选开关）：跳过逐帧回放序列化以加速批量锦标赛（不可与 `--replay-out` 同时给出）。
- `--validate-only`（可选开关）：仅校验对局配置与引用的所有策略文件合法性后退出，不执行仿真。
- `--seed <uint64>`（可选）：覆盖 `match_config.json` 中的 `seed`（方便批量多 Seed 循环赛无需反复改写配置文件）。
- `--batch <manifest_path>`（`2.0.0` 新增，与 `--config` 互斥）：批量执行符合 `contracts/batch_manifest.schema.json` 的对局清单。清单内唯一策略文件在内存中一次性预解析与编译，仅按当场对局槽位动态绑定 `color_hint`；支持可选 `--batch-out <jsonl_path>`（省略时逐行输出至 `stdout`）与 `--jobs <int>`（工作线程数，默认 `1`；无论 `--jobs` 取何值，输出行的顺序及每局 `replay_out` / `summary_out` 字节内容必须与逐局独立调用 `--config` **SHA256 100% 一致**）。
- `--migrate-v2 <strategy_path>`（`2.0.0` 新增，与 `--config` / `--batch` 互斥）：校验输入 `1.0.0`（或已是 `2.0.0`）策略并按 §4.4 第 5 款输出等价 `2.0.0` 策略 JSON（可选 `--out <path>`，省略时写至 `stdout`）。

### 退出码约定
- `0`：成功。
- `2`：命令行参数错误或文件读写失败。
- `3`：配置或策略 JSON 语法/契约校验失败（须向 `stderr` 打印清晰错误原因）。
- `4`：内部不变量断言失败（若发生即严重引擎缺陷）。

---

## 8. `replay.jsonl` 契约概要

每行一条独立紧凑 JSON（LF `\n` 换行，末尾保留一个 `\n`）：
1. **首行 `header`**：元数据、解析后的完整 `rules_params`、参战流派列表、所有 `initial_regen_tiles` 坐标数组 `[[x, y], ...]`。
2. **中间 `T` 行 `frame`**：每个已执行 Tick 的 `tick`、`units`、`resources`（稀疏 `[x, y, amount]`，按 `(y, x)` 升序，仅含 `amount > 0`）、`signals`（按 `id` 升序）、`events`。**稀疏寄存器约定**：`unit_snapshot` 中仅当 `u.state != 0` 时写出 `"state": u.state`，仅当 `u.reg != 0` 时写出 `"reg": u.reg`；值为 `0` 时一律省略，以保证所有 `1.0.0` 策略及由 `1.0.0` 迁移的等价 `2.0.0` 策略产出的回放字节流完全不变。
3. **末行 `summary`**：终局原因、胜者与按名次排列的各流派完整统计。

完整字段约束以 `contracts/strategy.schema.json`、`contracts/match_config.schema.json`、`contracts/batch_manifest.schema.json`、`contracts/replay_frame.schema.json`、`contracts/generation_stats.schema.json`、`contracts/benchmark_report.schema.json`、`contracts/map_elites.schema.json` 为准。
