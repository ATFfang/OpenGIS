# OpenGIS Pi 内核与 TypeScript 迁移第二轮复验

2026-12-18 · dev · HEAD `e08906f` 及复验时未提交的工作区

**结论：暂缓合入 main。** 上轮发现的凭据继承、顶层工具取消后继续执行、图层查询失败误报全量、代码分片串会话等问题已有实质修复。但这次发现一个阻塞正常使用的审批回归。用户明确批准后，Host 仍返回拒绝。另有两项数据读取问题会影响 GIS 结果正确性和大图层性能。

本文沿用[原路线图](pi-runtime-review-and-roadmap.md)的 R01–R12 编号，复验 T2–T8 与核心 TS 迁移。对照[上轮复验](pi-runtime-revalidation-2026-12-18.md)和[本批开发记录](pi-runtime-revalidation-progress.md)。两轮之间没有可独立对比的新提交，结论以当前工作区、测试及独立模拟为准。仅检出上述 HEAD 无法还原现场。

## 1. 验证结果

| 检查 | 上轮 | 本轮 |
| --- | --- | --- |
| TypeScript 类型检查 | 通过 | 通过 |
| 前端与 Electron | 24 个文件，218 项通过 | 25 个文件，224 项通过 |
| Python | 162 项通过，7 条警告 | 171 项通过，7 条警告 |
| Git diff 格式检查 | 通过 | 通过 |
| 顶层工具等待审批时取消，随后返回允许 | 提交执行 1 次 | 提交执行 0 次，已修复 |
| 声明 42 条记录的图层查询异常 | 0 条且 coverage=all | 0 条、coverage=failed、complete=false，已修复 |
| 真实 Pi 子进程被终止后恢复 | 通过 | 仍通过 |

本轮仓库自动化测试合计 **395 项通过，比上轮多 15 项**。新增的独立模拟未写入仓库测试集，不能据此认定下列缺陷也已通过。测试使用本机回环、临时管道和项目 Python 虚拟环境。未启动真实 Electron 界面、调用云模型、验证 Windows 进程树或打包。

### 本轮独立模拟

| 场景 | 实际结果 | 证据边界 |
| --- | --- | --- |
| 正常启动 AgentHost，启用确认，界面两类审批均返回 approved=true | 普通确认与代码审批均得到 deny | 使用真实权限策略与审批函数，模拟 Renderer 和启动回执，未执行文件操作或用户脚本 |
| Python 内层授权开始后取消，延迟策略再返回 allow | authorizeFromPython 仍返回 allow | 模拟等待中的权限策略，证明缺少返回后复检，未证明实际写入发生 |
| 合法 FeatureCollection 先出现 metadata.features，再出现顶层 features | 返回嵌套要素 nested，预期为顶层要素 top | 用临时 GeoJSON 调用真实流式分页函数 |
| 10 万条图层、full、sample_size=100000 | Renderer 收到 limit=100000，返回标记为 partial | 通过 Python ToolRegistry 和真实工具入口，模拟 Renderer，仅记录请求参数 |

## 2. 优先修复项

### P0 · R01/R02 用户批准后仍被判定为拒绝

**影响**　需要用户确认的工具无法通过正常审批。默认允许的工具不受这个分支影响。审批失败还会被记录成用户主动拒绝，误导模型和排障人员。

