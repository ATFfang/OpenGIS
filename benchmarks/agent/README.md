# T1 · Agent 评测与可观测性（benchmarks/agent）

本文是 `docs/pi-runtime-development-plan.md` §4（T1）的交付说明与复现入口。
T1 只新增评测与观测设施，不改变代理执行语义；T2–T8 的实现可以复用这里的
50 个固定用例、协议、计时口径和报告格式。

## 目录

```
benchmarks/agent/
  schema/case.schema.json      # 版本化 case schema（v1，JSON Schema 2020-12）
  schema/report.schema.json    # 报告 schema（opengis.agent-bench.report.v1）
  cases/index.json             # 9 组 / 50 例的稳定索引
  cases/*.json                 # 9 个分组用例文件（固定 ID，勿复用改义）
  cases/build_cases.py         # 用例的可审阅生成源码（改动后重新生成 JSON）
  fixtures/generate.py         # 确定性夹具生成器（seed=42）
  fixtures/catalog.json        # 生成后得到的文件清单 + SHA-256 + dataHash
  runner/cli.py                # npm run bench:agent 的 Python 入口
  runner/compare.py            # npm run bench:compare
  runner/replay.py             # replay 驱动：本地 Provider + 真实 Pi/工具链
  runner/mapHost.ts            # 无头 renderer：真实 mapStore + 真实 map handlers
  runner/provider.py           # 本地 OpenAI-compatible 流式 Provider
  runner/assertions.py         # 声明式断言求值（含 forbid）
  runner/cases.py              # 用例加载、结构校验、按 ID/suite 寻址
  runner/procmon.py            # 子进程 spawn 计时 + RSS 观测
  runner/sanitize.py           # 脱敏/截断
  report/baseline.json         # 全量 baseline 报告（脱敏）
  report/candidate.json        # 全量 candidate 报告（脱敏）
  report/diff.md               # bench:compare 输出
  report/key-repeat.json       # 关键路径 ×20 的样本与 p50/p95
  report/traces/               # 每例断言用到的 trace（脱敏、有界）
  report/baseline-snapshot.json# 交接基线文件清单 + SHA-256
  report/README.md             # 证据索引与复现说明
```

`npm run bench:agent` 与 `npm run bench:compare` 通过 `benchmarks/agent/run.mjs`
解析 Python 解释器（不把本机路径写进项目）：`OPENGIS_PYTHON` →
`python-backend/.venv` → 平台约定的 OpenGIS venv → `python3` → `python`，并要求
该解释器能 import `geopandas, rasterio, fiona, shapely, pyproj, opengis_backend`。
需要 pytest 时另备（本机用工作区下的临时 `--target` 安装，未改项目依赖锁文件）。

## 命令契约

```sh
# 全量 replay（确定性）
npm run bench:agent -- --mode replay --suite all --seed 42 --out ./bench-results/candidate

# 关键路径重复 20 次（p50/p95/样本量/失败数）
npm run bench:agent -- --mode replay --suite key --seed 42 --repeat 20 --out ./bench-results/key

# 基线 vs 候选；写出 candidate/diff.md
npm run bench:compare -- --base ./bench-results/baseline --candidate ./bench-results/candidate

# 明确不可验证的模式（写报告并返回 3；见下文“模式”）
npm run bench:agent -- --mode desktop --suite map --out ./bench-results/desktop
npm run bench:agent -- --mode live --suite all --out ./bench-results/live
```

命令退出码：`0` 全部已执行用例通过；`1` 有用例失败/断言失败（报告仍然写出）；
`2` 用法/环境错误；`3` 请求的模式在当前离线环境未验证（报告里逐例 `unverified`）。
`bench:compare`：`0` 可比且无回归；`1` 有回归或环境/用例集不可比；`2` 找不到报告。

`--suite` 支持 `all`、`key`、组名（`map,thematic,...`）；`--case map-01` 可单例寻址；
`--repeat N` 重复每个选中用例 N 次并记录冷暖（`cold` = 该用例本次调用的第 1 次）。
`--keep-work` 保留临时工作区（调试用）。

