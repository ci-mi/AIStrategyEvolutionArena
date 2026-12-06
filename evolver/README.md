# 策略演化器

从仓库根目录启动。需要 Python 3.10+、项目虚拟环境中的 `jsonschema` 和已经构建的 `engine/build/arena_sim.exe`（Linux/macOS 为 `arena_sim`）。演化器使用本地 JSON 契约、标准库线程池和引擎子进程。测试额外使用 `pytest`。

## LLM 策略师与多臂对照

模型默认使用 `--llm-protocol patch`，按顺序提交 1 至 8 个局部操作；`full` 适合在同一固定基准下比较完整策略输出。Python 指定子代 ID、代数与主父代，所有战术字段经过契约与语义门禁。每代战报的对手分差来自全部结算，死因、广播与生存曲线来自标有种子的代表性回放；关闭回放时仍可获得对手统计。

`llm_usage.json` 给出分代请求、Token、耗时和估算费用（USD）。可用 `--llm-input-cost-per-1m` 与 `--llm-output-cost-per-1m` 配置每百万 Token 单价。`lineage_memory.json` 保存全部谱系经验，Prompt 使用最近五代和历史最佳。混合模式的用量只统计分配到模型的槽位。

```powershell
.\.venv\Scripts\python.exe -B -m evolver.ab_eval --include-random --protocols patch full --generations 6 --bench-seeds 16 --out-dir evolver/runs/comparison
```

不同服务或混合槽位可用 `--arms-json` 指定，每个臂需有唯一 `id` 和 `mutator`，可提供 `llm_model`、`llm_protocol`、`llm_base_url`、`api_key_env` 和混合模式的 `llm_slots`。凭据由环境变量或本机 .env 提供。报告使用相同种子、初始策略和固定对手；某类槽位在最终代无候选时，其直接基准结果为 null。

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
| `--generations`、`--seeds-per-gen` | 5 代，每代 12 个种子。契约范围分别为 1–1000 和 1–500 |
| `--evolution-seed`、`--workers` | uint64 种子 2026；并发数为 CPU 核数与 4 的较小值 |
| `--init-strategies <文件 ...>` | 按给定顺序分配槽位，要求 2–12 个不同策略 ID。默认顺序为采集、掠夺、游走 |
| `--factions-per-match` | 默认取种群数与 3 的较小值，支持 2–6 方 |
| `--elite-count`、`--max-retries` | 保留 1 个精英；非精英首轮失败后最多再试 3 次 |
| `--engine-bin`、`--no-engine-validation` | 可覆盖二进制路径。默认每代在线程池启动前对每个不同槽位组合执行一次 `--validate-only` |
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
- 离线 random 模式为支持完整文件哈希比对，`created_at` 使用固定 UTC 复现纪元 `1970-01-01T00:00:00Z`。有回放时从实际回放头读取 `engine_version`；纯跑批时记录引擎二进制的 SHA-256 前 32 位十六进制指纹。比较两轮文件时请使用同一运行 ID、引擎、参数和 Python 环境。

## 固定基准与名人堂

CLI 默认每组使用 16 个固定种子。`--bench-seeds` 接受 0–500，0 关闭。`--bench-seed` 默认为 20260808，接受 uint64。`--hall-size` 默认为 8，接受 0–32，0 关闭名人堂。Python API 和 Studio 默认关闭基准。Studio 接受每代 1–200 个种子和每组 0–200 个基准种子。

启用后，每代发布统计索引，再发布经契约校验的 `benchmark.json`。冠军坐 0 号位，分别对阵三个冻结基线。两方赛以 1v1 汇总为主基准，三方赛枚举三组双基线对手，四至六方赛使用全部三个基线组成四方局。比较运行时应保持引擎、赛制、规则覆盖、基线与基准种子一致。代内冠军沿用原排名，基准最佳依次按主基准独胜率、Wilson 95% 下界、均分和最早代数选出。

各组合与汇总都从场次及整数总分计算。平局计入独胜率分母。每代冠军先挑战规则不同的历史成员，独胜率的 Wilson 95% 上界严格低于 50% 时记录该对手的退化告警。结果缓存在本次进程内，缓存命中按子对阵计数，实际引擎场数单列。随机变异阈值和 LLM 行动成本随有效规则联动。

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

## LLM 与混合演化

从仓库根目录运行。可把 `.env.example` 中一组配置填写在本机 `.env`，或通过进程环境变量设置。CLI 覆盖值优先于进程环境，进程环境优先于配置文件。用 `--env-file <path>` 可指定文件。远程服务需要 `LLM_API_KEY`，回环服务允许空密钥。模型与端点都需要指定。

零费用联调时，先在一个终端启动本地 Mock，在第二个终端执行演化。Mock 从战报 Prompt 读取主父代并改变首条规则的权重。用新的运行 ID 可以保留每次结果。

```powershell
.\.venv\Scripts\python.exe -B -m evolver.mock_server --port 8766
```

