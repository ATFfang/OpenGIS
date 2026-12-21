
> 2026-12-18：评审反馈处理见 `docs/pi-runtime-review-progress.md`（R01/R03/R04/R11 已修，其余待办）。
# 全量迁 TS / Main-owned Pi Runtime — 迁移状态（进行中）

目标（用户 2026-12-18）：常驻 Pi Runtime 由 Electron Main 启动；所有 tool 定义 / 调度归 TS；
Python 只执行需要 Python 的工具；地图控制 TS 直接执行；**run_subagent / run_subagents / update_plan /
load_skill 直接删除，技能改用 Pi 原生（Agent Skills 标准）**。

状态：**核心迁移完成**（round 5 收尾）。主链路已全部走 TS：Electron Main 启动/监管常驻 Pi Runtime；
TS 持有工具 schema/调度/权限/transcript/事件；地图与文件类工具 TS 原生；Python 仅作为工具执行器
（execute_code 等特殊工具 + 其余 Python 工具，经带 token 的 loopback HTTP + 回调通道）。
`run_subagent` / `run_subagents` / `update_plan` / `load_skill` 已删除；skills 用 Pi 原生
（`loadSkillsFromDir` + `formatSkillsForPrompt`）。

**未清理的遗留（不影响主链路）**：旧 Python host（PiBridge/pi_runtime）与 RpcHandler 的 agent/queue/session/
archive/memory 控制面还在（被旧 test_pi/steering 测试使用）；runsStore 的 queue/replay 与 RunArchive 读写仍调 Python；
TS host 尚无 memory 注入/标题生成/附件注入/RunArchive 写盘；真实 Electron GUI 端到端未跑（自动化到 vitest e2e）。
`npm run build`（含 build:agent）、`npm run typecheck`、`npx vitest run`（198）、`pytest`（184）全部通过。

## Round 2 进展（本轮）

### 6. TS 原生文件 / 搜索 / script 工具
- 新增 `electron/agent/tools/nativeFileTools.ts`：14 个 canonical 工具：
  `read_file, write_file, edit_file, list_directory, create_directory, delete_file, move_file,
  copy_file, file_exists, glob, grep, list_scripts, read_script, update_user_instructions`。
  - `FileReadState` 读前写保护（read→fingerprint→write/edit 校验 stale），`edit_file` 支持 exact / trim /
    tabs / 空白归一 / dedent 模糊匹配 + 原子批量 edits；`globToRegExp` 支持 ** * ? {a,b}。
  - workspace 边界、BOM 保留、图片/PDF base64 attachment 上限、binary 检测、行分页/截断、read_script 的
    `script/` 边界等均按 Python 版移植。
  - 测试：`electron/agent/__tests__/filetools.test.ts` 7 项。
  - manifest 新增 `nativeTools` 数组（canonical 名）→ `test_pi.py` 的 legacy dispatch 测试按此跳过 TS-native。

### 7. TS prompt / pack 推断 / ids
- `electron/agent/prompts.ts`（从 prompts.py 生成，skills 用 Pi 原生提示，移除 load_skill 文案；含 workspace/3D/auto_render/
  user Instructions 组装）。
- `electron/agent/tools/packs.ts`：`inferToolPacksForText` 移植。
- `electron/agent/ids.ts`：workspaceId / sessionKey / modelFingerprint。

### 8. TS AgentHost（Main 侧 host 逻辑）
- 新增 `electron/agent/host.ts`（AgentHost）：
  - transcript 与旧 `.opengis/contexts/<conversation>.json` 兼容（messages/summary/summary_cutoff 原子写）；
  - cold/reset（从 summaryCutoff 全量）↔ warm（只发 delta）payload 组包、revision/fingerprint/policyRevision、
    offsets → checkpoint cutoff 映射、REVISION_MISMATCH 自动 reset 重试一次；
  - 事件 → 前端 `chat.message_part`（text streaming、tool running/completed、error、turn:end）；tool 结果配对写入 transcript；
    input.consumed/withdrawn → 追加 transcript / 通知前端；
  - 权限：PermissionRuntime（canonical 名+args）、`map.authorize`（+每 run 一次的 map endpoint / legacy channel）、
    `tool.authorize`（TS native file tools）、`tool.execute`（调用 pythonToolCall，canonical 解析/权限后）；
  - approval 通过 `deps.requestRenderer('rpc.ui.ask.confirm'|'approve_code')` 走 Renderer ApprovalGate；
  - 控制：sendCancel/sendSteer/sendFollowUp/sendWithdraw。
