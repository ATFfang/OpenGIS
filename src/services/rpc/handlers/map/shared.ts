import { bboxToTupleOrNull } from '../_map_util';
import { hasVectorGeoJSON, normalizeMapColor, type GeoJSONFeature, type GeoJSONFeatureCollection, type GeometryType, type LayerStyle, type MapLayerDefinition, type ParsedVectorData } from '@/services/geo';

export { restoreMapVectorSource as ensureFullVectorLayer } from '@/stores/mapStore';
export { basenameWithoutExt, getExtensionLower, getFileInfo, readTextFileForMapLayer } from '@/services/geo/vectorFileSource';

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function estimateGeoJSONBytes(fc: GeoJSONFeatureCollection): number {
  try {
    return byteLength(JSON.stringify(fc));
  } catch {
    return 0;
  }
}

export function applyPaintToLayerStyle(
  style: Partial<LayerStyle>,
  paint: Record<string, unknown> | undefined,
  options: { skipColor?: boolean; renderType?: LayerStyle['renderType'] } = {},
): void {
  if (!paint) return;

  const renderType = options.renderType ?? style.renderType;
  if (!options.skipColor) {
    const colorKeys =
      renderType === 'line'
        ? ['line-color', 'fill-color', 'circle-color']
        : renderType === 'circle'
          ? ['circle-color', 'fill-color']
          : ['fill-color', 'circle-color'];
    const color = firstDefinedPaintValue(paint, colorKeys);
    if (color !== null) style.color = color;
  }
  const opacityKeys =
    renderType === 'line'
      ? ['line-opacity']
      : renderType === 'circle'
        ? ['circle-opacity']
        : ['circle-opacity'];
  const opacity = firstDefinedNumber(paint, opacityKeys);
  if (opacity !== null) style.opacity = opacity;
  const fillOpacity = firstDefinedNumber(paint, ['fill-opacity']);
  if (fillOpacity !== null) style.fillOpacity = fillOpacity;
  const strokeColor = firstDefinedPaintValue(paint, [
    'stroke-color',
    'line-color',
    'circle-stroke-color',
  ]);
  if (strokeColor !== null) style.strokeColor = strokeColor;
  const strokeWidth = firstDefinedNumber(paint, [
    'stroke-width',
    'line-width',
    'circle-stroke-width',
  ]);
  if (strokeWidth !== null) style.strokeWidth = strokeWidth;
  const strokeOpacity = firstDefinedNumber(paint, [
    'stroke-opacity',
    'line-opacity',
    'circle-stroke-opacity',
  ]);
  if (strokeOpacity !== null) style.strokeOpacity = strokeOpacity;
  const dash = paint['line-dasharray'] ?? paint['stroke-dasharray'];
  if (Array.isArray(dash)) {
    const parsed = dash
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value >= 0);
    if (parsed.length > 0) style.lineDasharray = parsed;
  }
  const radius = firstDefinedNumber(paint, ['circle-radius']);
  if (radius !== null) style.radius = radius;
}

const STYLE_PAINT_KEYS = new Set([
  'circle-color',
  'circle-radius',
  'circle-opacity',
  'circle-stroke-color',
  'circle-stroke-width',
  'circle-stroke-opacity',
  'line-color',
  'line-width',
  'line-opacity',
  'line-dasharray',
  'fill-color',
  'fill-opacity',
  'fill-outline-color',
  'stroke-color',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
]);

export function normalizeStylePaintInput<T extends { paint?: Record<string, unknown> } & Record<string, unknown>>(style: T): T {
  const paint = { ...(style.paint ?? {}) };
  let hasPaint = Boolean(style.paint);
  for (const key of STYLE_PAINT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(style, key)) {
      paint[key] = style[key];
      hasPaint = true;
    }
  }
  return hasPaint ? { ...style, paint } : style;
}

function firstDefinedPaintValue(
  obj: Record<string, unknown>,
  keys: string[],
): any | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v) return normalizeMapColor(v);
    if (Array.isArray(v) && v.length > 0) return v;
  }
  return null;
}

function firstDefinedNumber(
  obj: Record<string, unknown>,
  keys: string[],
): number | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

/**
 * 给 list_layers / get_layer 用的精简表示。故意**不带 features**，
 * 只留 bbox/feature_count/fields 这些 LLM 决策需要的元信息。
 */