```powershell
.\.venv\Scripts\python.exe -B -m evolver --mutator llm --llm-base-url http://127.0.0.1:8766/v1 --llm-model local-mock --run-id mock_demo --generations 5 --seeds-per-gen 3 --rules-param max_ticks=25
```

`--mutator hybrid` 默认让模型负责当代排名最低的非精英槽位，其余非精英使用随机变异。可用 `--llm-slots 0 2` 按固定槽位指定；精英始终原样保留。模型输出通过与离线模式相同的策略门禁，重试时收到上次校验问题。耗尽尝试后使用已验证的父代。真实服务填好配置后可直接运行：

```powershell
.\.venv\Scripts\python.exe -B -m evolver --mutator llm --run-id live_review --generations 6 --seeds-per-gen 5 --rules-param max_ticks=250
```

| 配置 | 默认值 | CLI 覆盖 |
|---|---:|---|
| LLM_BASE_URL、LLM_MODEL | 必填 | `--llm-base-url`、`--llm-model` |
| LLM_TIMEOUT_SEC | 60 秒 | `--llm-timeout` |
| LLM_MAX_TOKENS | 2048 | `--llm-max-tokens` |
| LLM_TEMPERATURE | 0.7 | `--llm-temperature` |
| LLM_MAX_TOTAL_TOKENS | 100000，0 关闭限制 | `--llm-max-total-tokens` |
| LLM_JSON_MODE | auto | `--llm-json-mode auto/on/off` |
| LLM_PROTOCOL | patch | `--llm-protocol patch/full` |
| LLM_INPUT_COST_PER_1M、LLM_OUTPUT_COST_PER_1M | 0 USD / 百万 Token | `--llm-input-cost-per-1m`、`--llm-output-cost-per-1m` |
| LLM_HTTP_RETRIES | 2 | `--llm-http-retries` |

`--max-retries` 控制每个非精英槽位收到无效提案后可重试的次数。`--llm-http-retries` 独立控制单次提案的超时、连接失败、429 和临时服务错误重试。auto 遇到 400 或 422 会撤去 response_format，再次调用沿用这个选择。

每个检查点在运行根目录原子写入 `llm_usage.json`。每次 HTTP 尝试或预算拦截追加到目标子代的 `gen_NNN/llm_trace.jsonl`。成功数指收到可读补全，提案是否通过规则门禁请查 `mutations[].outcome`。预算拦截单独计数。401、403 或 404 会关闭本次运行对该端点的后续请求，后续受影响的提案计入 endpoint_blocks。请求前以 UTF-8 字节数和协议余量预留输入额度，并按剩余额度降低 max_tokens。完整回执按供应商 usage 结算，缺失时按长度估算；超时或无法解析的回执保守计费。模型隐藏提示和供应商计费规则只能以服务端回执核实。LLM 与混合模式写入实际模型名和 UTC 运行时间。

## Web 运行控制台

在仓库根目录使用已安装项目依赖的虚拟环境，先确认本机已有构建好的 `engine/build/arena_sim.exe`，再运行以下命令。

```powershell
.\.venv\Scripts\python.exe -m evolver.studio --port 8765
```