- 新增 `electron/agent/piManager.ts`：Main 拥有 Runtime 子进程（spawn process.execPath + ELECTRON_RUN_AS_NODE=1），
  start→ready→draining→stopped/crashed 状态机、10s 启动超时、3 次/60s 自动重启、shutdown、NDJSON 帧校验、generation/pid。
- 新增测试 `electron/agent/__tests__/host.test.ts`（真实 runtime 子进程 + 本地 stub OpenAI SSE）：
  - Main-owned Runtime 跑 2 轮对话：第 1 轮 reset 全量、第 2 轮 warm delta=1 条、Provider 看到累计历史、transcript 落盘、
    text/turn MessagePart 通知；
  - 模型发 execute_code tool_call → host pythonToolCall（stub）→ 权限通过 → tool completed part → transcript 记 tool 结果。

### 9. Electron 接线（Main-owned 路径已切为默认）
- `electron/ipc/piHandlers.ts`：注册 `pi:start-run / pi:cancel / pi:steer / pi:follow-up / pi:withdraw / pi:status`；
  `pi:notification` (host→renderer)、`pi:request`/`pi:response` (Main→renderer 请求：approval + map channel)。
  - pythonToolCall → HTTP POST `http://127.0.0.1:<port>/api/tool/execute`（X-Opengis-Token）。
- `electron/main.ts`：initializePiHost()（initializePythonBackend 后）、before-quit stop。
- `electron/preload.ts` + `src/types/electron.d.ts`：electronAPI 新增 piStartRun/piCancel/piSteer/piFollowUp/piWithdraw/
  piStatus/onPiNotification/onPiRequest。
- `src/services/piHostClient.ts`：installPiHostBridge（把 Main 的 renderer request 分派到既有 RPC handlers：askHandlers/
  agentHandlers 等）、normalizePiControlReply、piControl/piWithdraw/piCancel。
- `src/App.tsx`：安装 pi request bridge。
- `src/stores/chatStore.ts`：优先走 `window.electronAPI.piStartRun`（否则保留旧 pythonClient chat.user_message 回退）；
  abortTask→piCancel；submitRunningInput→piControl；withdraw→piWithdraw；installNotificationBridge 同时订阅
  pythonClient 与 pi:notification。

### 10. Python tool executor 服务
- `server.py` 新增 `POST /api/tool/execute`（X-Opengis-Token = 原 WS token）：
  - 普通 @tool → `tool_registry.execute(name,args, ToolContext(workspace_path,conversation_id))`；
  - `execute_code` / `run_script_file` → 按 (workspace,conversation) 缓存一个 `build_pi_tool_host(...)` 的 ToolRuntime
    （perm enforce 关闭：TS host 是唯一权限权威）；复用 SubprocessPythonExecutor 池。
  - 已用 TestClient 冒烟 file_exists（200）+ bad token（401）。

### 测试
- Python 180 passed；TS 197 passed（19 文件）；typecheck 通过。
- 新增文件：nativeFileTools.ts、prompts.ts、packs.ts、ids.ts、host.ts、piManager.ts、piHandlers.ts、
  piHostClient.ts、__tests__/{filetools,host}.test.ts。

## Round 3 进展

