# OpenGIS Pi Runtime · T2–T8 开发交付报告

- 基线：分支 `dev`，HEAD `e08906feb73d479f91a1849edc4a3f990a78c5a0`（基线工作区本身带有 Pi 迁移未提交修改）。
- 本轮范围：`docs/pi-runtime-development-plan.md` 的 **T2–T8**（T1 评测由另一工作流处理，本轮没有其数据）。
- 未执行 git commit / push / 打包 / build。未修改 `tmp_gif/` 或基准交接现场。
- 基线测试：Python 113 passed，前端 156 passed，`npm run typecheck` 通过。
- 本轮结果：**Python 181 passed**，**前端/Electron 170 passed（15 个文件）**，`npm run typecheck` 通过，`git diff --check` 通过。
- 本轮未实测的性能/平台目标在文末“未验证”单列，**不得把本报告视为独立验收通过**。

## 复现命令

本机项目 venv：`~/Library/Application Support/opengis/venv/bin/python`（原 venv 无 pytest；
本轮把 pytest 装到了临时目录 `/tmp/opengis-pytest`，没有改项目依赖/锁文件）。

```sh
# Python
cd python-backend
PYTHONPATH=/tmp/opengis-pytest "$HOME/Library/Application Support/opengis/venv/bin/python" -m pytest -q
# -> 181 passed, 6 warnings in ~23s

# TS 类型 + 前端/electron 测试
cd /Users/fangtianyao/code/OpenGIS
npm run typecheck
npm test        # -> 15 files, 170 tests passed (含 electron/agent/__tests__/protocol.test.ts 14 项)

# 迁移矩阵再生成（T5）
PYTHONPATH=/tmp/opengis-pytest "$HOME/Library/Application Support/opengis/venv/bin/python" \
  python-backend/scripts/dump_tool_migration_matrix.py
```

新增/重点测试文件：
`tests/test_python_execution_reliability.py`（T4，12）、`tests/test_inspect_dataset.py`（T7，16）、
`tests/test_pi_runtime.py`（T2/T3，7）、`tests/test_context_cache_artifacts.py`（T6，7）、
`tests/test_steering.py`（T8，7）、`tests/test_consolidated_tools.py`（T5，7）、
`electron/agent/__tests__/protocol.test.ts`（契约/SessionManager/工具集/原生地图/modelAdapter，14）。

## 结论速览

| 任务 | 状态 | 主要证据 |
|---|---|---|
| T2 常驻 Pi Runtime 与会话生命周期 | 已实现可测候选；**架构有偏差，详见下** | 20 次请求 1 个 PID；热请求只发 1 条 delta；崩溃后按 host 归档重建；workspace 隔离 |
| T3 原生地图工具与授权 | 第一批 10 个已 native；第二批走 host/python | 单次 `open_map_channel` 握手承载多个原生地图调用（真实 mapChannel + headless renderer） |
| T4 Python 执行可靠性/会话池 | 已实现 | 超时换代可恢复且报告 stateLost；cancel 粘滞；普通异常保留变量；池按 workspace/conv/policy 隔离、TTL/LRU |
| T5 工具语义收敛与按需加载 | 已实现并默认启用；legacy 开关可回退 | 19 个 action 全覆盖契约测试；canonical 权限评估；schema 字符数 -27.82% |
| T6 上下文/缓存/大结果引用 | 核心已实现 | 显式 context_window；压缩失败不推进 cursor；产物 ID 查询；cache usage 字段 |
| T7 inspect_dataset | 已实现 | 向量/CSV/栅格/图层四路；边界/符号链接/损坏/NoData/大 CSV/缓存测试 |
| T8 steering/follow-up/取消 | 后端+前端已实现 | queued→consumed/withdrawn/cancelled 全链路；RUN_NOT_ACTIVE；重复 inputId 去重；cancel 后可继续 |

---

## T2 · Pi Runtime 与会话生命周期

