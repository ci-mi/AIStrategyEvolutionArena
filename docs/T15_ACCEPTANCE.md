# T15 工程验收记录

2026-12-06，Windows x64，起点 `9a4d206`。最终 2.0 臂拒绝 0/36（0.00%），实际命中原生特性的存活冠军 11/24（45.83%）。两项实证门槛均达到。

## 1. 代码与契约

- 等预算筛选、结构保护交叉与生态位采样位于 `evolver/{tournament,engine_loop,crossover,strategist,map_elites}.py`。初筛和最终排名都使用现有计分规则。
- 回放诊断、策略师和离线补丁位于 `evolver/{diagnostics,llm_strategist,mock_server}.py`。参数、工作台、基准与统计位于 `evolver/{presets,cli,studio,benchmark,ab_eval}.py`。
- 新增 `contracts/examples/v2/{desert_fsm_miner,signal_squad_guard}.json` 和两份精选冠军。契约工具扫描全部示例。新增 `evolver/tests/test_t15_qd_llm_presets.py`，更新 A/B 与 Studio 测试。用法见 [演化器说明](../evolver/README.md)，进度见 [阶段规划](PLAN.md)。
- 七份 Schema、`docs/SPEC.md`、`engine/`、`viewer/` 和依赖清单的 Git 差异为空。

## 2. 编译结果

VS2022 Build Tools x64 Release，MSVC 19.44.35221.0，CMake 3.31.6。配置、增量构建、CTest 均退出 0。Ninja 报告没有待编译目标。从仓库根目录运行以下命令。

```powershell
$vs=Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\2022\BuildTools'
$cmake=Join-Path $vs 'Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe'
$ninja=Join-Path $vs 'Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe'
Import-Module (Join-Path $vs 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'
& $cmake -S engine -B engine/build -G Ninja "-DCMAKE_MAKE_PROGRAM=$ninja" -DCMAKE_BUILD_TYPE=Release
& $cmake --build engine/build
& (Join-Path (Split-Path $cmake) 'ctest.exe') --test-dir engine/build --output-on-failure
```

## 3. 运行时与测试

### 本机全量门禁

| 检查 | 结果 |
| --- | --- |
| `.\.venv\Scripts\python.exe -B tools/validate_contracts.py` | 七份 Schema 和示例通过，三项反例按预期拒绝 |
| 原生 CTest | 13/13，8.90 秒 |
| `.\.venv\Scripts\python.exe -B -m pytest` | 211/211，最终复跑 64.99 秒 |
| `node --test viewer/tests/parser.test.mjs viewer/tests/renderer.test.mjs viewer/tests/stats.test.mjs viewer/tests/wasm.test.mjs viewer/tests/share_gif.test.mjs` | 76/76，零跳过，12 种子原生与 WASM 字节对账通过 |
| `node viewer/tests/browser.mjs --long` | 真实 Studio、5000 Tick 回放、桌面/移动端通过，控制台错误 0。600 单位满载 300 Tick，Worker 1198.10 ms、解析 113.60 ms、60 帧均值 9.34 ms、P95 10.10 ms |

离线默认种子 2026、5 代、每代 12 个训练种子、16 个基准种子。T15 组使用 32 槽、Swiss、3 代、每代 2 个种子、16 个基准种子、策略 2.0、two_stage、MAP-Elites、交叉率 0.35。两组均分别用 workers 1 与 4 运行。默认组两项哈希还与 T13 的冻结值一致。

| 运行组 | 文件 | workers 1 / 4 共同 SHA256 |
| --- | --- | --- |
| random | generation_stats.json | 7dc7811651cd80faa09956fbb0a314390577d8a4663054a652c90ed29910a0f6 |
| random | benchmark.json | d7ead2ce9964550e7d118144b01da7afbd0d7e18b8f3884c052c5719c3b80031 |
| final-qd | generation_stats.json | 6eb79352c308ffaba768906c76cf1983d59cf12867e2066750a36ecfa8c6e1b2 |
| final-qd | benchmark.json | a0fdec00fa9e6658bf1a181fd042a8f1eef50c283fee480f7d4668cddcd215c3 |
| final-qd | map_elites.json | 003f10bc7bae8efd190a28011493135abc677fe55bd046c2b18987c68c01c6e6 |

### 实验 C　离线等预算

每代每臂实打 22 场训练和 96 场验证。T15 初筛 11 桌，余下 11 桌由前 8 名复验，使用本代第二个种子。每组 32 个留出种子，以单挑和三方赛分别复核末代、验证最佳冠军。18 次演化各 738 场，共 13,284 场。胜率端点取三方赛。下表报告样本标准差，两个 p 值均为双侧；跨种子等权，Bootstrap 固定种子 0、2000 次重采样。