### 11. Python → TS 回调通道（execute_code 内的工具调用 / 审批）
- `server.py` 的 `/api/tool/execute` 现在接受 `callback_url` / `callback_token`（Main 的 loopback HTTP server）。
- 新 `_ts_callback_request(method, params)`（urllib POST）与 `_ts_callback_post`（notify）。
- `_get_ts_tool_host` 的 ToolContext 现在有 `request_fn` / `notify_fn`（asyncio.to_thread → 回调）：
  - execute_code 里的 `list_layers()` 等地图工具请求 → `rpc.ui.map.*` → TS 回调 server → `requestRenderer` →
    renderer 既有 `mapHandlers`（与 pythonClient 通知同一套 handler）→ 返回结果给 Python 工具 → 继续执行；
  - `ctx.notify(...)`（如 rpc.ui.fs.refresh_assets）→ TS 回调 server → `pi:notification` → App.tsx 的 dispatcher。
  - `inspect_dataset(source='layer:...')` 等普通 Python 工具的 ctx.request 也走同一通道。
- 权限：Python ToolRuntime 的 permission enforce 不再关闭。
  - 顶层 execute_code 的权限已由 TS host 决定 → `_execute_with_ts_authorization` 用一次性 evaluate override 放行第一层
    （避免重复弹审批）；
  - execute_code 内的工具调用仍走 Python `guarded_tool` 的 PermissionRuntime；ASK → `approval_callback` →
    `opengis.authorize` 回调 → TS `host.authorizeFromPython` → TS permission + `rpc.ui.ask.*` Renderer ApprovalGate。
  - `server` 未被 TS 调用（无 callback，e.g. 单测）时回退旧 permissive 行为。
- `piHandlers.ts` 新增 loopback callback HTTP server（127.0.0.1:0，随机 token）：kind=request/notify；
  `opengis.authorize` → host.authorizeFromPython；`rpc.*` → requestRenderer。stop 时关闭。
- `host.ts` 增加 `authorizeFromPython(name,args)`。
- `App.tsx` 订阅 `pi:notification` 并把 `rpc.*` 通知路由到 `globalDispatcher.handleNotification`（与 Python 通知一致）。
- 修了一个死锁：endpoint 里 `ToolRuntime.execute` 原先跑在 ASGI event loop 线程（Python 代码内 `run_async_from_sync`
  用 run_coroutine_threadsafe 会卡住同一 loop）→ 改为 `await asyncio.to_thread(...)`。

### 12. 新增测试
- `python-backend/tests/test_ts_tool_executor.py`（4）：
  - `execute_code("print(list_layers())")` → 回调 `rpc.ui.map.list_layers` → 结果进入输出；
  - execute_code 内 `delete_file(...)` 触发 ASK → 回调 `opengis.authorize` → allow → 文件被删；
  - 错误回调地址 → 工具返回失败（不崩）；
  - `inspect_dataset(source='layer:poi')` → get_layer/query_features 走回调。
- 全量：Python 184 passed（180+4）；TS 197 passed；typecheck 通过。

### Round 3 后剩余
1. **真实 Electron 开发版端到端**：尚未用 GUI 跑过新 chatStore 路径（需要 `npm run dev:electron` + 对话验证）。
2. **旧 Python 控制面**：RpcHandler/agent/queue/session/run archive/context/memory/title 生成/attachments 未删/未迁；
   renderer 已默认走 TS host，runsStore 的 replay/resume 等仍调 Python `rpc.*`（会走旧 Python host ↔ Python 自己起的 runtime）。
3. 旧 Python host（PiBridge._run_persistent + pi_runtime.py）仍存在并被 test_pi 使用（legacy path）；需要决定删除或以开关保留。
4. docs（README/agent-tool-layering/adding-a-new-tool）仍以 Python 为准。需更新为 TS host 架构。
5. 其它旧 host 能力（memory、title、attachments、RunArchive 记录、queue/lock）未迁。
6. 真实 mapChannel endpoint 路径（host 要求 renderer openMapChannel via pi:request）只通过 host 单测的 null 路径（legacy）；
   没有跑过 direct endpoint（runtime 的 mapClient 拿 endpoint 连接）在 Main-host 下的真实 renderer 路径。

