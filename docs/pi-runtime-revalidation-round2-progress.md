# Pi Runtime 第二轮复验反馈处理（2026-12-18 round2）

对应 `docs/pi-runtime-revalidation-2026-12-18-round2.md`。本轮修 P0 审批回归 + P1 R09 流式选择错误 + P1 R11 采样上限，并补 R02 内层授权复核。

## P0 · R01/R02 用户批准后仍被判定为拒绝（已修）

`host.askApproval` 的 Promise.race 重构里，内层 async IIFE 把 Renderer 返回值赋给外层 `answer` 却
没有 return → race 解析出 undefined → approved=false。修复：
- 内层 async 直接 `return await requestRenderer(...)`；race 只读胜出结果。
- `ActiveRun.cancelApproval: (()=>void)|null` → `cancelApprovals: Set<()=>void>`：并发审批各自登记，取消/纠正输入
  时全部撤销、之后清空（不再互相覆盖）。
- 新增 `authScope` 5 个 round2 测试（真实 `PermissionRuntime` + `askApproval`，只替换 UI 与执行器）：
  - 普通确认（delete_file）：批准 → `rpc.ui.ask.confirm` 被调一次、pythonToolCall 恰好 1 次（响应非 error）；
  - 代码审批（execute_code code 含 pip install → risk ask）：走 `rpc.ui.ask.approve_code` → 批准 → 执行 1 次；
  - 拒绝 / renderer reject（超时）→ 零执行；
  - 审批 pending 时 `sendCancel` → 迟到 approve → 零执行；`cancelApprovals.size` 归零；
  - 审批 pending 时切到新 run → 迟到 approve → 零执行。
  - 另：`authorizeFromPython` 等待 `permission.authorize` 之后新增 `activeRun !== run || finalized || cancelled` 复核
    → 取消后迟到 allow 返回 deny。

## P1 · R02/R04 其它缺口（部分）

- callback server：`host.canServeCallbacks(runId)`（活跃 + 未 finalized + 未 cancelled）代替原 `activeRunId` 比较，
  取消到结束之间不再接受地图/通知回调。
- 未做：普通 Python 工具的 in-flight 取消登记（仅能拒绝新请求）、控制命令省略 runId 的旧语义、并发审批的取消测试
  （Set 实现已备）。

## P1 · R09 GeoJSON 流式返回错误要素（已修）

- 去掉 `buf.find('"features"')` 子串扫描；新 `_iter_feature_collection_features` 是增量 JSON 结构扫描：
  只走根对象成员（`decode_at` → raw_decode，必要时补 chunk），处理字符串转义、跨块、其它成员值跳过；
  只有在已看到根 `"type":"FeatureCollection"` 后才流式读 `features` 数组；`type` 在 features 之后 → 抛
  `_NotFeatureCollection` 回退整文件 json.loads（结果正确）。
- 新测试（test_artifact_isolation.py +4）：
  - 含 `metadata.features` 同名嵌套的复现输入 → 返回 top 而不是 nested，total=1；
  - 成员顺序变化（features before type）仍正确、跨 64KB 块边界、字符串转义、10 万字符 pad 的单个大要素；
  - 截断文件 → artifact_not_readable；
  - 流式 vs 标准解析 的 id/total/bbox 一致。
- 仍：无 features 的超大 JSON 可能回退整文件读取（未专门测）。

## P1 · R11 大图层 sample_size 未落实到请求（已修）

- 新增严格 `_coerce_sample_size`（拒绝 bool / 非整 float / 0 / 负 / >10000），`inspect_dataset` 公共入口在分流前
  调用（覆盖 layer / artifact-layer 两个分支）；`inspect_dataset_pure` 也使用同一 helper。
- `inspect_map_layer` 的 query limit 施加独立上限 `LAYER_QUERY_MAX_LIMIT=2000`：
  - sample 模式：limit = min(sample_size, 2000)；
  - full 模式：声明 >2000 → full_cap_exceeded 回到 limit≤2000（partial）；
  - 用户 sample_size=10000、声明 10 万条 → 实际请求 limit=2000，coverage partial。
