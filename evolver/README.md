# 阶段 3 离线演化器

从仓库根目录启动。需要 Python 3.10+、项目虚拟环境中的 `jsonschema` 和已经构建的 `engine/build/arena_sim.exe`（Linux/macOS 为 `arena_sim`）。演化器使用本地 JSON 契约、标准库线程池和引擎子进程。测试额外使用 `pytest`。

## 启动与复现

```powershell
$py = '.\.venv\Scripts\python.exe'
$common = @('--generations','20','--seeds-per-gen','5','--evolution-seed','2026','--run-id','acceptance','--rules-param','max_ticks=200')
& $py -B -m evolver @common --workers 1 --out-dir evolver/runs/review-one
& $py -B -m evolver @common --workers 4 --out-dir evolver/runs/review-four
Get-FileHash evolver/runs/review-one/generation_stats.json,evolver/runs/review-four/generation_stats.json
& $py -B tools/validate_contracts.py --generation-stats evolver/runs/review-one/generation_stats.json --replay evolver/runs/review-one/replays/gen_019.jsonl
```

`--out-dir` 直接指定本次运行目录，默认使用 `evolver/runs/offline_<seed>/`；提供 `--run-id` 后默认使用 `evolver/runs/<run_id>/`。每次使用新的或空的输出目录，以便保留上一轮结果。`generation_stats.json` 是已完成代数的索引。策略、回放及战报先在本卷写完再原子替换，最后发布统计索引。中断后仍可读取已发布的代，重新启动使用新的输出目录。

| 参数 | 默认值及用途 |
|---|---|
| `--generations`、`--seeds-per-gen` | 5 代，每代 5 个种子。契约范围分别为 1–1000 和 1–500 |
| `--evolution-seed`、`--workers` | uint64 种子 2026；并发数为 CPU 核数与 4 的较小值 |
| `--init-strategies <文件 ...>` | 按给定顺序分配槽位，要求 2–12 个不同策略 ID。默认顺序为采集、掠夺、游走 |
| `--factions-per-match` | 默认取种群数与 3 的较小值，支持 2–6 方 |
| `--elite-count`、`--max-retries` | 保留 1 个精英；非精英首轮失败后最多再试 3 次 |
| `--engine-bin`、`--no-engine-validation` | 可覆盖二进制路径。默认每局先以真实配置执行 `--validate-only` |
| `--rules-param key=value`、`--rules-json 文件` | 前者可重复，值按 JSON 解析，例如 `max_ticks=200`。后者直接提供规则参数对象，两个入口互斥 |
| `--no-save-replays` | 关闭每代首局回放，全部对局从 stdout 读取单行摘要 |
| `--inject-fault`、`--fault-failures N` | 按非精英槽位、按代独立计数，先失败 N 次再恢复。故障模式见下文 |

## 赛制、选择与统计口径

- 种子由演化种子和跨代连续的计数器经 SplitMix64 置换产生。同一运行内的不同计数器对应不同 uint64 种子。每个非精英槽位的每次尝试使用独立的 `random.Random`，由演化种子、代数、槽位和尝试序号共同确定。
- 全员参赛时每个种子一局。部分参赛时，每个种子安排 `P / gcd(P, M)` 局，每个槽位参赛 `M / gcd(P, M)` 次。同代的不同种子轮转对手；偶数种群的双人赛使用圆桌配对。并行结果按预先分配的对局序号合并。
- 引擎返回的 `faction_index` 是局内编号，经当局分组映射回固定的 `lineage_slot`，同时核对 `strategy_id`。固定色板按槽位分配，超过六个槽位循环用色。
- 独胜按引擎的 `winner_faction` 计数；并列第一只在胜者为 null 时计平。胜率保留四位小数。寿命是各场 `avg_lifespan_ticks_x100` 的均值除以 100，单位为 Tick。按均分、胜率、击杀数、采集量降序选精英，最后以槽位升序决胜。跨代最佳完全同键时保留最早一代。
- 精英保留原 ID 和策略内容，策略文件中的 `generation` 表示其产生代。普通变异以本槽位上代策略为主父代，交叉时另记录实际供体 ID。每次增删或调整 1–2 条规则。前五高频规则仅统计用户定义的正命中规则；回退待机占比的分母包含全部命中。死亡高峰列出所有并列最多的非零桶。
- `total_mutations_attempted` 包括每次重试；`total_validation_rejections` 每个失败提案计一次，包含策略师运行时异常；`total_fallbacks` 每个实际回退的槽位计一次。每代的 `mutations` 记录形成本代的操作。
- 为支持完整文件哈希比对，`created_at` 使用固定 UTC 复现纪元 `1970-01-01T00:00:00Z`。有回放时从实际回放头读取 `engine_version`；纯跑批时记录引擎二进制的 SHA-256 前 32 位十六进制指纹。比较两轮文件时请使用同一运行 ID、引擎、参数和 Python 环境。

## 产物

每代策略位于 `gen_000/strategies/slot_00.json` 等相对路径。以槽位命名也能支持 Windows 上与保留文件名同名的合法策略 ID。`gen_000/report.json` 保存排行、行为分析和规则 Diff。`gen_000/report.md` 提供中文排行、高频与休眠规则、回退比例和死亡热点。`replays/gen_000.jsonl` 等文件可以在阶段 2 viewer 的“打开回放”中选择。统计索引内的路径相对于索引所在目录，统一使用正斜杠。

## 故障注入与自动测试

```powershell
$py = '.\.venv\Scripts\python.exe'
foreach ($mode in 'retry_once','broken_json','always_invalid','duplicate_id','exception') {
    & $py -B -m evolver --generations 3 --seeds-per-gen 1 --rules-param max_ticks=10 --max-retries 1 --inject-fault $mode --no-save-replays --out-dir "evolver/runs/review-$mode"
    if ($LASTEXITCODE -ne 0) { throw "故障用例失败 $mode" }
}
& $py -B -m pytest evolver/tests
```

每个场景共 4 次非精英繁殖。`retry_once` 在每次繁殖首轮注入优先级越界，预期 4 次拦截、0 次回退；其余四个场景持续失败，预期各 8 次拦截、4 次父代回退。`mutations[].rejection_reasons` 保留尝试序号及错误位置。也可选 `priority`、`unknown_action`、`invalid_move`、`extra_field`、`empty_rules`、`reserved`，配合 `--fault-failures` 控制恢复时机。基线回退在父代缺失或无效时启用，独立单测直接覆盖这一分支。

策略师扩展入口为 `BaseStrategist.propose(context) -> Proposal`。上下文包含完整上代战报、槽位、主父代与精英池快照、目标代、确定性 RNG、从 1 起的尝试序号、上次错误以及已占用 ID。返回策略对象或 JSON 文本、中文理由和可选元信息。通过 `engine_loop.run(..., strategist=...)` 注入实现。提案统一经过契约、语义和谱系检查；策略师异常进入同一条重试与回退流程。引擎超时、退出码异常或摘要损坏会终止本次运行并报告对局、种子及槽位。

