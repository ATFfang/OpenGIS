# OpenGIS 接入 deck.gl 技术规格

状态为实施中。当前基线为 Electron、React、MapLibre GL JS 4.7.1、Pi TypeScript 工具和 Python 分析沙箱。

已接入首个散点模式。Agent 通过 `render_thematic(action="scatter", layer_id="poi", radius_px=6, color="#06b6d4")` 切换现有点图层，图层面板和 `action="restore"` 可恢复原样式。客户端使用 deck.gl 9.2.0 与 luma.gl 9.2.2，前者的依赖范围会允许不兼容的新版 luma.gl，因此锁定实际构建通过的组合。

首个散点模式已通过无头 Chromium 的 WebGL2 冒烟验证，覆盖实际绘制像素、与 MapLibre 点层混排、点选、可见对象框选、地图 Canvas PNG 读取以及图层移除。该验证使用 SwiftShader 和小数据集，Electron 硬件加速与性能验收仍待进行。

散点和聚合单元框选当前返回屏幕拾取命中。后续阶段继续实现源数据空间框选、deck 选中高亮、OD、样本图层自动恢复及导出和性能验收。下文为完整目标设计。

已加入二维热力、3D 热力、六边形和方格聚合。Agent 调用 `render_thematic(action="aggregate", layer_id="poi", aggregation_mode="hexagon", statistic="mean", field="price", size_m=500)`。其他模式为 `heatmap`、`heatmap-3d` 和 `grid`。二维热力用像素半径计算平滑密度，3D 热力用聚合值控制六边形柱的颜色和高度。六边形半径与方格边长以米为单位。计数模式给每条有效记录权重 1，求和与均值跳过缺失和无效数值。二维热力同时排除负权重。

六边形和方格使用 CPU 分箱，支持查看可见单元的记录数与统计值。二维热力允许点击穿透。图层面板显示色带、统计字段和尺寸，支持调节透明度和恢复原样式。

散点模式已支持复用分类映射、分级断点、色带和图例。Agent 导入时可传 `point_renderer` 为 `auto`、`maplibre` 或 `deck-scatter`。桌面 Agent 默认选 `auto`。客户端使用实际要素数判断，纯点数据从 100,000 个要素起尝试 deck.gl，渲染不可用时回退到常规点图层。工具返回 `renderer` 与选择原因 `renderer_reason`。100,000 是初始启发式规则，仍需通过 Electron 性能测试校准。常规标注和聚类任务可指定 MapLibre。


## 1. 交付目标与边界

用户可以说“把餐饮点按 500 米半径聚合为六边形，颜色表示平均消费”，随后拖动图层到道路下方，点击单元查看平均值，框选区域并导出当前地图。Agent、图层面板、查询结果和导出必须对应同一份配置。