**新增**
- `electron/agent/protocol.ts`：共享 v1 Frame/Scope/Reply/Failure 契约。
- `python-backend/opengis_backend/agent/runtime_protocol.py`：Python 镜像。
- `python-backend/tests/contracts/pi-v1/*.json`：11 个共享契约样例，Python 与 TS 各自校验同一批文件。
- `electron/agent/runtime.ts`：`PiRuntime`（导入安全，不在 import 时读 stdin）；session 缓存、run 生命周期、幂等 run、按 run 串行、事件归一化。
- `electron/agent/sessionManager.ts`：sessionKey（workspaceId+conversationId）、revision、modelFingerprint、policyRevision、activeRunId、LRU 8 / TTL 15min，活动 session 不被淘汰。
- `electron/agent/runtime-entry.ts`：薄 stdio 入口（只在 stdout 写协议）。
- `electron/agent/modelAdapter.ts`：模型/流构造。
- `python-backend/opengis_backend/agent/pi_runtime.py`：`PiRuntimeClient`（单进程、NDJSON reader 线程队列、控制请求 waiter、generation、session bookkeeping、cancel 线程安全）。
- `python-backend/opengis_backend/agent/pi_bridge.py`：新增 `_run_persistent`；旧单次路径保留在 `_run_oneshot`。

**开关**
- `OPENGIS_PI_RUNTIME_MODE=persistent`（默认）| `oneshot`。只影响新任务（每次 `PiBridge.run` 读取模式）。
- `OPENGIS_PI_RUNTIME_ENTRY`（dev: `electron/agent/runtime-entry.ts`；打包: `out/agent/runtime.cjs`，`pythonManager.ts` 已注入）；`build:agent` 同时打包两个入口。
- 模型指纹不含明文 key（sha256），runtime 凭据只经私有 stdio。

**行为**
- 首轮/崩溃/模型指纹变化/策略变化/context revision 不匹配 → `reset: true` + 全量 history；热请求 `revision` 匹配 → 只发新的 user message（`messages` 长度=1）。
- run.start 幂等：活动 run 重复 start → accepted duplicate；完成 run 用 `completed` Map 回收（上限 200）。
- run.cancel 幂等；取消后发出 `input.withdrawn`（reason=cancelled）并且 runtime 进程不退出。
- 每个响应/事件带 scope（workspaceId/conversationId/runId/generation），迟到或 scope 不符的响应被丢弃。
- 上一轮未消费的 prompt/工具批次不写入 ContextManager（pairing 逻辑与旧版一致）。
- ContextManager 缓存键改为 `(规范化 workspace, conversationId)`，同名对话不同项目不再串用。
- context 持久化改为同目录临时文件 + `os.replace` 原子替换。

**测试证据（T2）**
- `test_twenty_requests_reuse_one_process_and_send_only_delta`：20 次 run，1 个 PID；首轮 payload 1 条，其余每轮 payload 均 1 条；session revision=20；offsets 40；Provider 看到完整增长历史。
- `test_same_conversation_id_in_two_workspaces_is_isolated`：同 conversation id 两个 workspace 的 provider 历史互不出现。
- `test_runtime_crash_rebuilds_from_host_archive`：kill 后新 PID，从 host 归档全量重建并成功。
- `test_revision_mismatch_triggers_single_rebuild`：人为改错 revision → 自动重建一次。
- `SessionManager`（TS vitest）：LRU、TTL、active 不淘汰、workspace key 隔离。
- `provider_and_cancellation` 旧测试已更新为“取消后 runtime 进程存活、active_run_id 清空”。

**相对方案的偏差 / 未完成**
- **偏差（重要）**：常驻 Runtime 进程由 **Python host** 拥有，而不是 Electron Main 的 `piManager.ts`。没有新增 Main-managed `electron/ipc/piManager.ts`、`rpc.agent.runtime_start` 反向 RPC、独立服务管道或 Main 的 `start→ready→draining→stopped/crashed` 状态机；取消/重启策略主要在 `PiRuntimeClient.ensure_started/_cleanup_process` 与 runtime 内。
- 因此“Main 进程监管、窗口身份/连接吊销、每次 run 经 Renderer 转发 runtime_start、Main 注入凭据”等**未实现**；这是最大结构偏差，请验收方按严重程度评估。
- 100 次打开/关闭会话的句柄/pending 计数未做专项实测；仅 SessionManager LRU/TTL 与 PID 复用测试。
- 20 次序列里只覆盖了纯文本 run；工具批次 + 热 delta 的混合压测未跑。
- 未测性能 p50 −30%（无 T1 基线数据）。

