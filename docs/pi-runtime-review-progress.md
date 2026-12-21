
> 2026-12-18 复验反馈（`pi-runtime-revalidation-2026-12-18.md`）的处理见 `docs/pi-runtime-revalidation-progress.md`。
# Pi Runtime 评审反馈处理进度（2026-12-18）

对应文档：`docs/pi-runtime-review-and-roadmap.md`（评审日期 2026-12-18）。
本轮按评审的 P0/P1 顺序先修了 **R03、R04、R01、R11**，并补了回归测试。

| 编号 | 状态 | 本轮改动 |
| --- | --- | --- |
| R01 统一授权 | 部分完成（核心边界已换） | 见下 |
| R02 取消/超时 | 主要完成 | 见下（Windows 未验） |
| R03 崩溃后 RUN_BUSY | 完成 | 见下 |
| R04 跨会话消息/控制/终态 | 部分完成 | 见下 |
| R05 TS 运行归档/检查点 | 主体完成 | TS RunStore 写 Python 兼容 archive；检查点保存 |
| R06 Python Host 缓存/租约 | 完成主体 | 去缓存、每请求建 host/还租约 |
| R07 地图写操作防重 | 部分完成 | call identity+去重缓存+effect 标记 |
| R08 工具清单一致性 | 部分完成 | 契约测试 + 修 nativeTools 漂移 |
| R09 制品隔离 | 部分完成 | 会话归属校验 + 统一查找 + 边界 |
| R10 压缩/Prompt Cache | 部分完成 | 请求结构稳定/前缀测试 |
| R11 inspect_dataset mode | 完成 | 见下 |
| R12 能力对照 | 完成（文档） | ts-migration-capability-matrix.md |

## Round 2（2026-12-18，继续按文档）: R02 + R06

### R02 取消 / 超时 / 资源释放（主要完成）
- **在途调用登记**：`piHandlers` 维护 `activePythonCalls: Map<runId, Map<callId, AbortController>>`；
  `host.sendCancel()` / `handleRuntimeCrash()` 调用 `deps.cancelPythonTools(runId)`。
  `cancelPythonTools` 先 POST Python `/api/tool/cancel {run_id}`，再 abort 对应的 HTTP fetch（辅助）。
- **Python `/api/tool/cancel`**（executor token 鉴权）：按 run_id 找 `_ACTIVE_TS_CALLS`，调用
  `host.executor.interrupt()` → `cancel_run()` → `terminate_child("cancelled", hard=True)` **立即 SIGKILL 进程组**
  （之前要等 2s kill_grace，睡眠中的 child 会先完成写入）。同时把 run_id 加入 `_CANCELLED_RUN_IDS`：
  **该 run 之后的新 execute_code 直接 409**（取消是 sticky 的；新 run 有新 runId）。
- **超时**：host 把 `options.code_timeout` 通过 pythonToolCall meta 传入 `/api/tool/execute` 的 `code_timeout`，
  Python 侧写入 ctx.meta.agent_options → build_pi_tool_host 的 `exec_timeout` → SubprocessPythonExecutor 真正生效。
- 超时只杀当前 generation：下一次调用新 child 得到 `stateLost` 提示；普通 Python 异常保留变量（已测）。
- **Python 端变量跨请求保留修复**：`send_tools()` 在同工具名的 warm pooled executor 上不再 `_initialize_namespace()`；
  `_initialized_tool_names` 跟踪；terminate_child 清空。否则每次新 host build 都会重发 init 抹掉 namespace。
- **取消时清理**：请求结束（finally）总是 `host.executor.cleanup()`（还租约）；cancelled executor `is_usable()=False`
  → pool._drop_locked 销毁；下次 acquire 新 child（变量丢失的语义）。
- 发现并绕过一个 macOS CPython + PROJ 的问题：pyproj 第一次在 worker thread 使用时，之后 `subprocess.Popen`（fork）
  segfault（child rc -11）。在 server lifespan 主线程里 warm 一次 pyproj CRS（from_user_input/to_epsg/is_geographic/axis_info）
  后恢复正常（已用测试顺序验证）。
- 测试（`test_ts_tool_executor.py`，+3 共 8）：cancel 停止 2s 后要写的文件（等待 2.4s 无文件）、cancel 后同 run 再调用 409；
  短超时（1.2s）失败 → 下一次 print(x) NameError → 再下一次 42；普通异常后变量仍可用。

