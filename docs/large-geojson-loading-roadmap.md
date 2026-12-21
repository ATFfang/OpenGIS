# 大型 GeoJSON 地图加载

已移除二进制读取的 100 MiB 单文件限制。按视口加载矢量瓦片仍待开发。

## 当前行为

- 文件栏和 Agent 按路径加载大 GeoJSON 时，每次通过 Electron IPC 读取最多 8 MiB。文件发生变化时停止本次读取。
- 拖放使用浏览器提供的 File。大 GeoJSON 的普通图层和聚合图层通过 Blob URL 交给 MapLibre，省去前端的全量 JSON 序列化。前端与 MapLibre 仍各自解析完整文件。
- 当前大图层的内存句柄和样本在完整解析之后才创建。Python GIS 加载器的大文件矢量瓦片分支仍待实现。

相关实现见 [Electron 文件读取](../electron/ipc/fileHandlers.ts#L253)、[GeoJSON 加载](../src/services/geo/GeoFileService.ts#L84)、[大图层句柄](../src/services/geo/layerDataRegistry.ts) 和 [Python GIS 加载器](../python-backend/opengis_backend/integrations/gis/loader.py#L177)。

## 实施顺序

1. 当用户从文件栏、地图拖放或 Agent 加载大文件时，将本地路径交给后台任务。先显示元数据与进度，转换过程支持取消、失败重试和临时文件清理。
2. 在后台生成或复用本地矢量瓦片，保留源文件、图层 ID 和要素 ID 的关联。MapLibre 根据视口和缩放级别加载地图瓦片。
3. 全量统计、空间过滤和导出通过原始文件或空间索引执行。面板区分视口中已显示的要素与源数据的总量，点选可凭要素 ID 查回属性。
4. 用代表性的约 300 MB 文件验证首次可见耗时、峰值内存、平移缩放响应、取消、重新打开和点选结果。确认三种入口都能重复加载，并记录测试设备和数据复杂度。
