# OpenGIS · Pi 内核与 GIS 工具开发及验收方案

版本 1.0 · 2026-12-18 · 任务 T1–T8 · 状态为待开发、待独立验收

本文可独立交给开发 Agent。开发者提交可复现证据，原对话中的 Codex 负责复核。文中新增路径、接口、配置、阈值均为设计目标，现状见第 1 节。阈值是本方案建议的首轮工程目标，未实测的指标不得写成已达成。

## 0. 给开发 Agent 的任务书

> 阅读本文件，以交接工作区为基线。先完成基线复现和接口设计，再按依赖实施分配到的任务。每项交付包含源码、测试、可复现命令、前后数据、风险和回退方法。跨模块变更先更新共享契约和契约测试。不得以放宽权限、删测试、跳过失败用例、用模拟成功代替真实结果来达标。不要打包，不要覆盖用户改动，不要自行提交、推送、发布。完成后按第 12 节回报，保留现场供独立验收。

**范围**涵盖评测、Pi 生命周期、原生地图工具、Python 执行、工具裁剪、上下文与缓存、数据检查、执行中交互。保留现有 Electron、React、MapLibre、Zustand、Pi 和 Python GIS 栈。不恢复 QGIS MCP、Workflow、常驻实时渲染 Worker、端侧模型模式，不新增多 Agent 编排或多模态制图。保留现有 3D 功能开关、手动底图选择边界以及已有会话、脚本、Operation 和项目记忆的可读性。

### 基线交接是第一道门

方案编写时分支为 `dev`，HEAD 为 `e08906feb73d479f91a1849edc4a3f990a78c5a0`。**当前 Pi 迁移包含大量未提交修改，单独 checkout 此 SHA 或远程 dev 会缺少迁移成果**。优先让开发 Agent 在当前工作区继续。跨机器交接时用含工作区修改和必要未跟踪文件的源码快照，或使用经用户授权创建的基线提交。单独的 `git diff` 不包含未跟踪文件。不要带入 `tmp_gif/`、密钥、用户工程、虚拟环境和真实运行历史。

在仓库根目录执行并记录输出，所有命令均以根目录为起点。

```sh
git status --short --branch
git rev-parse HEAD
git diff --stat HEAD
git ls-files --others --exclude-standard
node --version
npm ls @earendil-works/pi-agent-core @earendil-works/pi-ai @earendil-works/pi-coding-agent electron --depth=0
python -V
```

检查 [Pi 入口](../electron/agent/pi.ts)、[压缩](../electron/agent/compaction.ts)、[地图通道](../electron/agent/mapChannel.ts)、`electron/agent/package.json`、`.nvmrc`、[Python 桥](../python-backend/opengis_backend/agent/pi_bridge.py)、[集成测试](../python-backend/tests/test_pi.py) 都存在，并检查已删除的旧实现没有被快照恢复。缺项时先核对交接源。为本次交接记录基线文件清单和 SHA-256，验收对比这个快照，避免把上轮迁移计入新成果。各 Agent 不得并行修改同一工作区的共享文件。

## 1. 现场事实与问题定位

本节及下文用 `PY/` 指代 `python-backend/opengis_backend/`。建议 Node 24，项目最低版本 22.19.0，Electron 45.8.1，Pi 三个包均为 1.10.0，Python ≥3.11。沿用锁文件和现有环境，本轮不以升级依赖解决架构问题。

| 当前入口 | 实际行为及需要解决的问题 |
|---|---|
| `src/stores/chatStore.ts`、`PY/rpc/handler.py` | 配置后发出 `chat.user_message`。忙碌时 UI 会拒绝新消息。后端持有工作区锁、队列、配置和取消入口 |
| `PY/agent/open_gis_agent.py`、`agent_factory.py`、`factory_common.py` | 创建单次工具宿主、上下文、回调与执行器。结束时归档和清理。当前执行器与当前循环引用需要按 run 隔离 |
| `PY/agent/pi_bridge.py` | 每次 run 都 Popen，JSON Lines 携带历史和 schema，结束 kill。工具处理中还会嵌套读取 stdout。单路同步读取妨碍并发控制和取消 |
| `electron/agent/pi.ts` | Pi 管理模型、流、顺序工具执行和预算。历史放 initialState，只 prompt 最新消息。load_tools 下一步生效。当前入口有进程级输入和地图客户端 |
| `electron/agent/mapChannel.ts`、`electron/preload.ts`、`src/services/rpc/handlers/agent.ts` | 桌面已存在一次认证的任务级管道。每个地图工具仍先交给 Python，再折回 Pi 调地图，再经 Python 裁剪，最后回 Pi |
| `PY/agent/execution/executor.py` | 首次使用才启动进程。_recv 超时调用 interrupt，永久置位 _cancelled，使同任务后续 Python 无法恢复 |
| `electron/agent/compaction.ts`、`PY/agent/context/context_manager.py` | 已经复用 Pi 的估算、切分和增量摘要。保留原始记录及偏移。自定义模型未知窗口回退到 128000，需处理过大单条输入和摘要失败 |
| `PY/runs/archive.py`、`PY/agent/telemetry/run_callbacks.py` | 已有工具用时、事件、用量、制品记录。缺统一端到端链路及可比较的 GIS 成功率 |

上一轮记录为 TS 类型检查通过、156 个前端测试、113 个 Python 测试。普通地图样例首轮 15 个工具，激活栅格后 18 个，默认角色全部展开 52 个。52 个的分发验证使用替身，不能证明 52 个真实操作全部成功。先复跑并保存实测基线。

## 2. 目标架构和唯一职责

