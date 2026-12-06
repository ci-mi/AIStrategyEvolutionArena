# T14 验收记录

2026-12-05，Windows x64，T13 收口基线 `9b26ab6`。[T13 远端收口运行](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47517568024)

## 2026-12-06 第 5 项增量返修（基线 `2f2067f`）

独立复验发现“大军团混战”每方初始单位数为 32。旧版前端允许导出和分享，真实 WASM 拒绝运行。本次将其修正到契约上限 20，保留 64×64、每方上限 80、最多 800 Tick。第 1、2、3、4、6 项沿用架构师在 `2f2067f` 的独立复验结论。

- 对照 SPEC §2.2 核对了全部 28 项默认值、类型和上下界，两份配置 Schema 的规则字段定义一致。包读写与分享编解码共用 `checkMatch()`，直接读取对局 Schema，拒绝未知字段和不合规的值，并在补齐默认值后检查四条跨字段约束。序列化仍保留调用方传入的覆盖项。
- 工坊“复制分享链接”取当前表单的配置和阵营。浏览器实测地图宽度 999 时，导出和复制均显示字段错误，下载及剪贴板写入次数均为 0。
- Windows x64 Release 按下文第 2 节命令配置、构建并运行 CTest。MSVC 19.44.35221.0，Ninja 无待编目标，三步退出码均为 0。七份 Schema、示例与三组反例均通过。

| 本机门禁 | 本轮结果 |
| --- | --- |
| CTest / pytest / Node 五套单测 | 13/13（9.22 秒）、194/194（61.52 秒）、76/76；均零失败、零跳过。Node 新增 6 例 |
| 参数、包和分享 | 覆盖 27 个整数字段的上下界及两侧越界、布尔类型、未知字段、四种有效值冲突和 v1/v2 读取。四套预设均经过对战包与分享往返后用真实 WASM 完赛，大军团首帧为 64×64、双方各 20 个单位 |
| Chromium `--long` | 大军团快速对战（上限 40 Tick）和演化（1 代，上限 25 Tick）经真实 Studio 和原生引擎完赛，地图 64×64、初始 20、上限 80。Studio HTTP 错误与控制台错误均为 0 |
| Chromium `--pages` | 47 个白名单文件。按标准均衡、资源荒漠、高频信号战、大军团混战顺序，种子 42、43、44、45 分别得到 98、10、20、20 帧。大军团包经选择文件和拖放重载，播放推进，回流工坊识别为原预设。HTTP 失败、API 请求和控制台错误均为 0 |
| 确定性与满载 | 12 个种子的原生与 WASM 回放和摘要逐字节一致。5000 Tick 双跑回放 SHA256 均为 `1f0bb69c82b36329064d249b79499e82c3a2c40ed15cb5c9eec00784bee67d97`。600 单位持续满载 300 Tick，Worker 1306.70 ms，解析建索引 129.20 ms，60 帧绘制均值 11.08 ms、P95 15.10 ms |