## Round 4 进展

### 13. 打包入口验证 + 全栈 e2e
- `npm run build:agent`（esbuild）通过：`out/agent/runtime.cjs`（2.1 MB）与 `out/agent/pi.cjs` 均生成；
  manifest JSON 的 `with { type: 'json' }` 在 esbuild 下打包正常。
- `host.test.ts` 支持 `OPENGIS_TEST_RUNTIME_ENTRY` 环境变量：用打包后的 `out/agent/runtime.cjs` 跑同一 host 测试通过
  （Main 打包路径的运行时入口可用）。
- 新增 `electron/agent/__tests__/endToEnd.test.ts`（1 项）：真实拉起 Python uvicorn sidecar（venv python，读
  OPENGIS_WS_TOKEN），真实 PiManager+AgentHost+Mock LLM：
  mock LLM 让模型调 `execute_code({code:"print(list_layers())"})` →
  TS host `tool.execute` → Python `/api/tool/execute` → Python ToolRuntime/SubprocessExecutor →
  `ctx.request('rpc.ui.map.list_layers')` → 回调 TS main（loopback HTTP）→ `requestRenderer` → 模拟 renderer 返回
  `{layers:[{id:'roads'}]}` → 结果返回 Python → 工具输出回 Pi → 最终 success；断言 tool part output 含 `roads`。
  这验证了整条链路：TS host → Python tool executor → TS callback → renderer map handler → 回传。
- 全量测试：TS **198 passed**（20 文件）；Python **184 passed**；typecheck / git diff --check 通过。

## 后续清理（用户指示：清理旧 python 残留，TS host 接入完善）

### 已删（旧 Python host / 控制面）
- 删除文件：`agent/pi_bridge.py`、`pi_runtime.py`、`runtime_protocol.py`、`open_gis_agent.py`、`agent_factory.py`、`engine.py`。
- 删除（已无 import 的旧模块）：`agent/telemetry/{runner,run_callbacks,step_recorder}.py`、`agent/session/`（queue/session/run_session/session_coordinator）、
  `agent/llm.py`、`agent/context/{context_store,pending_intent}.py`。
- 删除旧 host 测试：`tests/test_pi.py`、`test_pi_runtime.py`、`test_steering.py`、`test_memory_harness.py`；
  `test_context_cache_artifacts.py`、`test_consolidated_tools.py`、`test_agent_tools.py` 中依赖旧 host/context/session 的用例一并去掉。
- `rpc/handler.py`：移除 chat/agent/queue/sessions/inbox/profiles/permissions-list/artifacts/replay 等方法与注册项；
  保留 `rpc.tool.*`、`rpc.user_skill.*`、`rpc.code.*`、`user_instructions.*`、`rpc.operations.*`、`rpc.runs.list/get`、
  `rpc.workspace.revert_run`、permission rules、debug 日志级别、`rpc.fs.*`。
- 测试：Python **148 passed**（原 184），TS **200 passed**。

### TS host 接入补齐
- **test connection → TS**：新增 `electron/agent/connectionTest.ts`，用 Pi `buildModel/streamForModel` + `Agent.prompt('Say OK')`；
  新增 `pi:test-connection` IPC + preload `piTestConnection`；SettingsView 改调它（Python handler 已删除）。
- **chatStore 移除 Python 回退**：sendMessage 只走 `electronAPI.piStartRun`；abortTask → `piCancel`；
  submitRunningInput → `piControl`；withdraw → `piWithdraw`；resetConversation → `piCancel`；
  删除 `pythonClient.send('chat.user_message'/'rpc.agent.interrupt'/steer/follow_up/input.withdraw')`
  回退代码与 `configureBackendAgent()`（旧 `rpc.agent.set_llm_config`）。