### R06 Python Host 缓存 / 解释器租约（主体完成）
- 删除 `_TS_TOOL_HOSTS` 的外层缓存与 `_get_ts_tool_host`；改为每次请求 `_build_ts_tool_host(...)`（新 ctx / 新 host），
  在 finally 里 `host.executor.cleanup()` 把 lease 还回 `PythonSessionPool`。
  - 池 key 已包含 workspace / conversation / env fingerprint / policy_fingerprint / profile → 隔离保持；
  - 租约每次 acquire 会 bind 新的 callback/权限/超时/目录；
  - 变量由池内 executor 保留（同会话跨轮）；cancelled/timeout executor 被池丢弃。
- 测试覆盖：跨请求变量保留（`test_normal_exception_keeps_variables_for_next_call` 等）通过；取消后池丢弃。

### 仍未做（R02/R06 残余）
- Windows 进程树未验证；`_CANCELLED_RUN_IDS` 仅内存（重启后清空）；
- 取消时「side effect 未知」未建模；重复取消只产生一次终态依赖 host.finalized 守卫，未单测；
- 池 TTL/容量/窗口关闭等清理场景已有旧池测试，但新 TS host 入口侧未单测。

## Round 3（2026-12-18）: R05 RunStore + 检查点

- 新增 `electron/agent/runStore.ts`（TS）：按旧 Python RunArchive 布局写 `<ws>/.opengis/runs/<run_id>/`：
  `meta.json`（原子 tmp+rename；run_id/status/prompt/model/created_at/finished_at/tool_call_count/
  message_part_count/risky_ops/error …）、`tool_calls.jsonl`、`message_parts.jsonl`、`events.jsonl`、
  `steps.jsonl`、`artifacts.jsonl`、`llm_usage.jsonl`、`final_answer.md`。
  - 旧 Python `rpc.runs.list/get` 仍能读取（同一目录/字段），不需要双写另一套格式；
  - 错误记录在 `RunStore.errors`（不隐藏 IO 失败）。
- `AgentHost` 集成：
  - startRun 时 open（runId/prompt/model）；每次 emit message part 时 record（`emitPart`）；
    model.end 记录最终 text & usage；tool.start/tool.end 记录 running / completed·error tool_calls；
    finalize/crash/fail 时 `runStore.close(status,{error,finalAnswer})`。
  - 检查点（R05 的“成功摘要/配对工具结果后才推进”部分）：`saveSession` 返回 boolean 并记录 `persistError`；
    `recordToolTurn`（全部配对完成）后立即 saveSession（checkpoint）；`context.compacted` 应用前先保存
    session，失败则回滚 summary/cutoff（不提前推进边界）。
- 测试：host.test 断言 archive 存在、meta 状态 success、message_parts 有 turn+text、tool_calls 有 execute_code completed。
- 仍缺：磁盘失败的显式 UI 提示与重试入口；CheckpointStore 独立文件/cutoff 恢复走查（连续压缩两次→销毁 runtime→恢复）
  未有专门测试；旧 Python RunArchive 写路径（runs 相关 rpc 的旧控制面）已不再由新 host 使用。

## Round 4（2026-12-18）: R08 工具清单一致性（部分）

- 新增 `electron/agent/__tests__/manifestConsistency.test.ts`（6 项）作为契约测试：
  - visible tools 唯一、均能解析到 canonical/consolidated schema（code-only 的 execute_code/run_script_file 单列豁免）；
  - 19 个 consolidated action 的 canonical 存在、allowed 属 canonical parameters.properties、required ⊆ allowed 且 ∈ schema.required；
  - `nativeTools` 必须等于 `isNativeMapTool || isNativeFileTool` 的 canonical 集合；
  - 已删工具（subagent/update_plan/load_skill）不在 manifest/matrix；
  - docs matrix 的 consolidated_actions 与 manifest 完全一致；
  - resolveToolCall 保留 falsy：style_layer update opacity:0 → canonical args.opacity===0 且未出现未传字段。
- 测试暴露并修复的漂移：`tool-manifest.json.nativeTools` 里还列着 3 个当前 profile 不暴露的 3D 工具
  （set_map_camera/enter_3d_view/exit_3d_view）→ `dump_tool_manifest.py` 生成时按 canonicalTools 过滤；重新生成 manifest。