|种子|实验臂|末代主基准|末代留出|基准最佳的留出|训练 / 验证 / 留出场数|
|---:|---|---:|---:|---:|---|
|2026|random-v1|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|66 / 288 / 384|
|2026|swiss-v2-legacy|20/48 (41.67%)|47/96 (48.96%)|47/96 (48.96%)|66 / 288 / 384|
|2026|swiss-v2-t15|21/48 (43.75%)|45/96 (46.88%)|45/96 (46.88%)|66 / 288 / 384|
|2027|random-v1|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|66 / 288 / 384|
|2027|swiss-v2-legacy|17/48 (35.42%)|40/96 (41.67%)|51/96 (53.12%)|66 / 288 / 384|
|2027|swiss-v2-t15|34/48 (70.83%)|68/96 (70.83%)|68/96 (70.83%)|66 / 288 / 384|
|2028|random-v1|17/48 (35.42%)|44/96 (45.83%)|40/96 (41.67%)|66 / 288 / 384|
|2028|swiss-v2-legacy|10/48 (20.83%)|29/96 (30.21%)|34/96 (35.42%)|66 / 288 / 384|
|2028|swiss-v2-t15|21/48 (43.75%)|43/96 (44.79%)|43/96 (44.79%)|66 / 288 / 384|
|2029|random-v1|18/48 (37.50%)|36/96 (37.50%)|47/96 (48.96%)|66 / 288 / 384|
|2029|swiss-v2-legacy|23/48 (47.92%)|47/96 (48.96%)|47/96 (48.96%)|66 / 288 / 384|
|2029|swiss-v2-t15|18/48 (37.50%)|48/96 (50.00%)|43/96 (44.79%)|66 / 288 / 384|
|2030|random-v1|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|66 / 288 / 384|
|2030|swiss-v2-legacy|6/48 (12.50%)|17/96 (17.71%)|40/96 (41.67%)|66 / 288 / 384|
|2030|swiss-v2-t15|23/48 (47.92%)|49/96 (51.04%)|49/96 (51.04%)|66 / 288 / 384|
|2031|random-v1|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|66 / 288 / 384|
|2031|swiss-v2-legacy|14/48 (29.17%)|35/96 (36.46%)|40/96 (41.67%)|66 / 288 / 384|
|2031|swiss-v2-t15|17/48 (35.42%)|47/96 (48.96%)|41/96 (42.71%)|66 / 288 / 384|

|臂|指标|均值|样本标准差|
|---|---|---:|---:|
|random-v1|primary|0.357639|0.00850517|
|random-v1|holdout|0.416667|0.0263523|
|random-v1|avg_score|501.823|26.4829|
|random-v1|holdout_avg_score|530.607|29.7159|
|swiss-v2-legacy|primary|0.3125|0.131762|
|swiss-v2-legacy|holdout|0.373264|0.120477|
|swiss-v2-legacy|avg_score|400.282|195.318|
|swiss-v2-legacy|holdout_avg_score|456.695|180.307|
|swiss-v2-legacy|qd_coverage|0.1875|0.0279508|
|swiss-v2-t15|primary|0.465278|0.127521|
|swiss-v2-t15|holdout|0.520833|0.0945567|
|swiss-v2-t15|avg_score|599.958|167.17|
|swiss-v2-t15|holdout_avg_score|656.988|159.545|
|swiss-v2-t15|qd_coverage|0.182292|0.0161374|

|实验臂 − 基线臂|指标|差值 pp|Bootstrap 95% CI (pp)|Wilcoxon p|双侧符号检验 p|结论|
|---|---|---:|---|---:|---:|---|
|swiss-v2-legacy − random-v1|primary|-4.51|[-13.89, +4.51]|0.5|1|无显著差异|
|swiss-v2-legacy − random-v1|holdout|-4.34|[-14.58, +5.38]|0.625|1|无显著差异|
|swiss-v2-t15 − random-v1|primary|+10.76|[+2.78, +21.18]|0.125|0.125|无显著差异|
|swiss-v2-t15 − random-v1|holdout|+10.42|[+3.99, +18.40]|0.0625|0.21875|无显著差异|

双侧 Wilcoxon p < 0.05 且 Bootstrap 95% CI 同向排除零时判为显著。

T15 直接对旧 Swiss 的配对结果如下。