- 新测试（test_inspect_dataset.py +3）：
  - sample_size 0/-1/2.5/10001/True → invalid_sample_size 且**零 RPC**；
  - 声明 100000 + sample_size 10000 full → query_features limit == 2000，coverage partial；
  - 声明 100000 + sample_size 100000 → invalid_sample_size 且零 RPC。

## 验证

- TS **230 passed**（25 文件，+6）；Python **178 passed**（+7）；`npm run typecheck`、`git diff --check` 通过

## 第二轮（R05 归档失败提示 + artifacts 启发式收紧）

- `startRun` 中 RunStore.open() 失败（如 `.opengis/runs` 不可写而 `.opengis/contexts` 正常）不再静默退化：
  向 renderer 发 `rpc.ui.agent.persistence_error`（error 文本含「运行记录无法写入」）。
  新 host.test 用例：把 `.opengis/runs` 做成文件 → run 仍 success、contexts 正常落盘、
  收到 persistence_error 通知。
- `recordArchivedStep` 的制品推断收紧：
  - `isError` 结果不再记 artifacts；
  - `artifact_id` 支持嵌套（深度≤4 递归收集）；
  - 顶层 `path` / `layer_id` 仅对非只读工具记 artifacts（新增 `READ_ONLY_TOOL_NAMES` 含 get_layer / inspect_dataset /
    query_features / query_artifact / search_files 等，避免把普通读取的输入 path/layer_id 当作产物）。
  - 新 authScope 测试：get_layer 结果不产 artifact；add_layer layer_id 产 artifact；嵌套 artifact_id 递归记 id；失败调用不产 artifact。
- 全量：TS **232 passed**（+2）、Python **178 passed**。

## 第三轮（R02 普通工具 in-flight 登记 + R08 矩阵计数契约）

- endpoint 普通 @tool 分支也登记 `_ACTIVE_TS_CALLS` 的 entry（host=None）：执行完 finally 移除；
  `/api/tool/cancel` 响应新增 `in_flight_uncancellable`（当前在途、无法中断的普通工具数），`cancelled` 仍是
  成功 interrupt 的代码执行数。取消后 `_CANCELLED_RUN_IDS` 仍会拒绝该 run 的新请求。
- `manifestConsistency.test.ts` 新增断言：`schema_stats.schema_count_after === tools.length`（40）、
  `counts.total_registered === rows.length`（83）、所有 manifest 可见工具都在 matrix rows 有对应行
  （execute_code / run_script_file 为 CODE_ONLY 豁免）。
- 全量：TS **233 passed**（25 文件，+1）；Python **178 passed**。

## 第四轮（R06 窗口关闭回收 + R05 runs.list/get 跨层验证）

- `PiHostHandle.onWindowClosed()` 新增：`clearPending()`（拒绝 pending renderer 请求）+ `host.sendCancel('window_closed')`
  （取消活动 run / 通知 Python cancel）；`main.ts` 的 `mainWindow.on('closed')` 调用 `piHost?.onWindowClosed()`。
- e2e 测试追加跨层验证（真实 Python uvicorn `/api/rpc`）：
  - `rpc.runs.list {workspace_path}` 包含本次 TS host 的 `runId`；
  - `rpc.runs.get {run_id}` → status ok、meta.status success、tool_calls 含 execute_code、
    steps.length > 0（R05 recordStep）、message_parts 含 turn。
  → 证明现有 runs.list/get 读取接口可读 TS RunStore 归档（输入/实际输出/步骤/终态）。
- 全量：TS **233 passed**（25 文件）。

## 第五轮（并发审批取消 + 收尾）

- 新测试：同一 run 两个并发 askApproval（delete_file 两个 callId 同时 pending）→ `cancelApprovals.size === 2`
  → sendCancel → size 0 → 两个迟到 approve 全部执行 0 次（验证 Set 注册表不被覆盖）。
- 全量：TS **234 passed**（25 文件）；Python **178 passed**。
- 本轮 round2 复验的 P0（审批回归）与 P1（R02 内层/回调/普通工具登记、R09 流式根 features、R11 sample_size 边界、
  R05 artifacts 收紧/归档失败提示/runs.list-get 跨层验证、R06 窗口关闭回收）均已处理并测试；仍无法在本地验证的项：
  真实 Electron 桌面联调、真实模型两次压缩、Windows 进程树、真实供应商缓存统计；R08 matrix 尚未从 manifest 同源生成。
