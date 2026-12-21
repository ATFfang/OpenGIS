> ⚠️ 迁移中：当前实现已切换到 TS Agent Host（`docs/ts-agent-host-architecture.md`），本文描述的是之前的 Python host 时代。

# 为 OpenGIS Pi Agent 添加工具

## 1. 工具的定义结构

底层由两个 dataclass 描述（`tools/schema.py`）：

- **`ToolParam`**：单个参数，字段 `name / type / description / required / default / options / min_value / max_value`。`type` 取自 `ParamType` 枚举：`file_path / number / string / enum / boolean / geometry / crs / layer_ref / array / object / any`。
- **`ToolSchema`**：一个工具的完整定义。关键字段 `name / display_name / description / category / params / returns / examples / tags / version / group`。其中 **`group`** 决定工具属于哪个 tool group（`core / osm / datasource / subagent / report`），profile 靠它过滤。

工具通过 **`@tool` 装饰器**定义并自动注册（`tools/registry.py:43-120`）。装饰器会把函数包成异步 `wrapper`，异常自动包成 `ToolResult(success=False, error=...)`，同步函数自动丢进线程池执行。

---

## 2. 新增流程（分步）

### 步骤一（必做）：编写工具文件

在 `python-backend/opengis_backend/tools/builtin/` 下新建 `my_tool.py`，用 `@tool` 装饰器。范式参考 `builtin/glob_tool.py`：

```python
from opengis_backend.tools.context import ToolContext
from opengis_backend.tools.registry import tool


@tool(
    name="my_tool",                    # LLM 调用用的唯一函数名（全局唯一）
    display_name="My Tool",
    description="一句话说清它做什么、什么时候用（LLM 靠这段选工具）",
    category="vector",                 # vector|raster|statistics|conversion|visualization|data|system...
    params=[
        {"name": "input_path", "type": "string", "required": True,
         "description": "输入文件路径"},
        {"name": "mode", "type": "enum", "required": False,
         "options": ["a", "b"], "default": "a", "description": "运行模式"},
    ],
    returns="dict，包含 output_path / feature_count 等",
    examples=["my_tool(input_path='data.geojson')"],
    needs_context=True,                # 需要 ctx.notify / workspace 时设 True
    group="core",                      # ★ 决定哪些 profile 能用它（见步骤三）
)
def my_tool(ctx: ToolContext, input_path: str, mode: str = "a") -> dict:
    # needs_context=True 时 ctx 是第一个位置参数，runtime 自动注入。
    # 不要把 ctx 写进 params。
    return {"output_path": ..., "feature_count": ...}
```

要点：

- **函数签名必须与 `params` 对齐**。`needs_context=True` 时首参为 `ctx`，且 `ctx` 不写进 `params`。
- **同步函数**会被自动丢到线程池执行；`async def` 也支持。
- 不必在函数体里 try/catch 全包——装饰器已把异常统一包成 `ToolResult`（`registry.py:89-108`）。
- 返回值放进 `ToolResult.data`。

### 步骤二 选择工具组

在 `agent/execution/tool_packs.py` 检查名称映射。为同类工具复用已有的 pack。需要通过任务文本自动加载时，补充对应的触发词。未自动加载的工具可通过 Pi 的 `load_tools` 加载。

### 步骤三 验证权限

`agent/factory_common.py` 根据 AgentProfile、请求组和功能开关过滤注册表，再生成 schema 和 Python 可调用函数。工具的注册 group 控制可用范围，pack 控制哪些 schema 发送给模型。检查 `agent/governance/` 中的副作用权限，确保直接调用和 Python 调用一致。

### 步骤四 补测试

在 `tests/test_agent_tools.py` 检查注册、参数校验和结果。在 `tests/test_pi.py` 检查按需加载、受限角色和多轮调用。地图工具还需要在前端验证对应的 RPC 参数、状态变更和失败回执。