**运行模式提示**：T1 落地时 T2 的常驻 Runtime 正在并行改造同一工作区，所以
`replay.py` 默认 `OPENGIS_PI_RUNTIME_MODE=oneshot`（方案 §2.1 明确保留的单次 Pi
迁移回退 / 无 Electron 测试入口），保证 replay 的确定性不受进行中的 T2 影响。
显式设置环境变量即可改用其它模式（T2 落地后可用 persistent 重测）。

## 三种模式

| 模式 | 状态 | 说明 |
|---|---|---|
| `replay` | 已实现、已实测 | 本地流式 Provider 复放脚本；隔离临时工作区；真实 Pi SDK、`ToolRuntime`、权限、`RunArchive`、Python 子进程与真实 mapStore/map handlers（无 MapLibre 画布） |
| `desktop` | 未验证（exit 3） | 需要 Electron dev-mode + CDP 驱动；本次没有可用驱动，报告逐例 `unverified`，绝不把 replay 当 desktop 证据 |
| `live` | 未验证（exit 3） | 需要 `--allow-live --model ... --base-url ...` 与 `OPENGIS_BENCH_API_KEY`；缺任一项就逐例 `unverified` 且绝不外发请求。当前交付未实现授权模型驱动 |

三种模式分别计分：replay 的通过率**不算**模型选工具成功率；报告有独立 `mode` 字段，
`live.executed=false` / `unverified` 明示。

## 用例 schema（v1）

`cases/index.json` 固定 9 组 50 例，验收矩阵要求的数量写死在
`runner/cases.py::GROUP_COUNTS`，加载时校验：

| group | 数量 | 覆盖 |
|---|---:|---|
| map | 7 | 加载、查询、缩放、显隐、顺序、删除、重复加载 |
| thematic | 6 | 分类、分级、透明度 0、标签、过滤、高亮 |
| spatial | 6 | 缓冲、裁剪、相交、空间连接、面积、长度（已知平面几何数值） |
| conversion | 5 | SHP、GeoJSON、CSV、GBK、GPKG、重投影 |
| raster | 5 | DEM、NoData、分辨率、统计、色带 |
| multistep | 5 | 录制 OSM、Operation、脚本重跑、导出、结果再加载 |
| recovery | 6 | 路径缺失、依赖缺失、审批拒绝、超时、崩溃、回执丢失 |
| multi-turn | 5 | 指代、确认、纠正、追加、取消 |
| long-context | 5 | ≥20 轮、工具突发、二次摘要、关闭压缩、磁盘恢复 |

每个 case 的字段（完整约束见 `schema/case.schema.json`）：

- `id`（稳定，勿复用改义）、`group`、`title`、`tags`、`keyPath`
- `fixture`：夹具名（说明用）；`initial`：初始地图状态。`layers[]` 由 runner 展开为真实
  `rpc.ui.map.add_layer(_from_geojson)` 调用；`mapCalls[]` 可给任意初始 `rpc.ui.map.*`；
  也可用 `bench.seedRawLayer` 预置一个不由 handler 生成的状态（如已有栅格）。
- `turns[]`：用户消息（固定顺序）；支持 `{{repeat:N:seed}}` 确定性填充占位符。
- `script[]`：脚本化 Provider 动作，按序消费；`kind: business | summary`；
  `text`、`toolCalls[{id,name,arguments}]`、`usage`、`hold`、`delayMs`、`httpError`。
  `summary` 动作只允许用于 tools-less 的压缩请求（runner 会按请求体校验）。
- `checkpoints`：`profile`、`permissionToolOverrides`、`approval`、`cancelAfterMs/cancelTurn`、
  `releaseAfterMs`。
- `initialContext`：预置 ≥N 轮（及可选 summary）用于长上下文；`restartAfterTurn`：第 N 轮后
  新建 `OpenGISAgent` 以从磁盘恢复上下文；`faults.dropReceiptFor`：写已应用但回执丢失；
  `agentOptions`；`stubs.rasterStyle`；`aux.overpassRecorded`（本地录制 Overpass 响应）。