功能提交 `3b929f77dda00afacd6670a0ddc32e9a829b40cf` 的 Windows CI、Pages 白名单包构建与部署均成功。CI 重新构建了原生 Release 和 WASM 引擎，并运行了完整浏览器验收。[Windows CI #47598647366](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47598647366) · [Pages #47598647353](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47598647353)

从公网打开发布页，在 Chromium 中逐套点击“立即试战”，四个种子的帧数与上表逐一相同。大军团包重新载入后播放推进，文件选择、拖放及回流正确。HTTP 失败、`/api/` 请求与控制台错误均为 0。公网 `share_gif.js`、`app.js`、`editor_view.js` 均返回 HTTP 200，规范化为 LF 后与本地逐字一致，`share_gif.js` 的 SHA256 为 `7285b2e728a739a930883f2335a2d9c8d5ddcff4ed62e970538ea3c897adbb0e`。[在线竞技场](https://ci-mi.github.io/AIStrategyEvolutionArena/viewer/)

## 1. 代码与契约

- Studio 与测试位于 `evolver/studio.py`、`evolver/tests/test_studio.py`。天梯的 JSON 文件采用同目录临时文件、线程锁和原子替换。单局运行与对战包使用同一组冻结策略。
- 前端变更位于 `viewer/index.html`、`viewer/src/{app,editor_view,evolution_view,ladder_view,share_gif,studio_view}.js`、`viewer/tests/{share_gif.test,browser}.mjs`。页面沿用现有样式。
- 发布工作流位于 `.github/workflows/pages.yml`。静态资源包根目录并列包含 `viewer/` 与 `contracts/`。根入口跳转到 `./viewer/`。
- `tools/validate_contracts.py` 会枚举精选目录并检查两份预期策略。运行 `.\.venv\Scripts\python.exe -B tools/validate_contracts.py` 退出 0，七份 Schema 与示例通过，三项反例均按预期拒绝。

| 精选策略 | T13 来源 | 留出集独胜 |
| --- | --- | --- |
| `contracts/examples/champions/t13_llm.json` | B / seed_2026 / llm-v2 / gen_002 / slot_01 | 52/96 |
| `contracts/examples/champions/t13_swiss.json` | A / seed_2027 / swiss-v2 / gen_001 / slot_31 | 51/96 |

```text
[OK] Strategy example valid: contracts\examples\champions\t13_llm.json
[OK] Strategy example valid: contracts\examples\champions\t13_swiss.json
```

## 2. 编译

VS2022 Build Tools，MSVC 19.44.35221.0，x64 Release。配置与构建均退出 0。Ninja 报告没有待编译目标。下列 PowerShell 命令从仓库根目录执行。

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

| 检查 | 本机实测 |
| --- | --- |
| CTest | 13/13，10.27 秒 |
| Python 3.10.11，`python -B -m pytest` | 194/194，最终复跑 52.57 秒。包含工作台重启、并发写入、500 条保留、重复合并、来源拒绝、路径隔离、16 KiB 限额和 DELETE 请求体检查 |
| Node 18.20.8，语法和五套单测 | 70/70，0 跳过。12 种子的原生与 WASM 回放、摘要均逐字节一致 |
| 分享链接 | 两方各 15 条规则。完整 URL 长度分别由 2009、2029、2350 字符降至 1278、1279、1294，缩短 36.39%、36.96%、44.94%。v1 兼容、v2 规范版本不符、uint64 最大种子和 256 KiB 上限均有回归 |
| Chromium `--long` | 静态和真实 Studio 通过。覆盖策略与 MAP-Elites 注册、旧榜合并、定级持久化、回放回流、对战包重算与原生回放全文一致、桌面一屏与移动 DPR2 布局 |
| 独立 Pages 静态包 | 47 个白名单文件。在非根 URL 前缀独立运行。默认回放、四套预设、WASM 试战、文件选择与拖放对战包、天梯、GIF 均通过。版本差异触发零次 WASM 重算。HTTP 失败、API 请求、控制台错误均为 0 |
| 600 单位压测 | 6 方、128×128、连续满载 300 Tick。最终复跑 Worker 1148.30 ms，解析建索引 113.10 ms。60 帧绘制均值 9.27 ms，P95 9.70 ms。前一轮 P95 为 16.00 ms |
| 5000 Tick 确定性 | 两次生成 SHA256 均为 `1f0bb69c82b36329064d249b79499e82c3a2c40ed15cb5c9eec00784bee67d97` |

```powershell
.\.venv\Scripts\python.exe -B -m pytest
node --test viewer/tests/parser.test.mjs viewer/tests/renderer.test.mjs viewer/tests/stats.test.mjs viewer/tests/wasm.test.mjs viewer/tests/share_gif.test.mjs
node viewer/tests/benchmark.mjs
node viewer/tests/browser.mjs --long
node viewer/tests/browser.mjs --pages
```

## 4. 验收边界

- 每个运行目录由一个 Studio 进程管理。多个浏览器通过该服务共享榜单。旧榜缺少策略版本时标记为 `unknown`，缺少时间时使用首次导入时间。
- 纯回放 JSONL 只保存可视化所需的状态。回流工坊使用试战、分享链、对战包或新 Studio 单局保存的阵营基因。仅存 JSONL 的历史对局可继续观战。
- 2026-12-05，功能提交 `0e622fd` 的 Windows CI 和 Pages 工作流均通过。Pages 构建任务重新校验契约，在独立子路径完成无头浏览器自检后上传产物，部署任务成功。[Windows CI](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47519460992)、[Pages 发布](https://github.com/ci-mi/AIStrategyEvolutionArena/actions/runs/47519460955)
- 已从公网逐项读取根跳转页、静态 Viewer、应用脚本、WASM 和两份精选策略，六项均返回 HTTP 200。WASM 的 MIME 为 `application/wasm`，下载内容的 SHA256 与仓库分发文件一致。两份冠军的规则数组分别与 T13 来源文件的 13 条、10 条规则逐项相同。[在线竞技场](https://ci-mi.github.io/AIStrategyEvolutionArena/viewer/)