## T3 · 原生地图工具与授权

**第一批 10 个 native 工具**（固定 method 表，模型不能选 method）：
`list_layers, get_layer, get_map_state, query_features, zoom_to_layer, remove_layer,
update_layer_style, set_layer_label, set_layer_order, set_basemap_visibility`。
新增 `electron/agent/tools/map/mapTools.ts`：`NATIVE_MAP_METHODS`、`mapMethodForTool`、
`validateToolArgs`（JSON schema 子集严格校验）、`boundMapResult`（feature 数/几何/字节上限）、
`resolveNativeConsolidatedCall`（T5 合并 action → canonical native）。

**调用顺序（已实现）**
1. runtime 先按本轮 schema 二次校验参数（consolidated 先还原 canonical）。
2. runtime → host `map.authorize`：host 用 `ToolRuntime.argument_contract.prepare` 规范化，
   用同一 `PermissionRuntime.evaluate(canonical_name, args)` 决策（ASK 走既有审批回调，DENY 拒绝），
   并记录 `authorization` 摘要（run/call/tool/args/policy/workspace）；返回的规范化 args 被 runtime 使用。
3. 每 run 首次授权时 host 用 `map_route.bootstrap("rpc.agent.open_map_channel", {})` 拿一次性 endpoint（每 run 一次），
   runtime 使用现有 `PiMapClient` 连接；后续调用复用同一 socket（不重复握手）。
4. renderer 无 preload（endpoint 为空）→ host 返回 channel=legacy → 回退到 host `tool.execute` 旧 WebSocket 路径。
5. runtime 直接收到结果，做裁剪后回给 Pi；`map.applied` 事件只带 meta，不经 Python 回传整份 GeoJSON。

**测试**
- `test_native_map_tools_use_single_channel_handshake`：真实 `mapChannel` + headless renderer，两次地图调用
  （`inspect_layer(action=list)` 与 `map_view(action=get_state)`）只发生 1 次 `rpc.agent.open_map_channel`；
  renderer 收到 `rpc.ui.map.list_layers`、`rpc.ui.map.get_state`。
- `test_pi_tool_roundtrip`：`inspect_layer/list` 与 `style_layer/update` 走原生，`update_layer_style` 参数经 canonical 路径为 `{layer_id, visible:false}`。
- TS：method 表固定（不会从输入推导）、schema 校验、结果裁剪。

**未完成**
- 第二批（add_layer 标准 GeoJSON/内联、fly_to、set_layer_filter、highlight、分类分级、图例、导出等）仍走 host/Python（hybrid），
  未逐项列 direct/hybrid/python 归属表与专项测试。
- 审批拒绝时 map.authorize 不发送命令的逻辑已接入，但没有单独的“拒绝/超时/取消中写入/迟到响应”回归测试。
- 未做开发版真实地图（MapLibre store/截图）验证；未测 p95 −20%。
- 地图通道超时后 `effect=unknown` 已返回给模型，但“回执丢失后查询现态再决定”的恢复编排未实现。

## T4 · Python 执行可靠性与会话复用

**改动**
- `execution/executor.py`：
  - 新增 `terminate_child(reason)`（只杀当前代，generation+1，重置队列）、`cancel_run()`（粘滞取消该 run 的后续启动）、`close()`、`is_usable()`、`configure_run(...)`（租约重绑回调/超时/工作目录）。
  - reader 线程捕获自己的 `(proc, generation, msg_queue)`，冷却后的迟到 stdout/done 被 generation 守卫丢弃。
  - `_recv` 超时：`terminate_child("timeout")` 后抛 `ExecTimeout`（不再调用旧的 interrupt→永久取消）；下一次显式调用可重新拉起子进程。
  - 异常类型带 `code`：`EXEC_TIMEOUT / CHILD_DIED / CANCELLED / …` 与 `state_lost`。
