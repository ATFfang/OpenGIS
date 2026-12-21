
> 2026-12-18 复验反馈处理：见 `docs/pi-runtime-revalidation-progress.md`（R01 凭据隔离/身份绑定、R02 取消复检、R11 覆盖三态、R04 缓冲归属、R05 steps/artifacts、R09 流式、R10 压缩恢复等）。
# TS 迁移能力对照表（R12）

对应评审 `docs/pi-runtime-review-and-roadmap.md` R12 / 第 6 节 E 批次。
状态时间：2026-12-18。重点回答：旧入口 → 新入口 → 产品决定 → 测试 → 迁移方式。

| 能力 | 旧入口（Python） | 新入口（TS） | 产品决定 | 测试 | 迁移方式 |
| --- | --- | --- | --- | --- | --- |
| 对话主循环/流式响应 | `RpcHandler._handle_agent_chat` → `OpenGISAgent` → `PiBridge` | `chatStore.sendMessage` → `electronAPI.piStartRun` → `AgentHost` → `PiManager` → `runtime-entry.ts` | 保留，TS 唯一主链路 | `host.test.ts`、`endToEnd.test.ts` | 重写为 TS |
| 工具 schema / 调度 / 参数校验 | `agent_factory.build_agent_loop` + `tool_schemas` | `tools/manifest.ts`（`tool-manifest.json`）+ `runtime.ts` dispatch + `dispatch.test.ts` | 保留 | `dispatch.test.ts`、`manifestConsistency.test.ts` | manifest 生成 + TS 校验 |
| 地图展示/交互工具（21 个 canonical） | `tools/builtin/display.py` 经 `PiMapRoute` | `tools/map/nativeMapTools.ts` + `mapChannel.ts` | 保留，TS 直接执行 | `mapChannel.test.ts`、`dispatch.test.ts` | 原生重写 |
| 文件/搜索/script 工具（14 个 canonical） | `tools/builtin/{read_file,...}` | `tools/nativeFileTools.ts` | 保留，TS 原生 | `filetools.test.ts` | 原生重写 |
| 其他工具的 Python 执行 | Python `ToolRuntime` | `piHandlers.pythonToolCall` → `POST /api/tool/execute`（executor token + 签名 auth） | 保留（Python 只做执行） | `test_ts_tool_executor.py`、`endToEnd.test.ts` | HTTP bridge + 回调 |
| execute_code / run_script_file | Python `PythonExecutionRuntime` | 同 endpoint 的 special path（`preauthorized` + 池） | 保留（Python 沙箱） | `test_ts_tool_executor.py`、`test_python_execution_reliability.py` | 桥接执行 |
| 权限判定 / 审批 | `PermissionRuntime` + `_approval_callback`（Python） | `electron/agent/permissions.ts` + `rpc.ui.ask.*` Renderer ApprovalGate | 保留，TS 唯一权限权威 | `dispatch.test.ts`、`host.test.ts`、`test_execution_auth_*` | 重写 + 回调 |
| 权限规则文件 | `PermissionRuleStore` (`.opengis/permissions.json`) | 同一文件由 TS PermissionRuntime 读；RPC rules list/add/remove 仍走 Python | 保留（共享文件） | `dispatch.test.ts` | 共享文件，未迁 RPC |
| 会话 transcript / 上下文持久化 | `ContextManager` + `context_persistence` | `AgentHost.saveSession` → `.opengis/contexts/<cid>.json` | 保留（同格式） | `host.test.ts` | 重写 |
| 上下文压缩 / 检查点 | `ContextManager` + Python PiBridge | `runtime.ts` `piCompaction` + host checkpoint（tool 配对后/摘要后 save） | 保留 | `host.test.ts`（当前部分） | Pi 原生 + TS 记账 |
| 运行归档 / 运行列表 | `RunArchive`（Python 写，`rpc.runs.list/get` 读） | `runStore.ts` 写同一 `.opengis/runs/<id>/` 布局；读仍 Python RPC | 保留（同一布局） | `host.test.ts` R05 断言 | 重写（兼容旧读取） |
| 运行控制（cancel/steer/follow-up/withdraw） | Python RpcHandler + PiBridge | `piCancel`/`piSteer`/`piFollowUp`/`piWithdraw` → host（conversation 校验）→ runtime | 保留 | `host.test.ts` R03/R04 | 重写 |
| 附件注入 | `RpcHandler._inject_attachments` | `attachments.ts` `injectAttachments`（host 落盘前） | 保留 | `attachments.test.ts` | 重写 |
| 技能发现 / 提示 | `load_skill_tool.py` + Python skills prompt | `skills.ts`（Pi `loadSkillsFromDir`/`formatSkillsForPrompt`）+ `/skill:` 展开 | 改：删 `load_skill`，Pi 原生 skills | `skills.test.ts` | 原生替代 |
| `run_subagent` / `run_subagents` | `subagent_tool.py` | — | 删除 | manifest 契约测试 | 删除 |
| `update_plan` | `plan_tool.py` | — | 删除 | manifest 契约测试 | 删除 |
| 测试连接 | `rpc.agent.test_connection`（Python PiBridge.complete） | `pi:test-connection` → `connectionTest.ts` | 保留 | — | 重写 |
| 标题生成（LLM） | `_generate_title_if_needed` | 本地标题（首条消息截断）；未迁 LLM | **待产品确认** | — | 待办 |
| 项目记忆注入 | `project_run_memory` + ContextProjector | 未迁（host `dynamicSystem: []`） | **待产品确认** | — | 待办 |
| 队列 / inbox / sessions / artifacts 列表 UI | Python `rpc.agent.queue.*` 等 | 已从前端移除（runsStore 清理） | 删除（legacy） | — | 删除 |
| run replay | `rpc.runs.replay`（Python 旧 host） | 已移除（RunsPanel replay 按钮移除） | 删除 | — | 删除 |
| 运行恢复（last checkpoint 自动恢复） | Python Piper persistent | host 保存 transcript / checkpoint（部分） | 保留中 | 部分 | 进行中 |
| user_skill.list/add_source（Tool catalog） | Python rpc | 保留 Python | 保留 | 现有 | 未迁 |
| operations 管理（list/get/run） | Python rpc + OperationStore | 保留 Python | 保留 | 现有 | 未迁（工具本身仍 Python） |
| code runner（rpc.code.run_script） | Python sandbox ScriptRunner | 保留 Python | 保留 | 现有 | 未迁 |
| debug log level | Python rpc | 保留 Python | 保留 | — | 未迁 |

## 结论与待办
- 主链路（对话、工具调度、权限、文件/地图工具、skills、归档写、取消、附件、测试连接）已 TS 化且有测试。
- 明确删除：run_subagent/run_subagents/update_plan/load_skill、queue/inbox/sessions 控制面 UI、replay。
- 明确待确认/待办：LLM 标题生成、项目记忆注入；Python 侧 user_skill/operations/code runner RPC 保留。
- 旧 Python host（pi_bridge/pi_runtime/open_gis_agent/agent_factory/engine）已删除；旧 host 测试已删除。
