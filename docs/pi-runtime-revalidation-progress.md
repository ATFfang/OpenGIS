# Pi Runtime 复验反馈处理进度（2026-12-18）

对应文档：`docs/pi-runtime-revalidation-2026-12-18.md`。
本轮优先修 P0 两项 + P1 的 R11（GIS 数据可信度）+ R06 租约过期。

## P0 · R01 执行凭据进入沙箱子进程

- **从环境取出凭据**：`server.py` 导入时 `os.environ.pop("OPENGIS_EXECUTOR_TOKEN")` →
  `EXECUTOR_TOKEN` 只在模块变量里；子进程 `os.environ.copy()` 不再包含它。
- **第二道防线**：`executor.py` `_ensure_child` 构造子进程 env（含 config.env 合并后）时，
  显式 `env.pop("OPENGIS_EXECUTOR_TOKEN")` / `env.pop("OPENGIS_WS_TOKEN")`。
- **签名绑定 workspace / conversation**：`executionAuth.ts` 的 `ExecutionAuth` 增加 `workspacePath` / `conversationId`，
  HMAC 材料追加这两个字段；server `_verify_executor_auth` 校验 auth 的 workspacePath/conversationId
  与请求 body 的 `workspace_path`/`conversation_id` 完全一致；同时校验 body 外层 `run_id` / `call_id`
  与签名身份不冲突（给了就必须一致）。
- **用校验后的同一身份**：endpoint 现在用 `verified_auth` 的 runId / callId / workspacePath / conversationId
  做 `_ACTIVE_TS_CALLS` 登记、host 构建、取消判断；不再单独读外层字段。
- 测试（`test_ts_tool_executor.py` +2）：
  - 设置 dummy `OPENGIS_EXECUTOR_TOKEN` 后 execute_code 内 `os.environ.get(...)` 为 None，输出不含 dummy；
  - 签名 workspace 不一致 → 403（detail workspace mismatch）；conversation 不一致 → 403；外层 run_id 不一致 → 403。
  既有过期/篡改/重放/错误凭据测试保留通过。

## P0 · R02 取消后审批返回仍可启动新调用

- `handleToolExecute` 初始门 + 审批返回后的复核都加入 `run.cancelled`；`handleToolAuthorize` /
  `handleMapAuthorize` / `authorizeFromPython` 同样检查 cancelled。
- `sendCancel()` 立即 `run.cancelApproval?.()`（未决审批 resolve deny）并清空。
- `cancelPythonToolRun(runId)` 不再因「没有已登记的在途 HTTP 调用」而提前 return：**总是** POST
  `/api/tool/cancel {run_id}` → Python 记录 `_CANCELLED_RUN_IDS` → 之后该 run 的任何
  `/api/tool/execute`（execute_code 与普通 @tool 一样）在 endpoint 顶部被 409 拒绝。
- 测试（`authScope.test.ts` +1）：真实 AgentHost（fake activeRun + 可控 permission.authorize）：
  提交 tool.execute → 待批准时 `sendCancel` 返回 true → 之后授权返回 allow →
  `pythonToolCall` 0 次、response 是 run_not_active error、cancelPythonTools 只被通知 1 次。

## P1 · R11 全量查询失败被报成完整覆盖

- `inspect_map_layer` 新增 `query_ok` / `query_error` / `returned_short` / `full_cap_exceeded`：
  - 查询抛异常 → `sample.coverage="failed"`、`sample.complete=false`、`query={"ok":false,"error":...}`、
    geometry.coverage="unknown"，**绝不再给 all**。
  - 声明 feature_count 与返回数量不一致（未 truncated）→ coverage "partial"。
  - `metadata` 仍 `coverage="sample"`（不查询）。
  - **超大图层**：声明 feature_count 超过 `FULL_MAP_READ_MAX_FEATURES=2000` 时不再按声明总数一次性请求，
    退回 sample_size 的 limit + warning + coverage partial。
- 测试（`test_inspect_dataset.py` +4）：42 条查询异常→failed；真实空图层→all；部分返回→partial；
  100000 条→limit=sample_size、coverage partial、warning full-read cap。
  `_map_ctx` 的默认 features 改为按 feature_count 生成，以符合保守覆盖语义。

## P1 · R06 长任务回调租约可能先于代码执行过期

- `piHandlers` 回调租约有效期从固定 120s 改为 `max(120s, code_timeout*1000 + 60s)`（`meta.codeTimeout` 来自
  host 传递的 code_timeout）；请求结束 finally 仍立即删除。