- `execution/python_execution.py`：把 executor 异常翻译成 JSON `{success:false,error:<CODE>,stateLost,retryable}`；
  普通 Python 异常仍是 `PYTHON_ERROR` 且保留变量；自动安装/重试逻辑保持。
- `loop/types.py` `CodeExecResult` 增加 `error_code/state_lost/generation`。
- 新增 `execution/session_pool.py`：`PythonSessionPool`（默认 max_idle=2、TTL=600s，`OPENGIS_PYTHON_POOL*` 可配、
  `OPENGIS_PYTHON_POOL=0` 关闭）、`SessionPoolKey=(workspace, conversation, python_executable, env, policy_fingerprint, profile)`、
  `PooledExecutorLease`（`cleanup()`=释放回池）、`build_pooled_executor`。
- `factory_common.py`：pool 仅在“有 workspace + conversation id、非子代理、未显式关闭”时启用；每轮 lease 重绑
  listeners/timeout 并 `send_tools`（旧工具闭包被新 run 的 guarded_tool 覆盖）。失败/取消的执行器释放时被丢弃。

**测试（12 个，见 test_python_execution_reliability.py）**
- 赋值 → `sleep` 超时 → 报 EXEC_TIMEOUT/stateLost/retryable，`_proc is None`，generation 增加；下一次调用新 child 成功且旧变量不存在；
- PythonExecutionRuntime 结构化 EXEC_TIMEOUT 内容；
- 普通异常保留 child 与变量；
- cancel 后不可复活（写 marker 的文件未被创建，后续调用仍 CANCELLED）；
- 池内同 key 复用 child（`proc` 相同、变量共享）、不同 workspace 隔离、TTL 只清 idle、LRU 上限、取消的 lease 被丢弃、对话重置只影响该 workspace。

**未完成 / 未验证**
- 未测 RSS 监控/超限淘汰、变量摘要 API（当前未提供“只回传名称类型 shape”的摘要工具）。
- 未测 Windows 进程树终止（本机 macOS/POSIX 实测）。
- 跨三轮“读一次源文件 → 计算 → 导出”只读一次的端到端演示未做（池复用与变量保留已有测试）。
- 解释器/依赖环境/权限切换时池的失效路径已有 fingerprint 逻辑与单测，但无真实切换 E2E。

## T5 · 工具语义收敛与按需加载

**交付**
- `agent/execution/tool_semantics.py`：`CONSOLIDATED_TOOLS`（7 个入口 / 19 个 action）、字段白名单与必填校验、
  `resolve_consolidated_call`（在权限/参数校验/记账之前还原 canonical）、`CONSOLIDATED_REPLACED`、`consolidated_tools_enabled()`。
- `tools/builtin/consolidated_tools.py`：`inspect_layer / map_view / style_layer / render_thematic / raster / search_files / operation`
  7 个 `@tool`（group=core，扁平 action 判别字段，严格二次校验）。
- `agent/execution/tool_runtime.py`：execute 入口先解析合并 action；权限、argument contract、结果 metadata 都以 **canonical** 名执行。
  `validation_schemas` 与暴露给模型的 `tool_schemas` 分离。
- `factory_common.py`：启用时从模型 schema 隐藏 canonical 旧工具（Python 脚本/历史调用用的 callables 仍保留）；
  `OPENGIS_CONSOLIDATED_TOOLS=0` 可回退到拆分模式（此时隐藏合并工具）。
- `docs/tool-migration-matrix.md` / `.json`（含 schema_stats）：由 `python-backend/scripts/dump_tool_migration_matrix.py`
  从真实 `ToolRegistry` 生成。
- schema 预算（实测字符数，非 tokenizer）：63 → 44 条 schema；52,849 → 38,145 字符，**-27.82%**（目标 ≥20%）。
  注意：这是序列化字符数估算，没有跑真实模型 A/B，也没有 test 首轮 schema token 的精确计数。

