# T13 验收记录

2026-12-05，Windows x64，分支 `main`。本机三个交付块均已执行。五个离线配对种子、三个真实模型配对种子均未检出显著胜率提升。2.0 真实模型校验拒绝率为 0/12。600 单位下 Canvas 连续绘制的 P95 为 9.90 ms。架构师已复核本机代码、统计实证和渲染压测。远端运行结果见下节。

## 远端 CI 验收

2026-12-05，GitHub Actions 在 `windows-latest` 上分别验证了基线 `cd28369` 和任务单归档提交 `acf90c2`。两轮均由 `main` 推送触发，首次尝试即成功，沿用仓库原有工作流和 SDK 安装脚本。[基线 CI #1](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47516844668)、[任务单归档 CI #2](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47517109504)

| 远端步骤 | 基线 CI #1 | 归档 CI #2 |
| --- | --- | --- |
| Windows 环境、检出、Python 3.10、Node 22、依赖安装 | 通过 | 通过 |
| 七份 JSON Schema 与示例校验 | 通过 | 通过 |
| MSVC 19.52.37029.0 x64 Release 构建、CTest | 13/13 | 13/13 |
| pytest | 191/191 | 191/191 |
| 冷启动安装并构建 Emscripten 3.1.74 WASM | 通过 | 通过 |
| Viewer 源码及测试脚本语法检查 | 通过 | 通过 |
| Node 五套单测，含原生/WASM 回放与摘要 SHA256 | 69/69，0 跳过，12 种子一致 | 69/69，0 跳过，12 种子一致 |
| 无头 Chromium `--long`、5000 Tick 回放、Studio 端到端 | 通过，静态 API 请求与控制台错误均为 0 | 通过，静态 API 请求与控制台错误均为 0 |
| 600 单位 Canvas 60 帧 P95（含像素读回） | 19.90 ms/frame | 18.80 ms/frame |

两轮托管 runner 的同步绘制 P95 均高于 16.6 ms/frame。此指标在 CI 中记录，未设为失败断言。本机验收口径和已通过的性能基线见第 3 节。

## 1. 代码与契约检查

开工读取 `AGENTS.md`、`docs/PLAN.md`、`docs/T10_12_ACCEPTANCE.md`，并通过工作树中 `docs/tasks/T13.md.gdoc` 读取架构师的 T13 正文。`git status --short` 初始共 69 行，其中 66 项与 T10–T12 验收清单逐项一致；其余三项是任务和计划的 Google Docs 快捷方式。原 `PLAN.md` 仍写五份 Schema、阶段 10–12 待执行，按架构师修订稿同步为七份 Schema、本机已验收并登记 T13、T14。

| 本地提交 | 范围 |
| --- | --- |
| `1cbd0574008703026faa27e9d64c16aa362e900f` | 66 项 T10–T12 基线，含已批准的旧契约裁决、迁移哈希、JS/WASM 和验收记录。完整路径见 `git show --name-only 1cbd057` |
| `a75432c91295a4f64013083993a8cc10a9f149c4` | `docs/PLAN.md` 同步架构与里程碑 |
| `920d146` | `evolver/ab_eval.py`、`evolver/tests/test_ab_eval.py`、`evolver/README.md` |
| `1231930` | `viewer/tests/benchmark.mjs`、`viewer/tests/browser.mjs`、`viewer/README.md` |
| 本记录及计划收口 | `docs/T13_ACCEPTANCE.md`、`docs/PLAN.md` |

基线提交前四项门禁均退出 0。契约通过，CTest 13/13（8.22 s），pytest 165/165（40.37 s），Node 五套 69/69（0 跳过）。逐次提交前检查暂存路径和 `git diff --cached --check`。`git check-ignore -v -- .env` 命中 `.gitignore`，`git ls-files -- .env` 为空。真实实验 B 的 146 份本地产物已检查，配置凭据匹配数为 0。编译与回放产物位于忽略目录。三个工作树快捷方式未入库。T13 相对 `1cbd057` 的受保护路径、渲染器和依赖声明均无差异。

```powershell
git status --short
git check-ignore -v -- .env
git ls-files -- .env
git show --stat 1cbd057
git diff 1cbd057 -- AGENTS.md docs/SPEC.md contracts engine viewer/src/renderer.js viewer/wasm
.\.venv\Scripts\python.exe -B tools/validate_contracts.py
```

<details><summary>契约门禁完整输出</summary>

```text
[OK] Schema syntax valid (Draft 2020-12): contracts\strategy.schema.json
[OK] Schema syntax valid (Draft 2020-12): contracts\match_config.schema.json
[OK] Schema syntax valid (Draft 2020-12): contracts\batch_manifest.schema.json
[OK] Schema syntax valid (Draft 2020-12): contracts\replay_frame.schema.json
[OK] Schema syntax valid (Draft 2020-12): contracts\generation_stats.schema.json
[OK] Schema syntax valid (Draft 2020-12): contracts\benchmark_report.schema.json
[OK] Schema syntax valid (Draft 2020-12): contracts\map_elites.schema.json
[OK] Strategy example valid: contracts\examples\miner_coop.json
[OK] Strategy example valid: contracts\examples\raider_aggro.json
[OK] Strategy example valid: contracts\examples\nomad_scout.json
[OK] Strategy example valid: contracts\examples\v2\sentinel_fsm.json
[OK] Match config example valid: contracts\examples\sample_match_config.json
[OK] Batch manifest example valid: contracts\examples\sample_batch_manifest.json
[OK] Replay example valid: contracts\examples\sample_replay.jsonl
[OK] Generation stats example valid: contracts\examples\sample_generation_stats.json
[OK] Benchmark report example valid: contracts\examples\sample_benchmark_report.json
[OK] MAP-Elites example valid: contracts\examples\sample_map_elites.json
[OK] Negative smoke test passed: invalid strategy rejected as expected
[OK] Negative smoke test passed: v1 strategy with v2 features rejected as expected
[OK] Negative smoke test passed: invalid benchmark report rejected as expected

All contract schemas and examples validated successfully.
```

</details>

### CI 路径与缓存核查

工作流监听 `push` 和 `pull_request`，运行于 `windows-latest`。`vswhere` 查找 MSVC/CMake，开发者环境使用 x64，CMake 与 Ninja 均用显式路径。工作流在加载开发者环境前保存 Python 3.10 解释器位置并传给 CMake。WASM 构建脚本锁定 Emscripten 3.1.74。CTest、pytest、Node 五套、长回放生成和 Chromium 验收均有实际步骤。`wasm.test.mjs` 通过模块 URL 定位生成的 JS、WASM 和原生可执行文件，覆盖 12 个种子的回放与摘要。

- 带 `&` 等特殊字符的路径由构建脚本临时映射盘符；SDK 实体路径含这些字符时另设带版本的 `EM_CACHE`。本机在该路径和已有系统库缓存中重新编译、链接成功，产物与提交一致。
- 没有跨作业的 `actions/cache`，首次全新 runner 需要下载 SDK 并生成系统库。预置无效的 `EMSDK` 会让脚本提前退出；无可用映射盘符时也会明确失败。`windows-latest`、实际 MSVC 和浏览器补丁版本随镜像变化，Emscripten 版本由脚本单独固定。
- 远端流程对比本轮重建的 WASM 与 MSVC 的行为。仓库分发二进制与本机重建的字节一致性另行用 SHA256 和 Git 差异核对。本机初验时 `git remote` 输出为空。

## 2. 编译结果

原生工具链为 MSVC 19.44.35221.0（14.44）、VS CMake 3.31.6-msvc6、Ninja 1.12.1、C++20、x64 Release。先在既有 `engine/build` 复验，Ninja 无待编译项。再使用空的 `engine/build/t13-native` 全量编译 14 个步骤，输出无编译警告，配置、编译和 CTest 均退出 0。以下从仓库根目录执行，切换 `$build` 可复现两轮。

```powershell
$vs = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\2022\BuildTools'
$toolRoot = "$vs\Common7\IDE\CommonExtensions\Microsoft\CMake"
Import-Module "$vs\Common7\Tools\Microsoft.VisualStudio.DevShell.dll"
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64' | Out-Null
$build = 'engine/build/t13-native'
& "$toolRoot\CMake\bin\cmake.exe" -S engine -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_MAKE_PROGRAM=$toolRoot\Ninja\ninja.exe"
if ($LASTEXITCODE -ne 0) { throw 'CMake configure failed' }
& "$toolRoot\CMake\bin\cmake.exe" --build $build
if ($LASTEXITCODE -ne 0) { throw 'Native build failed' }
& "$toolRoot\CMake\bin\ctest.exe" --test-dir $build --output-on-failure
if ($LASTEXITCODE -ne 0) { throw 'CTest failed' }
powershell -NoProfile -ExecutionPolicy Bypass -File tools/setup_emsdk.ps1 -BuildWasm
```

WASM Release 使用已安装的 Emscripten 3.1.74，完成 8 步编译链接，退出 0。生成 `arena_sim.js` SHA256 为 `4531d90cb26a39783711dbaeaf63e17e289b947c11b37b899bd283674662a93a`，`arena_sim.wasm` 为 `c32bcff59a01bb54135e33853e95c68653506af97b2b9c141a9867d243bffa93`。`git diff --exit-code -- viewer/wasm` 退出 0，复建后五套 Node 均通过。

## 3. 运行时、单元测试与实证

| 门禁 | 实测 |
| --- | --- |
| 契约 | 7 份 Schema、10 份正例、3 项反例通过 |
| 新构建 CTest | 13/13，9.69 s。满载 0.597220 ms/Tick；100 种子共 10382 Tick，0 平局，1.745 s；200 场短局逐局 3.0059 s、批量 0.0658 s |
| pytest | Python 3.10.11，191/191，50.61 s，比基线新增 26 项 |
| JS 与 Node | Node v18.20.8，本机语法检查 26 个文件；五个套件 69/69，0 失败、0 跳过。CI 配置 Node 22 |
| 浏览器 | Chrome 158.0.8127.37 完整 `--long` 退出 0，1280×800 回放一屏，390×844 DPR2 零横向溢出。字号 12/14/16/20 px，界面中点断言通过。静态工坊零 404，控制台及未捕获异常均为 0。独立故障注入用例按预期得到 404 并成功降级 |
| 回归 SHA256 | 10 个迁移种子和 12 个 WASM/native 种子全部对账。两个默认单局回放均为 `bbbad9f6b308d105c309ddfeb1f99dc22fb19916477d4857c061d7dc8ba37038`，两个摘要均为 `c931a984c5a270822ee0f2514d80393cdd73b8de3250b8381bdd068bc45990fb` |

新增用例覆盖种子数量、非法格式、重复及 uint64 边界，留出与训练/验证的实际种子碰撞、无基准时的末代留出、冠军重合仍保持预算、同配置跨 workers 报告一致、单样本/全平/正负号混合及五对与六对同向的精确 p 值、v1/v2 Mock patch、规则命中分母与终局存活筛选。

```powershell
.\.venv\Scripts\python.exe -B -m pytest
Get-ChildItem viewer/src/*.js,viewer/tests/*.mjs | ForEach-Object {
    node --check $_.FullName
    if ($LASTEXITCODE -ne 0) { throw "Syntax check failed" }
}
node --test viewer/tests/parser.test.mjs viewer/tests/renderer.test.mjs viewer/tests/stats.test.mjs viewer/tests/wasm.test.mjs viewer/tests/share_gif.test.mjs
node viewer/tests/benchmark.mjs
node viewer/tests/browser.mjs --long
```

### 配对统计口径与实验复现

固定基准根种子 20260808，每种基线组合 16 个种子；留出根种子 20261205，每组合 32 个种子。交叉检查实际的 SplitMix64 种子面板与各代训练种子。每套含 3 个单挑和 3 个三方混战组合，主指标取三方独胜（主基准分母 48，留出分母 96）。初始策略为仓库三套冻结基线，双方使用同一套对手、规则和评测面板。各代按训练排名选冠军，最佳冠军只从验证基准选择，留出结果在选定之后计算。

统计单位为同一演化种子下的实验臂与对照臂。端点用各代真实独胜数除以场数；跨种子等权；标准差为样本标准差。用 `random.Random(0)` 配对有放回地重采样 2000 次，取线性插值的 2.5% 和 97.5% 均值分位数。精确双侧符号检验排除零差；p<0.05 且区间同向排除 0 才判为显著。两项胜率结论均按此规则给出。

以下 PowerShell 配方用新输出目录复现。每次独立运行均使用空目录。B 的真实调用使用运行者的模型配置。实测原始文件在本机忽略目录 `evolver/runs/t13-1796468935503` 下；`A`、`A1` 和 `B` 均包含 `ab_report.json` 与 `ab_report.md`。以下两组统计表摘自这些报告。

```powershell
$run = "evolver/runs/t13-$(Get-Date -Format yyyyMMdd-HHmmss)"
New-Item -ItemType Directory -Path $run | Out-Null
Set-Content -Encoding utf8 -LiteralPath "$run/a.json" -Value '[{"id":"random-v1","mutator":"random","population_size":3,"seeds_per_gen":22,"strategy_version":"1.0.0"},{"id":"swiss-v2","mutator":"random","population_size":32,"seeds_per_gen":2,"schedule_mode":"swiss","crossover_rate":0.35,"map_elites":true,"strategy_version":"2.0.0"}]'
Set-Content -Encoding utf8 -LiteralPath "$run/b.json" -Value '[{"id":"llm-v1","mutator":"llm","llm_protocol":"patch","strategy_version":"1.0.0"},{"id":"llm-v2","mutator":"llm","llm_protocol":"patch","strategy_version":"2.0.0"}]'
$py = '.\.venv\Scripts\python.exe'
& $py -B -m evolver.ab_eval --arms-json "$run/a.json" --out-dir "$run/A" --evolution-seeds 2026,2027,2028,2029,2030 --generations 3 --bench-seeds 16 --holdout-bench-seeds 32 --bench-seed 20260808 --holdout-bench-seed 20261205 --bootstrap-samples 2000 --workers 4 --hall-size 0 --fixed-budget
& $py -B -m evolver.ab_eval --arms-json "$run/b.json" --out-dir "$run/B" --evolution-seeds 2026,2027,2028 --generations 3 --seeds-per-gen 4 --bench-seeds 16 --holdout-bench-seeds 32 --bench-seed 20260808 --holdout-bench-seed 20261205 --bootstrap-samples 2000 --workers 4 --hall-size 0
& $py -B -m evolver --out-dir "$run/random1" --workers 1
& $py -B -m evolver --out-dir "$run/random4" --workers 4
```

### 实验 A　五个演化种子，逐臂固定总对局预算

3 槽对照使用 1.0.0、每代 22 个训练种子；32 槽组使用 2.0.0、每代 2 个训练种子、Swiss、交叉率 0.35、MAP-Elites。三代均产生 66 场训练对局。每代另实打 96 场冻结基准；末代冠军和验证最佳各实打 192 场留出，身份相同也重跑。每个种子每臂 66 + 288 + 384 = 738 场，五对共 7,380 场。两臂只约束对局数，种群开销和每局实际 Tick 可不同。

|种子|实验臂|末代主基准|末代留出|基准最佳的留出|训练 / 验证 / 留出场数|
|---:|---|---:|---:|---:|---|
|2026|random-v1|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|66 / 288 / 384|
|2026|swiss-v2|20/48 (41.67%)|47/96 (48.96%)|47/96 (48.96%)|66 / 288 / 384|
|2027|random-v1|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|66 / 288 / 384|
|2027|swiss-v2|17/48 (35.42%)|40/96 (41.67%)|51/96 (53.12%)|66 / 288 / 384|
|2028|random-v1|17/48 (35.42%)|44/96 (45.83%)|40/96 (41.67%)|66 / 288 / 384|
|2028|swiss-v2|10/48 (20.83%)|29/96 (30.21%)|34/96 (35.42%)|66 / 288 / 384|
|2029|random-v1|18/48 (37.50%)|36/96 (37.50%)|47/96 (48.96%)|66 / 288 / 384|
|2029|swiss-v2|23/48 (47.92%)|47/96 (48.96%)|47/96 (48.96%)|66 / 288 / 384|
|2030|random-v1|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|66 / 288 / 384|
|2030|swiss-v2|6/48 (12.50%)|17/96 (17.71%)|40/96 (41.67%)|66 / 288 / 384|

|臂|指标|均值|样本标准差|
|---|---|---:|---:|
|random-v1|primary|0.358333|0.00931695|
|random-v1|holdout|0.416667|0.0294628|
|random-v1|avg_score|503.468|29.2642|
|random-v1|holdout_avg_score|534.348|31.604|
|swiss-v2|primary|0.316667|0.146871|
|swiss-v2|holdout|0.375|0.134613|
|swiss-v2|avg_score|402.134|218.313|
|swiss-v2|holdout_avg_score|458.642|201.518|
|swiss-v2|qd_coverage|0.1875|0.03125|

|实验臂 − 基线臂|指标|差值 pp|Bootstrap 95% CI (pp)|双侧符号检验 p|结论|
|---|---|---:|---|---:|---|
|swiss-v2 − random-v1|primary|-4.17|[-16.25, +6.25]|1|无显著差异|
|swiss-v2 − random-v1|holdout|-4.17|[-16.88, +6.87]|1|无显著差异|

主基准和留出均为 2 正、2 负、1 平。留出 3 槽组平均独胜率 41.67%，32 槽组 37.50%。种子 2026 的留出差为 +7.29 个百分点，2030 为 −23.96 个百分点。按已约定的检验，样本支持“无显著差异”。

将 A 命令中的 `--workers 4` 改为 `--workers 1`，输出至 `A1`，对全部相对路径及文件 SHA256 逐一比较，两端 632 份文件完全相同。

| 文件 | 两端共同 SHA256 |
| --- | --- |
| A / ab_report.json | `bf7e61b2ca27209a47eaad22fed9ac85d5cd9933e108380da3c267299d2f4a37` |
| A / ab_report.md | `1e6b45e74d58fdbece2a346a3e3e18c5ffef64530d0624f4974cbed9601654ee` |
| 旧单种子 random / generation_stats.json | `7dc7811651cd80faa09956fbb0a314390577d8a4663054a652c90ed29910a0f6` |
| 旧单种子 random / benchmark.json | `d7ead2ce9964550e7d118144b01da7afbd0d7e18b8f3884c052c5719c3b80031` |

旧 CLI 按默认种子 2026、5 代、每代 12 训练种子与 16 基准种子复跑。workers 1/4 的 32 份文件逐字节一致，两份顶层报告也与 T10–T12 已存哈希一致。

### 实验 B　真实模型 patch 与 2.0 特性审计

模型 `deepseek-chat`，两臂各 3 槽、3 代，每代 4 个训练种子，总计 3 对演化。每臂每个种子 4 次育种提案。逐代保留原有在线固定基准反馈和缓存，两种选取方式的冠军分别独立做留出。一次额外的连通性检查未计入实验。25 次正式模型请求均成功且带供应商用量回执，`usage_estimated=false`、`finish_reason=stop`，无传输错误、无回退。

|种子|实验臂|末代主基准|末代留出|基准最佳的留出|训练 / 验证 / 留出场数|
|---:|---|---:|---:|---:|---|
|2026|llm-v1|12/48 (25.00%)|31/96 (32.29%)|33/96 (34.38%)|12 / 192 / 384|
|2026|llm-v2|25/48 (52.08%)|52/96 (54.17%)|52/96 (54.17%)|12 / 192 / 384|
|2027|llm-v1|10/48 (20.83%)|18/96 (18.75%)|40/96 (41.67%)|12 / 192 / 384|
|2027|llm-v2|8/48 (16.67%)|20/96 (20.83%)|40/96 (41.67%)|12 / 192 / 384|
|2028|llm-v1|15/48 (31.25%)|32/96 (33.33%)|40/96 (41.67%)|12 / 192 / 384|
|2028|llm-v2|17/48 (35.42%)|40/96 (41.67%)|40/96 (41.67%)|12 / 96 / 384|

|臂|指标|均值|样本标准差|
|---|---|---:|---:|
|llm-v1|primary|0.256944|0.0524294|
|llm-v1|holdout|0.28125|0.0813568|
|llm-v1|avg_score|425.94|90.3258|
|llm-v1|holdout_avg_score|366.72|84.2597|
|llm-v1|rejection_rate|0.0666667|0.11547|
|llm-v1|avg_completion_tokens|551.583|54.0858|
|llm-v1|total_tokens|15264.7|2004.33|
|llm-v2|primary|0.347222|0.177185|
|llm-v2|holdout|0.388889|0.168394|
|llm-v2|avg_score|597.117|282.004|
|llm-v2|holdout_avg_score|547.04|282.573|
|llm-v2|rejection_rate|0|0|
|llm-v2|avg_completion_tokens|622.25|60.6053|
|llm-v2|total_tokens|15890.7|123.346|

|实验臂 − 基线臂|指标|差值 pp|Bootstrap 95% CI (pp)|双侧符号检验 p|结论|
|---|---|---:|---|---:|---|
|llm-v2 − llm-v1|primary|+9.03|[-4.17, +27.08]|1|无显著差异|
|llm-v2 − llm-v1|holdout|+10.76|[+2.08, +21.87]|0.25|无显著差异|

|种子|臂|校验拒绝 / 尝试|成功 / HTTP 请求|均次补全 Token|回退|
|---:|---|---:|---:|---:|---:|
|2026|llm-v1|1/5|5/5|507.0|0|
|2026|llm-v2|0/4|4/4|606.25|0|
|2027|llm-v1|0/4|4/4|611.75|0|
|2027|llm-v2|0/4|4/4|571.25|0|
|2028|llm-v1|0/4|4/4|536.0|0|
|2028|llm-v2|0/4|4/4|689.25|0|

采纳按规则计数，命中按引擎实际选中规则的次数计数。单组条件可来自无损迁移。

|种子|臂|特性|采纳数 / 规则数|命中数 / 策略规则总命中数|
|---:|---|---|---:|---:|
|2026|llm-v1|state_register|0/0|0/0|
|2026|llm-v1|direction|0/0|0/0|
|2026|llm-v1|condition_groups|0/0|0/0|
|2026|llm-v1|multi_group_or|0/0|0/0|
|2026|llm-v1|guard_follow|0/0|0/0|
|2026|llm-v2|state_register|0/23|0/1023|
|2026|llm-v2|direction|0/23|0/1023|
|2026|llm-v2|condition_groups|20/23|970/1023|
|2026|llm-v2|multi_group_or|0/23|0/1023|
|2026|llm-v2|guard_follow|0/23|0/1023|
|2027|llm-v1|state_register|0/11|0/544|
|2027|llm-v1|direction|0/11|0/544|
|2027|llm-v1|condition_groups|0/11|0/544|
|2027|llm-v1|multi_group_or|0/11|0/544|
|2027|llm-v1|guard_follow|0/11|0/544|
|2027|llm-v2|state_register|0/11|0/575|
|2027|llm-v2|direction|0/11|0/575|
|2027|llm-v2|condition_groups|9/11|434/575|
|2027|llm-v2|multi_group_or|0/11|0/575|
|2027|llm-v2|guard_follow|0/11|0/575|
|2028|llm-v1|state_register|0/10|0/393|
|2028|llm-v1|direction|0/10|0/393|
|2028|llm-v1|condition_groups|0/10|0/393|
|2028|llm-v1|multi_group_or|0/10|0/393|
|2028|llm-v1|guard_follow|0/10|0/393|
|2028|llm-v2|state_register|0/0|0/0|
|2028|llm-v2|direction|0/0|0/0|
|2028|llm-v2|condition_groups|0/0|0/0|
|2028|llm-v2|multi_group_or|0/0|0/0|
|2028|llm-v2|guard_follow|0/0|0/0|

按所有尝试合并，v1 拒绝 1/13（7.69%），v2 拒绝 0/12（0.00%），两臂总体均低于 10%。逐种子看，v1 在 2026 为 1/5（20%），v2 三组均为 0/4。v1 总补全 7,126、均次 548.15 Token、总 Token 45,794；v2 总补全 7,467、均次 622.25 Token、总 Token 47,672。上表按演化种子等权，所以 v1 的均次补全均值为 551.58。v2 的实际均次补全 Token 更多。

特性审计取育种后各代训练冠军在代表对局终局仍存活的样本。采纳分母为这些冠军的规则条数，命中分母为引擎终局 `rule_hit_counts` 中策略声明规则的总命中次数；内建 fallback 不计入。规则可同时属于多个特性类别。0/0 表示该种子缺少合格冠军样本。v2 共有 3 个合格的冠军代次，其中 1 个来自 LLM 提案或其精英保留。共有 34 条规则、1,598 次命中。带 `condition_groups` 的规则占 29/34（85.29%），命中占 1,404/1,598（87.86%）；均为单组，可能继承自迁移。状态/寄存器、方向、多组 OR、GUARD/FOLLOW 在这些样本中均为零。另将全部 v2 已采纳子代逐规则与第一父代比较，2027 的子代确实新增 2 个 GUARD/FOLLOW 规则标记，这些变更未进入上述存活冠军命中样本。

留出三对全部为正，差值 +10.76 个百分点，95% 配对区间 [+2.08, +21.87]。三个非零配对下双侧符号检验最小 p 就是 0.25。主基准和留出均未达到显著。B 的 JSON/Markdown SHA256 分别为 `c54f60ddc751e6c8ff6db848114e6554db9f31fe3bdefc28498f305085cfa6c2` 和 `a55221a0206585c0d3365ab9442662bc0da131afce6013c395f52d9cf57158dc`；可用原始回放与提案记录离线核查审计口径。

### 600 单位与 WASM/Canvas

公开契约允许每方初始 1–20 个单位，原 CTest 直接构造 600 个单位。浏览器走正式对局入口，固定种子 2026、128×128、六方各 20 个起始单位，优先繁殖，满员后随机行走，移动与维持成本为零。实际首个满载 Tick 为 14。最终回放共 314 个 Tick，逐 Tick 核对 14–313 含首尾的 300 帧，每方恰好 100 个单位。真实原生与 WASM 回放共 17,243,970 字节，额外通过 Node 原始缓冲区逐字节比较。浏览器从生产 Worker 完整收回 JSONL 并独立核对 SHA256。

| 测量项 | 最终实测 | 口径 |
| --- | ---: | --- |
| WASM Worker 执行与回传 | 1198.80 ms | 首次调用至收到完整回放，包含 Worker/WASM 启动及 14 Tick 预热 |
| 浏览器解析并建索引 | 108.60 ms | 正式 `parseReplay` 处理完整回放，排除哈希计算 |
| Canvas 连续 60 帧均值 | 9.25 ms/frame | 1280×800，DPR 1，实际回放画布 680×497，Tick 14–73 |
| Canvas 连续 60 帧 P95 | **9.90 ms/frame** | 每帧正式绘制并同步读回一个像素，按升序取第 57 个；排除等待下一次 rAF 的间隔 |
| 仅 Canvas 命令提交 P95 | 1.30 ms/frame | 同一批帧，像素读回之前结束计时 |

满载回放 SHA256 为 `2352ea2dd3a584b85d7a6b4b8be399cc67b7bf3b18fecfcba430faf4da0a94a8`。本机 P95 低于 16.6 ms 门槛。T13 对 `viewer/src/renderer.js` 的差异为空。先导工况保留 360 Tick、其中 300 Tick 连续满载，测得 Worker 1297.20 ms、解析 126.00 ms、绘制均值 9.00 ms、P95 9.50 ms。最终工况移除了末尾额外 46 Tick。

```text
Baseline x100 parsing and indexing: 445.2 ms
Run 1: 128x16, 6 factions, 5000 ticks, 3762319 bytes, 69.5 ms parse+index, SHA256 1f0bb69c82b36329064d249b79499e82c3a2c40ed15cb5c9eec00784bee67d97
Run 2: 128x16, 6 factions, 5000 ticks, 3762319 bytes, 62.9 ms parse+index, SHA256 1f0bb69c82b36329064d249b79499e82c3a2c40ed15cb5c9eec00784bee67d97
Full load: 6 x 100 units, 128x128, 300 consecutive ticks from 14, 17243970 bytes, SHA256 2352ea2dd3a584b85d7a6b4b8be399cc67b7bf3b18fecfcba430faf4da0a94a8
Native/WASM identical bytes: 17243970
```

<details><summary>编译、CTest、pytest、Node 对账及浏览器命令输出节选（省略本机路径）</summary>

```text
-- The CXX compiler identification is MSVC 19.44.35221.0
[14/14] Linking CXX executable arena_sim.exe
100% tests passed, 0 tests failed out of 13
Total Test time (real) =   9.69 sec
191 passed in 50.61s
Syntax checked: 26 files
# seed=0 replay=20ca5cda4b93d2ce2aaabcb76a42646329a894b02190fe427ac585b26c3998ec summary=8e0714ad54b7d0a1ee76564601f6cd6f4e9b7b9caafab225b807df4997c90daf
# seed=42 replay=7376c9af6d6c82995bd9327dc43daab769053c4eda5dda85d5a1b58f3c2745a1 summary=b4a0a6bb0f322e3a23ea0277f5c539c33302313e3b5216da2b41ef9830b637a3
# seed=9007199254740993 replay=bd1aa14c88b8a3dac3fb4996a2a70267d204ffec2f184e7cadbd86d26dca9318 summary=dccfe36345c20e1a152c0e5bad51ee06387280fed5aab3a7c048a837e35a8d69
# seed=18446744073709551615 replay=877b3c62b724225d02ca9cfaf667eee8ebbcba406429905b0d9bce228cb98f68 summary=1feadf1f85155eed4080cfe73e9c16fd19e38a10757175ea136a0429a3001c04
# seed=1 replay=bd0c71f25c196aa55e31831ecfad95af2d36ccb570f83f094feb9ed141a88522 summary=9892962820bd570481f10b68de2ae86326cb073f27a781a71070809c4ad1974c
# seed=2 replay=74e8f3838d147996a1d604fbeca4abef6c0fd0647a3a02b63524621d1a6049b0 summary=d077c08517adf24f6691202d4e33aa9e30ab78c117842366af29354e48c51fc7
# seed=3 replay=3b43c41e95c9140f4d4081aff9dd94e2a8ea17d600b08467ee8114cebf801b04 summary=a88148b9a3c7970ef4ed48811c8aaf6d38593fae14b034c0a7a1f79d5ab264a0
# seed=4 replay=031d61894bd662d806e4788d1cc86ae1e1819952653fe2a9fa4edf0a62cebd99 summary=cca72c245c29eeeca7743b84dc345fe7100600f1e63c017c163abe49a08ea884
# seed=5 replay=0d4a9d9fbc57c6f9dc68f19b0adab26fbe96cf9042bce8151720ebeb3b8b31a0 summary=83af9ff930146b7fc611af30b333aa5b1265d830c88f4af4fbbb621e434e460c
# seed=17 replay=64ed4eaadca3e71f8c0da95541b3bec663c5794d178593e2bdfb7aa95cdd3312 summary=d93ae49b6d815203bc7b1fc7e146bb4bd2dd42cd4814e10353cbc57d5424c8a1
# seed=99 replay=d156e92dc591065485286f36aed313d50d239ca8f7f328b83ba3a1a94b1b1993 summary=85d7db62c38630644a5f630f608b0c72f6d9d3fe8c878b2ca8f6aa168aabb73c
# seed=9007199254740992 replay=04cd75dd479ce3607ad9059cc7c6761e7ae95bbad768a0482e1b5d938f6dae99 summary=9f13369d4565d703b0be24cfa85fb1cf64d6c2429544fd9291e7b1b694ef84bb
# tests 69
# pass 69
# fail 0
# skipped 0
# duration_ms 618.2232
普通规则 rule bottom 582.703125 / panel bottom 590.703125 CSS px
新生单位 rule bottom 606.09375 / panel bottom 614.09375 CSS px
Desktop replay font sizes (px): 12, 14, 16, 20
Desktop insights font sizes (px): 12, 14, 16, 20
Mobile replay DPR2 font sizes (px): 12, 14, 16
Chrome/158.0.8127.37; actual replay: URL, example, file, drop, 5 speeds, filtered event jumps, board pings, 5 layers, lifecycle, faction tracking, insights, 1280x800 and mobile DPR2 passed; console errors=0, uncaught=0
5000-tick real replay: 128x16 board, 6 factions, exact uint64 seed, last frame and 96 heatmap cells passed
Desktop evolution font sizes (px): 12, 14, 16, 20
Mobile evolution DPR2 font sizes (px): 12, 14, 16, 20
Desktop A/B font sizes (px): 12, 14, 16, 20
Mobile A/B DPR2 font sizes (px): 12, 14, 16
T09 dashboard, local pricing, lineage, missing sidecar requests=0, A/B CI and child navigation passed
Hybrid run: chart, legend, selection, audit, parent and child Diff, autoplay, sample, local and corrupt drop passed; console errors=0, uncaught=0
Missing engine file verified (HTTP 404); browser fallback passed; all console errors=0, uncaught=0
Online Studio 1280 DPR2 font sizes (px): 12, 14, 16, 20
Online Studio 390 DPR2 font sizes (px): 12, 14, 16
Completed Studio 1280 DPR2 font sizes (px): 12, 14, 16, 20
Completed Studio 390 DPR2 font sizes (px): 12, 14, 16
Real Studio: 3 baseline strategies, 32x32 match autoplay, two random generations, history, six metrics, matrix, rule Diff and DPR2 screenshot passed; static API requests=0, Studio HTTP errors=0, console errors=0, uncaught=0
```

</details>

<details><summary>CTest 使用的十个迁移种子共同 SHA256（1.0、迁移后 2.0、冻结基线）</summary>

| 种子 | 回放 SHA256 | 摘要 SHA256 |
| ---: | --- | --- |
| 0 | `3c3b19ffdda200377331c4e5ea1cfbb1f4781a48dd614aa16de5641f29292112` | `f41e7a87073de7f60da51616c759c9d026f944ab5664c933b8545269d76b918e` |
| 1 | `eb43d15c9d1c42ce0ea782aec4f077e878660be91ea36791b8064811bc9b4b0b` | `284f9dfb008fa2036a86ed6dc3f45ce4e696e4ad8ab9a19a4de0d667cd25510d` |
| 2 | `e70a68173902a115695ac32b074c83b99a17a931858e204c2e771b02f699fdd4` | `3750effc377abce09ab3e76bea77bf30bed8fee6e65440f3e7397de178cf3968` |
| 3 | `78153fcd843da655026056956bd4ba199054c51fbdd113b7879f28140546319f` | `6c921f14e78c40aea332e80877f402370d8bb293928283b93c0600f21181125b` |
| 4 | `4ad94a2e31f05b6ddd7cad1515ebcdbef8f84c133d7cd8021a1eb61496818578` | `ec0cd3ba5346f5fe77bae7e9c0f2e18bed0f864bbd405bfc3be3ae7e0fc694ce` |
| 5 | `04bb9fa98373bc9c3cf00f547b1b52ce661873c6030d3ba64d952e61299b5fa7` | `b68d155d16b4b464df00010d927511c898b7148455a9f8e316a9c734f5e3df01` |
| 6 | `3e4fbaf56b5cee8cb5f32f886a946491e25eddccad077043f0f1bc2530bcb2cf` | `3cd596e9d014ba35b4773f3ef84d97cf148d7f8425cb9f0f5a3456909174f0e5` |
| 7 | `84d9c139d9f945946545ffd4449124501cbb5445cbd6301e60a66e31a86e2cbc` | `91477fa660872854c0a1097270ce9bb0dd65b5624186a57705a0b10890302815` |
| 8 | `49e06c08e01b611d3b767323bf85de9e38de7efa844d79d89a14820d54d24e27` | `402b24f63f3ae31b23a9cf317c8c7ffdf3fc3cfc905adb0a52ba1dd84dc18a40` |
| 9 | `5c450d3b84ecf8b46fc08b7f3e5918b23f3c06f264328e73a1fdc55d176ee520` | `a2b39418f3fa85bf6361584aff5fb8ae084f57b1a982bd804e56dc09860e67b4` |

</details>

## 4. 未决风险或偏差

- GitHub 托管 runner 的帧耗时受宿主硬件和运行负载影响。上表列出同一工况的远端观测值，架构师在本机验收的 P95 为 9.90 ms/frame。
- 五对离线种子与三对真实模型种子均已达到任务规定的最小数量。小样本和单一固定留出面板限制了精度，实验 B 的输出还受供应商采样影响。
- 真实模型拒绝率门槛按每臂汇总评估。v1 有一组单独超标。B 保留在线基准缓存，2028 种子下 v2 的验证实际对局较少，细目见表。缓存差异只影响 B 的实际验证开销；A 两臂预算逐项相等。
- Canvas 测量反映本机无头 Chromium 的同步绘制口径。桌面和移动布局另行回归；移动设备 GPU 耗时及跨机帧率尚无实测。
