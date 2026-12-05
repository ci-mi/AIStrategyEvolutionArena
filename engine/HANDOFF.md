# 引擎交接

从仓库根目录的 PowerShell 执行以下命令。配置和编译调用 VS2022 Build Tools 自带的 CMake 与 Ninja。CTest 优先使用仓库的 Python 3.10 虚拟环境，回放 Schema 校验需要其中的 jsonschema。

```powershell
$vs = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools'
$vcvars = "$vs\VC\Auxiliary\Build\vcvars64.bat"
$cmakeDir = "$vs\Common7\IDE\CommonExtensions\Microsoft\CMake"
$cmake = "$cmakeDir\CMake\bin\cmake.exe"
$ninja = "$cmakeDir\Ninja\ninja.exe"
cmd /c "call `"$vcvars`" >nul && `"$cmake`" -S engine -B engine/build -G Ninja -DCMAKE_MAKE_PROGRAM=`"$ninja`" -DCMAKE_BUILD_TYPE=Release && `"$cmake`" --build engine/build"
if ($LASTEXITCODE -ne 0) { throw 'T01 build failed' }
& "$cmakeDir\CMake\bin\ctest.exe" --test-dir engine/build --output-on-failure
if ($LASTEXITCODE -ne 0) { throw 'T01 tests failed' }
.\.venv\Scripts\python.exe -B tools/validate_contracts.py --replay engine/build/reproducibility/replay-1.jsonl
```

## 规则口径与回放

- 寿命按 SPEC 第 6 节累计。初始单位在 Tick 0 死亡时贡献 0，新生单位从出生 Tick 起算。
- `KILL.corpse_drop` 记录资源格实际增加量。`KILL.bounty` 记录所有存活攻击者经能量上限截断后实际收到的赏金总和。同步互杀保留击杀归属，赏金到账为 0。
- 决策能听到 `tick_emitted < t <= expires_at_tick` 的信号。帧反映 Tick 结束后的状态，只保留 `expires_at_tick > t` 的信号。
- 新生单位在出生帧使用 `IDLE` 和 `__newborn__`，从下一 Tick 开始决策、计规则命中和代谢。并列排名使用竞赛排名，例如 1、1、3。
- 不指定回放或摘要路径时，CLI 把终局摘要作为单行 JSON 写到标准输出，便于多 Seed 测试。单局、策略和批处理三个输入 Schema 在配置阶段嵌入程序，运行时策略相对路径以对局配置文件所在目录为准。

## 复核入口

`replay` 测试在 `engine/build/reproducibility/` 留下两轮的回放与摘要。它校验每条记录，并从出生、死亡事件及最后一帧独立重算各流派的寿命、死亡热区和评分。`stress` 通过 100 个独立 CLI 进程执行 Seed 1 到 100，运行期不变量始终开启。CTest 的详细记录位于 `engine/build/Testing/Temporary/LastTest.log`。

在中文 MSVC 19.44 与 CMake 3.31.6 的组合下，CMake 可能将编译器的 UTF-8 包含提示误读为 CP936，导致 Ninja 的对象文件依赖数为零。构建配置只修正已识别的错误前缀。可用 `ninja -C engine/build -t deps` 检查本地头文件和生成的配置 Schema 头文件是否被跟踪。

## SPEC 2.0 与批量执行

- T09 与 Wave 0 的原始快照在本地提交 `8884413`。随后架构师将单个 `condition_groups` 组的上限从 6 修订为 8，使任意合法 1.0 规则都能按 SPEC §4.4 原样迁移。7、8、9 项边界由 CTest 的 `migration` 覆盖。
- 文件读取由原生 CLI 承担。批处理先解析全部输入和输出路径，再并行执行各自的 World，最终按清单顺序写出摘要。每场的默认颜色按席位绑定。单局、批处理和 WASM 共用 `simulate` 及回放序列化器。
- `ctest --test-dir engine/build -V -R 'migration|batch|full_load'` 会列出迁移的 10 组 SHA256、混合批处理的对账值、200 场无回放吞吐与满载 Tick 耗时。满载用例固定 128×128、6 方各 100 个存活单位，移动与代谢费用均为 0，连续 300 Tick 校验独占格和人数。
- 从仓库根目录执行 `powershell -ExecutionPolicy Bypass -File tools/setup_emsdk.ps1 -BuildWasm` 构建离线模块，再执行 `node --test viewer/tests/wasm.test.mjs` 与本机 Release 引擎对账。跨边界种子使用十进制字符串，回放和摘要均以 UTF-8 和 LF 写出。
- Windows SDK 物理路径含 `&` 等 cmd 元字符时，构建脚本将 Emscripten 系统库缓存放在本机用户目录的 `ArenaEmscripten/3.1.74/cache`，并关闭 emcc 的批处理编译。只映射源码盘符仍会让首次构建在系统库编译时使用原物理路径。
- `engine/tests/migration_hashes.json` 固定旧引擎 10 组种子的回放及摘要 SHA256。运行迁移 CTest 即会核对该文件，无需在构建目录保留历史回放。