**测试**
- 19 个 action 全部能解析到真实注册的 canonical；非法 action/缺必填/多余字段拒绝；
- 默认启用时合并工具在模型 schema 中、canonical 被隐藏；旧名仍在 tool_callables；
- legacy 开关恢复拆分；
- 权限测试：对 canonical `update_layer_style` 设 DENY 后调用外层 `style_layer(action=update)` 被拒且无执行；
  同一外层名字的 `inspect_layer(action=list)` 走 canonical `list_layers` 成功；
- 矩阵 JSON 与 registry 一致性。

**未完成**
- 无真实模型 A/B（首轮 schema token/调用错误率/额外 load_tools 轮数/成功率），没有把“合并后模型选择质量”验证。
- `load_tools` 延迟加载沿用旧实现（8-12 常驻/25-35 全展开目标只测了 schema 体积，没有精确常驻数量目标断言）。
- 个别 action 的语义等价位（例如 `map_view.fly_to` 参数）只做透传，没有逐项与旧工具输出做等价对比断言。

## T6 · 上下文、Prompt Cache 与大结果引用

**已实现**
- 显式上下文窗口：`agent_options.context_window`（1024..10_000_000）在 `rpc/handler.py` 白名单；
  `electron/agent/modelAdapter.ts` 优先使用它，未知模型默认 128000 并标记 estimated，`maxTokens` 超窗自动收敛；
  `model_fingerprint` 包含 context_window/温度等；`settingsStore.model.contextWindow` 已增加并随 `agent_options` 发送。
  （未加 Settings UI 输入框、未加入模型预设/导入导出结构。）
- prompt 稳定前缀：persistent 路径把 system 分成 stable `systemPrompt` 与每轮 `dynamicSystem`（项目记忆/map_confirmation），
  dynamic 作为带标记的 system message 在每轮替换（不进入 transcript offset）；旧稳定前缀未改。
- 压缩失败路径（`electron/agent/compaction.ts`）：
  - 摘要生成抛错包装为 `CONTEXT_COMPACTION_FAILED`；空摘要抛出且**不推进 cutoff**；
  - 无合法切点/超窗时先做有界的单条内容收缩（保留首尾+显式截断标记），仍放不下返回 `CONTEXT_TOO_LARGE` 可操作错误；
  - `shouldCompact` 为 false 但已超窗时同样走收缩；
  - 关闭自动压缩不创建新摘要（既有行为）；已有 summary 仍参与恢复。
- 用量：`prompt_tokens` 含 input+cacheRead+cacheWrite，额外保留 `cache_read_input_tokens / cache_creation_input_tokens /
  input_tokens / output_tokens / raw_usage`；`_emit_usage(kind='compaction'|'business')` 走 telemetry，含 model/protocol/schemaFingerprint；
  `RunArchive.record_llm_usage` 的 cached 统计读取 cache_read_input_tokens；`llm_usage.jsonl` 已能区分 kind（记录在 telemetry）。
- 大幅工具输出：`ToolOutputRuntime` 写入 `.opengis/tool-output/…` 时生成 `a_…` artifact id，
  写入 `.opengis/artifacts.jsonl` 并在截断说明与 metadata 给出 artifact_id。
- 新工具 `query_artifact`（`tools/builtin/artifact_tools.py`）：按 id 在**当前 workspace** 索引查找；
  校验真实路径在工作区内；支持 fields 白名单、offset/limit(≤500)、GeoJSON bbox 过滤、文本按行分页；
  缺失/过期返回 `ARTIFACT_EXPIRED`。
- `context_persistence.save_context` 改为同目录临时文件 + os.replace。

**测试（test_context_cache_artifacts.py 7 项 + TS modelAdapter 2 项）**
- workspace 级 context cache 隔离；原子 save/roundtrip；context_window 白名单；usage cache 字段；
- 超长输出产生 artifact_id 且 notice 里可读、query_artifact 分页可查；fields 白名单+bbox 过滤+缺失返回 ARTIFACT_EXPIRED；
  越界 artifact 路径拒绝；
- buildModel：explicit 4096 生效、maxTokens<window、estimated 标记。

