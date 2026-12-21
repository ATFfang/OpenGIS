# OpenGIS Pi 内核与 TypeScript 迁移第三轮复验

2026-12-18 · dev · HEAD `e08906f` 及复验时未提交的工作区

**结论：上轮四个具体故障均已修复，建议进入桌面联调，暂缓合入 main。** 当前最影响用户判断的三个问题是取消尚未完成时界面已恢复空闲、工具返回失败却可能显示成功，以及损坏的 GeoJSON 被当作有效数据读取。建议先解决这三项，再评估合入。

复验沿用[原路线图](pi-runtime-review-and-roadmap.md)的 R01–R12 编号，范围为 T2–T8 与核心 TS 迁移。对照[第二轮复验](pi-runtime-revalidation-2026-12-18-round2.md)及[本批开发记录](pi-runtime-revalidation-round2-progress.md)。两轮工作区的 HEAD 相同，结论以当前代码、实际测试及独立模拟为准，不能通过单独检出该提交还原现场。

## 1. 回归验证

| 项目 | 上轮 | 本轮 |
| --- | --- | --- |
| TypeScript 类型检查、Git diff 格式检查 | 通过 | 通过 |
| Electron 和前端 | 25 个文件、224 项通过 | 25 个文件、234 项通过 |
| Python | 171 项通过、7 条警告 | 178 项通过、7 条警告 |
| 用户同意普通确认与代码审批 | 两类均返回 deny | 两类均返回 allow |
| Python 内层审批在取消后迟到 | 返回 allow | 返回 deny |
| metadata.features 排在根 features 前面 | 读取 nested | 正确读取 top |
| 声明十万条要素，full 请求十万样本 | 实际请求十万条 | invalid_sample_size，零次地图 RPC。合法样本量一万时实际 limit 为 2,000 |

仓库测试共 **412 项通过，比上轮多 17 项**。表中最后四项还单独复跑了上轮输入。授权验证使用真实 AgentHost 与权限策略，模拟界面回执和异步等待，未执行文件删除或安装。数据检查通过 Python ToolRegistry 和模拟图层 RPC，GeoJSON 用临时文件调用真实分页函数。