| 端点 | 均值差（百分点） | 95% CI（百分点） | Wilcoxon p | 符号 p | 判定 |
| --- | --- | --- | --- | --- | --- |
| primary | +15.28 | [+1.39, +29.17] | 0.15625 | 0.21875 | 无显著差异 |
| holdout | +14.76 | [+4.17, +25.36] | 0.09375 | 0.21875 | 无显著差异 |

### 实验 D　真实模型与四环境留出

六组演化种子 2026–2031。每臂 3 槽、4 代、每代 4 个训练种子，标准均衡环境训练。逐文件核对 v1 第 0 代与冻结基线一致，两次 v2 第 0 代与同一基线的标准无损迁移一致。每环境 32 个独立留出种子、96 场三方主对局。四个环境等权。在线验证缓存按实计场。两批均使用 DeepSeek 官方服务，凭据通过本机配置注入。

首轮 v1 拒绝 0/36。v2 拒绝 4/40（10.00%），原生命中 12/24（50.00%），拒绝率未达到严格门槛。两个补丁根对象多写 type，另两个分别提供了错误类型的 inspired_by 和超出允许范围的借鉴 ID。修正 v2 提示的完整对象示例及父本字段说明后，在原六个种子上单独复验一次。v1 对照沿用首轮同种子实测；校验器与拒绝率分母沿用原口径。

| 种子 | 臂 / 轮次 | 末代主基准 | 末代留出 | 验证最佳留出 | 训练 / 验证 / 留出 | 拒绝 / 尝试 | 命中原生特性的冠军 / 存活冠军 | Token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026 | v1 | 16/48 | 156/384 | 156/384 | 16 / 192 / 1536 | 0/6 | 0/4 | 22242 |
| 2026 | v2 首轮 | 8/48 | 96/384 | 195/384 | 16 / 288 / 1536 | 0/6 | 2/4 | 30208 |
| 2026 | v2 最终 | 18/48 | 160/384 | 185/384 | 16 / 288 / 1536 | 0/6 | 3/4 | 29348 |
| 2027 | v1 | 15/48 | 132/384 | 147/384 | 16 / 192 / 1536 | 0/6 | 0/4 | 24116 |
| 2027 | v2 首轮 | 14/48 | 141/384 | 147/384 | 16 / 288 / 1536 | 0/6 | 2/4 | 30136 |
| 2027 | v2 最终 | 9/48 | 132/384 | 119/384 | 16 / 288 / 1536 | 0/6 | 2/4 | 30857 |
| 2028 | v1 | 14/48 | 129/384 | 147/384 | 16 / 288 / 1536 | 0/6 | 0/4 | 23817 |
| 2028 | v2 首轮 | 21/48 | 165/384 | 165/384 | 16 / 288 / 1536 | 2/8 | 2/4 | 41689 |
| 2028 | v2 最终 | 22/48 | 156/384 | 156/384 | 16 / 288 / 1536 | 0/6 | 2/4 | 29723 |
| 2029 | v1 | 18/48 | 111/384 | 111/384 | 16 / 192 / 1536 | 0/6 | 0/4 | 22815 |
| 2029 | v2 首轮 | 8/48 | 123/384 | 147/384 | 16 / 192 / 1536 | 2/8 | 1/4 | 41456 |
| 2029 | v2 最终 | 17/48 | 147/384 | 147/384 | 16 / 96 / 1536 | 0/6 | 0/4 | 29374 |
| 2030 | v1 | 20/48 | 162/384 | 162/384 | 16 / 288 / 1536 | 0/6 | 0/4 | 22247 |
| 2030 | v2 首轮 | 10/48 | 116/384 | 155/384 | 16 / 288 / 1536 | 0/6 | 2/4 | 28262 |
| 2030 | v2 最终 | 14/48 | 145/384 | 155/384 | 16 / 288 / 1536 | 0/6 | 2/4 | 28165 |
| 2031 | v1 | 21/48 | 177/384 | 177/384 | 16 / 384 / 1536 | 0/6 | 0/4 | 22167 |
| 2031 | v2 首轮 | 16/48 | 148/384 | 147/384 | 16 / 288 / 1536 | 0/6 | 3/4 | 31002 |
| 2031 | v2 最终 | 25/48 | 189/384 | 189/384 | 16 / 384 / 1536 | 0/6 | 2/4 | 30051 |