**未完成**
- 未测真实“同任务两次压缩 → 落盘 → 销毁 runtime → 恢复 → 再问”的 E2E；没有实际发出请求的结构快照比对。
- `CONTEXT_TOO_LARGE` 与一次有界恢复有单测/实现，但未对真实 provider 的溢出错误做 live 验证。
- `query_artifact` 未接入 `ToolRuntime` 的「仅暴露字段」强约束（工具返回在 bound 之内），也没有过期时间淘汰策略（只按“索引里找不到”报过期）。
- 未将 context_window 放入模型预设/导入导出/任务快照。
- Prompt cache 的 Provider 强制合并 system 限制未记录/验证；未提交脱敏请求结构。

## T7 · inspect_dataset

**实现（`tools/builtin/inspect_dataset.py`，纯函数 + @tool）**
- 参数：`source`（路径或 `layer:<id>` / `artifact:<id>`）、`path/layer_id/artifact_id` 三选一互斥、
  `layer`、`mode=metadata|sample|full`（默认 sample）、`sample_size` 1..10000（默认 1000）、`fields` 白名单、
  `include_preview`（默认 false；最多 3 行，仅白名单字段）、`seed`。
- 读策略：SHP/GPKG/GeoJSON 用 Fiona（schema、CRS、bbox、bounded sample、validity with shapely、nullRate、数值统计），
  多图层没有 `layer` 时返回 `layer_required` 候选；SHP 缺 .dbf/.shx → `missing_shapefile_sidecar`；
  CSV 流式检测编码（UTF-8/BOM/gb18030/cp1252/latin-1）、分隔符、类型、nullRate、坐标候选（只给证据，不猜 EPSG）；
  GeoTIFF 用 rasterio 元数据 + 有界窗口；full 模式分块统计；跳过 NaN/Inf/NoData，全无效波段输出 stats=null + warning；
  含地理坐标/无 CRS 的明确 warning，不把度当米。
- 安全：拒绝远程 URL/GDAL VFS 前缀；按真实路径（resolve symlink）校验 workspace 边界；不跟随外部符号链接。
- 缓存：键含隔离域/规范路径/大小/mtime/关联 shp 版本/检查参数/算法版本；修改文件自动失效；权限仍在工具入口前检查。
- 图层来源：`layer:<id>` 走已授权 `rpc.ui.map.get_layer` + `query_features(limit=...)` 分页抽样，不把整层复制到 Python。
- 工具 pack=`data`，触发词包含“数据/检查/字段/CRS/缓冲/buffer/采样”；prompt 的 GIS 示例改为先 inspect_dataset 再缓冲。

**测试（16 项，test_inspect_dataset.py）**
三点 GeoJSON 契约、无 CRS 不猜、无效/混合/空层、非 UTF-8 CSV+坐标证据+字段白名单预览、metadata 不报精确计数、
多层 GPKG、缺 sidecar、NoData 栅格+全无效波段、损坏文件/远程 URL、符号链接越界、20 万行大 CSV 截断、
缓存命中/写后失效、artifact source、地图图层抽样只走 get_layer+query_features(limit)、pack 触发、非法参数。

**未完成 / 未验证**
- 未做 100 万行 CSV/大栅格 RSS 峰值与耗时的实测（仅 20 万行 + max_scan_rows 截断断言）。
- full 模式取消、进度报告未接 UI；artifact_id source 的过期语义由索引缺失近似。
- 未接“内存图层写入写回后失效”的 revision 事件失效（当前内存图层不走该缓存）。

## T8 · Steering / Follow-up / 取消 / 运行状态

**后端**
- `rpc/handler.py` 新增：`rpc.agent.steer`、`rpc.agent.follow_up`、`rpc.agent.input.withdraw`、`rpc.agent.runtime.status`。
  `steer/follow_up` 在活动 run 上通过 `PiRuntimeClient.control_request` 等 runtime ack：
  `{ok:true,status:'queued',input_id}` / `{ok:false,status:'not_active',error:'RUN_NOT_ACTIVE'}`。
- runtime：`agent.steer` → `agent.steer(AgentMessage)`，`agent.follow_up` → `agent.followUp(...)`，
  agent 的 message_start 命中 inputId → `input.consumed`；`input.withdraw` 通过 clearAllQueues 后按原顺序重建其余输入；
  重复 inputId（pending 或已消费）返回 duplicate；cancel 时清空 SDK 队列 + `agent.abort()`，finishRun 对未消费输入发 `input.withdrawn`。
