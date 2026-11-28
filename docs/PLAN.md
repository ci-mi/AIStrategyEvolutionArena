# 项目阶段计划与进度追踪（PLAN.md）

## 1. 架构总览

三层通过 `contracts/` 下的 JSON Schema 与文件契约完全解耦：

- `contracts/`：策略基因、对局配置、回放流三份 JSON Schema（Draft 2020-12）与基准样例。
- `engine/`：**C++20** 确定性无界面仿真内核（`arena_sim` CLI），单局毫秒级完成，字节级复现。
- `viewer/`：轻量 **HTML5 Canvas** 观战回放器与代际分析面板（消费 `replay.jsonl` 与 `generation_stats.json`）。
- `evolver/`：**Python 3.10+** 多 Seed 锦标赛调度器、行为指标统计器、Schema 守门器与 **OpenAI 兼容 LLM 策略师**。

---

## 2. 阶段里程碑与验收门禁

| 阶段 | 核心目标 | 分工 | 独立验收门禁 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| **阶段 0：契约立项** | 锁定物理/能量/冲突仲裁语义、PRNG 约定、`AGENTS.md`、三份 JSON Schema、基准策略样例与 `T01` | 架构师 | 规则无二义性；全部样例通过 Draft 2020-12 Schema 严格校验 | 已完成 |
| **阶段 1：确定性内核 (`T01`)** | 实现 C++20 `arena_sim` CLI、核心规则、3 个手写基线流派（协作采集/激进掠夺/游走诱饵）及单元测试 | Codex 编码 + 架构师复核压测 | 同配置同 Seed 跑两次 `replay.jsonl` 的 SHA256 完全一致；100 局压测零崩溃且不变量全成立 | 已验收通过 |
| **阶段 2：观战回放器 (`T02`)** | 实现 Web Canvas 回放器：1x～20x 倍速、单步回溯、信号波纹、点击单位查看命中的策略规则与实时排名 | Codex 编码 + 架构师浏览器实测 | 加载真实回放零控制台报错；倍速/暂停/单步正常；肉眼可辨认流派战术差异 | 已验收通过 |
| **阶段 3：离线演化闭环 (`T03`)** | 实现多 Seed 循环赛调度、战报统计器与**无 LLM 随机变异器**，验证演化管线与异常兜底 | Codex 编码 + 架构师异常注入验收 | 离线连跑 20 代零中断；注入非法策略 JSON 被 Schema 精准拦截并安全回退 | 已验收通过 |
| **阶段 4：接入 LLM 策略师 (`T04`)** | 接入 OpenAI 兼容接口读取战报产出下一代策略与演化理由；前端新增代际胜率曲线与策略规则 Diff 面板 | Codex 编码 + 架构师端到端验收 | 跑通 5～10 代真实演化；具备 Token 上限、超时重试与非法输出回退；前端清晰展示迭代与 Diff | 已验收通过 |

---

## 3. 演化阶段 LLM 接入约定（阶段 4）

为避免绑定单一厂商，`evolver/` 统一采用 **OpenAI 兼容 Chat Completions 协议**（配置项：`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`LLM_TIMEOUT_SEC`、`LLM_MAX_TOKENS`，由本地 `.env` 注入）：

- **主力推荐（云端高性价比、国内直连）**：DeepSeek API（如 `deepseek-chat` / V4 系列），单轮 10 代演化成本极低且战术归因质量高。
- **零成本云端备选（需稳定访问 Google API）**：Google AI Studio Gemini API 免费层（Flash 系列，OpenAI 兼容端点）。
- **完全离线备选（本机 RTX 4060 8GB）**：安装 Ollama 后拉取 `qwen3:8b` / `qwen3.5:4b` 或 `deepseek-r1:8b`（`http://127.0.0.1:11434/v1`，需控制上下文在 4k～8k 并释放显存）。
- **阶段 0～3 全程 0 LLM、0 Token 消耗**；阶段 4 正式接入前可随时通过修改 `.env` 切换上述任意模型，无需改业务代码。