- **附件注入 → TS**：新增 `electron/agent/attachments.ts`（移植 `_inject_attachments`：文本 8k 截断/24k 总限、二进制只给 path），
  `HostRunRequest.attachments` + `AgentHost` 在 transcript 落盘前注入；chatStore 把 attachments 传入 `piStartRun`。
- **runsStore/RunsPanel 清理旧 Python 控制面调用**：移除 queue/inbox 状态、processQueue/retryQueueItem/cancelQueueItem/
  replayRun 及相应 UI（queue 区块、replay 按钮）；`refreshControlPlane` 只读 `rpc.agent.permissions.rules.list`
  （写入 `.opengis/permissions.json`，与 TS PermissionRuntime 共用同一文件）。
- 测试：新增 `attachments.test.ts`（2）；TS **200 passed**（21 文件）；typecheck 通过。

### 仍未做（后续）
- 旧 Python context/memory/telemetry 仍保留（`factory_common`/`agent_debug_tools` 等引用）以及 `agent/execution` 的执行器/工具层（必需）。
- TS host 未接：项目 memory 注入、标题生成（LLM）、RunArchive 写盘（runs 列表目前只显示老 Python 写的 runs）。
- 真实 Electron GUI 端到端、mapChannel direct endpoint 真机未验。

## Round 2 之后已知缺口（下一轮优先）

1. **Electron 真机未验**：新 chatStore 路径（electronAPI.piStartRun）只经过 vitest host 测试与类型检查；需要在开发版 Electron
   跑一次真实对话/工具/地图/审批。
2. **execute_code 的宿主回调缺失**：Python endpoint 里 build_pi_tool_host 的 ctx 无 request_fn/notify_fn：
   - Python 代码里调用 map 工具（如 `list_layers()`）会失败（No request channel attached）；
   - progress / plot_saved / step 归档事件缺失；
   - 代码校验（validate_execute_code_payload）、auto_install 审批路径未接上（auto_install 仍可发生但在 Python 端）；
   - 需要一条 Python→TS 的回调通道（可能把 tool executor 改走现有 `/ws` JSON-RPC 双向连接，TS 作为 WS client，
     接 `rpc.tool.execute` 并扩展 execute_code 支持；Python 发 request 给 TS：map/approval）。
3. **旧 Python host 仍在**：`PiBridge._run_persistent`（含 persistent runtime 客户端）仍是测试用路径，
   两个 host 并存；最终需要删除/退役（或仅留 legacy 测试开关）。
4. **queue/lock/session inbox/archive**：仍只有 Python RpcHandler 有；新 Main host 无等价物（run busy 仅由
   runtime 单 active run 限制）。RunArchive (.opengis/runs)、knowledge/memory、title 生成、attachments 注入、
   project memory 注入在 TS host 中尚未迁移（原先 Python host 的功能）。
5. **tests**：test_pi.py 的 legacy path 仍通过 Python host 跑；应新增更多 Main-host 验收（工具权限拒绝、审批、
   mapChannel endpoint 用真实 renderer 回调、取消、steer/follow-up）。
6. TS native file tools 与 Python 版行为细节可能略有差异（如 syntax diagnostics / formatter / fuzzy similarity）；
   旧 Python 测试套件还没迁到 TS。
7. `docs/tool-migration-matrix.*` 需要再次生成（上次在 nativeTools 字段加入前；manifest 已重生成）。

## 已完成（截至 round 1）

### 1. 删除工具 + Pi 原生 skills
- 删除 `python-backend/opengis_backend/tools/builtin/{subagent_tool,plan_tool,load_skill_tool}.py`。
- 清理 `tool_packs.py` / `permission.py` / `prompts.py` / `electron/agent/toolRegistry.ts` / `electron/agent/pi.ts`
  里的相关引用；`tests/test_context_manager.py` 移除依赖 `_format_results` 的旧测试。
