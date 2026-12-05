# 阶段 10–12 本机验收记录

2026-12-02 在 Windows x64 按 Wave 1、2、3 顺序执行。开工基线为 `8884413efca069f730898d23ee172ad5d9fd6277`。记录覆盖该提交之后的工作区变更。2026-12-03 修复复核发现的问题，并重新执行本机验收。

## 1. 代码与契约检查

架构师批准将 `condition_group` 单组上限从 6 调整到 8，使合法 1.0 规则的 7 或 8 个条件能原样迁入同一个组。组数仍为 1–4。包括 8 项通过、9 项拒绝的回归覆盖。以下按主交付波次列出文件，`evolver/studio.py` 也包含 Wave 3 的 WASM 静态路由。

**契约裁决**

- 修改 `contracts/strategy.schema.json`、`docs/SPEC.md`。

**Wave 1**

- 新增 `engine/tests/migration_hashes.json`、`engine/src/wasm_entry.cpp`、`engine/src/wasm_post.js`、`tools/setup_emsdk.ps1`、`viewer/tests/wasm.test.mjs`、`viewer/wasm/arena_sim.js`、`viewer/wasm/arena_sim.wasm`。

- 修改 `engine/CMakeLists.txt`、`engine/HANDOFF.md`、`engine/config_contracts.cmake`、`engine/include/arena.hpp`、`engine/include/config.hpp`、`engine/src/config.cpp`、`engine/src/decision.cpp`、`engine/src/main.cpp`、`engine/src/replay.cpp`、`engine/src/settlement.cpp`、`engine/tests/decision_tests.cpp`、`engine/tests/integration.py`、`engine/tests/settlement_tests.cpp`。

**Wave 2**

- 新增 `evolver/crossover.py`、`evolver/map_elites.py`、`evolver/migrator.py`、`evolver/ratings.py`、`evolver/tests/test_t10_qd_swiss.py`、`evolver/tests/test_v2_language.py`。

- 修改 `evolver/ab_eval.py`、`evolver/tests/test_ab_eval.py`、`evolver/README.md`、`evolver/benchmark.py`、`evolver/cli.py`、`evolver/engine_loop.py`、`evolver/llm_strategist.py`、`evolver/mock_server.py`、`evolver/reporter.py`、`evolver/rule_patch.py`、`evolver/rules_defaults.py`、`evolver/strategist.py`、`evolver/studio.py`、`evolver/tests/test_studio.py`、`evolver/tournament.py`、`evolver/validator.py`。

**Wave 3**

- 新增 `viewer/src/editor_view.js`、`viewer/src/ladder_view.js`、`viewer/src/share_gif.js`、`viewer/src/wasm_client.js`、`viewer/src/wasm_worker.js`、`viewer/tests/share_gif.test.mjs`、`viewer/workshop.css`、`docs/T10_12_ACCEPTANCE.md`。

- 修改 `.github/workflows/ci.yml`、`README.md`、`viewer/README.md`、`viewer/evolution.css`、`viewer/index.html`、`viewer/src/app.js`、`viewer/src/evolution_view.js`、`viewer/src/panels.js`、`viewer/src/renderer.js`、`viewer/src/rule_diff.js`、`viewer/src/stats_parser.js`、`viewer/src/studio_view.js`、`viewer/tests/browser.mjs`、`viewer/tests/stats.test.mjs`。

执行 `.\.venv\Scripts\python.exe -B tools/validate_contracts.py`，退出 0。7 份 Draft 2020-12 Schema、10 份正例文件和 3 项反例校验通过。工具末行原文为 `All contract schemas and examples validated successfully.`

<details><summary>契约命令原始输出</summary>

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

## 2. 编译结果

MSVC 19.44.35221.0、VS CMake 3.31.6、Ninja、C++20 x64 Release。Wave 1 完整构建零警告。最终增量复验显示 `ninja: no work to do.`。配置、编译和 CTest 退出码均为 0。

