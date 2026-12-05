# AI 策略进化竞技场

策略以 JSON 描述。C++ 引擎按种子模拟对局，Python 演化器用战报筛选和变异策略，浏览器可以播放回放、比较历代策略，也可以通过本地控制台启动新任务。

| 模块 | 入口与产物 |
| --- | --- |
| [contracts/](contracts/) | 策略、对局、回放和演化统计的 JSON Schema 与示例。游戏规则见 [SPEC](docs/SPEC.md)。 |
| [engine/](engine/HANDOFF.md) | C++20 命令行引擎 `arena_sim`，生成 JSONL 回放和 JSON 终局摘要。 |
| [evolver/](evolver/README.md) | Python 批量对局和多代演化，输出策略、战报及 `generation_stats.json`。 |
| [viewer/](viewer/README.md) | 浏览器回放、演化分析、运行控制台与离线策略工坊，使用原生 JavaScript。 |

## 浏览器静态版

在线工坊可直接选择冠军策略、试战并分享对局。[打开策略竞技场](https://ci-mi.github.io/AIStrategyEvolutionArena/viewer/)

策略工坊支持 WASM 试战、四套预设、分享链接与 `.arena.json` 重算。运行 `node viewer/tests/browser.mjs --pages` 可在临时目录独立验收发布包。Pages 使用 GitHub Actions 作为发布来源。[发布工作流](.github/workflows/pages.yml)

## Windows 快速开始

从仓库根目录打开 PowerShell。准备 VS2022 Build Tools 的“使用 C++ 的桌面开发”工作负载（含 x64 MSVC 和适用于 Windows 的 C++ CMake 工具）、Python 3.10+ 和 Node.js 18.20+。前端单测使用 Node 内置测试框架。无头验收另需 Chrome 或 Edge。

**1. 安装 Python 依赖并校验契约**

```powershell
python -m venv .venv
$py = '.\.venv\Scripts\python.exe'
& $py -m pip install -r requirements-dev.txt
& $py tools/validate_contracts.py
```

**2. 一次构建 Release 引擎并运行 CTest**

```powershell
$vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products '*' -version '[17.0,18.0)' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 Microsoft.VisualStudio.Component.VC.CMake.Project -property installationPath
if (!$vs) { throw '请安装 VS2022 的 x64 MSVC 和 CMake 工具' }
$tools = "$vs\Common7\IDE\CommonExtensions\Microsoft\CMake"
cmd.exe /d /c "call `"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul && `"$tools\CMake\bin\cmake.exe`" -S engine -B engine/build -G Ninja -DCMAKE_MAKE_PROGRAM=`"$tools\Ninja\ninja.exe`" -DCMAKE_BUILD_TYPE=Release && `"$tools\CMake\bin\cmake.exe`" --build engine/build && `"$tools\CMake\bin\ctest.exe`" --test-dir engine/build --output-on-failure"
if ($LASTEXITCODE -ne 0) { throw '引擎构建或 CTest 失败' }
```

成功后可运行 `engine/build/arena_sim.exe`。CTest 还会在 `engine/build/reproducibility/` 生成两份可逐字节比对的回放与摘要。

**3. 运行演化或打开控制台**

```powershell
# 离线随机变异，两代，每代两个种子
& $py -m evolver --mutator random --generations 2 --seeds-per-gen 2 --run-id quick_random
```

要体验 LLM 演化，另开一个终端，从仓库根目录启动本地 Mock。

```powershell
.\.venv\Scripts\python.exe -m evolver.mock_server --port 8766
```

回到原终端运行以下 LLM 命令。真实模型的端点、模型名和凭据通过进程环境或本机配置文件设置，详见[演化器说明](evolver/README.md)。结果位于 `evolver/runs/<运行名>/`，再次运行时使用新的运行名。

```powershell
& $py -m evolver --mutator llm --llm-base-url http://127.0.0.1:8766/v1 --llm-model local-mock --generations 2 --seeds-per-gen 2 --run-id quick_llm
& $py -m evolver.studio --port 8765
```

服务启动后进入[本地 Web 控制台](http://127.0.0.1:8765/viewer/?mode=studio)，可启动对局、打开回放和查看演化结果。

**4. 复验 Python、前端与浏览器**

```powershell
.\.venv\Scripts\python.exe -B -m pytest
node --test viewer/tests/parser.test.mjs viewer/tests/renderer.test.mjs viewer/tests/stats.test.mjs viewer/tests/wasm.test.mjs viewer/tests/share_gif.test.mjs
node viewer/tests/benchmark.mjs
node viewer/tests/browser.mjs --long
```

无头验收使用 CTest 生成的回放。浏览器装在其他位置时，设置 `VIEWER_BROWSER` 为可执行文件路径。测试将 Chromium 配置和运行数据放在系统临时目录，全部断言通过后把本次截图复制到 `viewer/build/`。

## 离线策略工坊

从仓库根目录启动静态服务器，打开 [策略工坊](http://127.0.0.1:8765/viewer/?mode=workshop) 即可编辑策略、试战和参加本地定级赛。构建 WASM、分享回放与导出 GIF 的步骤见 [回放器说明](viewer/README.md)。各波次的文件清单、实测条件与逐种子 SHA256 见 [T10–T12 验收记录](docs/T10_12_ACCEPTANCE.md)。