- `ToolManifest` TS 类型补上 `nativeTools: string[]`。
- 未做：docs matrix 的 counts 仍是旧值（default_visible 30 vs manifest 40 等）—— 该矩阵由旧 Python 生成器产出，
  尚未用 manifest 重新派生；「按需启用仅本次运行有效」的约束未测；「每类写动作拒绝测试」沿用既有 dispatch 测试。

## Round 5（2026-12-18）: R09 制品隔离 / 越界（部分）

- 新增 `python-backend/opengis_backend/tools/artifact_access.py`：`find_artifact` / `artifact_owner` /
  `artifact_shared` / `artifact_authorized` —— `query_artifact` 与 `inspect_dataset` 共用同一索引查找。
- 归属：`ToolOutputRuntime(conversation_id=...)` 在写 artifacts.jsonl 时把 `metadata.conversation_id` 记下来
  （factory_common 从 ctx.conversation_id 传入）；`query_artifact` / `inspect_dataset` 若发现 artifact 的 owner
  与当前 ctx.conversation_id 不一致 → `ARTIFACT_NOT_AUTHORIZED` / `artifact_not_authorized`；
  `shared: true` 或没有 owner 的旧 artifact 仍按 workspace 可见（兼容旧数据）。
- 边界：offset > total 时返回 `invalid_artifact_query`（JSON/GeoJSON 与文本两条路径）；
  跨项目 artifact id → `ARTIFACT_EXPIRED`（workspace 索引本就隔离）；路径逃逸沿用原校验（已有测试）。
- 新测试 `python-backend/tests/test_artifact_isolation.py`（6）：同项目跨会话拒绝、shared/legacy 可见、
  跨项目/无效 id EXPIRED、offset 越界拒绝 + 分页/fields 结果、inspect_dataset 跨会话拒绝、
  ToolOutputRuntime 记录 owner 并可被同会话查询。
- 未做：流式 JSON 解析/分页索引（现仍整体读入）；大文件峰值内存/读取量测量；ARTIFACT_SHARED 的写入口。

## Round 6（2026-12-18）: R07 地图写操作防重（部分）

- `mapChannel.ts`：新增 `MapCallIdentity {runId,generation,callId,seq}`；请求行变成 `{method,params,call}`。
  - `openMapChannel` 按 `runId|callId|seq` 缓存已完成结果（成功 value / 失败 error，容量 2000 后清空）——
    重复投递同一调用返回原结果，**不会再次 dispatch**（写操作不重复执行）。
  - `PiMapClient.request(endpoint,method,params,call?)` 带上 call；新增 `lastEffect: 'none'|'unknown'|'done'`：
    发送前 none，写入 wire 后置 unknown（已发送未确认），收到回复后 done。
- `runtime.ts` 的 native map dispatch 为每次 canonical 调用生成 `{runId, generation, callId, seq}`（每次 callMap 自增）；
  catch 里按 `mapClient.lastEffect` 决定报 `effect:'unknown'` 还是 `'none'`（不再一律 unknown）。
- 未做：真实 Electron 窗口 reload/断连场景验证与截图；写后断连“不自动经其他路径重试”的保证（当前无 legacy fallback，
  只有 direct 路径自己）；renderer 侧 dispatch 的 call 参数透传（`openMapChannel` 现在把第三参 call 传给
  dispatch，但调用方 handler 未使用）；「未发送/已发送未确认/已完成」的持久化审计记录。
- 测试 `mapChannel.test.ts`（3）：同一 call 身份重复发送只 dispatch 一次且同结果、不同 seq 是不同调用；
  失败调用重复返回同 error 不再 dispatch；close 后请求报 Map channel closed、effect none、无重发。

## Round 7（2026-12-18）: R10 请求结构验证（部分）+ R12 能力对照表

### R10（部分）
- 新增 host.test 用例「R10: system prompt and tool order stay stable across turns; message prefix is append-only」：
  同一 workspace/conversation 两轮请求（mock OpenAI provider 抓 body）：
  - `messages[0]` 都是 system，且两轮内容逐字节相同；
  - `tools` JSON 序列化逐字节相同（顺序稳定）；
  - 第二轮 messages 的前缀与第一轮 messages 完全一致（prefix-cache 友好），并包含新 user 输入。