```mermaid
flowchart LR
  UI[React 对话与地图] <-->|事件与交互| Main[Electron Main]
  Main <-->|进程监管和控制消息| Pi[常驻 Pi Runtime]
  Pi <-->|模型与增量摘要| LLM[模型服务]
  Pi <-->|授权后的原生地图调用| Pre[Preload]
  Pre --> Map[现有 mapHandlers 与 Zustand]
  Map --> Engine[MapLibre]
  Pi <-->|会话存取、策略和业务工具| Host[Python Host]
  Host --> Store[队列、项目记忆、运行归档]
  Host --> GIS[GIS 工具和 Operations]
  Host --> Sandbox[按需 Python 执行进程]
```

- **Pi Runtime** 独占模型循环、活跃会话上下文、推理预算、工具调度、压缩决策和用户插入消息的消费顺序。使用已安装 SDK，禁止再写一套 Python 推理循环。
- **Electron Main** 管理进程、窗口身份、连接和退出。模型推理、数据扫描、阻塞文件读取不得占用 Main 或 Renderer 主线程。
- **Python Host** 持有持久化会话、队列租约、权限策略、审批、GIS 计算、脚本、归档及制品。保留 ToolRuntime 对 Python 工具的治理。原生地图只向策略接口请求必要授权，地图业务请求和数据不再经 Python 转发。
- **Renderer** 独占地图真实状态，复用 `src/services/rpc/handlers/map/{layers,style,view,raster,export}.ts` 与 `schemas.ts`。所有地图状态变更走已有 handler 和 store，禁止维护第二份可写图层状态。
- **Python 执行进程** 只持有当前隔离域的变量和计算环境。进程隔离和工具权限检查不等同于 OS 级沙箱，不能承诺任意代码都安全。

### 2.1 兼容迁移路径

1. 先把 `pi.ts` 拆成可导入的 Runtime、会话对象和薄入口，在既有进程模型下跑通契约测试。禁止导入模块即开始读 stdin。
2. Electron Main 使用 `child_process.spawn(process.execPath, ...)` 和现有 `ELECTRON_RUN_AS_NODE=1` 启动单个 Runtime 子进程。开发入口直接使用 TS 源码。Main 与 Runtime 走专用 stdio，stdout 只写协议，stderr 脱敏。用现有 PythonManager 管理 Python 生命周期。
3. 复用桌面当前已认证的 Python WebSocket 处理 `chat.user_message` 和队列。Python 取得租约后发起新增反向 RPC `rpc.agent.runtime_start`，携带 run 描述和一次性授权引用。Renderer 经窄化的 preload 接口交给 Main，Main 将 run 交给 Pi。反向 RPC 只返回接收确认，禁止阻塞等整轮结束。
4. Pi 与 Python 的服务 RPC 用启动期一次性配对的本机私有管道。可复用 mapChannel 的本地连接方式，使用独立名称、凭据、允许方法和连接对象。明确 Python 端 Windows 命名管道和 Unix 域套接字的适配。若首期用已有 WebSocket，由 Main 经受限适配器复用同一连接所有者，必须记录额外往返和授权边界。禁止将任意 RPC 调用器暴露给网页，禁止在控制消息中透传 API key。
5. Python 仅执行已持租约的 `run.open/tool.execute/policy.authorize/context.commit/run.close` 等受限请求，事件与归档继续复用现有 MessagePart、chat 和 RunArchive。令牌绑定应用实例、窗口、工作区、会话、run 和期限。模型凭据由受信的配置源单独注入 Pi，按请求选择，不能落队列、命令行、日志或执行子进程环境。
6. 保留单次 Pi 启动作为迁移期回退及无 Electron 测试入口。每个 run 只选一种路径。完成桌面验证后再决定旧适配器的删除窗口。禁止恢复更早的自研内核。

## 3. 共享契约与集成顺序

建议新增 `electron/agent/protocol.ts`、`PY/agent/runtime_protocol.py` 和 `tests/contracts/pi-v1/*.json`。TS 与 Python 各自校验相同样例。现有外部 RPC 使用 snake_case，内部选择下列字段名，在边界统一转换一次。

```ts
type Scope = {
  workspaceId: string
  conversationId: string
  runId: string
  generation: number
}
type Frame<T> = Scope & {
  v: 1
  kind: 'request' | 'response' | 'event'
  method: string
  requestId: string
  seq: number
  callId?: string
  payload: T
}
type Failure = {
  code: string
  message: string
  retryable: boolean
  effect: 'none' | 'applied' | 'unknown'
  stateLost?: boolean
}
type Reply<T> = { ok: true, value: T } | { ok: false, error: Failure }
```

- workspaceId 由宿主基于规范化工作区生成，无工作区使用窗口级临时标识。sessionKey 使用 workspaceId 与 conversationId 的结构化组合。切换模型、角色或安全域时重建相应运行上下文并使旧授权失效。
- 每条连接只有一个读取循环。响应按 requestId 唤醒 pending promise；工具按 runId、callId 关联。seq 按 run、发送方递增，终态后丢弃迟到事件。generation 在进程重启或会话重建时递增。未知版本、过期响应和越权 scope 均拒绝。
- `run.start` 幂等，`run.cancel` 可重复执行。每个 run 只能产生一次终态。每次工具调用有开始与结束或明确中断记录。只持久化完整的 assistant tool_calls 与对应结果。可见的中断记录单独写审计。
- 建议事件为 `runtime.ready`、`run.accepted`、`model.start`、`model.delta`、`tool.start`、`tool.end`、`map.applied`、`context.compacted`、`input.consumed`、`run.finished`。统一映射到现有前端事件，避免同一文本显示两遍。
- 队列和管道设上限。初始建议控制帧 1 MiB，超过时用有权限的制品引用，文本流分块发送。等待响应须有超时和取消清理。写操作响应丢失标记 effect=unknown，查询实际状态后再决定，禁止自动重放。
- 权限沿用 ALLOW、ASK、DENY。所有路径含 Python 注册函数、合并工具、原生地图和内部重试执行同一策略。关闭确认仍阻止需要审批的操作。任何来自模型的参数均不能指定任意 RPC 名、拼接宿主命令或自行选择身份。