## 第二轮（R04 流式代码缓冲 + 控制身份；R05 steps/artifacts）

### R04a 流式代码缓冲串会话
- `chatStore.ts` 缓冲新增 `_pendingCodePartConversationId`：`enqueueStreamingCodePart(part,set,conversationId)` 在
  入队时固定归属；`flushBufferedCodePart` 按这个 conversationId（不再是当时的 activeConversationId）upsert。
  （handleNotification 传入已解析的 targetConversationId。）
- 未写假计时器单测（chatStore 依赖较重的 zustand store）；逻辑已按归属固定。

### R04b 控制命令精确 run 身份
- chatStore 新增 `_conversationRunId`（conversationId→当前 runId），`piStartRun.runId` 建立，turn:end 清除。
- `piCancel/piSteer/piFollowUp/piWithdraw` 增加 runId 参数贯穿 preload → ipc → host：
  host `runForConversation(conversationId, runId)` 同时校验；旧 runId 的命令返回 false / RUN_NOT_ACTIVE。
- 新测试 authScope +1：同会话旧 runId 的 cancel/steer/withdraw 全部被拒（新 run 不受影响）；正确 runId 生效。

### R05 steps.jsonl / artifacts.jsonl / step_count
- `RunStore` 新增 `recordStep`（写入 steps.jsonl + `meta.step_count`）与 `recordArtifact`（artifacts.jsonl + artifact_count）。
- host 的 tool.end 之后：
  - `execute_code` / `run_script_file` → `recordStep`（step 递增、code=args.code 或 script_path、output=content、error、script_path）；
  - 解析 JSON 结果含 artifact_id / path / layer_id → `recordArtifact`（kind artifact/file/layer）。
- host.test 断言 step_count=1、steps.jsonl 1 条且 kind=execute_code / code 含 print(6*7)。

## 第三轮（R05 持久化失败可见 + 崩溃未知状态）

- `host.saveSession` 失败时（除记录 `session.persistError`）向 renderer 发
  `rpc.ui.agent.persistence_error` 通知（{conversationId, error}，同一错误只通知一次；下次 save 会重试）。
  新增 chatStore 处理：对目标会话追加 `say:'error'` 消息「⚠️ 保存失败：…」。
- 新测试 host.test：把 `<ws>/.opengis` 做成一个文件（阻塞 context 写入）→ 运行仍 success →
  收到 `rpc.ui.agent.persistence_error` 通知（conversationId 正确）。
- `handleRuntimeCrash` 现在往 transcript 追加一条 assistant 说明：运行中断、此前工具可能已产生效果但结果未知、
  不要自动重放写操作（保留「结果未知」状态）。
- 全量：TS **221 passed**（24 文件）/ Python **168 passed**。

## 第四轮（R10 连续两次压缩 + 重建恢复）

- authScope 新测试：构造 6 条 transcript 的 session（offsets 0..5）→ 连续两次 `context.compacted`
  （cutoff 2→SUMMARY-1、cutoff 4→SUMMARY-2）→ 落盘 `.opengis/contexts/c-cp.json` 的 summary=SUMMARY-2、
  summary_cutoff=4、messages 仍 6 条；新建 AgentHost 调 `loadSession` 得到同样的 summary/cutoff 且
  transcript 无重复（u0,a0,u1,a1,u2,a2 顺序一致）。
- 全量：TS **222 passed**（24 文件）。

## 第五轮（R09 文本制品流式读取）

- `query_artifact` 文本分支不再 `read_text().splitlines()` 整体读入：改为 `path.open()` 逐行迭代，
  只保存当前页（offset..offset+limit），total 计数完再校验 offset 越界（错误文案不变）。
- 新测试 `test_query_artifact_large_text_is_streamed_with_bounded_memory`（test_artifact_isolation.py）：
  200,000 行 ~9MB 文本 → offset 100000 limit 3 结果正确（total=200000、rows startswith "row 100000 "）、
  tracemalloc peak < 文件大小/4（证明未整文件读入）。
- 仍为整文件读入：JSON / GeoJSON（`json.loads(path.read_text())`）—— 下一轮可换流式解析。
- 全量：Python **169 passed**（+1）、TS **222 passed**。

## 第六轮（R09 GeoJSON FeatureCollection 流式分页）