打开 [本机运行控制台](http://127.0.0.1:8765/viewer/?mode=studio)。选择基线策略、种子和规则即可启动对局，或配置代数、每代种子数和精英数启动演化。服务每次运行一个计算任务。中止会终止计算进程及其子进程，已写入的文件保留。重新启动服务后可以从历史记录打开已完成的产物。

默认监听回环地址，使用 `--port 0` 可让系统分配端口。可通过 `--engine-bin` 指定可执行文件、`--runs-dir` 指定专用产物目录、`--env-file` 指定本机模型配置。默认单局目录为 `evolver/runs/studio_matches/<任务编号>/`，演化目录为 `evolver/runs/<运行名>/`。已存在的运行名不能覆盖。只将可供控制台读取的产物放入运行目录。显式设置非回环 `--host` 会允许其他设备访问，应仅在可信网络使用。

随机模式可离线运行。LLM 和混合模式使用本机配置的模型地址、模型名和密钥，页面只展示配置状态、模型名和地址主机。请求中携带密钥字段会被拒绝，POST 会检查 Host 和同源来源头。使用本地 Mock 时，将它的回环地址与测试凭据配置在专用环境文件中。运行日志最多保留 200 行，刷新页面或打开控制台可接续查看当前任务。

## 大种群、生态位与 2.0 规则语言

`python -m evolver --population-size 32 --schedule-mode swiss --crossover-rate 0.35 --map-elites --enable-ratings --strategy-version 2.0.0 --workers 4` 从初始模板确定性生成不足的槽位。12 槽及以下沿用旧赛程，超过 12 槽默认采用瑞士轮。普通赛程整代批量执行，瑞士轮在上一轮得分确定后发送下一轮清单。余桌由相邻排名补位，每轮每个正式槽位计分一次。

`--schedule-mode sampled` 使用确定性置换环；`--map-elites`（也可写 `--enable-qd`）逐代保存 8×8 行为网格和对应策略文件的位置与 SHA256，默认启用 0.35 交叉率。显式 `--crossover-rate 0` 关闭交叉。Elo 按谱系槽位跨代累计，每场先冻结全体评分，再汇总两两更新。`elo_ci95` 是按场次 Elo 变动样本方差估计的均值 95% 半宽。默认三槽离线运行保持原有产物格式。

`python -m evolver.migrator old.json --out new.json` 按 SPEC §4.4 迁移独立策略。未指定 `--strategy-version` 时沿用父代版本。

### 多种子配对评测

`python -m evolver.ab_eval` 保留原有单种子模式。加 `--evolution-seeds 2026,2027,2028`（1 至 32 个独立 uint64）、`--holdout-bench-seeds 32 --holdout-bench-seed 20261205` 或显式 `--bootstrap-samples 2000` 可输出配对报告。固定基准逐代评价训练冠军。留出集仅在训练结束后评价末代冠军和固定基准最佳冠军，使用相同对手及独立对局种子。留出样本量为零时关闭留出评测。缺少固定基准时仅评价末代冠军。

`--arms-json` 中每臂可覆盖 `population_size`、`seeds_per_gen`、`schedule_mode`、`strategy_version`、`map_elites`、`crossover_rate`。离线 `--fixed-budget` 对每代冠军重新执行冻结基准，关闭名人堂，逐臂核对训练、基准和留出实际场次。LLM 模式沿用原有逐代在线基准反馈。`--baseline-arm ID` 指定配对参照，默认首臂。

`ab_report.json` 和 `ab_report.md` 以演化种子为配对单位，记录主基准与留出独胜率、跨种子样本标准差和平均分。每个配对差重采样时等权，固定随机种子 0，按线性插值得到 2.5% 与 97.5% 分位数。双侧符号检验和配对 Wilcoxon 检验均剔除零差。Wilcoxon 对相等绝对差取平均秩，至多 16 个非零对时枚举全部符号组合，更多配对使用平局和连续性修正。Wilcoxon p < 0.05 且 Bootstrap 区间同向排除零时判显著。单个种子的样本标准差为空。JSON 保留各臂实际场数、冠军路径和计数。运行配方与实测数据见 [T13 验收记录](../docs/T13_ACCEPTANCE.md)。

## 阶段 15 的赛程和战术环境

`--screening-mode two_stage` 将本代前半数种子分给全员初筛，其余种子的全部桌数由初筛前列复验。32 槽、3 方、2 个种子的 Swiss 每代先开 11 桌，再用第二个种子让前 8 名轮转 11 桌。合并两阶段的计分记录后按原规则排名。每代只有 1 个种子时全员打一轮。默认值为 `single_stage`，两种模式都将种子和实际场数写入代记录。

交叉按父本实际命中次数优先保留规则，生态位供体根据代表的适应度排名及与主父本已占格的距离采样。实验臂可用 `"legacy_breeding":true` 重现 T13 的优先级分带和均匀供体抽取。LLM 和 hybrid 均支持 `--map-elites`。诊断从现有批次回放读取，信号只在发出后的可听窗口判定，终局截断的未决信号单列为 `censored`。

`--preset` 支持 `standard`、`resource_desert`、`high_freq_signal` 和 `large_army`。显式规则值覆盖预设同名字段。Studio 两个任务接口同样接受 `preset`，演化接口另接受 `screening_mode`。多臂实验可逐臂指定训练预设，用共同的留出预设评估泛化。

```powershell
python -B -m evolver --preset resource_desert --population-size 32 --screening-mode two_stage --seeds-per-gen 2 --map-elites --strategy-version 2.0.0
python -B -m evolver.ab_eval --include-random --arms-json arms.json --evolution-seeds 2026,2027,2028,2029,2030,2031 --holdout-bench-seeds 32 --eval-presets standard,resource_desert,high_freq_signal,large_army --out-dir evolver/runs/preset-panel
```

每个环境单独评测末代和验证最佳冠军。报告中的四场景综合独胜率取等权均值。训练特性审计按各代平均存活数为正的冠军计一次，含第 0 代；留出审计按冠军存活的主基准对局累计实际规则命中。单组 OR 可来自无损迁移，独立列出。逐种子结果和复现条件见 [T15 验收记录](../docs/T15_ACCEPTANCE.md)。

## Studio 持久化天梯

同一个 Studio 服务下的浏览器共享 `--runs-dir/_ladder/` 内的守关池和最近 500 条战绩。使用 `GET /api/ladder` 获取两份列表。将运行策略的 `path`、可选的 `label` 和 `note` POST 至 `/api/ladder/bosses` 即可注册守关策略。对 `map_elites.json` 另传 `cell: [bin_x, bin_y]`。使用空请求体 DELETE 自定义 Boss。向 `/api/ladder/entries` POST 单条战绩，JSON 限额为 16 KiB。单局运行目录中的 `match.arena.json` 保存本局冻结策略、规则及十进制种子。