```powershell
$vs = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools'
$tools = "$vs\Common7\IDE\CommonExtensions\Microsoft\CMake"
Import-Module "$vs\Common7\Tools\Microsoft.VisualStudio.DevShell.dll"
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64' | Out-Null
& "$tools\CMake\bin\cmake.exe" -S engine -B engine/build -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_MAKE_PROGRAM=$tools\Ninja\ninja.exe"
if ($LASTEXITCODE -ne 0) { throw "Command failed" }
& "$tools\CMake\bin\cmake.exe" --build engine/build
if ($LASTEXITCODE -ne 0) { throw "Command failed" }
& "$tools\CMake\bin\ctest.exe" --test-dir engine/build --output-on-failure
```

```powershell
powershell -ExecutionPolicy Bypass -File tools/setup_emsdk.ps1 -BuildWasm
```

2026-12-03 在含 `&` 的仓库路径用 Emscripten 3.1.74 首次填充独立系统库缓存并成功链接。最终 Release 复建退出 0。`arena_sim.exe` 为 447488 字节，`arena_sim.js` 为 25140 字节，`arena_sim.wasm` 为 540604 字节。WASM SHA256 为 `c32bcff59a01bb54135e33853e95c68653506af97b2b9c141a9867d243bffa93`。

## 3. 运行时与单元测试

| 门禁 | 实测结果 |
| --- | --- |
| CTest | 13/13，12 月 3 日复验 13.06 秒，含传感器、状态快照、守卫/跟随、碰撞、回放、压测、批处理与迁移 |
| pytest | 165/165，含原有 147 项、2.0 Mock patch 演化、抽样席位均衡、交叉、QD 与 Elo |
| JS 语法与 Node | 对 `viewer/src/*.js` 和 `viewer/tests/*.mjs` 逐文件执行 `node --check`。五个 Node 套件 69/69，0 跳过。GIF 测试独立解码两帧并逐像素比较，覆盖 LZW 字典重置。其他用例覆盖带前导零的 uint64 分享种子、16×8 网格，以及合法 500 位代数元数据在工坊及分享中无损往返 |
| 无头浏览器 | `node viewer/tests/browser.mjs --long`，Chrome 158.0.8127.37，退出 0。实测 32 槽位矩阵、64 格网格与 Elo、可视化编辑、两态试战、守卫/跟随与寄存器检视、定级赛 12 局 1v1 + 3 局混战、GIF89a 下载、分享重算、天梯拒绝微小分数输入、Studio 请求省略交叉率与显式传入 0、原有回放路径 |
| 布局与网络 | 1280×800 回放一屏、390×844 DPR2 零横向溢出，字号限 12/14/16/20 px，界面中点检查通过。工坊静态浏览器无 API 请求、404、控制台错误或未捕获异常。旧降级用例单独向测试服务器请求指定缺失文件，预期返回 HTTP 404 |
| 600 单位满载 | 6 方、128×128、每方 100 名实际单位，全程保持 600 单位，300 Tick 逐 Tick 校验不变量。12 月 3 日复验均值 0.980186 ms/Tick，门槛 < 2 ms |
| 长回放 | `node viewer/tests/benchmark.mjs`，128×16、6 方、5000 Tick、3762319 字节，两次解析建索引 76.4 / 70.4 ms，两次 SHA256 均为 `1f0bb69c82b36329064d249b79499e82c3a2c40ed15cb5c9eec00784bee67d97` |

### T10 批处理与演化

| 对账条件 | 共同 SHA256 |
| --- | --- |
| 20 场 2–6 方，逐局与 batch jobs 1/4 按清单顺序拼接摘要 | `1778b2081ad449f573369bc52ad09d274c7edb37f71f8804d763175f7869e673` |
| 上述首场回放 | `55d0f4b26fe2683902ebd786da04192bc03d169be3b503baf6ddb6f72f08a1a3` |
| 上述首场摘要 | `94dfc9ca023d322a2eb6bb9d822fcb772e5c17f432f1964335f8c277230cd436` |
| 200 场短局，20 Tick 上限，12 月 3 日复验逐局 4.2606 秒 / jobs 4 批处理 0.2348 秒，18.15× | `aab74f1ffaab294fbd579f9f83f3f16be31095601ac78d241f3e5c68a44af906` |
| 200 场三方默认样例，400 Tick 上限，合计 21406 Tick，逐局 2.9318 秒 / jobs 4 批处理 0.1410 秒，20.79× | `a75d20721f60616b03f5c034108475ab76da23721a6d08c58b72d741a11e1e5e` |
| 同配置同种子连续两次单局回放 | `bbbad9f6b308d105c309ddfeb1f99dc22fb19916477d4857c061d7dc8ba37038` |
| 同配置同种子连续两次单局摘要 | `c931a984c5a270822ee0f2514d80393cdd73b8de3250b8381bdd068bc45990fb` |