| 批次 | 工作 | 合并条件 |
|---|---|---|
| A | T1 基线与共享契约，T4 超时修复 | 基线数据可重跑，取消与超时语义分开 |
| B | T2 常驻化，T7 数据检查，T6 压缩边界单测 | 新旧路径契约一致，故障可回退 |
| C | T3 原生地图，T4 会话池，T6 会话接入，T8 交互 | 依赖 T2 的 run 路由和独立取消 |
| D | T5 基于实测合并工具，接入 T7，再跑 T1 | 完整能力映射、权限差异和性能对比已交付 |

由一个集成负责人维护协议、`pi.ts`、`pi_bridge.py`、`rpc/handler.py` 和 chatStore 对接。各任务负责人优先新增独立模块和测试。先合契约，再合实现。不同 Agent 不要同时重写相同入口。

## 4. T1 · 评测与可观测性

**交付**建议新增 `benchmarks/agent/{cases,fixtures,runner,report}`、命令 `npm run bench:agent`、版本化 case schema、确定性夹具生成器和脱敏报告。依托 `PY/runs/archive.py` 的 record_event、record_tool_call、record_llm_usage 和现有 telemetry。保留原始用量，摘要请求、标题生成和业务请求分列。

| 用例组 | 数量 | 必测内容与机器判定 |
|---|---:|---|
| 地图基础 | 7 | 加载、查询、缩放、显隐、顺序、删除、重复加载。检查 store、图层 ID、范围和次数 |
| 专题制图 | 6 | 分类、分级、透明度 0、标签、过滤、高亮。断言 renderer 配置和样式 |
| 空间分析 | 6 | 缓冲、裁剪、相交、空间连接、面积、长度。基于已知几何计算期望值 |
| 转换与 CRS | 5 | SHP、GeoJSON、CSV、GPKG、重投影。检查编码、字段、CRS、坐标误差 |
| 栅格 | 5 | DEM、NoData、分辨率、统计、色带。核对像元及波段 |
| 多步骤 | 5 | OSM 录制响应、Operation、脚本重跑、导出、结果再加载。核对制品链 |
| 异常恢复 | 6 | 路径缺失、依赖缺失、审批拒绝、超时、崩溃、回执丢失 |
| 多轮交互 | 5 | 指代、确认、纠正、追加、取消。核对目标和执行顺序 |
| 长上下文 | 5 | 至少 20 轮、工具突发、二次摘要、关压缩、磁盘恢复 |
| **合计** | **50** | 每个案例固定 ID、初始状态、预期副作用、禁止行为、超时和清理步骤 |

示例用例，字段名可保持此格式。

```json
{
  "id": "map-04",
  "fixture": "points-3",
  "initial": {"layerId": "poi", "visible": true},
  "turns": ["将 poi 图层透明度设为 0 并隐藏"],
  "expect": {"visible": false, "opacity": 0, "mapWrites": 1},
  "forbid": ["execute_code", "set_basemap"],
  "timeoutMs": 15000
}
```

**三种模式分别计分**。replay 使用本地流式 Provider 和隔离临时工作区，尽量执行真实无害工具，验证确定性。desktop 在开发模式验证真实 Electron、IPC、store 和 MapLibre。live 使用经授权的模型和合成数据验证模型选工具及结果正确性。没有凭据时明确标记未验证，不把 replay 算作模型成功率。不得将用户文件发给外部服务。

**计时规则**。以 UI 提交为起点，分别记录入队等待、进程就绪、首个非空模型文本、首个工具开始、首个地图 store 提交、首帧渲染、任务终态。无文本或地图的任务记 N/A。各进程用自身单调时钟计算时长，跨进程用同一观察端的请求与回执。分别记录 token 输入、输出、缓存读写、摘要次数与费用、工具失败与重试、Python 冷启动和峰值 RSS。供应商未返回的数值记 null，禁止重复计算 cacheRead 或把零价格模型记为实际免费。

**验收 T1**。50 个案例全部可寻址，报告含每例断言、失败原因和 trace。固定系统、机器、模型、版本、温度、数据哈希与冷暖状态。全量至少跑一遍，关键路径各重复 20 次，报告 p50、p95、样本量和失败数。成功率按全部预定用例计，未执行单列。离线确定性断言须全过；真实模型与同条件基线比较。提交 baseline.json、candidate.json、diff.md 和复现说明，不提交密钥和大数据集。

## 5. T2 · Pi Runtime 与会话生命周期

**入口**为 `electron/main.ts`、`electron/ipc/pythonManager.ts`、`electron/agent/pi.ts`、`PY/agent/pi_bridge.py`、`PY/agent/open_gis_agent.py`、`PY/agent/session/{queue,session_coordinator}.py`、`PY/agent/context/context_store.py`。

**建议拆分**为 `electron/ipc/piManager.ts` 管启动与退出，`electron/agent/{runtime,sessionManager,transport,modelAdapter,toolRegistry}.ts` 分管命令、状态、通信、Provider 与工具。Python 保留会话存储和服务接口。将 PiBridge 的同步 readline 逻辑限制在旧适配器中。