| 末代冠军 | 标准均衡 | 资源荒漠 | 高频信号 | 大军团 | 四环境均值 / 样本标准差 |
| --- | --- | --- | --- | --- | --- |
| v1 | 41.32% | 32.64% | 42.36% | 34.20% | 37.63% / 6.39% |
| v2 首轮 | 35.76% | 31.25% | 36.98% | 32.99% | 34.24% / 6.44% |
| v2 最终 | 46.01% | 35.24% | 44.79% | 35.24% | 40.32% / 5.04% |

<details><summary>六组种子逐环境明细（末代 / 验证最佳的独胜场数，各以 96 场为分母）</summary>

| 种子 | 实验臂 | 标准均衡 | 资源荒漠 | 高频信号 | 大军团 |
| --- | --- | --- | --- | --- | --- |
| 2026 | v1 | 45 / 45 | 32 / 32 | 48 / 48 | 31 / 31 |
| 2026 | v2 首轮 | 22 / 56 | 22 / 39 | 22 / 63 | 30 / 37 |
| 2026 | v2 最终 | 49 / 57 | 37 / 36 | 44 / 55 | 30 / 37 |
| 2027 | v1 | 31 / 40 | 33 / 31 | 33 / 43 | 35 / 33 |
| 2027 | v2 首轮 | 39 / 40 | 39 / 31 | 37 / 43 | 26 / 33 |
| 2027 | v2 最终 | 35 / 28 | 38 / 32 | 29 / 25 | 30 / 34 |
| 2028 | v1 | 34 / 40 | 31 / 31 | 36 / 43 | 28 / 33 |
| 2028 | v2 首轮 | 51 / 51 | 27 / 27 | 52 / 52 | 35 / 35 |
| 2028 | v2 最终 | 44 / 44 | 30 / 30 | 45 / 45 | 37 / 37 |
| 2029 | v1 | 28 / 28 | 25 / 25 | 28 / 28 | 30 / 30 |
| 2029 | v2 首轮 | 25 / 40 | 33 / 31 | 28 / 43 | 37 / 33 |
| 2029 | v2 最终 | 40 / 40 | 31 / 31 | 43 / 43 | 33 / 33 |
| 2030 | v1 | 47 / 47 | 30 / 30 | 48 / 48 | 37 / 37 |
| 2030 | v2 首轮 | 28 / 47 | 35 / 31 | 30 / 45 | 23 / 32 |
| 2030 | v2 最终 | 40 / 45 | 31 / 32 | 38 / 46 | 36 / 32 |
| 2031 | v1 | 53 / 53 | 37 / 37 | 51 / 51 | 36 / 36 |
| 2031 | v2 首轮 | 41 / 40 | 24 / 31 | 44 / 43 | 39 / 33 |
| 2031 | v2 最终 | 57 / 57 | 36 / 36 | 59 / 59 | 37 / 37 |

</details>

首轮 v2 对 v1

| 端点 | 均值差（百分点） | 95% CI（百分点） | Wilcoxon p | 符号 p | 判定 |
| --- | --- | --- | --- | --- | --- |
| primary | -9.38 | [-18.75, +2.08] | 0.15625 | 0.21875 | 无显著差异 |
| holdout | -3.39 | [-10.37, +3.73] | 0.5625 | 1.0 | 无显著差异 |

最终 v2 对 v1

| 端点 | 均值差（百分点） | 95% CI（百分点） | Wilcoxon p | 符号 p | 判定 |
| --- | --- | --- | --- | --- | --- |
| primary | +0.35 | [-7.99, +8.68] | 0.9375 | 1.0 | 无显著差异 |
| holdout | +2.69 | [-0.95, +6.51] | 0.3125 | 0.375 | 无显著差异 |

存活判据为当代 standings 首名的 avg_alive_units > 0。每一合格代次计一次，包含第 0 代和精英保留。按冠军策略文件与全代 rule_hit_counts 逐规则对应，任一原生特性有正命中即计一次冠军。单组 OR 可能来自迁移；各特性可重叠。留出审计只累计主对局中该冠军存活的阵营记录。

| v2 最终特性 | 采纳规则次数 | 训练实战命中次数 |
| --- | --- | --- |
| state_register | 40 | 9847 |
| direction | 3 | 2763 |
| condition_groups | 247 | 36352 |
| multi_group_or | 8 | 1137 |
| guard_follow | 21 | 204 |

### 冠军归档与复现

在最终 v2 臂六组的末代和验证最佳候选中，按四场景留出独胜数排序，同胜场按均分、种子及路径确定顺序。按规则内容去重，保留前两份原始策略。归档文件与来源逐字节相同。两份冠军与两份新模板还在四套预设下各完成一场四方原生对局，四场全部通过。