- `prompts.py` 的 User Skills 段改为「读 SKILL.md」的 native 风格（旧的 load_skill 调用被删）。
- 新增 `electron/agent/skills.ts`：
  - 发现根沿用旧 Python UserSkillDiscovery 的目录：builtin、`~/.opengis/skills`、`OPENGIS_SKILL_PATHS`、
    `~/.opengis/skill-sources.json`、workspace 的 `.opengis/skill-sources.json`、`.agents/skills`、
    `.opengis/skills`、`skills`。
  - 使用 `@earendil-works/pi-coding-agent` 的 `loadSkillsFromDir` + `formatSkillsForPrompt`（Pi 原生
    Agent Skills 格式，`<available_skills>`，模型用 `read_file` 读 SKILL.md）。
  - `expandSkillCommand('/skill:name args')` 与 Pi AgentSession 相同格式。
  - 测试：`electron/agent/__tests__/skills.test.ts`（3）。

### 2. TS 工具清单（manifest）与解析
- 新增 `python-backend/scripts/dump_tool_manifest.py` → 生成 `electron/agent/tools/tool-manifest.json`：
  - `tools`: 40 个当前模型可见 schema（含 pack，已删除 4 个旧工具后；consolidated 7 个入口）。
  - `canonicalTools`: 57 个 canonical 旧工具的 schema（供 consolidated 解析后的二次校验）。
  - `consolidated`: 7 入口 / 19 action → canonical + allowed/required（来自 `tool_semantics.py`）。
- 新增 `electron/agent/tools/manifest.ts`：`resolveToolCall(name,args)`（action 校验、必填/多余字段、
  canonical schema 校验）、`manifestToRuntimeTools`。
- 重新生成 `docs/tool-migration-matrix.{md,json}`：schema 59→40 条；49,256→34,552 字符（-29.85%）。
- 测试：`electron/agent/__tests__/dispatch.test.ts`。

### 3. TS 权限运行时（迁移 `governance/permission.py`）
- 新增 `electron/agent/permissions.ts`：profile（read_only / safe_write / full_access）默认策略、
  metadata overrides / wildcard rules、`.opengis/permissions.json` persisted rule、风险规则
  （pip install / destructive code / destructive shell / external path）、
  `evaluate()` + `authorize()`（可 await 的审批回调）。
- 测试：dispatch.test.ts 内 4 项。

### 4. 地图工具 TS 原生（全部非栅格地图工具）
- 新增 `electron/agent/tools/map/nativeMapTools.ts`：21 个 canonical 原生 map 工具：
  `list_layers/get_layer/get_map_state/query_features/zoom_to_layer/remove_layer/update_layer_style/
  set_layer_label/set_layer_order/set_basemap_visibility/fly_to/set_map_camera/enter_3d_view/exit_3d_view/
  set_layer_visual_variables/highlight_features/update_legend_spec/set_categorized_style/set_graduated_style/
  set_layer_filter/add_layer(GeoJSON)`。
  - 已移植 Python display.py 的 style payload、filter、颜色 ramp 名/别名/缩放、visual-variable payload、
    graduated/categorized renderer payload、fly_to(bbox→zoom_to_bbox + set_camera)、add_layer 读 GeoJSON 路径等。
  - add_layer `.shp` 留 hybrid：TS 返回 undefined → 由 host/tool.execute（后续 Main host）走 Python；
    目前旧 Python host 仍可用。
- `electron/agent/runtime.ts` 的 `executeNativeMapTool` 改为：
  manifest `resolveToolCall`（consolidated→canonical）→ `isNativeMapTool` → `map.authorize` →
  `runNativeMapTool(canonical, args, callMap via mapChannel, workspacePath)`；
  `StartPayload` 增加 `workspacePath` 供 add_layer 等使用。
- Python 旧 host（过渡期）：`pi_bridge.NATIVE_MAP_TOOL_NAMES` 扩到上述 21 个（授权回执 allowlist 与新 TS 对齐，
  这样旧的 mock-host 测试也能通过）。