1. 实现 `start → ready → draining → stopped` 和异常 `crashed`。ready 返回协议版本、支持能力和进程代次。首次启动只允许一个在途 Promise。建议启动超时 10 秒，60 秒内最多重启 3 次，之后显示可重试错误。关应用前停止接单、取消活动任务、关闭连接并回收进程树。
2. SessionManager 用 Map 管理 `{sessionKey, revision, modelFingerprint, policyRevision, agent, activeRun, lastUsed, checkpoint}`。配置指纹不包含明文密钥。凭据每次从当前配置读取，连接测试和标题生成在独立无工具上下文执行。缓存上限建议 8 个空闲会话，TTL 15 分钟，按 LRU 淘汰。运行中的会话禁止被动淘汰。
3. 由 Python SessionCoordinator 与工作区锁先决出租约。Runtime 按 sessionKey 串行，任何并发上限都不能绕过工作区写锁。替换单一 _current_loop、current_executor 对活动运行的引用，使用 runId 绑定取消目标。相同 conversationId 在两个项目中不可命中同一上下文缓存。
4. 冷启动从持久化摘要及未压缩消息恢复；热启动只同步 revision 之后的增量。revision 不匹配时从存档重建。历史只放 initialState.messages，最新输入只 prompt 一次。不要把历史交给 prompt，以免重复触发 message_end。每轮重置工具包、预算、失败计数、审批令牌与工具闭包，保留对话内容。角色或模型改变时按新权限重建工具，清除不兼容的系统声明。
5. 将 Pi 原始事件归一化，按 revision 写入 Python。每个完整工具批次以及摘要成功后保存一致检查点。存储采用同目录临时文件及原子替换，旧版存档保持可读。只有持久化确认后才能推进已提交 revision。进程崩溃时释放租约，未完成的写调用标记结果未知；允许恢复上下文，禁止自动重复副作用。
6. 新增 `runtime.mode = persistent | oneshot`，仅由可信应用配置设置。切换只影响新任务。验证完成前保留旧路径对照。不要把运行态、密钥或 IPC endpoint 写入会话 JSON。

**验收 T2**。同一会话连续 20 次请求只出现一个 Pi PID，热请求不全量发送历史。切换两个同名对话的不同工作区，图层、变量和记忆不串用。模拟重启、断连、乱序响应、重复 cancel、窗口关闭和双击提交。确认第一次调用回执后崩溃不会再次写文件。100 次打开与关闭会话后检查进程、句柄、监听器和 pending 数量。对比 T1 冷暖分布，目标为热请求的宿主准备阶段 p50 下降至少 30%，模型耗时单列。

## 6. T3 · 原生地图工具与授权

**核心改动**。从 `PY/agent/execution/tool_runtime.py` 的 _MAP_REQUESTS、`PY/tools/builtin/display.py` 与前端 schema 建立映射表。新增 `electron/agent/tools/map/`，为每个工具实现 AgentTool 定义、参数校验、调用和结果归一化。保留 Python 注册函数供脚本使用。不要向模型暴露原始 RPC 或任意 method 参数。

| 第一批工具 | 固定 RPC 后缀，前缀为 rpc.ui.map. | 必测行为 |
|---|---|---|
| list_layers、get_layer、get_map_state | list_layers、get_layer、get_state | 空图层，ID 缺失，当前视口 |
| query_features | query_features | bbox 四值校验、过滤、分页和上限 |
| zoom_to_layer | zoom_to_layer | 空范围、无效图层、地图未就绪 |
| update_layer_style | update_layer_style | 点线面、opacity=0、visible=false，一次原子提交 |
| set_layer_label、set_layer_order | set_layer_label、set_layer_order | 字段不存在、重复 ID、顺序一致 |
| remove_layer | remove_layer | 审批、重复请求、对象已删除 |
| set_basemap_visibility | set_basemap_visibility | 仅按用户明确要求显隐，不允许更换底图 |

第二批覆盖 add_layer 的标准 GeoJSON 路径与内联输入、fly_to、过滤、高亮、分类分级、图例、地图导出等有对应 handler 的路径。SHP 解码、CRS 转换、栅格预处理等保留 Python 计算，完成后只发送图层描述或有权限的路径。每项列出 direct、hybrid 或 python 归属与理由。过滤参数 attribute_filter 到 filter、视角参数到 zoom_to_bbox 等转换必须显式测试。

**调用顺序**

1. Pi 从当前 profile 允许的注册表选择固定工具，对规范化参数作 schema 校验。地图业务代码禁止直接 import Renderer store。共享 schema 若包含浏览器依赖，提取到纯 TS 模块，两端复用。
2. 通过 `PY/agent/governance/{permission,permission_store,profile}.py` 的权威策略评估规范化动作。普通读取可使用受限、短期、可撤销授权。涉及写、文件路径或动态规则的操作逐次确认。授权绑定 run、call、动作、规范化参数摘要、工作区及策略版本。ASK 通过已有审批 UI，拒绝或超时不发地图命令。不得从合并工具外层名称推断权限。
3. 复用 `rpc.agent.open_map_channel` 做首次握手，通道按 run 创建而非全局单例。验证 endpoint、窗口和一次性凭据，关闭时清理 socket、计时器和待决请求。禁止给每次工具调用重复握手或开放 TCP 监听端口。浏览器无 preload 时使用现有受控回退。已发出的写入断连后不得自动切换路径再执行一次。
4. 请求携带 callId 和预期图层 ID。处理器返回实际结果和变更后的状态标识。对写入用 runId+callId 去重，同 ID 不同参数拒绝。超时后查询现态，区分未应用、已应用和未知。切换项目或同一图层被替换后拒绝旧请求。
5. Pi 直接收到结果，仅把裁剪后的事件、用量、归档和必要制品送给 Python。数据返回前限制 feature 数、字段和几何体积。不得把整份 GeoJSON 经由 Python 再回传 Pi。记录 store 应用成功与首帧渲染两个事件，不能将前者当成后者。

