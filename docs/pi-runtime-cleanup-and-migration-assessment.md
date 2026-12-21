# Pi 内核修复、代码清理与迁移验收

2026-12-18 · dev · 基于当前工作区

**桌面 Agent 的主运行链路已迁移到 TypeScript 与 Pi。旧能力兼容和桌面发布验收仍有工作。** 本轮处理了取消提前结束、业务失败被标为成功和 GeoJSON 文件完整性三个问题，并删除了无生产调用方的旧 Pi 入口。

问题来源见[第三轮复验报告](pi-runtime-revalidation-2026-12-18-round3.md)。产品能力取舍见[迁移能力表](ts-migration-capability-matrix.md)。

## 本轮修复

| 问题 | 当前行为 | 回归覆盖 |
| --- | --- | --- |
| 取消期间界面提前空闲 | 界面收到取消请求的受理结果后等待运行终态。Main 向 Python 请求清理确认，Host 同时等待 Pi 终态与 Python 清理。重复取消复用原流程。清理超时或接口失败显示无法确认结果 | Host 在清理前拒绝下一轮启动，清理成功和失败各发一次终态。普通工具在途时取消接口等待确认。聊天状态测试覆盖受理及拒绝 |
| Python 业务失败被标记为成功 | Python 执行服务将顶层显式失败对象转换成外层失败结果。Main 保留错误码和详细字段，并将结果标记为 isError。业务数据中的嵌套字段不参与状态判定 | 通过执行服务请求无效的 inspect_dataset 样本量，验证外层返回失败并保留错误详情。现有运行时依据 isError 更新界面与归档 |
| 损坏的 GeoJSON 被当作有效制品 | 流式分页会继续解析要素数组之后的根成员和文件尾部。缺少根对象闭合、数组尾逗号及尾随非法内容返回读取失败 | 参数化验证三种损坏输入及要素中途截断。合法后续成员、原有分块读取与峰值内存测试继续保留 |

普通 Python 工具可能无法立即中断。当前取消接口最多等待 30 秒确认清理，Main 的请求上限为 35 秒。超时后会报告执行结果未知，已发生的写入需要核实。关窗或进程崩溃场景同样无法保证撤销已经发出的文件或地图操作。

修复入口见 [AgentHost](../electron/agent/host.ts)、[Electron IPC](../electron/ipc/piHandlers.ts)、[Python 运行服务](../python-backend/opengis_backend/server.py)、[聊天状态](../src/stores/chatStore.ts)和[制品读取](../python-backend/opengis_backend/tools/builtin/artifact_tools.py)。

## 清理范围与保留理由

| 内容 | 处理 | 依据 |
| --- | --- | --- |
| 一次性 Pi 实现与产物 | 移除旧 `electron/agent/pi.ts`，构建脚本仅生成 `runtime.cjs` | 正常聊天由 PiManager 启动 `runtime-entry.ts`；工作区内剩余旧路径记录位于历史 benchmark |
| Python sidecar 的旧 Pi 启动变量 | 移除项目主动注入的旧入口、Node 路径和运行模式参数 | Python 服务已无对应的启动消费者，Pi 生命周期由 Electron Main 管理 |
| 无调用路径的状态与方法 | 删除未使用的 Python Host 缓存、Host 等待器与时间字段、RunStore 无调用方方法、重复的取消提示和临时调试输出 | 归档文件布局保留，存量运行历史仍可由 Python RPC 读取 |
| 通用 WS 凭据与执行通道 | 移除 Pi IPC 未使用的 WS 凭据参数 | Renderer 与 Python 的普通 RPC 仍使用其现有认证，执行服务继续使用独立凭据 |
| Python 专用执行、GIS 计算及归档读端 | 保留 | 用户脚本、解释器复用、文件解析、空间计算和旧项目兼容依赖这些能力 |
| 历史 benchmark 与文档 | 保留历史记录 | 旧 replay runner 还引用已删除的 Python Agent 类。这一基准入口需要另行迁移到 TS 才能重跑，未用于本轮验收 |

## 核心迁移完成度

桌面聊天从 `ChatStore` 进入 `pi:start-run`，由 `AgentHost` 和 `PiManager` 启动常驻 Runtime。模型请求、推理循环、流式消息、工具编排、技能发现、会话与归档写入都经过 TS 主链路。文件和地图直接使用原生工具，Python 保留沙箱、GIS 执行及部分项目 RPC。仓库生产路径的旧 Python Agent 入口已退出。依据见[聊天入口](../src/stores/chatStore.ts)、[Pi Runtime](../electron/agent/runtime.ts)和[能力对照表](ts-migration-capability-matrix.md)。

| 验收层级 | 判断 | 剩余事项 |
| --- | --- | --- |
| Agent 核心切换 | 已完成 | TS Pi 已承担主循环与进程管理，Python 的角色为工具与计算服务 |
| 控制与恢复能力 | 自动化主场景通过 | 需要桌面验证窗口重载、跨会话审批、写入后回执丢失，以及 Windows 进程树 |
| 保留功能等价 | 部分完成 | 项目记忆仍待接入或确认保留范围，模型标题已有本地替代，运行恢复及部分旧界面能力仍需核对产品决定 |
| 发布和性能 | 尚待验证 | 真实桌面启动、地图操作、供应商缓存收益和平台兼容 |

QGIS MCP、Workflow 和后台实时渲染 Worker 继续按原决策退出。下一步应完成剩余能力取舍及桌面验收，再决定主分支合并。当前仍保留 TS 清单、工具矩阵和 Python 注册表，已有一致性检查，后续可从同一元数据来源生成，减少手工维护。

## 测试结果

- TypeScript 类型检查和 `git diff --check` 通过。
- Electron 与前端 26 个测试文件、239 项通过。
- Python 184 项通过，输出 7 条依赖或测试框架警告。
- Pi 子进程崩溃恢复、TS 到真实 Python 工具服务的回调、TS 归档的旧接口读取测试通过。

测试使用本机回环端口和临时管道。本轮未打包，未验证真实 Electron 界面、Windows 进程树和真实模型缓存统计。