**根因**　[AgentHost.askApproval](../electron/agent/host.ts#L747) 用 Promise.race 等待审批结果或取消信号。内部异步函数将 Renderer 返回值赋给外层 answer，却没有返回该值。异步函数正常结束时返回 undefined，外层赋值再次覆盖 answer，最终 approved 为 false。[Renderer 两个处理器](../src/services/rpc/handlers/ask.ts#L20) 的返回格式与模拟一致。

**复现**　启动无工作区的 AgentHost，设置 confirm=true，模拟 requestRenderer 返回批准。只调用当前运行的 permission.authorize。普通工具使用 delete_file 的权限判断，代码使用可触发安装提示的注释。两个请求都进入预期审批入口，两次结果都为 deny。未调用执行器。

**修复与验收**

1. 两个审批分支直接返回 Renderer 的 Promise 结果。竞速结束后只读取胜出的结果，取消、超时、通信失败默认拒绝。
2. 授权返回后校验原运行、取消状态、审批身份和参数版本。不要只修复正常批准路径，否则可能重新引入迟到授权问题。
3. 在 [authScope.test.ts](../electron/agent/__tests__/authScope.test.ts) 中保留真实 PermissionRuntime 和 askApproval，只替换界面与执行器。两类审批各测批准、拒绝、取消后迟到批准、超时、运行切换。预期批准时执行恰好一次，其他情况零次。
4. 与下一节同时交付。界面联调确认用户点击批准可实际完成一次受控操作，拒绝与取消均无副作用。

### P1 · R02/R04 内层审批与已开始的普通工具仍有取消缺口

**已修复部分**　[顶层工具](../electron/agent/host.ts#L618) 等待审批前后均检查 cancelled，取消时会撤销当前审批并通知 Python。Python 也会拒绝已取消运行新提交的普通工具和代码请求。上轮独立模拟复跑得到零次顶层执行。

**剩余问题**

- [authorizeFromPython](../electron/agent/host.ts#L1097) 只在等待前检查状态。延迟策略模拟已复现取消后返回 allow。当前正常审批还有上一节的拒绝缺陷，所以此结果只证明时序保护不完整。
- [Main 回调入口](../electron/ipc/piHandlers.ts#L175) 校验租约与 activeRunId。取消到最终结束之间，二者仍可能有效。通知和地图 RPC 缺少统一的取消状态判断。
- [Python 执行登记](../python-backend/opengis_backend/server.py#L370) 只覆盖代码和脚本，[普通工具分支](../python-backend/opengis_backend/server.py#L413) 没有同样的在途登记。取消后阻止新的请求，不能保证已经启动的普通工具停止。Main 也未等待取消成功确认。
- [运行控制](../electron/agent/host.ts#L1057) 会拒绝显式传入的旧 runId，但身份仍可省略。当前每个运行只保留一个 cancelApproval 引用，需要验证并发审批和旧审批清理不会互相覆盖。

**修复与验收**　对每次调用保存不可变运行身份和审批标识，等待返回后再次核对。取消时先停止新提交、撤销回调租约，再处理已开始的执行。普通工具按可中断性分类，无法立即终止时显示取消中或结果未知。测试延迟内层审批、普通工具写入前取消、取消后地图回调、并发审批及同会话旧控制命令。验证没有迟到写入，终态只出现一次。

### P1 · R09 GeoJSON 流式读取可能返回错误要素

[流式解析器](../python-backend/opengis_backend/tools/builtin/artifact_tools.py#L87) 搜索首次出现的字符串 `"features"`，没有验证它属于根对象，也没有先确认根类型。下面是本轮复现输入，顶层 features 前面含一个合法的扩展成员。

```json
{
  "type": "FeatureCollection",
  "metadata": {
    "features": [{"type":"Feature","id":"nested","geometry":null,"properties":{}}]
  },
  "features": [{"type":"Feature","id":"top","geometry":null,"properties":{}}]
}
```

查询第一页一条时，函数返回成功且 ID 为 nested。正确结果应为 top。这类错误不会显式报错，可能导致后续统计、属性筛选和空间分析使用错误数据。

**修复与验收**　使用理解 JSON 层级、字符串转义和分隔符的增量解析方式，只处理根对象的 features 数组并验证根类型。覆盖成员顺序变化、嵌套同名字段、普通 JSON、空数组、截断文件、跨块分隔符和超大单要素。对同一数据比较流式路径与标准解析的 ID、总数、bbox 和字段投影结果。

**性能边界**　文本与常规 GeoJSON 的分页峰值内存测试已通过。当前查找标记时仍会累积前缀，未命中或不适用时可能[回退整文件读取](../python-backend/opengis_backend/tools/builtin/artifact_tools.py#L288)。不能将已有结果推广到所有 JSON。保留已有内存测试，另测无 features 的大文件。

### P1 · R11 大图层采样上限未落实到实际请求

[公共图层入口](../python-backend/opengis_backend/tools/builtin/inspect_dataset.py#L1207) 在进入文件检查逻辑前就分流到内存图层，因此未复用文件侧的 sample_size 范围检查。[图层读取](../python-backend/opengis_backend/tools/builtin/inspect_dataset.py#L838) 遇到超过 2,000 条的图层时会标记部分覆盖，但请求 limit 仍可能取用户提供的大数值。工具清单仅用描述说明范围。

**修复与验收**　先在公共入口统一检查整数和取值范围，再对图层 RPC 施加独立的单次读取上限。直接图层、指向图层的制品走同一逻辑。验证 0、负数、小数、上限、超限，以及声明 10 万条且请求大样本的场景。非法输入不得发 RPC，合法大样本按约定分页或明确返回部分覆盖。继续保留查询异常、空图层、短返回和抽样来源测试。

## 3. 其余分项复验与技术边界

| 编号 | 本轮判断 | 后续验证或修改 |
| --- | --- | --- |
| R01 | 原凭据继承与身份绑定问题已修复，正常批准路径未通过 | [服务端](../python-backend/opengis_backend/server.py#L113) 移除环境凭据，[子进程](../python-backend/opengis_backend/agent/execution/executor.py#L419) 再次过滤。保留身份不匹配、重放和过期测试 |
| R02 | 顶层取消回归通过，内层与普通工具部分通过 | 见第二节。补普通工具取消确认及 Windows 进程树验证 |
| R03 | 崩溃后重新运行通过 | [真实子进程测试](../electron/agent/__tests__/host.test.ts) 仍通过。中断说明已写入上下文，写入后回执前崩溃仍需逐调用核对实际效果 |
| R04 | 代码分片归属与显式旧 runId 拒绝通过 | [假计时器测试](../src/stores/chatStoreCodeBuffer.test.ts) 已覆盖切换会话。补审批窗口切换与缺失身份场景 |
| R05 | 代码步骤与上下文保存失败提示有进展 | [归档逻辑](../electron/agent/host.ts#L973) 仅对代码和脚本写步骤，按结果顶层字段推断制品，普通读取返回的 path 或 layer_id 也可能被当作产物。需经 runs.list/get 验证输入、实际输出、嵌套制品和失败调用 |
| R06 | 配置超时场景已有改进 | [回调租约](../electron/ipc/piHandlers.ts#L98) 按显式超时延长，缺少配置仍为 120 秒。模拟时钟验证长任务、取消及结束失效。核对审批等待与 Runtime 十分钟请求时限的组合 |
| R07 | 通道内防重测试通过，桌面联调待验 | 重载、断连和写入已完成但未收到回执时，确认不会重复添加图层或导出 |
| R08 | 清单一致性部分通过 | 从同一来源生成[迁移矩阵](tool-migration-matrix.json)与运行清单，校验统计和每个写动作的允许、拒绝路径 |
| R09 | 文本与常规 GeoJSON 已流式读取，结构识别未通过 | 见第二节。保留[制品隔离与内存测试](../python-backend/tests/test_artifact_isolation.py) |
| R10 | 两次压缩事件后重建 Host 的恢复测试通过 | 当前测试注入压缩事件，尚未证明真实模型触发两次压缩、进程重启及供应商实际缓存收益 |
| R11 | 上轮误报全量问题已修复，读取边界未通过 | 见第二节。验证实际发出的 limit，不能只断言 coverage |
| R12 | [能力表](ts-migration-capability-matrix.md) 已更新 | 项目记忆、标题生成和额外删除能力仍需核对产品取舍，文档更新不能替代运行验收 |

**归档的另一项风险**　[上下文写入失败](../electron/agent/host.ts#L300) 有通知，但 [RunStore.open](../electron/agent/host.ts#L448) 失败后仍可退化为无归档运行。应单独模拟仅 runs 目录不可写且 contexts 可写的情况，检查界面能否明确提示运行记录缺失。上下文保存成功不能证明审计数据已保存。

## 4. 下一轮交付顺序

1. **先修批准与取消的完整流程。** 增加真实策略批准成功的失败用例，再修 Promise 返回值和审批后复检。将普通工具、地图回调和 Python 内层审批纳入同一取消规则。
2. **并行修复 GIS 数据正确性。** 将嵌套 features、超限样本两个复现输入写入 Python 测试，同时保留现有峰值内存测试。
3. **补跨层验收。** 用一个真实开发版项目完成批准、运行、导出、取消、切换会话、重启和读取归档。检查只产生预期文件与图层，已读取的源文件未被记为新制品。
4. **完成迁移核对。** 清理不一致的矩阵统计，记录剩余平台验证、产品决策与真实缓存数据。暂不扩大工具裁剪范围。

**合入前建议条件**　正常批准可执行且取消后零新增执行，GeoJSON 选择正确根数组，图层读取有实际边界，真实桌面写入和重启恢复有可核对的结果。继续采用 TS 主控、Pi 推理和 Python GIS 执行的架构。当前发现主要集中于审批、读取和跨进程状态处理。

### 复验命令

在项目依赖已安装的 Node 环境及 Python 虚拟环境中，从仓库根目录执行。集成测试需要本机回环和临时管道。

```sh
git diff --check
npm run typecheck
npm test
(
  cd python-backend
  python -m pytest -q
)
```

本轮仅新增本报告，未修改业务代码与仓库测试，未打包、提交或推送。