- `expect[]`：断言（见下）；`forbid[]`：禁止做的事（普通名 = 不得调用的工具；
  `map:<suffix>` = 不得发生的 map RPC）；`timeoutMs`；`cleanup[]`。

断言类型（`assertions.py`）：`store`（`layer:<id>.path` 解析）、`toolCalled`、
`toolNotCalled`、`toolSequence`、`toolResult`（contains / containsAll / isError / which）、
`finalAnswer`、`runStatus`、`noToolErrors`、`requestCount`、`requestKindCount`、
`requestTools`、`requestMessage`、`fileExists`、`fileMissing`、`fileContains`、`fileJson`、
`mapWrites`、`mapCallCount`、`mapErrorCount`、`engineCalled`、`usageTokens`、
`artifactCount`、`contextValue`。另有 3 条 harness 自检断言（脚本耗尽、
provider 无意外请求、确实收到了模型请求）。

每个 case 还强制声明 `cleanup`（隔离工作区被删除、本地 provider/map host 停止、
确认无残留子进程），runner 在 finally 中执行。

## 确定性夹具（`fixtures/generate.py`）

`seed=42` 下纯合成数据，无网络、无用户数据：

- GeoJSON：`points-3/6`、`polygons-2`、`lines-3`、`mixed`、`invalid`、`empty`、
  `analysis`（EPSG:3857 风格的米制平面几何：square=1000×1000、inner=600×600、line 三段）
- CSV：`points.csv`（UTF-8 中文）、`points-gbk.csv`（GB18030）
- `points-shp/points.{shp,shx,dbf,prj,cpg}`（DBF 日期固定，字节可复现）
- `places.gpkg`（cities / rivers 两层，`gpkg_contents.last_change` 固定）
- `dem.tif`（5×4 float32，分辨率 0.01°，nodata=-9999，一个 nodata 像元）、
  `dem-all-nodata.tif`
- `osm-recorded.json`（本地录制的 Overpass JSON，3 个 node）
- `script/rerun_demo.py`

`dataHash` = 文件路径+SHA-256 清单的 SHA-256，写入报告与 `fixtures/catalog.json`。
两次生成字节级一致（测试覆盖）。

## replay 的真实链路

```
case script ─▶ local HTTP SSE Provider (127.0.0.1, loopback)
                   ▲
OpenGISAgent ─▶ PiBridge(oneshot) ─▶ node electron/agent/pi.ts (Pi SDK)
                   │                      │
                   │                      ├─ ToolRuntime：schema/参数校验、权限、执行、归档
                   │                      ├─ execute_code → Python 子进程（app venv）
                   │                      └─ map 通道（一次 run 一次握手）
                   ▼
             RunArchive：events / tool_calls / llm_usage / artifacts
mapHost.ts（vite-node：真实 Zustand mapStore + 真实 src/services/rpc/handlers/map/*）
```

- 地图写入全部走真实 handler（`add_layer` → `rpc.ui.map.add_layer` 等）；
  `mapHost.ts` 不维护第二份图层状态。没有 MapLibre 画布，因此 `firstFrameMs=null`
  且 `MapEngine` 调用被记录（`engine.calls`）用于断言（`fitBounds` 等）。
- Python 子进程用途由真实 `execute_code`/`run_script_file` 驱动。
  replay 期间禁用 `auto_install`，保证不会触网；缺依赖用例断言真实的
  `ModuleNotFoundError`。
- OSM 录制用例把 `OVERPASS_URL` 指向本地 127.0.0.1 的录制服务器（只此一例）。
- 栅格色带用例用一个本地 fetch stub 回应 `/api/rasters/<id>/style`（真实 handler
  仍校验、更新 store）；其余栅格用真实 rasterio `get_raster_info(path=...)`。

## 计时口径（毫秒，`timingsMs`）

以 `agent.run(turn)` 提交为 0 点，使用单调时钟；多轮取首次出现，`terminalMs` 为各轮之和。
跨进程时刻（map 提交）用同一观察端的 epoch 时间换算。缺失/不适用一律 `null`：