- `artifact_tools.py` 新增 `_iter_feature_collection_features`（JSONDecoder.raw_decode 分块扫描，64KB buffer，
  不整文件 read）+ `_stream_feature_collection_page`：
  - 当 .json/.geojson 是顶层 FeatureCollection 时，逐 feature 流式迭代，过滤 bbox、收集 offset..offset+limit 页、
    计 total；字段投影同原逻辑；返回与整文件路径相同的响应结构（kind geojson_features）。
  - 非 FeatureCollection / 空数组 / 解析异常 → 返回 None 回退到原整文件 json.loads 路径（行为不变）。
- 测试（test_artifact_isolation.py +2）：
  - 20000 个 feature 的 GeoJSON → offset 15000 limit 3 fields → total 20000、rows 正确、tracemalloc peak < 文件大小/4；
  - bbox 过滤在流式路径仍正确（1 个 in / 1 个 out）。
- 全量：Python **171 passed**（+2）；TS **222 passed**（上轮）。

## 第七轮（R04 流式代码缓冲假计时器回归测试）

- `chatStore.ts` 导出 `enqueueStreamingCodePart` / `flushBufferedCodePart` 供测试。
- 新测试 `src/stores/chatStoreCodeBuffer.test.ts`（2 项）：
  - 假计时器：入队 code part 归属 conv-A 后切换 activeConversationId=conv-B，advanceTimersByTime →
    conv-A 有 `print(1)`、conv-B 无；
  - 显式 flush 切换会话后同样按 captured conversation 写 A 不写 B。
- R06 池生命周期既有测试已覆盖：TTL idle 淘汰 / max_idle LRU / cancelled 丢弃 / clear conversation /
  policy_fingerprint 随 profile/policy 变化（test_python_execution_reliability.py）。
- 全量：TS **224 passed**（25 文件 +2）；Python **171 passed**。

## 验证

- TS **220 passed**（24 文件）；Python **168 passed**
- `npm run typecheck`、`git diff --check` 通过

## 仍未做（下一轮）

- R04：流式代码缓冲按入队时归属（fake timer 测试）、控制命令精确 run 身份（旧命令不能打新 run）。
- R05：steps.jsonl / artifacts.jsonl 追加与 step_count 更新；保存失败 UI 提示；崩溃后结果未知状态。
- R07/R08/R09/R10 的剩余项（真机 reload、matrix 派生、流式 JSON/内存测量、真实 cache 统计）。
- R01 的「角色/禁用清单」等产品未提供的设置；真实桌面/Windwos 联调。


## 复验问题清单收尾状态

| 复验项 | 状态 | 证据 |
| --- | --- | --- |
| P0 R01 执行凭据进子进程 | 已修 | env pop + executor 过滤；dummy-token 子进程 env 测试；workspace/conversation/run 身份 403 测试 |
| P0 R02 取消后审批返回仍执行 | 已修 | cancelled 复检 + cancelApproval 撤销 + 始终通知 Python cancel；authScope 回归 |
| P1 R11 全量查询失败误报 all | 已修 | failed/partial/all 三态 + cap；4 个 inspect 测试 |
| P1 R04 流式代码缓冲错会话 | 已修 | 入队时固定 conversationId；chatStoreCodeBuffer 假计时器测试 |
| P1 R04 控制命令精确 run 身份 | 已修 | conversationId+runId 贯穿；旧 runId 命令被拒测试 |
| P1 R05 steps/artifacts | 已修 | recordStep/recordArtifact + host 调用；step_count 断言 |
| P1 R05 持久化失败可见 | 已修 | persistence_error 通知 + chatStore 显示；阻塞 .opengis 测试；未知状态 transcript 说明 |
| P1 R06 回调租约过期 | 已修 | lease = max(120s, code_timeout*1000+60s) |
| R09 文本/GeoJSON 流式读取 | 已修 | 流式 line/raw_decode 分块 + 内存峰值测试 |
| R10 两次压缩冷恢复 | 已修 | 两轮 context.compacted → 重建 loadSession 断言 |
| R07 真机 reload / 断连 | 未验证（本环境无 Electron 桌面） | unit: map call identity dedupe/effect test |
| R08 matrix 统一派生 | 部分 | manifest 契约测试 + consolidated actions 一致；counts 旧值 |
| R12 能力表 | 已更新 | ts-migration-capability-matrix.md |

**不能在当前环境验证**：真实 Electron GUI、真实云模型 cache 统计、Windows、截图证据。