- 未做：真实供应商（含 cache 统计）验证；切换模型；超大单条输入；摘要失败；无统计时「不可观测」标注；
  `dynamicSystem`（动态地图信息/项目记忆）目前恒为空数组，未实际放入可变部分。

### R12
- 新增 `docs/ts-migration-capability-matrix.md`：旧入口 → 新入口 → 产品决定 → 测试 → 迁移方式的逐项对照
  （对话、工具 schema/调度、地图/文件原生工具、Python executor、权限/审批、上下文/压缩、归档、控制命令、附件、
  skills、删除项、测试连接、待确认项 title/memory、保留的 Python rpc: user_skill/operations/code runner/debug）。
- 明确：删除 run_subagent/run_subagents/update_plan/load_skill、queue/inbox/sessions 控制面、replay；
  待产品确认：LLM 标题生成、项目记忆注入。

## Round 8（2026-12-18）: R01 作用域测试补强 + R10 切模型覆盖

- 新增 `electron/agent/__tests__/authScope.test.ts`（3 项，无 runtime 的 AgentHost 替身）：
  - 无 active run 时 `tool.execute` → 返回 run_not_active 且 **pythonToolCall 零调用**；
  - 无 active run 时 `tool.authorize` / `map.authorize` → 均返回 RUN_NOT_ACTIVE error；
  - 旧 generation（stale）帧被忽略（无 response、零执行）。
- R10 测试追加「切换模型」：第 3 轮改用 mock-2 → `run.start.payload.reset === true` 且 modelFingerprint 与上一轮不同
  （cold reset，不复用旧 warm session）。
- 未做：R01 策略输入（role/禁用清单/confirm 设置）接线；审批拒绝零执行的 host 级单测；
  R10 超大单条输入/摘要失败/无统计标注。

## Round 9（2026-12-18）: R01 「确认设置」接线

- `host.ts` 新增导出 `buildRunPermissionRuntime(options, workspacePath, approvalCallback)`：
  - `options.confirm !== false` → 照常绑定 approvalCallback（走 Renderer ApprovalGate）；
  - `options.confirm === false` → **不绑定** approvalCallback（复刻旧 Python `_execute_agent_queue_item` 中
    `if options.get("confirm", True): ctx.meta["_approval_callback"] = ...` 的语义）→ ASK 决策直接进入 host 的
    `action !== 'allow'` 分支 → permission_required 被拦，不弹审批（与 i18n 文案一致：关闭后需审批的操作被阻止）。
  - `policyRevision` 在 confirm=false 时追加 `:confirm-off` → 切换确认设置会触发 fingerprint 不匹配 → cold reset。
- 测试 authScope +1：confirm=true 时 delete_file(ASK) 走 callback→allow；confirm=false 时 authorize 返回 ask 且 callback 未被调用。
- 未做：角色/禁用清单（产品目前只有单一 gis-build profile，无对应设置）、3D 开关（manifest 无 3D 暴露工具）、
  审批拒绝零执行的 host 级单测。

## Round 10（2026-12-18）: R04 审批按会话 + 纠正输入使旧审批失效

- `host.askApproval` 的 `rpc.ui.ask.confirm` / `rpc.ui.ask.approve_code` 参数新增
  `conversation_id`（confirm 分支也补了 `run_id`）——渲染端可按会话归属展示。
- `ActiveRun.cancelApproval` + `askApproval` 改为 `Promise.race([requestRenderer, cancelled])`：
  `input.consumed`（steer/follow-up）到达时取消该 run 尚未回答的审批（resolve `{approved:false}` → deny），
  旧参数不会再执行。`input.withdrawn` 未处理。
- 测试 authScope +1（用 fake activeRun + pending requestRenderer）：pending 审批在 input.consumed 后 resolve 为 deny，
  cancelApproval 复位。
- 仍未做：渲染端 ApprovalGate 本身没按 conversation 过滤（只把 conversation_id 传过去了）；
  审批拒绝零执行的 host 级端到端测试；修正输入后新参数审批。

## Round 11（2026-12-18）: R10 超大单条输入 + 空摘要守卫

- host.test 新增：50,000 字符单条 user message → startRun 成功、provider 收到全文（含 HUGE-END）不崩溃。
- authScope 新增：`context.compacted` 空摘要（空白串）被忽略（summaryCutoff 不变）；有效摘要才推进 cutoff。
- 全量：TS 218 passed / 24 文件。
- 仍属人工/环境验证项：真实供应商 cache 统计、无统计时「不可观测」标注 UI、Windows、真实 Electron 桌面联调。