- `PiBridge` 在 input.consumed 时把纠正/追加的 user 消息写入 ContextManager（逐条一次），并通过
  `ctx.notify("rpc.ui.agent.input", {status,inputId,mode})` 通知前端。
- cancel 仍走 `rpc.agent.interrupt` + `PiBridge.interrupt()`（同时 `client.cancel_active()`）；取消后 runtime 存活，下一次 run 可继续。
- 所有输入消息带 inputId；host `expected_revision` 可选校验（不匹配 REVISION_MISMATCH）。

**前端**
- `src/stores/chatStore.ts`：新增 `pendingInputs`（pending/consumed/cancelled/failed）、`runStates`（按 conversationId 的
  idle/running/cancelling）、`submitRunningInput(text, mode)`、`withdrawRunningInput(inputId)`、`dismissPendingInput`；
  `setActiveConversation` 同步该会话的 isStreaming/isCancelling；`setStreaming` 更新 runStates。
  `submitRunningInput`：成功才回显用户消息（一次）+ pending 条目；RUN_NOT_ACTIVE 时自动作为普通新请求 `sendMessage`。
  通知桥接 `rpc.ui.agent.input` 更新 consumed/cancelled。
- `src/features/chat/components/ChatComposer.tsx`：忙碌且有输入时显示“纠正当前任务 / 完成后继续”两个按钮（保留停止按钮）。
- `src/features/chat/ChatView.tsx`：中英文按钮、pending 输入条（状态、撤回 ×）；`isBusy` 优先取该会话 runState。
- `src/i18n/{en,zh}.ts` 同步新增文案。

**测试（test_steering.py 7 项）**
steer 在下一次安全边界被消费（provider 第二次请求包含纠正文本）；无活跃 run 返回 RUN_NOT_ACTIVE；
重复 inputId 只消费一次；follow_up 在当前回答后继续；未消费输入可撤回且不进入下一次请求；
取消释放锁且之后新请求正常；取消清空 pending steer 不出现在 provider 历史。

**未完成 / 未验证**
- 未实测“缓冲500→改成300且仅高速→导出”完整场景，仅验证了 steer/followup 流程级契约。
- 前端：切换会话时后端事件仍按 activeConversation 落 part（旧行为未重构），因此“后台会话运行中切换查看”仍可能显示错位；
  runStates 只做到 per-conversation 存储/切换恢复，未把所有流事件按 conversationId 归并。
- 未显示耗时/预算/上下文占用/压缩事件/Python 环境变量摘要等 UI 面板。
- 未测取消 p95 <500ms、审批中纠正、压缩中取消、工具批次中取消、重连等场景的 UI 层。
- `input.withdrawn` 前端仅把条目设为 cancelled；未把“未执行消息”文本做额外列表展示。

---

## 已知风险 / 验收提示

1. **T2 的最大偏差是运行时由 Python host 启动而非 Electron Main 监管**；若此项为硬性阻断，需要额外集成阶段。
2. `OPENGIS_CONSOLIDATED_TOOLS` 默认开启，模型可见工具名已从旧名切换到合并名；旧历史/脚本仍可调用旧名。
   真实模型选工具质量没有 live A/B。
3. 并发：runtime 一次只接受一个 active run（第二个 run.start 返回 RUN_BUSY retryable）；当前 RPC handler 的 workspace lock 也基本串行。
   多会话并发执行未验证。
4. 本机为 macOS + Node v22.23.1（`.nvmrc` 为 24）+ Electron 45.8.1；未在 Windows/Linux 跑过，进程树终止分支未实测。
5. 项目里同期出现了 `benchmarks/` 与 `tests/test_bench_agent.py`（非本轮创建）；未改动、未把它计入本轮结果或 pytest 收集数量。
6. 本轮没有打包、截图或 MapLibre 真机验证；所有结论以自动化测试/真实子进程（Pi runtime、Python 子进程、mapChannel）为证据。