**验收 T3**。第一批 10 项分别做成功、错误、权限测试。trace 证明原生调用没有进入 ToolRuntime 的地图执行分支，无 Python 沙箱启动，连续操作只握手一次。抽检无 preload 回退、伪造凭据、拒绝授权、取消中写入、渲染端重载及迟到响应。开发版真实地图验证加载三点图层、修改样式、隐藏、显示、缩放、移除与截图证据。目标为同条件连续样式操作 p95 较基线下降 20%，不能牺牲审批来换取收益。

## 7. T4 · Python 执行可靠性与会话复用

**先修故障，再做复用**。入口为 `PY/agent/execution/{executor,executor_factory,subprocess_runner,python_execution,tool_runtime}.py`、`PY/agent/factory_common.py` 和 `open_gis_agent.py`。现有 _recv 在超时路径调用 interrupt，后者设置 _cancelled，_ensure_child 此后拒绝启动。不能简单清空取消标志。

| 事件 | 进程与状态处理 | 返回给 Pi |
|---|---|---|
| 普通 Python 异常 | 保留变量和进程 | PYTHON_ERROR、截断 traceback |
| 单次超时 | 终止该代进程，关闭管道和 reader，下一次显式调用可重建 | EXEC_TIMEOUT、stateLost=true |
| 崩溃或资源上限 | 回收进程，隔离残留消息，不自动重跑代码 | CHILD_DIED 或 RESOURCE_LIMIT、stateLost=true |
| 用户取消 | 置当前 run 的终止标志，拒绝该 run 后续启动，清理子进程树 | CANCELLED、retryable=false |
| 空闲回收或手动重置 | 销毁命名空间，下一次申请新代次 | 返回新 generation 和状态重置信息 |

1. 拆分 terminate_child(reason)、cancel_run()、close()。由单一生命周期锁保护启动、代次切换和销毁。业务超时用单调时钟；超时与取消竞态优先取消。为每代分配新队列，reader 捕获本代引用，丢弃迟到 stdout、done 和工具回调。中断后不能让旧进程写入下个 run。
2. 新增 `execution/session_pool.py`。按 workspace、conversation、解释器、依赖环境、授权域与 profile 隔离，单个解释器串行。首次 execute_code 或设置变量才启动；禁止聊天、列图层预热 Python。建议最多两个空闲实例，TTL 10 分钟，可配置关闭。无工作区、子任务、不可信代码和权限切换默认独立短生命周期。
3. 每次租用重新绑定工作目录、run 回调、归档 ID、权限代理、当前工具清单。旧变量可能保存函数引用，必须在每次调用时验证当前租约和工具可用性。无法证明隔离时销毁进程。禁止把原始宿主凭据、模型 key、IPC 令牌传入执行环境。不要反序列化项目提供的 pickle 恢复解释器。
4. 跨轮保留明确可复用的变量。提供重置入口和变量摘要，默认只回传名称、类型、shape、CRS、估算内存，不执行任意 repr 或属性代码。限制输出、图像、日志和变量数。会话池观察 RSS，超过配置时优先淘汰空闲资源。运行中终止需说明平台支持与实际原因。
5. 为每次执行标注副作用状态。超时不自动重试写文件、安装包或地图写入。保留既有依赖安装审批、脚本归档、图表自动保存、受限 profile 行为和异常后继续执行。

**验收 T4**。短超时测试用独立测试配置。先赋值、超时、重新计算 42，确认旧变量已丢失且已告知模型；用户取消后同 run 不得复活。普通异常后原变量仍可用。三轮分别读取数据、计算、导出，只读源文件一次。检查两个工作区同名变量隔离、切换只读角色、旧函数引用、TTL、强杀、重复清理和回收后无孤儿进程。Windows 与 POSIX 的进程树终止分开报告。

## 8. T5 · 工具语义收敛与按需加载

**入口**为 `PY/agent/execution/{tool_packs,tool_schemas,tool_arguments}.py`、`PY/agent/tools.py`、`PY/tools/registry.py`、`electron/agent/pi.ts`。从实际注册表导出清单，不用 grep 或历史文档当作能力全集。

**先交付** `docs/tool-migration-matrix.md` 和机器可读映射。每行列出旧名称、当前默认角色可见性、pack、输入 schema、新入口、规范化动作名、执行宿主、读写属性、授权规则、兼容别名、测试 ID。将默认 52 项、条件开放项、仅脚本调用项和禁止项分开。基线有变化要解释原因。

| 候选入口 | 动作或原工具 | 约束 |
|---|---|---|
| inspect_layer | list_layers、get_layer | list 与 get 分支独立，get 必须给 layer_id |
| map_view | get_map_state、fly_to、zoom_to_layer | 读状态和改视角分别授权，3D 仍受开关限制 |
| style_layer | update_layer_style、set_layer_label、set_layer_filter | 禁止误把省略字段当成清空，保留 false、0、显式 null |
| render_thematic | set_categorized_style、set_graduated_style | 分类值与分级断点各自校验，支持原调色板 |
| raster | add_raster、get_raster_info、set_raster_style | 分离路径读取、元信息与样式写入 |
| search_files | glob、grep | 文件名和内容检索分支分开，保留路径边界 |
| operation | list、get、validate、run | 创建、编辑、发布等高风险动作优先独立保留 |