| 文件 | 种子 | 候选 | 来源 | 独胜 | 留出存活局原生命中 | SHA256 |
| --- | --- | --- | --- | --- | --- | --- |
| t15_qd_best.json | 2031 | final | gen_003/strategies/slot_01.json | 189/384 | 63058 | acb2b69db4076dd561e12a80f8bc20e8616102806a39b6b32a67876625a4da23 |
| t15_qd_second.json | 2026 | best | gen_001/strategies/slot_01.json | 185/384 | 30947 | a01c1e655c5ba61cb186c1d72aa4f624de642aa83f71f5a26139c499c618b653 |

原始数据位于 Git 忽略目录 `evolver/runs/t15-panel/`。D 的最终双臂报告由首轮 v1 与复验 v2 逐种子配对生成。以下 SHA256 标识了实际使用的文件。

| 相对路径 | SHA256 |
| --- | --- |
| C-verified/ab_report.json | 85241c750b016454e22407b7cb6134c1598ecdd98ed1cb8be47a33acf381756f |
| D/ab_report.json | 3eb6947ca2f06d54a1531cf42e69592e670234a33a0f68facbc11e66ec8db769 |
| D2/ab_report.json | 19cc22e661734932e7427a951c70ab849869716ce98bf628effbac2bc47c4fea |
| ab_report_D_final.json | 2c433d2d9d6499ffe44dab1db478ec68887eea0fddb562cc88189220b0654022 |

各实验共用主基准种子 20260808、留出种子 20261205、workers 4、hall_size 0。从仓库根目录执行，每次使用新的空输出目录。

```powershell
$py = '.\.venv\Scripts\python.exe'
$panel = '2026,2027,2028,2029,2030,2031'
$envs = 'standard,resource_desert,high_freq_signal,large_army'
& $py -B -m evolver.ab_eval --arms-json c.json --out-dir C --evolution-seeds $panel --generations 3 --bench-seeds 16 --holdout-bench-seeds 32 --workers 4 --hall-size 0 --fixed-budget
& $py -B -m evolver.ab_eval --arms-json d.json --out-dir D --evolution-seeds $panel --generations 4 --seeds-per-gen 4 --bench-seeds 16 --holdout-bench-seeds 32 --eval-presets $envs --workers 4 --hall-size 0
```

c.json 与 d.json 依次如下。单独复验时从 d.json 取第二个元素组成单臂数组。

```json
[
  {
    "id": "random-v1",
    "population_size": 3,
    "seeds_per_gen": 22,
    "strategy_version": "1.0.0",
    "mutator": "random"
  },
  {
    "population_size": 32,
    "seeds_per_gen": 2,
    "schedule_mode": "swiss",
    "map_elites": true,
    "crossover_rate": 0.35,
    "strategy_version": "2.0.0",
    "mutator": "random",
    "id": "swiss-v2-legacy",
    "legacy_breeding": true
  },
  {
    "population_size": 32,
    "seeds_per_gen": 2,
    "schedule_mode": "swiss",
    "map_elites": true,
    "crossover_rate": 0.35,
    "strategy_version": "2.0.0",
    "mutator": "random",
    "id": "swiss-v2-t15",
    "screening_mode": "two_stage"
  }
]
```

```json
[
  {
    "id": "llm-v1",
    "mutator": "llm",
    "llm_protocol": "patch",
    "strategy_version": "1.0.0"
  },
  {
    "id": "llm-v2-t15",
    "mutator": "llm",
    "llm_protocol": "patch",
    "strategy_version": "2.0.0",
    "map_elites": true
  }
]
```

## 4. 未决风险或偏差

- 六组演化种子共用同一留出面板。归档冠军由该面板筛选，胜率包含择优效应。实验 C 同时改变赛程、交叉及供体选择，未单独估计各项贡献。
- 实验 D 的真实模型输出随服务端采样波动。拒绝率按每臂全部提案尝试汇总，费用以供应商账单为准。
- 首 Tick 缺少前帧，近战死亡时的近邻取当前帧及同阶段死亡事件估计。终局截断且尚无响应的信号单列 censored，可观测完整窗口及已响应信号进入响应率分母。
- 功能提交 f4b2564fd191cd0577d166c622fbd1eb4835d818 的 Windows CI 全部步骤成功，包括 Release、CTest、Python、WASM 编译、Node 和完整浏览器验收。Pages 的 build、deploy 均成功。[Windows CI #47659360004](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47659360004) · [Pages #47659360064](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47659360064)
