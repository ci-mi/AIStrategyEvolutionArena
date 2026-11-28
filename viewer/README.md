# 策略竞技场回放器

从**仓库根目录**启动静态服务，然后打开 [本机回放器](http://127.0.0.1:8765/viewer/)。页面使用原生 ES Modules、Canvas 2D 和本地字体，直接读取同一仓库的回放 Schema。运行时无需 Node、npm 或打包步骤。

```powershell
python -m http.server 8765 --bind 127.0.0.1
```

## 加载与操作

- 首次进入或点击“载入示例”时，页面先加载引擎的 `engine/build/reproducibility/replay-1.jsonl`；文件缺失时会切换到契约示例并在顶部标明来源。
- 可使用“打开回放”、把 JSONL 文件拖入页面，或在查询参数中指定地址。相对地址以回放器页面为基准，跨域地址需要服务端允许 CORS。[指定引擎回放的示例链接](http://127.0.0.1:8765/viewer/?replay=../engine/build/reproducibility/replay-1.jsonl)
- 空格切换播放与暂停；左右方向键单步，Home 和 End 跳至首帧和末帧。按 `[` 或 `]` 跳到当前筛选类别的上一或下一事件帧。拖动时间轴会暂停。Tick 从 0 计数，114 帧的末帧为 Tick 113。1× 为每秒 4 Tick，20× 为每秒 80 Tick。
- 点击地图单位、战报胶囊或事件中的单位编号可以追踪同一 ID。点击棋盘空白格或“取消追踪”可结束追踪。回溯到出生前、推进到死亡后，以及当前规则为新生或回退待机时，检视面板会说明状态。载入损坏文件会提示行号或原因，先前的回放仍可继续操作。

## 阅读战场

回放按流派索引、演化分析按谱系槽位使用同一组颜色与外形，超过六个槽位后循环使用。按槽位 0 至 5 的顺序，依次为天蓝圆形、绯红菱形、青柠圆角方形、紫罗兰六边形、亮橙三角形和薄荷色盾形。中心符号表示动作，底部短条表示能量。能量低于 25% 显示红色，25% 至低于 55% 显示琥珀色，达到 55% 显示绿色。

琥珀色格越亮，矿量占本局单格容量的比例越高。带菱晶角标的格子可以再生。悬停地图格即可从标题栏读取坐标、矿量、再生状态，以及格内单位的编号、流派与能量。选中单位后，实线菱形表示视野，虚线菱形表示听觉范围。

同一 Tick 的事件可从三个位置查看。

1. 棋盘在事件位置绘制效果。格子够大时，还会标出最多三个不同坐标的高优先级事件。
2. 战场顶部最多显示两条焦点播报，优先展示首杀、淘汰等战局变化。悬停播报可定位坐标，点击可追踪有编号的涉事单位。“事件播报”开关控制浮层。
3. 时间轴色标显示各帧的最高优先级事件。事件面板可按击杀、攻击、广播、繁殖或饥饿筛选，“上一事件”和“下一事件”随当前筛选跳转。悬停或用键盘聚焦事件行可在地图定位。

富矿、求助、集结、危险广播分别显示菱晶、加号、旗帜和叹号。友军与敌军都可以听见公开信号。波纹按帧中信号年龄和 TTL 扩散，感知计算使用 SPEC 的完整曼哈顿半径。帧展示当 Tick 结算结束时仍活跃的信号。

实时榜按存活数、总能量、流派索引依次排序。榜首的势能条按各流派当前存活数占比分段。悬停排行可预览该流派在地图上的位置，点击锁定，再次点击可解除。累计数据包含当前 Tick 的事件，回溯时读取对应 Tick 的快照。终局洞察直接读取摘要的排名、得分、总采集量与平均寿命，列出每个流派最多五条高频规则和按行优先排列的 4×4 死亡热区。窗口较小时可滚动查看全部流派。

## 复验

从仓库根目录运行以下命令。单测使用 Node 内置测试框架。浏览器验收会启动临时回环 HTTP 服务和独立的无头 Chromium，会话结束后关闭服务。浏览器脚本依赖 T01 的 Seed 42 基线回放；压测脚本还使用已构建的 `arena_sim`。如浏览器安装在其他位置，可将可执行文件的完整路径赋给环境变量 `VIEWER_BROWSER`。

```powershell
Get-ChildItem viewer/src/*.js,viewer/tests/*.mjs | ForEach-Object {
    node --check $_.FullName
    if ($LASTEXITCODE -ne 0) { throw "语法检查失败 $($_.Name)" }
}
node --test viewer/tests/parser.test.mjs viewer/tests/renderer.test.mjs
.\.venv\Scripts\python.exe -B tools/validate_contracts.py --replay engine/build/reproducibility/replay-1.jsonl
node viewer/tests/benchmark.mjs
node viewer/tests/browser.mjs --long
.\.venv\Scripts\python.exe -B tools/validate_contracts.py --replay viewer/build/benchmark/long-1.jsonl
```

`benchmark.mjs` 重复解析真实基线 100 次，并用六个待机流派、128×16 地图与最大 uint64 种子生成两份 5000 Tick 回放，比较 SHA256 并验证末帧。解析计时含逐行校验、流派累计统计与单位生命周期索引。`browser.mjs --long` 额外验证这份长回放的种子、末帧、六个流派和 96 个热区格。验收截图、隔离浏览器配置及压测产物位于 Git 忽略的 `viewer/build/`。

回放在内存中解析并保留所有帧，以支持即时回溯。5000 Tick 压测每帧含 6 个单位；相同帧数下，密集资源、单位与信号会增加文件大小和内存消耗。

## 演化分析

顶栏进入“演化分析”，打开运行目录的 `generation_stats.json`，或点击“载入示例统计”。从本地拖入单个统计文件即可查看曲线、谱系、变异结果、完整拦截原因和规则变动概要。顶部指标卡列出运行规模、拦截与回退次数、历史最佳及最终冠军。图例可显隐谱系，曲线外形对应谱系槽位。点击节点可选中当代策略，竖虚线标出所选代。也可从代数选择器和排行行切换策略。来源徽章区分初始、精英、LLM、随机变异与回退，血缘区显示父代、理由和规则变化。

要查看逐字段 Diff 与联动播放，请从仓库根目录启动静态服务并保留运行目录结构。例如完成后端 README 的 Mock 演练后，可打开 [Mock 演化分析](http://127.0.0.1:8765/viewer/?stats=../evolver/runs/mock_demo/generation_stats.json)。统计文件和回放查询参数可以同时指定，初始显示统计，顶栏可切回已读入的回放。点击“观看本代回放”按统计文件所在目录解析路径并自动播放。单文件模式会给出应拖入的回放相对路径。契约示例只随附概要差异。

```powershell
node --test viewer/tests/parser.test.mjs viewer/tests/renderer.test.mjs viewer/tests/stats.test.mjs
node viewer/tests/benchmark.mjs
node viewer/tests/browser.mjs --long
```

浏览器验收会在忽略的 `viewer/build/analysis-*` 中，用本地 Mock 和真实引擎生成三代混合运行。它验证实际策略差异、示例及缺失文件降级、损坏拖入后保留状态、代表性回放自动播放，并检查浏览器控制台和未捕获异常。