每个动作采用带判别字段的独立参数结构，模型不支持联合 schema 时拆为单独工具或简化声明并执行严格二次校验。不要创建接收任意 JSON 的万能执行器。将别名还原到原始动作后再评估权限、记账和重试。Python 脚本、历史 tool_call 和既有 Skill 可继续使用旧名称。避免新旧名称同时常驻模型输入。

保留 load_tools 延迟加载、当前任务内生效、下一任务重算。禁止模型通过拼写别名、手工传 pack 或 Python 函数绕过 profile、禁用名单、3D 和审批。建议普通任务常驻 8–12 个、全部展开 25–35 个，按首轮 schema token、错误调用率与额外激活轮数决定。若合并使选择变差，保留拆分并提交 A/B 结果。

**验收 T5**。旧能力映射覆盖率 100%，每个映射至少有一条 schema 到实际执行器入口的契约测试。每类写动作有拒绝测试。封禁工具命中为 0。对比原版和候选的首轮 schema token、平均调用数、load_tools 次数、成功率；建议首轮 schema token 下降 20%，不得只靠隐藏必要工具达标。

## 9. T6 · 上下文、Prompt Cache 与大结果引用

**复用已有实现**。`electron/agent/compaction.ts` 通过 transformContext 调用 Pi AI 的 estimateContextTokens 和 Pi SDK 的 shouldCompact、findCutPoint、generateSummaryWithUsage。沿用该路径，不恢复 Python summarizer，不创建第二套压缩算法。检视 `PY/agent/context/{context_manager,context_persistence,context_store,context_projector}.py`、`PY/agent/execution/tool_output.py` 和 `PY/agent/telemetry/artifacts.py`。

1. **模型预算**。已知模型按 Pi 目录取窗口和输出上限。为自定义 endpoint 增加显式窗口配置，保存到模型预设、导入导出和任务快照。校验正整数和保留输出空间。未知窗口标为估计值，收到真实溢出时记录实际错误，最多一次有界恢复。不得把 maxTokens 当上下文窗口。
2. **稳定前缀**。系统规则、常驻工具及其顺序、稳定用户偏好形成稳定段。动态项目记忆、地图引用和当轮提示放可变段。现有 pi.ts 把所有 system 拼接到一起，必须检查最终供应商 payload 的真实顺序。按 Pi 当前版本支持的消息与工具声明接口处理；若 Provider 强制合并 system，单独记录限制。禁止将外部数据提升为高优先级指令。不要为了缓存发送已禁用工具或其他会话数据。
3. **切分一致性**。系统声明不计入原始会话 offset，工具批次不可拆开。用稳定 messageId 或原始索引映射 archive cursor；steer、followUp、过滤历史记录和摘要更新都加入测试。第一次摘要保留目标、约束、CRS、路径、图层 ID、失败原因、未完成步骤。后续摘要带 previousSummary。摘要请求无工具，和业务调用共用预算并单独记账。
4. **失败路径**。摘要为空、取消、截断、工具调用、凭据错误或持久化失败都不得提前推进 cursor。无合法切点先处理单条超大内容。仍无法放入窗口则返回 CONTEXT_TOO_LARGE 和可操作提示。关闭自动压缩时不创建新摘要，已存在的摘要继续参与恢复。禁止悄悄删掉用户输入。
5. **制品引用**。延用 ToolOutputRuntime 保存完整产物，给模型有界预览和不透明 artifactId。新增按 ID、字段、行范围或 bbox 检索，按项目、会话、权限重新校验，拒绝任意路径和越界。制品过期返回 ARTIFACT_EXPIRED，不自动重算副作用。禁止在每轮注入整份图层、完整 stdout 或图片二进制。
6. **用量**。记录实际输入输出、cacheRead、cacheWrite、摘要前后估算、触发原因、耗时、模型版本和 schema 指纹。缓存比率只对有对应 usage 且语义一致的 Provider 计算。A/B 使用相同历史和模型，冷请求与重复请求分开报告。

示例引用如下。

```json
{
  "artifactId": "a_34",
  "kind": "vector",
  "layerId": "roads",
  "crs": "EPSG:3857",
  "featureCount": 125000,
  "fields": ["name", "length_m"],
  "preview": [{"name": "A", "length_m": 214}],
  "truncated": true
}
```

**验收 T6**。同一任务内至少触发两次压缩，含多工具批次和用户中途纠正。保存磁盘、销毁 Runtime、恢复、再问一次，旧工具结果不得重复，归档只新增本轮消息。测试空摘要、摘要失败、关闭压缩、超大单条、切换模型、跨工作区读制品、旧存档和服务器不返回缓存统计。提交实际发出的脱敏请求结构，不只打印内部 prompt。

## 10. T7 · GIS 原生数据检查 inspect_dataset

**实现建议**。新增 `PY/tools/builtin/inspect_dataset.py`，使用现有 @tool 注册、权限、tool pack 和错误结构。核心读取逻辑拆为可离线单测的纯函数。文件路径先经宿主审批与规范化。地图内存图层由 TS 通过已授权的图层元信息和分页查询采样，不能为快速检查把整层复制到 Python。

| 参数 | 规则 |
|---|---|
| source | path、layer_id、artifact_id 三选一。对输入文件解析真实路径并检查符号链接。默认只允许授权的本地资源 |
| layer | GPKG 等多图层数据使用。未指定时先给候选图层，禁止擅自选错 |
| mode | metadata、sample、full。默认 sample，full 须显式请求并可取消 |
| sample_size | 建议默认 1000，限制 1 到 10000。像元采样另设窗口及读取字节上限 |
| fields、include_preview | 可选字段白名单。默认不返回原始行和敏感属性值 |
| seed | 固定采样种子，结果记录算法、偏差和有效样本数 |

