# AGENTS.md — AI 策略进化竞技场开发铁律

本仓库采用**「架构师规划与独立验收 + Codex 单点任务编码执行」**协作模式。任何参与编码的代理（含 Codex）必须严格遵守以下规则。

---

## 1. 仓库边界与不可越界条款

1. **契约优先，禁止擅自改契约**：
   - `contracts/*.schema.json` 与 `docs/SPEC.md` 是跨模块（`engine/`、`evolver/`、`viewer/`）的唯一真相源（Single Source of Truth）。
   - 执行任务单（`docs/tasks/T*.md`）时，**严禁静默修改** `contracts/` 下的 Schema 或 `docs/SPEC.md` 中的游戏语义、数值公式与冲突仲裁顺序。如发现规范缺漏或冲突，应停止猜改并在汇报中明确指出。
2. **单点任务范围控制**：
   - 每次只完成当前派发任务单明确划定的目录与目标，禁止跨阶段提前编写后续阶段模块（例如在 `T01` 阶段不要写 `viewer/` 或 `evolver/`）。
   - 禁止无关重构与引入非必要重型依赖。
3. **机密与安全**：
   - 严禁将任何 API Key、Token 或密码提交到仓库或写入文档；统一通过被 `.gitignore` 忽略的 `.env` 或系统环境变量注入。

---

## 2. 本机已验证的构建与运行环境（Windows）

> **重要环境避坑说明（已实测）**：
> - 系统 `PATH` 中的 `H:\py\Scripts\cmake.exe` 与 `py -3.13` 指向已删除的解释器，**不可直接使用**。
> - C++20 必须使用 **Visual Studio 2022 Build Tools** 内置的 MSVC 14.44 + CMake 3.31 + Ninja 1.12。
> - Python 必须使用 `python`（实测为 `H:\py\3.10\python.exe`，Python 3.10.11）及项目内 `.venv`。

### 2.1 C++20 引擎构建与测试命令（`engine/`）

在 `cmd.exe` 或 PowerShell 中先加载 `vcvars64.bat`，再显式调用 VS2022 内置的 `cmake` 与 `ninja`（避免命中损坏的 `H:\py\Scripts\cmake.exe`）：

```powershell
# PowerShell 推荐一行构建与测试命令（自动隔离 PATH 优先级）
cmd /c 'call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul && set "VS_CMAKE=C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe" && set "VS_NINJA=C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe" && "%VS_CMAKE%" -S engine -B engine/build -G Ninja -DCMAKE_MAKE_PROGRAM="%VS_NINJA%" -DCMAKE_BUILD_TYPE=Release && "%VS_CMAKE%" --build engine/build && "%VS_CMAKE%" --build engine/build --target test'
```

> 若使用 CTest，亦可直接运行：
> `"C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\ctest.exe" --test-dir engine/build --output-on-failure`

### 2.2 Python 校验与测试命令（`tools/`、`evolver/`）

```powershell
# 创建/使用本地虚拟环境（首次）
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt

# 契约 Schema 校验
.\.venv\Scripts\python.exe tools/validate_contracts.py
```

---

## 3. 确定性仿真铁律（`engine/` 强制约束）

1. **Tick 演进零浮点**：仿真主循环内所有坐标、能量、资源、权重、分数、距离与 PRNG 运算必须使用定宽整数（`int32_t` / `int64_t` / `uint64_t`），严禁依赖 `float` / `double` 进行分支决策或状态累加。
2. **禁止使用非确定性容器遍历**：仿真逻辑严禁遍历 `std::unordered_map` / `std::unordered_set` 或按指针地址排序；实体遍历必须严格按 `unit_id` 升序，网格遍历严格按行优先 `(y, x)` 升序。
3. **固定 PRNG 算法**：严禁在仿真核心中使用 `std::mt19937` + `std::uniform_int_distribution`（跨标准库实现不一致）；必须使用 `docs/SPEC.md` 规定的 `SplitMix64` 及无偏取模/哈希辅助函数。
4. **字节级复现验收**：相同 `match_config.json` 与 `seed` 连续运行两次 `arena_sim`，输出的 `replay.jsonl`（及 `summary.json`）必须 **SHA256 完全一致**，且所有能量、坐标、独占格不变量在每个 Tick 均成立。

---

## 4. 任务交付与汇报标准

完成单点任务单后，必须在最终汇报中按以下四项分开列明实测结果（禁止跳过实测直接宣称通过）：
1. **代码与契约检查**：变更文件列表、契约校验命令与结果；
2. **编译结果**：完整构建命令、编译器版本与退出码（零警告优先）；
3. **运行时与单元测试**：单测通过数、边界测试、确定性 SHA256 比对值、压测耗时与结果；
4. **未决风险或偏差**：若有任何未覆盖项或实现假设，必须显式说明。