export function summarizeLayer(layer: MapLayerDefinition) {
  const data = (layer as any).data;
  const style = (layer as any).style ?? {};
  const meta = (layer as any).meta ?? {};
  const isVector = data?.kind === 'vector';
  const vector = isVector ? (data as ParsedVectorData) : null;
  return {
    layer_id: layer.id,
    name: layer.name,
    source_type: layer.sourceType,
    visible: layer.visible,
    bbox: bboxToTupleOrNull(data?.bbox),
    feature_count: vector ? vector.featureCount : 0,
    geometry_type: vector ? vector.geometryType : null,
    crs: typeof data?.crs === 'string' ? data.crs : null,
    fields: vector ? vector.fields.map((f) => ({ name: f.name, type: f.type })) : [],
    style: {
      render_type: style.renderType ?? null,
      deck_aggregation: style.deckAggregation ?? null,
      color: style.color ?? null,
      opacity: style.opacity ?? null,
      stroke_color: style.strokeColor ?? null,
      stroke_width: style.strokeWidth ?? null,
      stroke_opacity: style.strokeOpacity ?? null,
      line_dasharray: style.lineDasharray ?? null,
      fill_opacity: style.fillOpacity ?? null,
      radius: style.radius ?? null,
      size_variable: style.sizeVariable ?? null,
      opacity_variable: style.opacityVariable ?? null,
      sort_variable: style.sortVariable ?? null,
      label: style.label ?? null,
      icon: style.icon ?? null,
      filter: style.filter ?? null,
      legend: style.legend ?? null,
      categorized: style.categorized ?? null,
      graduated: style.graduated ?? null,
      cluster: style.cluster ?? null,
      extrusion: style.extrusion ?? null,
    },
    meta: {
      source_type: meta.sourceType ?? layer.sourceType,
      extension: meta.extension ?? null,
      file_name: meta.fileName ?? null,
      file_size: meta.fileSize ?? null,
      dynamic: Boolean(meta.dynamic),
    },
    sampled: vector ? Boolean(vector.sampled) : false,
    sample_feature_count: vector?.sampleFeatureCount ?? null,
    full_data_available: vector ? !vector.sampled || hasVectorGeoJSON(vector.dataHandle) : false,
    added_at: layer.addedAt,
  };
}

// ── query_features 过滤原语 ────────────────────────────────────────

export type AttrFilter = { field: string; op: '=' | '!=' | '>' | '<' | '>=' | '<=' | 'contains' | 'in'; value?: unknown };

export function matchesAttributes(feature: GeoJSONFeature, filters: AttrFilter[]): boolean {
  if (filters.length === 0) return true;
  const props = (feature.properties ?? {}) as Record<string, unknown>;
  for (const f of filters) {
    const v = props[f.field];
    switch (f.op) {
      case '=':
        // 宽松相等：数值与字符串表示视为相等，避免 "5" != 5 带来的坑
        if (String(v) !== String(f.value)) return false;
        break;
      case '!=':
        if (String(v) === String(f.value)) return false;
        break;
      case '>':
        if (!(typeof v === 'number' && typeof f.value === 'number' && v > f.value)) {
          if (Number(v) <= Number(f.value) || !Number.isFinite(Number(v))) return false;
        }
        break;
      case '<':
        if (!(typeof v === 'number' && typeof f.value === 'number' && v < f.value)) {
          if (Number(v) >= Number(f.value) || !Number.isFinite(Number(v))) return false;
        }
        break;
      case '>=':
        if (Number(v) < Number(f.value) || !Number.isFinite(Number(v))) return false;
        break;
      case '<=':
        if (Number(v) > Number(f.value) || !Number.isFinite(Number(v))) return false;
        break;
      case 'contains':
        if (typeof v !== 'string' || typeof f.value !== 'string' || !v.includes(f.value)) {
          return false;
        }
        break;
      case 'in': {
        const values = Array.isArray(f.value) ? f.value.map(String) : [String(f.value)];
        if (!values.includes(String(v))) return false;
        break;
      }
    }
  }
  return true;
}

export function renderTypeFromStyleType(
  type: 'circle' | 'line' | 'fill' | 'raster' | 'symbol',
  geometryType: GeometryType,
): LayerStyle['renderType'] {
  if (type === 'raster') return 'raster'
  if (type === 'symbol') return 'symbol'
  if (type === 'circle' || type === 'line' || type === 'fill') return type
  if (String(geometryType).includes('Line')) return 'line'
  if (String(geometryType).includes('Polygon')) return 'fill'
  return 'circle'
}