- `submitMs` = 0；`queueWaitMs` = null（replay 绕过桌面队列，记 N/A）
- `processReadyMs` = 提交 → Pi 子进程 spawn
- `firstTextMs` = 首个非空 `stream_delta`
- `firstToolMs` = 首个 `tool_start`
- `firstMapCommitMs` = 首个成功的 map dispatch 结束（renderer 观察）
- `firstFrameMs` = null（replay 无 MapLibre 帧；desktop 模式才填）
- `terminalMs` = 提交 → `stream_end`（或错误终止）

`tokens.byKind.{business,summary}`：`requests`、`input`（非缓存输入 = prompt_tokens −
cacheRead − cacheWrite）、`output`、`cacheRead`、`cacheWrite`。cacheRead/cacheWrite
不重复计入 input。`cost=null` + `costNote`（合成 Provider 无报价；null 表示未知，**不是免费**）。
`process`：`piSpawns`、`pythonChildSpawns`、`firstPiSpawnMs`、`firstPythonSpawnMs`、
`peakRssMb`（macOS 用 `getrusage(RUSAGE_CHILDREN).ru_maxrss`；ps 被沙箱禁止时用该
回退，来源写入 `peakRssSource`）、spawn 分类计数。`tokens` 另记
`archivePromptTokens`，可与归档核对（replay 默认一致）。

`summary.latency.metrics.<metric>` = `{n, p50, p95}`（线性插值分位），并给出
`samples`、`failures`；重复 20 次的报告可逐用例看 `latency`。

## 报告与脱敏

`report.json` 符合 `schema/report.schema.json`：`environment`（os/machine/python/node/
electron/version/gitHead/sourceFingerprint/dataHash/caseSetHash/model/temperature/
coldWarm）、`cases[]`（`status`、`assertions[]`、`failure`、`timingsMs`、`tokens`、
`process`、`trace{file,sha256,...}`、`samples[]`、`latency`）、`summary`（planned/
executed/passed/failed/unexecuted/passRateAllPlanned/passRateExecuted/byGroup/latency/
unexecutedCases）。

- 成功率按**全部预定用例**计（`passRateAllPlanned`），未执行单列；另有 executed 通过率。
- `trace` 文件在 `--out/traces/<case>[.rN].json`，含事件（脱敏摘要）、工具结果预览、
  map dispatch、每个 provider 请求（kind/tools/messageCount/bodySha256/usage）、
  归档计数、上下文摘要。完整原始输出/大文本不写入 trace。
- `sanitize.py`：临时工作区路径 → `<workspace>`；用户主目录 → `~`；`sk-*`/Bearer/
  `api_key` 等脱敏；>4000 字符截断并附 sha256。不提交密钥或大数据集。
- 环境信息含本机平台字段但无主机名/用户名。

## 证据与复现

见 [report/README.md](./report/README.md)。要点：`report/baseline.json`、
`report/candidate.json`、`report/diff.md`、`report/key-repeat.json`、
`report/traces/`、`report/baseline-snapshot.json`（交接基线 383 个文件的 SHA-256 清单）。

## 已知边界 / 待办（如实记录）

1. **desktop / live 未实测**：仅提供模式门禁与 `unverified` 报告，不冒充证据。
2. **replay 不是模型成功率**：脚本化 Provider 只验证确定性执行链/断言/工具语义。
3. **无 MapLibre 帧**：`firstFrameMs` 为 null；desktop 模式需另接 CDP 驱动。
4. `firstMapCommitMs` 的跨进程对齐用 epoch 毫秒（同机单调性足够，但不是跨进程
   单调时钟）。`peakRssMb` 是子进程最大 RSS（RUSAGE_CHILDREN 到目前为止的最大值），
   不是每个 case 独立隔离的采样。
5. T1 落地期间同一工作区有 T2/T4 并行修改（`pi_bridge.py`、`executor` 等）。
   baseline/candidate 报告的 `environment.sourceFingerprint` 记录了实际被测代码；
   两份报告若 fingerprint 不同，`bench:compare` 会标记“不可比”。
6. `runtime.mode` 默认按 T2 的 `OPENGIS_PI_RUNTIME_MODE` 环境变量；T2 落地前
   replay 固定为 `oneshot`。
