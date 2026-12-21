# OpenGIS · TS Agent Host 架构（全量迁 TS 中）

> 本轮目标：常驻 Pi Runtime 由 Electron Main 启动；工具定义/校验/权限/调度在 TS；Python 只执行需要 Python 的工具；
> 地图控制 TS 直接执行；`run_subagent` / `run_subagents` / `update_plan` / `load_skill` 已删除，技能用 Pi 原生（Agent Skills）。
> 迁移状态见 `docs/ts-migration-status.md`。

## 进程与数据流

```
Renderer (React/MapLibre/Zustand)
   │  electronAPI.piStartRun / piCancel / piSteer / piFollowUp / piWithdraw / piStatus   (preload IPC)
   ▼
Electron Main
   ├─ ipc/piHandlers.ts  — pi:* IPC，loopback callback server (requests/approvals/notify)
   ├─ agent/piManager.ts — spawn + 状态机 + NDJSON 帧校验 + 重启预算 + shutdown
   ├─ agent/host.ts (AgentHost) — prompt / transcript / 权限 / 事件→MessagePart / tool dispatch
   ├─ agent/permissions.ts      — PermissionRuntime 的 TS 移植（唯一权限权威）
   ├─ agent/tools/manifest.ts + tool-manifest.json — TS 工具 schema + consolidated 解析
   ├─ agent/tools/map/nativeMapTools.ts            — 地图控制 TS 直接执行
   ├─ agent/tools/nativeFileTools.ts               — 文件/搜索/script 工具 TS 原生
   └─ PythonManager (现有) — Python sidecar 进程
   ▼  stdio NDJSON (v1 protocol)
Persistent Pi Runtime (TS, runtime-entry.ts / runtime.cjs)
   ├─ Agent loop / model stream / tool 调度 / compaction / session cache
   ├─ AgentTool set ← payload.tools（由 TS host 从 manifest 传入）
   ├─ runtime 内直接执行 TS-native 工具（map → mapChannel；file → fs）
   ├─ 其余 tool → host request `tool.execute`
   └─ map.authorize / tool.authorize → TS host 权限判定
   ▼  loopback HTTP `/api/tool/execute` (X-Opengis-Token) + callback_url
Python sidecar (tool executor)
   ├─ @tool registry (Python 工具实现：inspect_dataset / operation / raster / osm / web …)
   ├─ execute_code / run_script_file → ToolRuntime + SubprocessPythonExecutor 池
   └─ ctx.request / ctx.notify → callback HTTP → TS host → renderer mapHandlers / notifications
```

## 关键约定

- **工具 schema 来源**：`electron/agent/tools/tool-manifest.json`（由 `python-backend/scripts/dump_tool_manifest.py`
  从注册表生成；迁移完成后可以手写成 TS 源）。`tools`=40 个模型可见；`canonicalTools`=canonical 旧工具 schema；
  `consolidated`=7 入口/19 action；`nativeTools`=TS 原生实现的 canonical 名。
- **权限**：TS `PermissionRuntime`；`map.authorize` / `tool.authorize` / `tool.execute` 都按 canonical name+args 判定。
  execute_code 内层工具的 ASK 经 loopback callback `opengis.authorize` 回 TS，再走 Renderer ApprovalGate。
- **transcript**：`.opengis/contexts/<conversation>.json`（old format messages/summary/summary_cutoff）由 AgentHost 读写；
  offsets 映射 runtime transcript → transcript 原始下标；compaction checkpoint 用 cutoff 映射。
- **warm session**：fingerprint = protocol/model/base_url/key hash/options/prompt hash/instructions hash；
  policyRevision = profile+permission policy hash。匹配且 sentThrough 对齐 → 只发 delta（`reset:false`）。
- **事件**：runtime `model.delta/model.end/tool.start/tool.end/context.compacted/input.*/run.finished` →
  AgentHost → `chat.message_part`（text/tool/error/turn:end）经 `pi:notification` 发 Renderer。
- **skills**：`skills.ts` 用 Pi 的 `loadSkillsFromDir` + `formatSkillsForPrompt`；prompt 里有 `<available_skills>`，
  模型用 `read_file` 读 SKILL.md（替代已删除的 load_skill）。`/skill:name` 文本可展开为 Pi 的 `<skill>` 块。

## 已知缺口（迁移中）
见 `docs/ts-migration-status.md` 的 “Round 3 后剩余”。