演化种子 2026，基准种子 20260808，每组 16 个基准种子。默认随机模式 3 槽、5 代、每代 12 个训练种子，workers 1/4 共 32 份文件逐字节一致。两份顶层报告也与 T09 基线一致。大种群实验使用 32 槽、3 代、每代 2 个训练种子、Swiss、交叉率 0.35、MAP-Elites 与 2.0。workers 1/4 的 108 份文件逐字节一致。两组所有有契约的产物均通过仓库校验器，含大种群的 96 份策略、3 份回放与 3 份顶层报告。

| 工况 | 文件 | 两端共同 SHA256 |
| --- | --- | --- |
| 默认 | generation_stats.json | `7dc7811651cd80faa09956fbb0a314390577d8a4663054a652c90ed29910a0f6` |
| 默认 | benchmark.json | `d7ead2ce9964550e7d118144b01da7afbd0d7e18b8f3884c052c5719c3b80031` |
| 大种群 | generation_stats.json | `5a1b99c922cced338fe638d28e1903e6687671ffcc71b5c314f883ce129712a5` |
| 大种群 | benchmark.json | `d34f110707d749c766ffb016954047da9c58adb113c8b3678cd73401b843a25c` |
| 大种群 | map_elites.json | `8caa750765a23882fbdb524e1a90a2fe4dd2cf33a193c3c07297fdf8b0786643` |

原实验中，大种群占据 14/64 格，QD 分 9233。两组各训练 66 场。计入名人堂与基准缓存后，大种群另打 336 场，对照另打 208 场，两组的总场次不同。

**12 月 3 日固定总对局预算复验**

两组使用演化种子 2026、3 代、每局 3 方，训练阶段设置 `--bench-seeds 0`。32 槽组每代使用 2 个训练种子（Swiss、2.0、交叉率 0.35、启用 MAP-Elites），3 槽随机对照每代使用 22 个训练种子。每代取排名第一的策略，对三套固定基线独立执行 `Benchmark.baseline_suites`，固定基准种子 20260808，每个组合 16 个种子，workers 4。每代重新创建基准实例，名人堂容量为 0。每代实际执行 48 场单挑和 48 场三方混战，即使相邻两代冠军相同也重跑。主指标取三方混战独胜数。

| 组别 | 训练 | 基准 | 合计 | 三代冠军主基准独胜数 | 末代独胜率（Wilson 95%） |
| --- | ---: | ---: | ---: | --- | --- |
| 32 槽 Swiss + 交叉 + MAP-Elites | 66 | 288 | 354 | 13/48、17/48、20/48 | 41.67%（28.85%–55.72%） |
| 3 槽随机对照 | 66 | 288 | 354 | 15/48、17/48、17/48 | 35.42%（23.43%–49.56%） |

本次末代点估计相差 6.25 个百分点。实验只覆盖一套训练与基准种子，尚不能据此判断跨种子的稳定提升。

### T11 无损迁移（3 套基线策略）

每行是旧引擎基线、新引擎读取 1.0 和新引擎读取迁移后 2.0 的共同 SHA256。CTest 读取 `engine/tests/migration_hashes.json` 逐种子核对回放和摘要，全新检出也执行此项检查。

| Seed | replay.jsonl | summary.json |
| --- | --- | --- |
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

### T12 WASM 与 MSVC

每行是两个引擎逐字节比较成功后的共同 SHA256。种子以十进制字符串传入 WASM。各行改变了阵营组合或地图与 Tick 参数。