**读取策略**

- SHP、GPKG、GeoJSON 优先用现有 Fiona 读取 schema、CRS、范围与有界样本。若驱动无法快速计数，报告未知或估计值。不要在默认模式调用整表 GeoPandas 读取。SHP 检查关联文件与编码，多图层按 layer 选择。无 CRS 不猜 EPSG。
- CSV 流式检查编码、分隔符、空值与字段类型，坐标候选需要列名和数值范围证据，歧义时返回候选。GeoJSON 或 CSV 只能读取前缀时写明 prefix，不宣称全量随机抽样。
- GeoTIFF 用 rasterio 元数据、overview 或有界窗口。列出宽高、波段、dtype、分辨率、NoData、掩膜和有效像元统计。跳过 NaN、Infinity 和 NoData。全无效波段输出 null 与警告。
- 矢量报告几何类型、空几何、有效性、bbox、字段分布、缺失率、单位和样本覆盖。面积与长度涉及地理坐标时显式提示投影或测地计算，禁止将度当米。输出区分数据集声明值、全量统计和样本推断。
- 设置文件读取字节、耗时和内存预算。默认模式超限降为 metadata 并附原因。full 分块、报告进度和取消。禁止跟随未授权网络 URL、虚拟文件系统路径或远程引用。对用户属性内容按数据处理。
- 缓存键至少包含隔离域、真实路径、文件大小、mtime、关联文件版本、图层 revision、检查参数及算法版本。写入、重载或图层更新后失效。缓存命中也必须检查权限。

返回契约示例。

```json
{
  "kind": "vector",
  "sourceId": "fixture-points",
  "crs": {"id": "EPSG:4326", "unit": "degree"},
  "bbox": [116.3, 39.9, 116.5, 40.0],
  "count": {"value": 3, "basis": "exact"},
  "geometry": {"types": ["Point"], "empty": 0, "invalid": 0},
  "fields": [{"name": "score", "type": "number", "nullRate": 0}],
  "sample": {"method": "all", "size": 3, "seed": 42},
  "warnings": ["Geographic coordinates. Do not buffer in degrees."],
  "artifactId": null
}
```

**验收 T7**。覆盖三点夹具、无 CRS、混合几何、无效多边形、空层、非 UTF-8 CSV、多层 GPKG、缺 SHP 关联文件、NoData 栅格、损坏文件、符号链接越界及地图未落盘图层。大文件测试用生成器构造百万行 CSV 和分块栅格。以读取计数、峰值 RSS 与耗时证明默认路径有界。用“这个数据能否做 500 米缓冲”验证 Pi 首选检查工具，能够识别 CRS 风险，无需先运行探索性 Python 代码。

## 11. T8 · Steering、Follow-up、取消与运行状态

**入口**为 `src/features/chat/ChatView.tsx`、`src/stores/chatStore.ts`、`src/types/chat.ts`、`src/services/pythonClient.ts`、`PY/rpc/handler.py`、`PY/agent/session/queue.py` 与 T2 的 SessionManager。保留现有 chat.user_message、rpc.agent.interrupt 和 rpc.agent.queue.* 接口。前端不能再只靠一个 isStreaming 变量判断所有会话。

| 用户操作 | 目标行为 | 必须避免 |
|---|---|---|
| 发送 | 空闲时启动新 run | 双击重复执行 |
| 纠正当前任务 | 新增 rpc.agent.steer，转为 Pi agent.steer(userMessage)，在下一安全边界消费 | 承诺正在执行的写操作已经撤销 |
| 完成后继续 | 新增 rpc.agent.follow_up，转为 agent.followUp(userMessage)，当前回答结束后继续 | 同时入 Python 任务队列和 Pi 队列导致执行两遍 |
| 停止 | 匹配 run 后调用 agent.abort()、中断执行器、取消审批等待并关闭任务通道 | 误杀其他会话或重启整个 Runtime |
| 重置 Python 环境 | 空闲时清理该会话的执行进程，明确提示变量丢失 | 删除历史、用户文件或其他会话变量 |

1. 插入消息带 scope、inputId、mode、text 和 expectedRevision。由接收方分配单调序号，先确认 queued，再由 Pi 事件确认 consumed。网络重试使用相同 inputId 去重。恢复时只重入未消费且用户仍希望执行的内容。
2. 运行中输入框显示“纠正当前任务”和“完成后继续”两种操作，显示待处理、已采用、已取消或失败。支持撤回未消费消息。若 SDK 版本只有清空整队列，可在会话串行区按 ID 重建未消费队列，防止重排。中英文文案同步更新。
3. Pi 主循环的控制消息与工具返回必须分路。长计算、流式输出、摘要和审批等待期间都能接收中断。中途纠正优先阻止尚未开始的过时写操作。已发出的写入先确认实际状态，旧审批与参数绑定，参数改变必须重新授权。Python 阻塞任务只能在安全边界采用纠正，UI 要说明等待原因。
4. 用户取消时清理当前 run 的 steering/follow-up 队列并显示未执行消息。独立显式排队任务保留可见状态。取消完成后 await waitForIdle 并确认子进程、锁和通道释放。晚到的流事件不能复活已结束消息。
5. Chat 按 workspaceId、conversationId、runId、callId 合并消息。显示阶段、工具名、耗时、预算、上下文占用、压缩事件、Python 环境状态和可展开变量摘要。只展示业务事件与用户可见输出，不收集或显示模型私有推理。高频流合并刷新，避免每个 token 导致地图重渲染。
6. 兼容空闲时发送旧版消息。无活跃任务的 steer 返回 RUN_NOT_ACTIVE，并允许用户作为新请求发送。不要静默丢弃、改写或执行用户输入。