## 评审条目总览（截至本轮）

| 项 | 状态 |
| --- | --- |
| R01 | 主体完成（独立凭据、签名 auth、回调租约、作用域复检、confirm 设置；角色/禁用清单产品无此设置） |
| R02 | 主体完成（取消贯通、硬杀进程组、timeout 透传、变量语义）；Windows 未验 |
| R03 | 完成（generation 崩溃恢复、stale 帧忽略、回归测试） |
| R04 | 主体完成（run→conversation 路由、outcome、控制按会话、审批带 conversation、steer 使旧审批失效）；渲染端未按会话过滤 |
| R05 | 主体完成（TS RunStore 同布局、检查点保存/回滚）；磁盘失败 UI 未做 |
| R06 | 主体完成（去 host 缓存、每请求还租约、池保留变量） |
| R07 | 部分（call identity、去重缓存、effect 状态）；真机 reload/断连未验 |
| R08 | 部分（契约测试 + 修 nativeTools 漂移）；matrix counts 未重派生 |
| R09 | 部分（会话归属、共享查找、offset 越界）；流式 JSON/内存测量未做 |
| R10 | 部分（请求结构稳定/前缀、切模型、超大输入、空摘要）；真实 cache 统计未做 |
| R11 | 完成（inspect_map_layer mode + 测试） |
| R12 | 完成（capability matrix 文档） |

## R01 已做

- **独立执行凭据**：`pythonManager` 在 spawn 时用环境变量 `OPENGIS_EXECUTOR_TOKEN` 注入一个只属于 Main 的随机 token
  （`getExecutorToken()`，不经 preload / IPC / 渲染层；不再把 renderer 的 `WS_TOKEN` 当执行 token）。
  `server.py` 的 `EXECUTOR_TOKEN = os.environ.get("OPENGIS_EXECUTOR_TOKEN") or random`；`/api/tool/execute` 校验
  `X-Opengis-Token == EXECUTOR_TOKEN`（WS token 会被 401 拒绝）。
- **逐调用签名**：新增 `electron/agent/executionAuth.ts::buildExecutionAuth`（HMAC-SHA256，secret=executor token）。
  签名材料 = `runId|generation|callId|name|policyRevision|argsDigest|issuedAt|expiresAt`；`argsDigest = sha256(JSON.stringify(args))`，
  `argsJson` 随请求发送供 Python 比对（`json.loads(argsJson) == body.args`）。
  Python `_executor_auth_error()` 校验：缺 auth / 过期 / issuedAt 未来 / TTL 过长 / name 不一致 / args 被改 / digest 不符 /
  HMAC 不符 / 重放（`runId:callId:argsDigest` 在有效期内只能一次）→ 403。
- **删除运行时替换 evaluate 的做法**：删掉 `_execute_with_ts_authorization`（临时改共享 permission 对象）；
  `ToolRuntime.execute(..., preauthorized: bool=False)` 显式跳过顶层这一次权限评估（`enforce_permissions` 也按 False），
  execute_code 内层 `guarded_tool` 照常 `evaluate`，ASK → `approval_callback` 仍绑定（`_make_ts_approval_callback` 总是设置）。
- **回调租约化**：去掉全局 `_TS_CALLBACK` + 全局 callbackToken；`piHandlers` 每次 pythonToolCall 生成随机
  callbackToken → `callbackLeases{token → {expiresAt, runId}}`，请求结束即删；callback server 校验 token 存在/未过期、
  且 `host.activeRunId === lease.runId`。Python 侧回调 lease 通过 `ctx._ts_callback_lease`（每次请求设置在缓存的 ctx 上）
  传入；`_ts_callback_post(payload, lease=...)` 使用显式 lease（ContextVar 仅作 fallback）。notify/request/authorize 都用同一 lease。
- **host 侧范围与存在性校验**：`handleToolExecute` 没有 active run、runId/generation 不匹配、run 已 finalized → 拒绝
  （不再因为 `permission` 为空而跳过权限）；`await permission.authorize` 之后再次校验 `activeRun === run && !run.finalized`；
  `handleToolAuthorize` / `handleMapAuthorize` 同样加 runId/generation 与等待后复核。