- 已过：`test_pi_tool_roundtrip`（inspect_layer/style_layer 走 TS 原生）、`test_native_map_tools_*` 等。

### 5. 删除后的测试基线
- Python：**180 passed**（原 181，删掉 1 个 subagent 测试）。
- TS：**188 passed**（17 文件；新增 skills 3 + dispatch 15；含 electron 测试）。
- `npm run typecheck`、`git diff --check` 通过。
- 重新生成 manifest/matrix 后未再动 schema。

## 下一步（继续顺序）

1. **TS native 文件/搜索工具**：read_file, write_file, edit_file, list_directory, create_directory,
   delete_file, move_file, copy_file, file_exists, list_scripts, read_script, search_files(glob/grep),
   update_user_instructions。参考 Python 的 `read_file_tool.py`(235), `write_file_tool.py`(255),
   `edit_file_tool.py`(448), `file_ops.py`(220), `glob_tool.py`, `grep_tool.py`, `script_tools.py`,
   `user_instructions_tool.py`。需保留：读前写保护（_file_state mark_file_read）、workspace 边界、
   大文件截断/图片 base64 attachment、edit 的 diff/原子批量、glob/grep 的路径边界与上限。
2. **Python 工具执行桥**（剩 ~17 个 Python 工具）：execute_code/run_script_file（PythonExecutionRuntime +
   SessionPool + auto_install + save_plot/persist）、inspect_dataset、query_artifact、csv_to_geojson、
   operation 相关（list/get/validate/run/create/edit/copy/promote）、OSM/datasource/webfetch/websearch、
   raster 3 个。当前建议：TS Main 通过本机带 token 的 WebSocket JSON-RPC 连 Python（复用现有 `/ws`
   的 `rpc.tool.execute`，需要扩展其支持 execute_code 等特殊工具 + 把 ctx.request/notify 回到 TS）；
   或新增 HTTP `/api/tool/execute`。需要处理 execute_code 内建工具函数回调（脚本里可以调 list_layers 等）：
   用 WS 双向通道，Python→TS request 交给 TS host 处理（mapChannel/permission）。
3. **Main-owned Runtime**：
   - `electron/ipc/piManager.ts`（或 electron/agent/piManager.ts + main 注册）：spawn
     `process.execPath` + `ELECTRON_RUN_AS_NODE=1` + runtime entry（dev `electron/agent/runtime-entry.ts`，
     packaged `out/agent/runtime.cjs`）；状态机 start→ready→draining→stopped/crashed，启动超时、重启预算、
     退出时取消运行/回收进程树；转发 host↔runtime frames。
   - Main IPC：`pi:send`（run.start/cancel/steer/followup/withdraw…）、事件 → renderer（新 preload 接口，
     例如 `window.electronAPI.pi.*`）；`pi:open-map-channel` 要由 renderer 用
     `window.electronAPI.openMapChannel(dispatch)` 生成 endpoint 回传 Main（目前 mapChannel 在 preload，
     旧路径是 Python 通过反向 WS RPC `rpc.agent.open_map_channel` 拿 endpoint）。
   - TS 侧 host（可在 `electron/agent/host.ts`）：
     - 构建 prompt（迁移 `prompts.py` + `factory_common.compose_system_prompt` + `skills.ts`），
       移除 load_skill/subagent/update_plan 文案；
     - transcript store（`<ws>/.opengis/contexts/<conversation>.json`，兼容旧 Python 格式
       `messages/summary/summary_cutoff`；维护 offsets、revision）；
     - 事件处理移植自 `pi_bridge._run_persistent`：model.end→pending assistant/tool 配对、
       tool.end→tool result 追加、context.compacted→summary cutoff 映射、input.consumed→追加 user 消息；
     - 发 UI 事件：需要把 runtime 帧 / AgentEvent 映射为前端 MessagePart（`event_to_message_part` 的 TS 版，
       包括 stream text part、tool part、code part、turn/stream_end、cancelled、error 等），
       通过 Main→renderer 通道发出；chatStore 的 installNotificationBridge 目前只监听 pythonClient。
     - 权限/审批：permissions.ts 已就绪；approval 需 Main↔renderer 通道（现有 ApprovalGate 经 python
       `rpc.ui.ask.confirm/approve_code` 通知；需要新增经 preload 的请求/回应）。
     - 模型配置来源：Main 的 settings.json（`settingsHandlers.loadSettings` 未导出，需 export）或 renderer
       发来的 agent 配置；不能落日志。
   - 切换：chatStore.sendMessage 从 `pythonClient.send('chat.user_message')` 切到 preload `pi.sendMessage`；
     取消/steer/followup/withdraw 同理；configureBackendAgent 的 config 仍发 Python 供 renderer side 的
     old path；新 host 要拿到 config。
   - queue/lock：旧 RpcHandler `_workspace_locks` / `_agent_queue` / SessionStore inbox 的等价物要放 Main/TS。