- 借鉴 Kepler.gl 的数据源与可视化分离设计。只引入所需 deck.gl 模块。沿用 OpenGIS 图层树、相机、属性弹窗、Chat 和制图设计器。[Kepler.gl 图层参考](https://docs.kepler.gl/docs/user-guides/c-types-of-layers)
- MapLibre 管底图、相机、普通矢量、聚类、栅格、文字和既有分类分级。deck.gl 负责新增专题表达。保留原有 Pi 调用与手写脚本兼容性。
- 复杂参数由 Agent 设置。图层面板呈现模式、字段、单位、图例、显隐、排序、透明度和恢复基础样式。沿用已关闭分类面板入口的交互约定。
- 首期限定二维墨卡托视图。三维遮挡、轨迹播放、H3、点云和超大数据瓦片化各自单独验收。首期不增加后台常驻服务。
- 试点顺序为散点 → 热力 → 六边形 → OD。先用散点验证可拾取对象和图层混排，后续三种分别覆盖连续表面、聚合单元与跨点连线。

## 2. 代码落点与职责

| 位置 | 落地要求 |
| --- | --- |
| [数据类型](../src/services/geo/types.ts) | 扩展 LayerRenderType、LayerStyle，新增可序列化的专题配置。旧工程缺少新字段时按现有规则处理。 |
| [数据注册表](../src/services/geo/layerDataRegistry.ts) | 集中解析全量数据、版本、稳定 ID 和列缓存。区分样本与全量。 |
| [图层状态](../src/stores/mapStore.ts) 与 [持久化](../src/services/layerPersistence.ts) | 维护唯一逻辑顺序与样式，按引用释放资源。持久化仅保存可恢复的数据源描述和配置。 |
| [地图同步](../src/features/map/MapView.tsx) 与 [引擎](../src/features/map/engine/MapEngine.ts) | MapEngine 拥有每个 map 实例唯一的 DeckLayerManager。MapView 提交一轮完整图层变化，管理器合并为一次 overlay.setProps。 |
| [渲染器注册表](../src/features/map/renderers/index.ts) | 为注册项声明 backend 和可用交互能力。deck 工厂接收纯数据与样式，返回图层描述，统一创建实例。 |
| [点选](../src/features/map/identify/IdentifyController.ts) 与 [框选](../src/features/map/identify/BoxSelectController.ts) | 保留现有鼠标手势、节流和液态玻璃弹窗，抽出统一查询和高亮适配器。 |
| [图层面板](../src/features/layers/LayerPanel.tsx) | 依据渲染能力展示摘要与可用操作，隐藏对当前模式无效的控件。 |
| [导出](../src/features/map/export/mapExport.ts)、[地图快照](../src/features/layout-composer/mapSnapshot.ts)、[图例](../src/features/layout-composer/layoutLegend.ts) | 共用渲染就绪检查、图例元数据与失败提示。 |

## 3. 依赖验证与生命周期

1. 先在开发分支验证 WebGL2、Electron 硬件加速和现有 MapLibre。选取 peerDependencies 相容的同一发行系列，锁定 @deck.gl/core、@deck.gl/mapbox、@deck.gl/layers、@deck.gl/aggregation-layers，提交 lockfile。检查 npm ls 中 deck.gl 和 luma.gl 的重复实例。记录所用版本与产物体积增量。若必须升级 MapLibre，单独提交升级与回归结果。
2. 仅在首次请求高级图层时动态加载模块。创建 MapboxOverlay({ interleaved: true, layers: [] })，通过 map.addControl 挂载。相机和事件由 MapLibre 驱动。共享 WebGL2 可在底图标注和业务图层之间插入绘制。[集成文档](https://deck.gl/docs/developer-guide/base-maps/using-with-maplibre)
3. 建议在 src/features/map/engine/DeckLayerManager.ts 提供 sync、pickPoint、pickBox、clearSelection、dispose。模块加载用单个 Promise 合并并发，失败后允许重试。每次异步返回检查 map 实例、工作区及 revision，丢弃过期任务。
4. MapEngine.syncLayer 当前默认创建 GeoJSON source，并统一调用标签和过滤逻辑。deck 分支必须在这一步之前分流，避免同一数据重复建源。需要额外 MapLibre 标签时显式登记子层及其所有权。
5. 保持 deck 图层 id 稳定，例如 deck/<逻辑ID>/<角色>。使用稳定 data 引用、updateTriggers 和按需属性更新。相机移动、透明度和重排不得重新解析或上传全量数据。
6. 在 style.load、图层换型、上下文恢复后，从最新 store 重建并重排。MapView 当前只比较逻辑 ID 数组，需额外检查物理子层和锚点变化。兼容扩展层自行同步的既有约定。
7. 地图销毁时按所选版本的控制器生命周期移除 Overlay，解除监听，释放缓存和高亮。重复 dispose 安全。WebGL2 不可用时，普通图层照常运行，新增高级渲染请求返回明确错误，恢复工程时显示可恢复的降级状态。

## 4. 数据和样式契约

第一阶段支持同一逻辑图层换型。保留原始图层 ID、数据、相机、显隐、排序和透明度。记录首次进入高级模式之前的样式，恢复时原样还原，连续换型不会覆盖这份快照。Agent 设置常规分类或分级时清除失效的高级配置。

~~~ts
type Metric =
  | { op: 'count' }
  | { op: 'sum' | 'mean'; field: string }

type DeckStyle =
  | { renderType: 'deck-scatter'; radiusPx: number; color: string }
  | { renderType: 'deck-heatmap'; radiusPx: number; weightField?: string; palette: string[] }
  | { renderType: 'deck-hexagon'; radiusM: number; colorMetric: Metric; palette: string[] }
  | { renderType: 'deck-arc'; targetLngField: string; targetLatField: string; widthPx: number }
~~~

| 模式 | 首期输入与默认值 | 行为 |
| --- | --- | --- |
| ScatterplotLayer | Point，半径 4 CSS px，沿用原色 | 一点一条记录，稳定 ID，支持悬停、点选、框选 |
| HeatmapLayer | Point，半径 30 CSS px，默认权重 1 | 热度随缩放变化。点选穿透，框选取范围内原始点 |
| HexagonLayer | Point，半径 500 m，默认 count | 二维色带，显示统计口径和数值。计数、求和、均值分开验证 |
| ArcLayer | Point 为起点，两个属性字段给出终点经纬度，默认宽 2 CSS px | 每条弧对应一条 OD 记录。标明起终点关系，避免被解读为实际行驶路线 |

- 半径、宽度须为有限正数；透明度采用 0 到 1。校验几何类型、字段、经纬度与色带。空值和非法值单独计数，均值分母只含有效数值，0 是有效值。全空或无有效坐标时拒绝提交，返回可改正的原因。
- 统一使用 WGS84 经度、纬度顺序。首期遇到 MultiPoint、混合几何或投影未识别的输入，返回受支持类型及转换建议。后续拆分多点时保留原记录 ID 和子点序号。
- 预先计算带稳定行号的有效记录集合。MapLibre 表达式无法直接在 deck 上运行，需从同一业务过滤条件编译筛选逻辑，过滤后再聚合。无法实现的过滤条件明确报错，禁止悄悄忽略。
- 使用 resolveVectorGeoJSON 并核实 dataHandle 仍有效。恢复后只有 sample 时，先按文件路径恢复并验证数据版本。恢复失败时显示缺失或样本状态，禁止返回全量统计。已有 ensureFullVectorLayer 失败时会返回原图层，调用方必须再检查。
- 现阶段 8 MiB 分块读取解决 IPC 单次传输问题，完整 GeoJSON 仍会解析到内存。deck 分支按需构建 TypedArray，缓存键包含数据版本、过滤版本及所用字段。禁止按属性字符串去重或在每次绘制时复制整个 FeatureCollection。[大文件路线](large-geojson-loading-roadmap.md)
- 后续支持一份数据派生多个图层时，引入 datasetId、revision 和引用计数。当前 mapStore 按单层释放句柄，改造前禁止直接共享可释放的 dataHandle。验证删除任一派生层后其他层仍可查询，最后一层删除才释放 Blob URL 和 GPU 缓冲区。

## 5. 混合排序算法

MapStore.layers 从底到顶，LayerPanel 反向显示。渲染和拾取使用相同的逻辑排名表。每个业务图层登记有序的物理子层列表，显式记录底色、描边、文字等角色。替换 MapEngine.applyLayerOrder 中依赖字符串前缀的归属判断，避免 ID 为 a 和 a-b 时误匹配。

1. 在一轮增删与换型结束后，对所有有效 MapLibre 业务子层按低到高重排。保留底图自身图层及业务层之间的既有边界。
2. 从顶向底扫描业务层。遇到 MapLibre 图层，记录其当前存在的最底部子层 ID。遇到 deck 图层，使用最近记录作为 beforeId。顶部无锚点时省略 beforeId。
3. 将 deck 图层按低到高传入同一 Overlay。相同 beforeId 对应的组内使用数组顺序。遇到缺失锚点重新计算，禁止引用已移除的 ID。[Overlay 排序接口](https://deck.gl/docs/api-reference/mapbox/mapbox-overlay)
4. 显隐、删除、重加、底图切换、换型、标签开关都需要检查锚点。仅当物理顺序或锚点有变化时重新排序。

例子从下到上为行政区填充和描边、六边形、热力、道路、散点。六边形和热力的 beforeId 都指向道路首个物理子层，散点没有锚点。删除道路后这三个 deck 图层按六边形、热力、散点排列。将道路移至行政区之下后复核截图与点击优先级。

## 6. 点选、框选与高亮

统一由现有控制器接收鼠标事件。禁用会重复打开弹窗的独立 deck 点击回调。归一化对象包含 layerId、kind、featureId 或 cellId、datasetRevision、properties、可选 geometry、rank。kind 区分 feature、cluster 和 aggregate。缓存索引只在同一版本内有效。

### 点选

- CSS 像素坐标同时传入 MapLibre queryRenderedFeatures 和 Overlay 的 pickMultipleObjects。限定可见且可拾取业务层。悬停沿用节流，只取最高优先级结果。设置合理的拾取深度上限并测试重叠情况。
- 映射回逻辑层后按层排名降序，同层保留引擎拾取顺序。按逻辑层 ID、对象类别、稳定 ID 去重。相同属性的不同要素必须分别显示，来自填充和描边的同一要素合并。
- 仅当最高命中是普通聚类时触发放大。当前 IdentifyController 使用 find 查找任意聚类，需要调整，防止下层聚类抢走上层散点点击。六边形显示指标、单位和分箱参数。热力默认穿透。
- 无命中、隐藏、删除、换型或过滤后清理失效选择。只有 deck 图层时仍能拾取，移除当前基于 MapLibre 白名单为空的提前退出。

### 框选

- 规范化正向与反向拖框。屏幕可见对象查询使用 queryRenderedFeatures 和 pickObjects。GPU 拾取可能漏掉被完全遮挡的对象，涉及全量计数的请求必须走原始数据查询。
- 散点和热力按点中心落入选区查询原始记录。二维旋转地图将框的四角反投影成多边形，索引用包围盒粗筛再做精确判断。处理经度跨界和重复世界副本。
- 六边形默认返回可见单元，显式下钻才返回成员。GPU 聚合无法直接列举单元内的点。首期可采用 CPU 聚合保留成员映射，或关闭下钻并说明原因。严禁用矩形内点数替代单元成员数。[聚合能力限制](https://deck.gl/docs/api-reference/aggregation-layers/overview)
- OD 默认选取屏幕框内可见弧线，返回对应记录。区分可见弧线与起终点在框内两种条件。未实现精确相交时标明可见对象口径。
- 弹窗按图层分组，并区分原始记录数和聚合单元数。分页显示，批量选择只向 Agent 传递选择句柄、版本、范围和摘要。切换工作区使旧句柄失效。
- MapLibre 采用 feature-state，deck 使用选中属性或专用高亮层。辅助层设为不可拾取，保持悬停与已选状态独立。删除图层或清空选择后两侧同步清理。

## 7. Agent 调用与失败处理

扩展已有 render_thematic 的 action，保留 categorized、graduated。拟增加 scatter、heatmap、hexagon、arc、restore。沿用工具包按需加载，避免为不同图层重复暴露相似工具。

~~~json
{
  "action": "hexagon",
  "layer_id": "poi",
  "radius_m": 500,
  "color_metric": { "op": "mean", "field": "avg_price" },
  "palette": ["#e0f2fe", "#38bdf8", "#0369a1"]
}
~~~

1. 修改 [工具语义](../python-backend/opengis_backend/agent/execution/tool_semantics.py) 和 [聚合入口](../python-backend/opengis_backend/tools/builtin/consolidated_tools.py)，核对生成器输入，使用 [清单生成脚本](../python-backend/scripts/dump_tool_manifest.py) 更新 manifest。检查按需加载、旧名称和参数校验。
2. 在 [TS 原生地图工具](../electron/agent/tools/map/nativeMapTools.ts) 分发并转换 snake_case 参数，在 [RPC 样式处理](../src/services/rpc/handlers/map/style.ts) 与 [Schema](../src/services/rpc/handlers/schemas.ts) 定义严格的分支校验。复用现有地图通道，Python 只参与工具定义或明确请求的分析。
3. 请求先验证数据、字段和渲染能力，构造候选配置，成功后一次提交。异步失败时仅允许同一 revision 回滚。重复 callId 不重复创建图层，移除或替换中的图层拒绝过期更新。
4. 返回 layer_id、render_type、状态、实际生效参数、有效和跳过记录数、数据覆盖范围及警告。区分已接受、已呈现、失败。首帧未完成时工具不得宣称画面已就绪。
5. 错误至少覆盖 unsupported_backend、invalid_geometry、invalid_field、invalid_value、source_unavailable、stale_revision、render_timeout。保留原始图层，提供可读的中文说明。用户可恢复进入高级模式前的样式。

## 8. 导出和工程恢复

- 快速截图、Agent 导出、Layout Composer 地图框均验证同一逻辑版本。等待 MapLibre 空闲与目标 deck 版本实际完成绘制。仅依赖地图 idle 事件可能截到旧帧。超时显式失败，禁止悄悄输出缺层图片。
- 覆盖 1×、2×、高 DPR 和透明背景。导出临时调整 pixelRatio 时在 finally 恢复并重绘。避免截图包含 hover、选择辅助层与 HTML 控件。图例读取实际色带、数值域、单位和过滤结果。
- 工程以 JSON 保存版本、来源、业务字段、单位和色带。GPU 对象、Blob URL、函数、缓存和悬停状态均为运行时资源。重开时先恢复数据，再按顺序创建图层。旧工程继续支持原有分类分级和普通图层。
- 缺文件、数据列变化、GPU 不可用时保留工程原配置，展示原因并提供恢复基础样式操作。加载失败不能覆盖已有工程。切换工作区期间取消旧任务。

## 9. 分阶段实施与验收

| 阶段 | 交付和依赖 | 放行标准 |
| --- | --- | --- |
| T1 兼容验证 | 锁定依赖，最小共享画布，先跑散点 | 现有 Electron 上单画布、平移缩放同步、底图切换可恢复，记录 WebGL2 和显卡信息 |
| T2 图层生命周期 | 类型、注册表、管理器、数据解析，依赖 T1 | 显隐、透明度、删除、常规与 deck 换型都生效，无重复 source 或重复事件 |
| T3 排序与查询 | 逻辑排名、点选、框选、高亮，依赖 T2 | 混排样例、纯 deck、重合点、底层聚类、旋转框选均通过 |
| T4 专题表达 | 热力、六边形、OD 工厂，依赖 T2 和 T3 | 使用已知值核对聚合、字段映射、空值、单位及过滤，明确下钻能力 |
| T5 Agent 与图层面板 | 工具分发、RPC、摘要、恢复，依赖 T4 | 通过真实工具入口完成创建、改参、换型、恢复和错误回滚 |
| T6 工程及导出 | 持久化、恢复、快照、图例，依赖 T4 | 重开与原工程一致，PNG、JPG 和布局快照无遗漏，缺源可诊断 |
| T7 性能和回归 | 汇总 T1–T6，默认启用前验收 | 提交基线对照、测试结果、复现步骤、已知限制和关闭新渲染路径的方法 |

### 测试数据与可核对结果

- 构造两个足够分离的点簇，每簇内部点坐标相同。第一簇金额为 0、10、20，第二簇为 40、空。无权计数分别为 3、2，按有效金额均值分别为 10、40。过滤到金额大于 0 后分别为 15、40。另加两条属性相同而 ID 不同的记录验证去重。
- 构造相交 OD、非法经纬度、全空数值列、不可用文件、同名前缀图层、旧版工程。验证失败后图层顺序、过滤、相机和原样式一致。
- 准备 1 万、10 万、100 万点和约 300 MiB 文件。固定设备、分辨率、DPR、缩放及数据种子，比较现有 circle 和 deck-scatter。记录冷启动、首次可见、交互帧耗时 P95、点选与框选 P95、峰值内存、导出时间。至少 3 次冷启动，每组 30 次交互。数据解析、上传、绘制分别计时。
- 建议初始目标为参考机上 10 万点平移帧耗时 P95 ≤ 33 ms，点选 P95 ≤ 100 ms，框选首屏 P95 ≤ 500 ms。百万点及 300 MiB 先记录实测上限。重复加载删除 20 次后，受管图层、监听器和缓存计数应回到基线。目标均待实测。
- 自动化覆盖排序纯函数、过滤和聚合、拾取合并、清理、持久化及工具契约。执行 npm run typecheck 与相关 Vitest。真实 Electron 中检查硬件加速及降级、浅深色主题、导出对照和工作区切换。仅靠模拟 WebGL 的测试不足以验收显示效果。
- 每阶段独立提交。若共享上下文或截图验证失败，暂停默认启用，保留 MapLibre 路径与原工程。开发交付应附使用的数据规模、环境、命令、结果和失败复现步骤，便于后续独立验收。
