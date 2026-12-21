/** Pack inference ported from python-backend/opengis_backend/agent/execution/tool_packs.py. */
export const DEFAULT_AGENT_PACKS = new Set(['skill', 'file', 'code', 'map', 'map_3d'])

const PACK_TRIGGERS: Record<string, string[]> = {
  code: ['script', '脚本', '.py'],
  file: ['文件', '目录', 'file', 'folder', 'directory', '保存', '导出'],
  data: ['csv', '数据', 'dataset', '字段', '检查', 'inspect', 'crs', '坐标系', '缓冲', 'buffer', '采样', '预览'],
  style: [
    'style', '样式', 'symbol', '线宽', '半径', '填充', 'opacity', 'label', 'filter', 'color', '颜色',
    '设色', '分层', '分类', '透明', '大小', '标注', '标签', '过滤', '筛选', '虚线', '排序', '图例', '高亮',
  ],
  raster: ['raster', 'tif', 'tiff', '栅格', '影像', '色带', 'dem', 'ndvi', '热力', '瓦片', '金字塔'],
  operation: ['operation', '操作', '原子', '复用', '沉淀', 'run_operation', '修复operation',
    '工具箱', '重投影', '几何修复', '缓冲', '裁剪', '空间连接', '融合', '相交', '擦除',
    '分区统计', '重采样', '坡度', 'buffer', 'reproject', 'spatial join', 'dissolve', 'zonal statistics'],
  osm: ['osm', 'openstreetmap', '路网', 'poi', 'nominatim', 'overpass'],
  datasource: ['datasource', '数据源', '数据库', '连接', 'api'],
  web: ['http', 'https', '网页', '搜索', '联网', '下载'],
  debug: ['debug', '调试上下文', 'token', 'cache', '缓存', '上下文'],
}

export function inferToolPacksForText(
  text: string,
  options: { basePacks?: Iterable<string> } = {},
): Set<string> {
  const selected = new Set(options.basePacks ?? DEFAULT_AGENT_PACKS)
  const haystack = String(text ?? '').toLowerCase()
  if (!haystack) return selected
  for (const [pack, triggers] of Object.entries(PACK_TRIGGERS)) {
    if (triggers.some((t) => haystack.includes(t.toLowerCase()))) selected.add(pack)
  }
  return selected
}