新增回归覆盖并发审批取消、审批迟到、运行切换、归档目录不可写、制品推断、样本边界和流式解析。[端到端测试](../electron/agent/__tests__/endToEnd.test.ts#L199) 已通过真实 Python RPC 读取 TS 写入的运行列表和详情，覆盖运行标识、成功终态、代码调用、步骤与消息。此前恢复崩溃进程后继续运行的用例也保持通过。

后续工作区新增聊天界面改动后，TypeScript 类型检查和 Git diff 格式检查再次通过。聊天按钮的静态渲染与代码缓冲定向测试共 3 项通过。上表保留第三轮全量测试的计数。

## 2. 合入前建议修复的三项问题

### P1 · R02/R04 用户收到取消反馈时，旧任务可能仍在运行

**复现结果**　启动真实 AgentHost，模拟启动成功，保持 Python 清理未完成且不发送 run.finished。调用 sendCancel 后立即启动下一轮，得到以下结果。

```json
{"cancelAccepted":true,"oldRunStillActive":true,"nextRun":{"accepted":false,"error":"RUN_BUSY"}}
```

这是取消过程中可复现的时间窗口。它与已修复的进程崩溃后永久占用不同。Host 在任务结束前保持互斥是合理的，问题在于界面提前允许用户继续发送。

**代码依据**

- [Python 取消接口](../python-backend/opengis_backend/server.py#L458) 已能区分已发出中断的执行器和暂时无法中断的普通工具，并返回 in_flight_uncancellable。
- [Main 的取消转发](../electron/ipc/piHandlers.ts#L60) 未消费响应内容，也没有把失败反馈给调用方。随后终止 HTTP 等待，无法据此确认后台计算已结束。
- [Host.sendCancel](../electron/agent/host.ts#L1099) 同步返回是否接收请求。[聊天界面](../src/stores/chatStore.ts#L914) 提前显示已取消，忽略 IPC 结果，在 finally 中将会话改为空闲。即使请求被拒绝也会走相同逻辑。

**建议**　让界面区分已请求取消、等待清理、已结束和取消失败。保留运行互斥，按 runId 接收终态。普通工具未结束时显示剩余任务并等待实际完成，无法确认写入的调用记为结果未知。避免用取消 HTTP 请求代替执行结束确认。

**验收**　模拟不可中断的普通工具、取消接口失败、旧 runId、重复取消、窗口关闭及立即发送下一条。界面不得提前显示空闲或把拒绝显示为成功。确认每次运行只有一个终态，迟到事件不影响新任务。当前模拟没有证明取消后实际发生文件写入，需另测。

### P1 · R05/R11 工具层的业务失败会被外层成功状态掩盖

**实测到 Python 返回值，后续影响由代码追踪确认。** 请求 inspect_dataset 的 sample_size 为 100000 时，参数校验正确拒绝请求，未触发地图 RPC。但 ToolRegistry 返回的关键字段为：

```json
{"success":true,"data":{"success":false,"error":"invalid_sample_size"},"error":null}
```

[Python 注册器](../python-backend/opengis_backend/tools/registry.py#L106) 把正常返回的对象统一装入成功结果，包括工具明确返回的失败对象。[普通工具服务](../python-backend/opengis_backend/server.py#L416) 原样转发，[Main](../electron/ipc/piHandlers.ts#L128) 只检查外层 success 并设置 isError=false。[Runtime](../electron/agent/runtime.ts#L728) 据此更新连续失败次数，[Host](../electron/agent/host.ts#L911) 根据 isError 生成消息和归档状态。模型仍可读到正文中的错误，但工具卡片、失败计数和审计记录可能与正文不一致。尚未在真实界面观察这一显示结果。

**建议**　定义统一工具结果契约，区分调用成功与业务成功。优先在已知工具的返回边界规范化错误，保留错误码、说明和必要数据。不要递归搜索任意 GIS 数据中的 success 字段，以免把普通属性误识别为工具状态。

**验收**　经真实 TS → Python 链路测试非法样本量、制品过期、拒绝访问、正常空结果和带同名属性的有效数据。失败时 isError、工具卡片、运行详情和失败计数一致。正常空数据仍为成功，失败结果不登记新制品。

### P1 · R09 GeoJSON 解析器在要素数组结束时过早返回

**独立复现**　以含一条有效要素、根 type 位于 features 之前的 FeatureCollection 为基准，对文件末尾分别做以下修改。调用 [流式分页函数](../python-backend/opengis_backend/tools/builtin/artifact_tools.py#L227) 读取第一页。

| 变体 | 实际结果 | 预期 |
| --- | --- | --- |
| 去掉根对象最后一个右花括号 | success=true，返回要素 | 拒绝截断文件 |
| 在 features 最后一项后留下尾逗号 | success=true，返回要素 | 拒绝非法数组 |
| 在完整根对象后追加 BAD | success=true，返回要素 | 拒绝非空白尾部 |

[增量解析器](../python-backend/opengis_backend/tools/builtin/artifact_tools.py#L183) 已正确识别根成员，但遇到数组结束就返回，未继续检查根对象余下成员与文件结束。逗号后也允许直接闭合数组。现有测试覆盖的截断位置不能涵盖这三种情况。

**建议**　区分空数组的首次读取和逗号后必须读取下一项的状态。数组结束后继续解析根对象直至合法闭合，只允许文件尾部出现空白。对不适用流式路径的输入和已确定损坏的输入分别处理。保留正常文件的内存上限测试。

**验收**　上述三个输入全部返回 artifact_not_readable。合法空数组、后续扩展成员、跨块分隔符和尾部换行均可读。对 features 在 type 前面的合法大文件，另测当前[整文件回退](../python-backend/opengis_backend/tools/builtin/artifact_tools.py#L348)的峰值内存。

## 3. R01–R12 当前状态

| 编号 | 本轮判断 | 仍需验证或改进 |
| --- | --- | --- |
| R01 授权 | 上轮批准回归通过 | [审批测试](../electron/agent/__tests__/authScope.test.ts) 已覆盖同意、拒绝及多项等待同时取消。真实窗口仍需核对审批归属与撤销 |
| R02 取消 | 内层迟到批准已拒绝，普通工具已登记 | 消费取消回执并完成清理确认，见第 2 节 |
| R03 崩溃恢复 | 子进程重启回归通过 | 写入后回执前崩溃仍需验证实际文件和图层没有重复 |
| R04 会话控制 | 代码分片归属和显式旧运行 ID 拒绝已有测试 | [控制入口](../electron/agent/host.ts#L1091) 在省略 ID 时仍匹配当前运行。建议将桌面用户命令与窗口关闭等宿主操作分开 |
| R05 运行归档 | 目录打开失败可见，运行列表及详情跨层读取通过 | 业务失败状态需修复。另测运行中途磁盘写满、制品引用与新产物分别记录 |
| R06 Python 生命周期 | [关闭窗口](../electron/main.ts#L184) 已调用取消与待决请求清理 | 关闭时在途普通工具、重开窗口、长任务回调与 Windows 进程树尚需联测 |
| R07 地图写入 | 通道内防重已有自动化测试 | 真实窗口重载、断连与结果未知时只写一次仍未验证 |
| R08 工具清单 | 增加数量和可见工具映射的[一致性测试](../electron/agent/__tests__/manifestConsistency.test.ts) | 矩阵与清单尚未同源生成，数量一致不保证参数、权限及执行宿主一致 |
| R09 制品读取 | 根数组选择修复，文件完整性仍有缺口 | 修复第 2 节的三个输入，核对不同成员顺序的内存消耗 |
| R10 压缩和缓存 | 模拟压缩事件后恢复会话已有测试 | 真实模型连续压缩、冷恢复和缓存命中尚无实测证据 |
| R11 数据检查 | 样本范围和 2,000 条单次图层请求上限通过 | 校验失败需在 TS 与 UI 一致呈现 |
| R12 TS 迁移 | 推理、权限、归档、原生工具主要由 TS 承担，Python 承担计算与执行 | 按[迁移能力表](ts-migration-capability-matrix.md)继续核对记忆、标题和额外裁剪项。Electron 依赖配置改动尚未通过真实启动验证 |

## 4. 下一批交付顺序

1. 把三项新发现先固化为仓库测试。取消使用可控制结束时刻的工具替身，业务失败走现有跨层测试，损坏文件用参数化输入。
2. 优先修复取消终态、工具错误状态和 GeoJSON 完整性。维持现有 TS 主控、Pi 推理、Python 执行的架构，无需更换框架。
3. 在开发版桌面完成一次批准执行、取消慢任务、切换会话、导出、窗口重载和归档读取。核对任务状态、结果文件数量、图层数量及运行记录。
4. 记录尚未验证的平台与指标。真实模型、供应商缓存统计、Windows 进程树和 Electron GUI 均未纳入本次通过项。

复验使用项目 Node 依赖与 Python 虚拟环境，允许本机回环和临时管道。执行了 `git diff --check`、`npm run typecheck`、`npm test` 和 python-backend 下的 `python -m pytest -q`。独立模拟未写入仓库测试集。本轮仅新增此报告，未修改业务代码，未打包、提交或推送。