| Seed | replay.jsonl | summary.json |
| --- | --- | --- |
| 0 | `20ca5cda4b93d2ce2aaabcb76a42646329a894b02190fe427ac585b26c3998ec` | `8e0714ad54b7d0a1ee76564601f6cd6f4e9b7b9caafab225b807df4997c90daf` |
| 42 | `7376c9af6d6c82995bd9327dc43daab769053c4eda5dda85d5a1b58f3c2745a1` | `b4a0a6bb0f322e3a23ea0277f5c539c33302313e3b5216da2b41ef9830b637a3` |
| 9007199254740993 | `bd1aa14c88b8a3dac3fb4996a2a70267d204ffec2f184e7cadbd86d26dca9318` | `dccfe36345c20e1a152c0e5bad51ee06387280fed5aab3a7c048a837e35a8d69` |
| 18446744073709551615 | `877b3c62b724225d02ca9cfaf667eee8ebbcba406429905b0d9bce228cb98f68` | `1feadf1f85155eed4080cfe73e9c16fd19e38a10757175ea136a0429a3001c04` |
| 1 | `bd0c71f25c196aa55e31831ecfad95af2d36ccb570f83f094feb9ed141a88522` | `9892962820bd570481f10b68de2ae86326cb073f27a781a71070809c4ad1974c` |
| 2 | `74e8f3838d147996a1d604fbeca4abef6c0fd0647a3a02b63524621d1a6049b0` | `d077c08517adf24f6691202d4e33aa9e30ab78c117842366af29354e48c51fc7` |
| 3 | `3b43c41e95c9140f4d4081aff9dd94e2a8ea17d600b08467ee8114cebf801b04` | `a88148b9a3c7970ef4ed48811c8aaf6d38593fae14b034c0a7a1f79d5ab264a0` |
| 4 | `031d61894bd662d806e4788d1cc86ae1e1819952653fe2a9fa4edf0a62cebd99` | `cca72c245c29eeeca7743b84dc345fe7100600f1e63c017c163abe49a08ea884` |
| 5 | `0d4a9d9fbc57c6f9dc68f19b0adab26fbe96cf9042bce8151720ebeb3b8b31a0` | `83af9ff930146b7fc611af30b333aa5b1265d830c88f4af4fbbb621e434e460c` |
| 17 | `64ed4eaadca3e71f8c0da95541b3bec663c5794d178593e2bdfb7aa95cdd3312` | `d93ae49b6d815203bc7b1fc7e146bb4bd2dd42cd4814e10353cbc57d5424c8a1` |
| 99 | `d156e92dc591065485286f36aed313d50d239ca8f7f328b83ba3a1a94b1b1993` | `85d7db62c38630644a5f630f608b0c72f6d9d3fe8c878b2ca8f6aa168aabb73c` |
| 9007199254740992 | `04cd75dd479ce3607ad9059cc7c6761e7ae95bbad768a0482e1b5d938f6dae99` | `9f13369d4565d703b0be24cfa85fb1cf64d6c2429544fd9291e7b1b694ef84bb` |


工坊两态策略真实试战与分享链接重算的回放 SHA256 均为 `5ac8717452dbf6d7c56d0a033a27bc4a67cde17f21fae487f9f0af462c09dcea`。浏览器读取两次 JSONL 下载的原始字节进行比较。

## 4. 未决风险或偏差

- 截至本轮复核，T10–T12 更新尚未提交。GitHub Actions 工作流已配置，远端运行状态待推送后验证。
- 批处理吞吐为当前 Windows x64 主机的端到端耗时，包含逐局子进程启动和 JSON I/O。600 单位帧耗时为核心仿真与逐 Tick 不变量检查，未包含浏览器绘制。
- 天梯排行榜在当前浏览器本地保存。分享链接携带完整压缩基因，长度随规则数量增长，跨版本重算取决于对应版本的引擎语义。普通 JSONL 回放可导出，生成重算链接需要原始基因。
- 同预算胜率实验使用一个训练种子配置和一套固定基准种子，跨种子泛化和统计显著性尚未验证。