- **测试**：`test_ts_tool_executor.py` 新增 `test_execution_auth_rejects_wrong_token_tampering_expiry_and_replay`
  （无 auth 403、WS token 401、改 args 403、过期 403、name 不符 403、同 auth 第二次 403、首次 200）；
  e2e 测试改用 executor token + 签名并通过。

仍缺（R01）：权限决策尚未把「角色 / 禁用清单 / 3D 开关 / 确认设置」从设置传入 PermissionRuntime（当前固定 gis-build
profile）；「纠正输入使旧参数审批失效」等并发语义未做。

## R03 已做（完成）

- `AgentHost.handleRuntimeCrash(generation, message)`：按 generation 处理异常退出（旧 generation 的 crash 忽略）：
  - reject 全部 pending host requests，清 timer；
  - 所有 session.warm = false；
  - 有 active run → `finalized=true`、清 activeRun、发一次 error part + turn:end（outcome failed）、saveSession、onRunFinished(error)；
  - 不会重复终态（`run.finalized` 守卫；`failRunBeforeStart` / `finalizeRun` 都检查）。
- `handleFrame` 顶部 generation 守卫：旧 generation 的帧（包括 run.finished）全部忽略。
- `piHandlers` 的 `onCrashed(generation, code)` → `host.handleRuntimeCrash(generation, ...)`（不再只 invalidateWarm）。
- 回归测试 `host.test.ts`「R03: a runtime crash releases the active run (no RUN_BUSY) and rejects stale frames」：
  `SIGKILL` 真实 runtime 子进程 → autoRestart 新 generation → 旧 run 得到唯一 error 终态；旧 generation 的
  run.finished 被忽略；随后新 startRun 成功（不是 RUN_BUSY）。

## R04 已做（部分）

- `chatStore` 新增 module-level `_runConversation: Map<runId, conversationId>`，`piStartRun` 响应里的 runId 建立映射。
- `handleNotification` 用 `run_id` → conversation 解析目标会话：`chat.message_part` 的 streaming text / tool / error part、
  turn-end 都更新**目标会话**（不再用 activeConversationId）；`_updateMessage` / `_persistActive` 增可选 conversationId。
  `runStates` / isStreaming / isCancelling 只在该会话处于 active 时更新。
- **终态**：turn part 带 `data.outcome`（success / failed / cancelled）且 status 对应 completed / cancelled / failed；
  chatStore 按 outcome settle 为 completed/failed/cancelled（不再固定 completed）。
- **控制命令按会话**：preload `piCancel / piSteer / piFollowUp / piWithdraw` 增加 conversationId；chatStore 传当前会话；
  host `runForConversation` 校验 → 别的会话的命令返回 `{ok:false,error:{code:'RUN_NOT_ACTIVE'}}` / cancel false。
  测试在 R03 用例中覆盖：wrong conversation steer → RUN_NOT_ACTIVE；sendCancel(other) → false。
- 仍缺：审批 UI 仍是全局 request_id（未按会话）；「纠正输入使旧参数审批失效」；
  `chat.cancelled` 路径 fallback 仍保留；断连重连/缓冲等场景未测。

## R11 已做（完成）

- `inspect_map_layer(..., mode="sample")` + `inspect_dataset` 把 mode 传给 layer / artifact-layer 两个分支；
  - metadata：不调用 query_features（只 get_layer）；
  - sample：原来的分页采样；
  - full：`query_features limit = feature_count`（full_data_available=true）；若 renderer 只有 sample
    （full_data_available=false）→ warning 说明并退回 bounded sample；覆盖率按实际给 `all` / `sample`。
  - 非法 mode → `invalid_mode`。
- 测试：`test_inspect_dataset.py` 新增 4 项（metadata 不 query、full 请求 feature_count 且 coverage all、
  full 回退 sample、inspect_dataset 透传 mode + invalid mode）。文件、制品来源的已有测试维持通过。

## 验证

- TS：`npm run typecheck` 通过；`npx vitest run` → **201 passed**（21 文件，含新增 R03 用例）。
- Python：`pytest -q` → **153 passed**（+5：executor auth 1、inspect modes 4）。

## 下一轮建议

按评审第 6 节的批次：R02（取消/超时/进程树）→ R06（Python 执行器租约缓存）→ R05（TS RunStore + CheckpointStore）。
R07/R08/R09/R10/R12 为 P2 专项，可在 P0/P1 之后做。