4. **收尾**：Python `RpcHandler` 中 agent/chat 控制面逐步退役（保留工具执行与旧版兼容测试）；
   README/docs 更新（`docs/agent-tool-layering.md`, `docs/adding-a-new-tool.md` 指向 TS manifest）；
   端到端验收：Main 启动一个 runtime PID，20 次请求同 PID；Renderer 不经 Python 完成地图样式变更；
   `run.start` 不含 api_key（理想）；Python 只收到 tool 执行请求。

## 关键文件（本轮新增/改动）
- 新增：`electron/agent/skills.ts`、`electron/agent/permissions.ts`、
  `electron/agent/tools/manifest.ts`、`electron/agent/tools/tool-manifest.json`、
  `electron/agent/tools/map/nativeMapTools.ts`、
  `python-backend/scripts/dump_tool_manifest.py`、
  `electron/agent/__tests__/{skills,dispatch}.test.ts`。
- 改：`electron/agent/runtime.ts`、`electron/agent/protocol.ts`、`electron/agent/toolRegistry.ts`、
  `electron/agent/pi.ts`、`python-backend/opengis_backend/agent/{pi_bridge,tool_packs,permission,prompts}.py`、
  `python-backend/tests/test_pi.py`、`tests/test_context_manager.py`、
  `docs/tool-migration-matrix.{md,json}`。
- 删：`python-backend/opengis_backend/tools/builtin/{subagent_tool,plan_tool,load_skill_tool}.py`。

## 2026-12-18 · Electron main 加载失败修复（ERR_PACKAGE_PATH_NOT_EXPORTED）

- 原因：`electron/agent/skills.ts` 静态导入 `@earendil-works/pi-coding-agent`（ESM-only，exports 只有 `import`），
  Electron main 以 CJS 打包后 `require()` 它 → `No "exports" main defined`。`connectionTest.ts`/`modelAdapter.ts`
  静态导入 pi-agent-core / pi-ai 也会触发同类问题。
- 修复：`electron.vite.config.ts` 的 main `externalizeDepsPlugin({ exclude: ['@earendil-works/pi-coding-agent',
  '@earendil-works/pi-agent-core', '@earendil-works/pi-ai'] })` → 把这三个 ESM 包 bundle 进 main（out/electron/main.js），
  不再 require ESM 外部包。重新 `electron-vite build` 后 out/electron 中无 `require("@earendil-works/...")`。
- 验证：`env -u ELECTRON_RUN_AS_NODE npx electron-vite dev` 后主进程已越过加载（日志出现 [loading] Python env ready），
  不再有 ERR_PACKAGE_PATH_NOT_EXPORTED。本机沙箱下 Electron renderer 因 sandbox/网络权限无法加载页面（环境限制）。
- 注意：如果 shell 里设置了 `ELECTRON_RUN_AS_NODE=1`，electron 会当 node 跑（require('electron') 返回路径字符串），
  这与本 bug 无关；验证时需先 `unset ELECTRON_RUN_AS_NODE`。