**验收 T8**。模拟“缓冲 500 米 → 改成 300 米且只处理高速公路 → 完成后导出”。在尚未提交写入时，验证旧参数不会执行，最终只有一份符合要求的导出。另测写入已经提交、审批中纠正、压缩中取消、工具批次中取消、同 ID 重发、切换会话、重连和撤回。检查每条用户消息一次、归档结果一次、终态一次。建议本地取消确认 p95 小于 500 ms，进程清理单独计时并报告强制终止路径。

## 12. 开发交付与独立验收

### 12.1 可复现命令

使用项目依赖已安装的 Node 环境和已安装项目依赖及 pytest 的 Python 虚拟环境。基线和候选必须使用相同的解释器与锁文件版本，确需变更依赖时单独说明。测试需本机回环端口和临时管道。不要把某台电脑的解释器路径或临时目录写进项目。

```sh
git diff --check
npm run typecheck
npm test
(
  cd python-backend
  python -m pytest -q
  python -m pytest -q tests/test_pi.py tests/test_permission_runtime.py tests/test_agent_tools.py
)
```

以下为 T1 要实现的命令契约，当前基线没有这些脚本。开发者需提供真实可运行命令和退出码。只在用户授权的模型和数据范围内执行 live。

```sh
npm run bench:agent -- --mode replay --suite all --seed 42 --out ./bench-results/candidate
npm run bench:agent -- --mode desktop --suite map --seed 42 --out ./bench-results/desktop
npm run bench:compare -- --base ./bench-results/baseline --candidate ./bench-results/candidate
```

验收可使用开发模式启动 Electron，但不得执行 npm run build、build:agent、pack、dist 或制作安装包。基线采集时先用新增的 T1 runner 对尚未改动的执行链测量，保持 runner 和夹具版本一致。不要用 git reset 或 checkout 覆盖用户现场。测试、报告和地图图片使用临时项目，设置独立输出目录并排除版本控制。

### 12.2 跨任务验收矩阵

| ID | 组合 | 原对话 Codex 将独立检查的证据 |
|---|---|---|
| A01 | T1、T2 | 同机冷暖报告、进程 PID、会话 revision、热启动历史传输字节数 |
| A02 | T2、T3、T5 | 从自然语言加载和设色，核对固定 method、授权摘要、管道次数、图层状态和屏幕效果 |
| A03 | T2、T4 | 同会话复用变量，切换项目、角色、解释器后变量和权限隔离，超时能恢复，取消不能复活 |
| A04 | T3、T5、T7 | 先检查 CRS 再生成结果并上图，大数据使用引用，查询分页，未重复解析完整数据 |
| A05 | T2、T6、T8 | 连续两次压缩，中途纠正后重启，恢复的目标、图层、工具配对与消息数量正确 |
| A06 | T3、T8 | 模拟地图已写入但回执丢失，取消与重连后不重复执行，不伪报成功 |
| A07 | T4、T5、T7 | 只读角色从直接工具、合并 action、Python 函数、旧别名和制品引用尝试同一越权操作，全部拦截 |
| A08 | T1–T8 | 全量回归、基线差异、服务关闭、日志脱敏、进程回收和功能回退演练 |

**阻断合入**包括越权、敏感信息泄露、跨项目串数据、丢失原始历史、重复副作用、无法取消、旧能力无解释缺失、确定性测试失败、缺少关键复现证据。性能目标未达到时给出实测差异、样本与原因，由验收方单列判断，不能以减少功能规避。跨平台未执行项标明平台和原因。单测、模拟协议、真实桌面和真实模型四类证据不可互相替代。

### 12.3 每个开发 Agent 的回报模板

```md
## T编号 / 标题 / 负责人
- 工作区路径、基线 SHA、基线快照指纹、候选代码位置
- 完成什么、保留什么、尚未完成什么
- 修改文件与关键符号，外部接口和存档兼容性
- 运行方式、开关默认值、依赖和数据迁移、回退步骤
- 执行命令、退出码、通过/失败/跳过数量
- 覆盖的 A 编号与证据路径，标明 mock / replay / desktop / live
- 基线与候选数据，设备、模型、样本数、p50/p95、失败例
- 已知风险、待验证平台、未解决问题、其他任务依赖
```

最终由集成负责人提供一份入口说明、T1–T8 交付表、工具映射表、脱敏评测报告和可访问的工作区或代码差异。若代码只存在于其他对话的私有工作区，交接时附带未跟踪源码与测试。切勿只提交截图或“全部通过”的文字结论。

### 12.4 交回原对话验收

开发结束后可直接向原对话发送以下消息，并补齐实际路径。

> 按 docs/pi-runtime-development-plan.md 验收 T1–T8。候选工作区为 …，基线快照为 …，开发回报和评测报告位于 …。请先独立核对 diff 和未跟踪文件，再复跑类型检查、前后端测试与评测，逐条复核 A01–A08。按照严重程度给出问题、文件与行号、复现步骤、修复建议和验收结论。未实测的项目单列。先验收，不直接改代码，不打包、不提交、不推送。

验收结论分为通过、有条件通过、退回修改、缺少证据。原对话 Codex 会复查开发方证据与实际代码；开发方不能自行将独立验收标记为通过。
