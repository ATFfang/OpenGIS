> ⚠️ 迁移中：当前实现已切换到 TS Agent Host（`docs/ts-agent-host-architecture.md`），本文描述的是之前的 Python host 时代。

# OpenGIS Pi 工具分层

## 一次任务的调用路径

1. Python 根据 profile、任务指定的 group、功能开关和禁用名单过滤工具。Pi 进程只能访问这份清单。连接测试和标题生成没有业务工具。
2. `agent/pi_bridge.py` 把历史、任务提示、工具定义和预算发送到 `electron/agent/pi.ts`。Pi 负责模型流、顺序调用和终止。Python 保存配对的调用与结果，取消时丢弃未配对的调用。
3. 首次请求带上常用工具和根据任务选出的 pack。模型可用 `load_tools` 补充其他允许的 pack，下一步生效。全部加载后移除加载工具。新任务重新选择，历史消息保留。
4. `ToolRuntime` 校验业务工具参数和权限。桌面端首次操作地图时通过 `rpc.agent.open_map_channel` 建立任务专用的本地连接。Pi 使用一次性凭据连接 preload，直接调用已有地图处理器并等待回执。浏览器没有 preload 时保留 WebSocket 路径。图层样式与可见性在一次操作中更新。GeoJSON 文件按路径传递，前端负责解析。
5. Python 执行器按需启动。任务内共享命名空间，任务结束或取消时回收。Python 调用注册工具也要经过权限检查。

## 上下文与任务设置

- `electron/agent/compaction.ts` 接入 Pi 的 `transformContext`。每次请求前用 `pi-ai` 的 `estimateContextTokens` 计算用量。接近窗口限制时按需加载 `pi-coding-agent`，调用 `shouldCompact`、`findCutPoint` 和 `generateSummaryWithUsage`。只使用 SDK 压缩接口，不引入 CLI 的文件或命令行工具。
- 模型窗口优先读取 Pi 目录。未识别的自定义模型沿用 128000 token 窗口假设。摘要使用当前模型和同一请求预算，生成摘要时不暴露工具。
- 系统消息和工具声明独立保留。只有成功生成摘要后才移动归档位置，切分不能把工具调用和结果拆开。恢复时按原始消息位置读取，历史回放仍可查看完整记录。
- 对话消息携带 `agent_options`。队列仅保存允许的选项，包括采样参数、推理强度、自动压缩、连续失败上限、Python 执行超时、审批交互和结果展示偏好。关闭确认时仍需遵守权限策略，要求审批的操作会被拦截。自动展示偏好通过系统指令传达。
- `electron/agent/mapChannel.ts` 在 macOS 和 Linux 使用 Unix 域套接字，在 Windows 使用命名管道。通道只接受已注册的地图方法，禁止自动更换底图。任务结束时释放连接。Python 保留工具权限检查、参数适配、输出裁剪和归档。

## 回归检查

安装 Node 和 Python 项目依赖后，运行 `npm run typecheck`、`npm test`，并在 python-backend 目录运行 `python -m pytest -q`。Pi 集成测试使用本地回环 HTTP 服务模拟流式模型。桌面地图实际渲染和真实模型的工具选择质量需要单独验证。
