# OpenGIS 工具箱首批 30 个常用工具

本清单对照 ArcGIS Pro 工具参考，覆盖数据准备、矢量分析、空间统计和栅格处理。ArcGIS Pro 的工具行为和参数用于定义参考用例。OpenGIS 按现有 Python Operation 架构独立实现，首版支持范围见表。优先级是 OpenGIS 的实施建议。当前 30 项已经注册到项目工具箱，27 项为新增标准 Operation，3 项复用现有工具。

- **P0** 优先跑通数据准备、空间叠加及结果上图。
- **P1** 扩展常用专题分析和栅格工作流。
- **复用** 表示已有相关能力，仍需按该工具的首版契约验证。

## 数据管理

| 编号 | 子工具箱 | OpenGIS 工具 | 首版输入、偏好和输出 | 优先级 | ArcGIS Pro 参考 |
| --- | --- | --- | --- | --- | --- |
| 01 | 投影 | 矢量重投影 | 输入矢量和目标 CRS，由 PROJ 选择坐标转换。输出新图层并保留属性。 | P0 | [Project](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/project.htm) |
| 02 | 投影 | 定义投影 | 为缺失或明确标错 CRS 的副本指定 CRS。坐标值保持原样。 | P0 | [Define Projection](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/define-projection.htm) |
| 03 | 几何质量 | 检查几何 | 报告空或无效的几何，附输入行号和原因。输出问题表。 | P0 | [Check Geometry](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/check-geometry.htm) |
| 04 | 几何质量 | 修复几何 | 输出修复后的新图层，并报告无同类有效几何可以保留的输入行。 | P0 | [Repair Geometry](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/repair-geometry.htm) |
| 05 | 要素整理 | 合并图层 | 将兼容几何类型的多个图层纵向合并，按同名字段合并属性。输出新图层，保留重叠要素。 | P0 | [Merge](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/merge.htm) |
| 06 | 要素整理 | 按字段融合 | 按一个或多个字段消除同组要素间的边界，支持保留多部件或拆分单部件。输出融合图层。 | P0 | [Dissolve](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/dissolve.htm) |
| 07 | 要素整理 | 多部件转单部件 | 拆分多部件，复制原属性并添加来源 ID。输出单部件图层。 | P1 | [Multipart To Singlepart](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/multipart-to-singlepart.htm) |
| 08 | 属性处理 | 计算几何属性 | 选择平面面积或长度，输出平方米或米，可指定计算投影。输出带新字段的图层。 | P0 | [Calculate Geometry Attributes](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/calculate-geometry-attributes.htm) |
| 09 | 数据转换 | XY 表转点 | 指定 X、Y 和源 CRS，输出点图层和无效坐标行清单。 | P0 | [XY Table To Point](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/xy-table-to-point.htm) |
| 10 | 数据转换 | 导出要素 | 导出所选要素、字段或全部要素，首版支持 GeoPackage、GeoJSON、Shapefile。导出筛选后的要素时可先使用按属性提取。 | P0 · 复用格式转换 | [Export Features](https://pro.arcgis.com/en/pro-app/latest/tool-reference/conversion/export-features.htm) |

## 矢量分析

| 编号 | 子工具箱 | OpenGIS 工具 | 首版输入、偏好和输出 | 优先级 | ArcGIS Pro 参考 |
| --- | --- | --- | --- | --- | --- |
| 11 | 邻近分析 | 缓冲区 | 输入点、线或面，指定以米为单位的距离及是否融合。首版支持固定距离与字段距离，采用适合区域的投影进行平面计算。 | P0 | [Buffer](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/buffer.htm) |
| 12 | 邻近分析 | 多环缓冲区 | 输入递增距离与单位，选择互斥环带或累积范围。输出带距离字段的面图层。 | P1 | [Multiple Ring Buffer](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/multiple-ring-buffer.htm) |
| 13 | 叠加分析 | 矢量裁剪 | 用面掩膜提取点、线或面的内部部分。保留被裁剪图层的属性，报告空结果。 | P0 | [Clip](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/clip.htm) |
| 14 | 叠加分析 | 相交 | 计算两个输入的共同几何并保留双方字段。可选输出几何类型，同名字段自动加后缀。 | P0 | [Intersect](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/intersect.htm) |
| 15 | 叠加分析 | 擦除（差集） | 用面掩膜扣除重叠部分，保留输入图层属性。输出余下要素。 | P1 | [Erase](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/erase.htm) |
| 16 | 叠加分析 | 面叠加联合 | 对两个面图层生成相交与各自独有的区域，保留双方属性。 | P1 | [Union](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/union.htm) |
| 17 | 要素提取 | 按属性提取 | 根据字段条件输出新图层，首版支持比较、集合、区间、空值和 AND/OR 组合。 | P1 | [Select](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/select.htm) |
| 18 | 空间连接 | 空间连接 | 指定目标图层、连接图层、空间谓词和需保留的连接字段。一条匹配关系输出一条记录，可保留未匹配的目标要素。 | P0 | [Spatial Join](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/spatial-join.htm) |
| 19 | 邻近分析 | 生成邻近表 | 根据搜索半径和最近邻数量生成来源行号、匹配行号、米制距离及名次表。距离并列时按候选输入行号排序。 | P1 | [Generate Near Table](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/generate-near-table.htm) |
| 20 | 空间汇总 | 区域内汇总 | 按面区域统计匹配要素数，以及区内线长或面积之和，输出带汇总字段的区域图层。 | P0 | [Summarize Within](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/summarize-within.htm) |
| 21 | 属性统计 | 汇总统计 | 根据分组字段输出计数、总和、均值、最小值、最大值等统计表，明确空值规则。 | P0 | [Summary Statistics](https://pro.arcgis.com/en/pro-app/latest/tool-reference/analysis/summary-statistics.htm) |
| 22 | 网格生成 | 生成规则网格 | 指定投影坐标范围、单元尺寸和网格类型。支持正方形与六边形矢量网格。 | P1 | [Generate Tessellation](https://doc.esri.com/en/arcgis-pro/latest/tool-reference/data-management/generatetesellation.html) |

## 栅格分析与空间统计

| 编号 | 子工具箱 | OpenGIS 工具 | 首版输入、偏好和输出 | 优先级 | ArcGIS Pro 参考 |
| --- | --- | --- | --- | --- | --- |
| 23 | 栅格处理 → 投影 | 栅格重投影 | 指定目标 CRS、像元大小和重采样方法。输出 GeoTIFF，保留 NoData 定义，记录实际范围和分辨率。 | P1 | [Project Raster](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/project-raster.htm) |
| 24 | 栅格处理 → 网格 | 栅格重采样 | 在原 CRS 中改变像元大小，输出保持原栅格左上角对齐，可选择插值方式，默认最近邻。 | P1 | [Resample](https://pro.arcgis.com/en/pro-app/latest/tool-reference/data-management/resample.htm) |
| 25 | 栅格处理 → 提取 | 按掩膜提取栅格 | 首版输入栅格与矢量面掩膜，输出保留原网格的裁剪 GeoTIFF，掩膜外为 NoData。 | P1 | [Extract by Mask](https://pro.arcgis.com/en/pro-app/latest/tool-reference/spatial-analyst/extract-by-mask.htm) |
| 26 | 栅格分析 → 像元计算 | 栅格计算器 | 支持四则、比较及条件运算，检查栅格对齐，处理 NoData 和除零。输出 GeoTIFF。 | P1 | [Raster Calculator](https://pro.arcgis.com/en/pro-app/latest/tool-reference/spatial-analyst/raster-calculator.htm) |
| 27 | 栅格分析 → 分区 | 分区统计表 | 按矢量面或分类栅格分区，输出像元数、有效值计数、均值、最小值和最大值等。记录网格对齐和边界像元策略。 | P1 | [Zonal Statistics as Table](https://pro.arcgis.com/en/pro-app/latest/tool-reference/spatial-analyst/zonal-statistics-as-table.htm) |
| 28 | 地形分析 → 表面 | 坡度 | 从 DEM 生成度数或百分比坡度 GeoTIFF，明确高程单位、像元尺寸及边界 NoData。首版使用平面方法。 | P1 | [Slope](https://pro.arcgis.com/en/pro-app/latest/tool-reference/spatial-analyst/slope.htm) |
| 29 | 空间统计 → 密度 | 核密度 | 输入点或线、权重字段、搜索半径和像元大小，输出密度 GeoTIFF。使用已有 Operation 时记录核函数、带宽定义及密度单位。 | P1 · 复用核密度 | [Kernel Density](https://pro.arcgis.com/en/pro-app/latest/tool-reference/spatial-analyst/kernel-density.htm) |
| 30 | 空间统计 → 聚类 | 基于密度的聚类 | 首版输入点，选择支持的密度聚类方法和参数，输出保留原始要素身份的聚类 ID 和噪声标记。 | P1 · 复用高级聚类 | [Density-based Clustering](https://pro.arcgis.com/en/pro-app/latest/tool-reference/spatial-statistics/densitybasedclustering.htm) |

## 工具箱接入约定

- UI 沿用两级工具箱和单行工具条目。点击后展示用途、算法偏好和用户提示词。任务的输入图层、输出文件和运行位置由 Agent 在会话里处理。
- 每个工具定义可校验的输入、参数、输出和警告。Agent 通过现有 Operation 流程执行，按需回载结果图层。输出采用新文件或新图层，源数据更新需要用户明确请求。
- 优先共用图层读写、CRS 转换、空间索引、字段映射及结果回载。保留独立工具名称和参数语义，用户可把「合并图层」「按字段融合」「面叠加联合」理解为三个不同操作。
- 复用候选是[格式转换](../python-backend/opengis_backend/operations/builtin/format_converter/operation.json)、[核密度](../python-backend/opengis_backend/operations/builtin/kernel_density/operation.json)和[高级聚类](../python-backend/opengis_backend/operations/builtin/advanced_clustering/operation.json)。已有实现的算法、参数和输出需逐项核验后再标记为可用。

## 建议验收顺序

1. **数据准备**。用同一份含缺失 CRS、无效几何和非 ASCII 字段的样例验证定义投影、重投影、几何检查、修复和导出。检查 CRS、坐标变化、原始 ID 和字段类型。
2. **矢量闭环**。用「裁剪地铁站和 POI → 500 米缓冲区 → 按行政区汇总覆盖与 POI 数量 → 上图」验收。用已知几何核对面积与匹配数，覆盖边界点、一对多、重叠缓冲区和空结果。
3. **栅格闭环**。用带 NoData 的小型 DEM 验收重投影、重采样、掩膜、坡度和分区统计。核对 CRS、仿射变换、像元对齐、NoData 与统计值。
4. **复用核验**。用相同输入和可比参数与 ArcGIS Pro 对照。几何比较使用要素数、来源 ID、总面积或长度及容差。核密度和聚类须注明核函数、权重、距离模型及算法差异，记录可比行为和暂未覆盖的能力。
