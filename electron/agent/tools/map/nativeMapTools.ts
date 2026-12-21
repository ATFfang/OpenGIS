/**
 * TypeScript-native implementations of the map / style / camera tools.
 *
 * Ported from python-backend/opengis_backend/tools/builtin/display.py. All map
 * state mutations go straight through the renderer's existing rpc.ui.map.*
 * handlers over the map channel; Python is not in this path.
 */
import { readFileSync, existsSync } from 'node:fs'
import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'

export type MapCall = (method: string, params: Record<string, unknown>) => Promise<any>

export type NativeMapResult = { content: string; isError: boolean }

type Args = Record<string, unknown>

// ── helpers ported from display.py ───────────────────────────────────────

function coerceJsonish(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const s = value.trim()
  if (!s) return null
  try {
    return JSON.parse(s)
  } catch {
    return value
  }
}

function coerceStringMap(value: unknown): Record<string, string> | null {
  const v = coerceJsonish(value)
  if (v === null || v === undefined) return null
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('Expected a JSON object / dict')
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = String(val)
  return out
}

function coerceStringList(value: unknown): string[] | null {
  const v = coerceJsonish(value)
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return v.split(',').map((x) => x.trim()).filter(Boolean)
  if (!Array.isArray(v)) throw new Error('Expected a JSON array / list')
  return v.map((x) => String(x))
}

function coerceNumberList(value: unknown, allowEmpty = false): number[] {
  let v = coerceJsonish(value)
  if (v === null || v === undefined) {
    if (allowEmpty) return []
    throw new Error('Expected a JSON array / list of numbers')
  }
  if (typeof v === 'string') v = v.split(',').map((x) => x.trim()).filter(Boolean)
  if (!Array.isArray(v)) throw new Error('Expected a JSON array / list of numbers')
  const out = v.map((x) => Number(x))
  if (out.some((n) => !Number.isFinite(n))) throw new Error('Expected numeric values')
  if (out.length === 0 && !allowEmpty) throw new Error('Expected at least one number')
  return out
}

type StyleInput = {
  geometryType?: string | null
  color?: string | null
  opacity?: number | null
  fill_color?: string | null
  fill_opacity?: number | null
  line_color?: string | null
  line_width?: number | null
  line_opacity?: number | null
  border_color?: string | null
  border_width?: number | null
  border_opacity?: number | null
  point_color?: string | null
  point_size?: number | null
  point_opacity?: number | null
  line_dasharray?: string | number[] | null
}

function stylePayload(input: StyleInput): { type: string; paint: Record<string, unknown> } | null {
  const paint: Record<string, unknown> = {}
  const geom = (input.geometryType ?? '').toLowerCase()
  let styleType: string
  if (geom === 'point' || geom === 'multipoint') styleType = 'circle'
  else if (geom === 'linestring' || geom === 'multilinestring') styleType = 'line'
  else if (!geom && (input.point_color != null || input.point_size != null || input.point_opacity != null)) styleType = 'circle'
  else if (!geom && (input.line_color != null || input.line_width != null || input.line_opacity != null || input.line_dasharray != null)) styleType = 'line'
  else styleType = 'fill'

  let point_color = input.point_color
  let line_color = input.line_color
  let fill_color = input.fill_color
  let point_opacity = input.point_opacity
  let line_opacity = input.line_opacity
  let fill_opacity = input.fill_opacity

  if (input.color != null) {
    if (styleType === 'circle') point_color = point_color ?? input.color
    else if (styleType === 'line') line_color = line_color ?? input.color
    else fill_color = fill_color ?? input.color
  }
  if (input.opacity != null) {
    if (styleType === 'circle') point_opacity = point_opacity ?? input.opacity
    else if (styleType === 'line') line_opacity = line_opacity ?? input.opacity
    else fill_opacity = fill_opacity ?? input.opacity
  }
  if (fill_color != null) paint['fill-color'] = fill_color
  if (fill_opacity != null) paint['fill-opacity'] = Number(fill_opacity)
  const strokeColor = input.border_color ?? line_color
  const strokeWidth = input.border_width ?? input.line_width
  const strokeOpacity = input.border_opacity ?? line_opacity
  if (line_color != null) paint['line-color'] = line_color
  if (input.line_width != null) paint['line-width'] = Number(input.line_width)
  if (line_opacity != null) paint['line-opacity'] = Number(line_opacity)
  if (input.line_dasharray != null) paint['line-dasharray'] = coerceNumberList(input.line_dasharray, true)
  if (strokeColor != null) {
    paint['stroke-color'] = strokeColor
    paint['circle-stroke-color'] = strokeColor
  }
  if (strokeWidth != null) {
    paint['stroke-width'] = Number(strokeWidth)
    paint['circle-stroke-width'] = Number(strokeWidth)
  }
  if (strokeOpacity != null) paint['stroke-opacity'] = Number(strokeOpacity)
  if (point_color != null) paint['circle-color'] = point_color
  if (input.point_size != null) paint['circle-radius'] = Number(input.point_size)
  if (point_opacity != null) paint['circle-opacity'] = Number(point_opacity)
  if (Object.keys(paint).length === 0) return null
  return { type: styleType, paint }
}

function filterPayload(attributeFilter: unknown): Record<string, unknown> | null {
  if (attributeFilter === undefined || attributeFilter === null) return null
  const parsed = coerceJsonish(attributeFilter)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'attribute' in (parsed as object)) {
    return parsed as Record<string, unknown>
  }
  if (!Array.isArray(parsed)) throw new Error("attribute_filter must be a list or {'attribute': [...]}")
  return { attribute: parsed }
}

const COLOR_RAMPS: Record<string, string[]> = {
  viridis: ['#fde725', '#5ec962', '#21918c', '#3b528b', '#440154'],
  plasma: ['#f0f921', '#f89540', '#cc4778', '#7e03a8', '#0d0887'],
  inferno: ['#fcffa4', '#f98e09', '#bc3754', '#57106e', '#000004'],
  magma: ['#fcfdbf', '#fb8861', '#b73779', '#51127c', '#000004'],
  reds: ['#fee5d9', '#fcae91', '#fb6a4a', '#de2d26', '#a50f15'],
  blues: ['#eff3ff', '#bdd7e7', '#6baed6', '#3182bd', '#08519c'],
  greens: ['#edf8e9', '#bae4b3', '#74c476', '#31a354', '#006d2c'],
  oranges: ['#feedde', '#fdbe85', '#fd8d3c', '#e6550d', '#a63603'],
  purples: ['#f3e8ff', '#d8b4fe', '#a855f7', '#7e22ce', '#581c87'],
  purple: ['#f3e8ff', '#d8b4fe', '#a855f7', '#7e22ce', '#581c87'],
  rdylgn: ['#d73027', '#fc8d59', '#ffffbf', '#91cf60', '#1a9850'],
  rdylbu: ['#d73027', '#fc8d59', '#ffffbf', '#91bfdb', '#4575b4'],
  spectral: ['#9e0142', '#f46d43', '#ffffbf', '#66c2a5', '#5e4fa2'],
  tableau10: ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f'],
}
const COLOR_RAMP_ALIASES: Record<string, string> = {
  spectrum: 'spectral',
  rainbow: 'spectral',
  rainbowlike: 'spectral',
  red: 'reds',
  blue: 'blues',
  green: 'greens',
  orange: 'oranges',
  purple: 'purples',
  tableau: 'tableau10',
  'tableau-10': 'tableau10',
}

function namedColorRamp(value: string): string[] | null {
  const key = value.trim().toLowerCase().replace(/_/g, '-')
  const compactKey = key.replace(/-/g, '')
  const canonical = COLOR_RAMP_ALIASES[key] ?? COLOR_RAMP_ALIASES[compactKey] ?? key
  return COLOR_RAMPS[canonical] ?? COLOR_RAMPS[compactKey] ?? null
}

function resizeColorRamp(colors: string[], classes: number): string[] {
  if (classes === colors.length) return [...colors]
  return Array.from({ length: classes }, (_, i) =>
    colors[Math.round((i / Math.max(classes - 1, 1)) * (colors.length - 1))],
  )
}

function resolveColorRamp(value: unknown, classes: number): string[] {
  let parsed = coerceJsonish(value)
  if (typeof parsed === 'string') {
    const named = namedColorRamp(parsed)
    if (named) return resizeColorRamp(named, classes)
    parsed = parsed.split(',').map((x) => x.trim()).filter(Boolean)
  }
  const colors = coerceStringList(parsed)
  if (!colors || colors.length === 0) return resolveColorRamp('viridis', classes)
  if (colors.length === 1) {
    const named = namedColorRamp(colors[0])
    if (named) return resizeColorRamp(named, classes)
    const candidate = colors[0].trim()
    const isCssColor =
      candidate.startsWith('#') ||
      candidate.toLowerCase() === 'transparent' ||
      /^(rgb|rgba|hsl|hsla)\(/i.test(candidate)
    if (!isCssColor) return resizeColorRamp(COLOR_RAMPS.viridis, classes)
  }
  return colors
}

function visualVariablePayload(input: {
  field?: string | null
  method?: string
  classes?: number
  valueRange?: unknown
  values?: unknown
  breaks?: unknown
}): Record<string, unknown> | null {
  if (!input.field) return null
  const payload: Record<string, unknown> = {
    field: input.field,
    method: String(input.method ?? 'quantile').replace(/_/g, '-'),
    classes: Number(input.classes ?? 5),
  }
  if (input.valueRange != null) {
    const parsed = coerceNumberList(input.valueRange)
    if (parsed.length !== 2) throw new Error('value_range must contain exactly two numbers')
    payload.range = parsed
  }
  if (input.values != null) payload.values = coerceNumberList(input.values)
  if (input.breaks != null) {
    payload.breaks = coerceNumberList(input.breaks)
    if (payload.method === 'quantile') payload.method = 'manual'
  }
  return payload
}

function resolveWorkspacePath(workspace: string | null, rawPath: string): string {
  if (/^([A-Za-z]:[\\/]|\/)/.test(rawPath)) return rawPath
  if (!workspace) return rawPath
  // join without importing node:path resolution semantics for windows
  const sep = rawPath.includes('\\') ? '\\' : '/'
  return workspace.replace(/[\\/]+$/, '') + sep + rawPath.replace(/^[\\/]+/, '')
}

function layerId(): string {
  return 'layer_' + randomUUID().replace(/-/g, '')
}

// ── tool implementations ─────────────────────────────────────────────────

type Impl = (args: Args, callMap: MapCall, workspace: string | null) => Promise<unknown>

const impls: Record<string, Impl> = {
  async list_layers(_a, callMap) {
    return callMap('rpc.ui.map.list_layers', {})
  },
  async get_layer(a, callMap) {
    return callMap('rpc.ui.map.get_layer', { layer_id: a.layer_id })
  },
  async get_map_state(_a, callMap) {
    return callMap('rpc.ui.map.get_state', {})
  },
  async query_features(a, callMap) {
    const payload: Record<string, unknown> = { layer_id: a.layer_id }
    if (a.filter !== undefined && a.filter !== null) payload.filter = a.filter
    if (a.limit !== undefined && a.limit !== null) payload.limit = Math.trunc(Number(a.limit))
    return callMap('rpc.ui.map.query_features', payload)
  },
  async fly_to(a, callMap) {
    const payload: Record<string, unknown> = {}
    if (a.bbox !== undefined && a.bbox !== null) {
      let arr: unknown = a.bbox
      if (typeof arr === 'string') {
        const s = arr.trim()
        arr = s ? JSON.parse(s) : null
      }
      if (!Array.isArray(arr) || arr.length !== 4) {
        throw new Error('bbox must be a 4-element list [minx, miny, maxx, maxy] or JSON-encoded string')
      }
      payload.bbox = arr.map(Number)
    } else if (a.lng !== undefined && a.lat !== undefined) {
      payload.center = [Number(a.lng), Number(a.lat)]
      if (a.zoom !== undefined && a.zoom !== null) payload.zoom = Number(a.zoom)
    } else {
      throw new Error('fly_to requires either (lng, lat) or bbox')
    }
    if (a.duration !== undefined && a.duration !== null) payload.duration = Number(a.duration)
    if (a.pitch !== undefined && a.pitch !== null) payload.pitch = Number(a.pitch)
    if (a.bearing !== undefined && a.bearing !== null) payload.bearing = Number(a.bearing)
    if ('bbox' in payload) {
      await callMap('rpc.ui.map.zoom_to_bbox', payload)
      if (a.pitch !== undefined || a.bearing !== undefined) {
        const cam: Record<string, unknown> = {}
        if (a.pitch !== undefined && a.pitch !== null) cam.pitch = Number(a.pitch)
        if (a.bearing !== undefined && a.bearing !== null) cam.bearing = Number(a.bearing)
        if (a.duration !== undefined && a.duration !== null) cam.duration = Number(a.duration)
        await callMap('rpc.ui.map.set_camera', cam)
      }
      return { success: true, target: `bbox=[${(payload.bbox as number[]).join(', ')}]` }
    }
    await callMap('rpc.ui.map.fly_to', payload)
    return { success: true, target: `center=[${a.lng}, ${a.lat}]` }
  },
  async set_map_camera(a, callMap) {
    const payload: Record<string, unknown> = {}
    if (a.lng !== undefined || a.lat !== undefined) {
      if (a.lng === undefined || a.lat === undefined) throw new Error('set_map_camera requires both lng and lat')
      payload.center = [Number(a.lng), Number(a.lat)]
    }
    for (const key of ['zoom', 'pitch', 'bearing', 'duration']) {
      if (a[key] !== undefined && a[key] !== null) payload[key] = Number(a[key])
    }
    if (Object.keys(payload).length === 0) throw new Error('set_map_camera requires at least one camera field')
    return callMap('rpc.ui.map.set_camera', payload)
  },
  async enter_3d_view(a, callMap) {
    return callMap('rpc.ui.map.set_camera', {
      pitch: a.pitch == null ? 60 : Number(a.pitch),
      bearing: a.bearing == null ? -25 : Number(a.bearing),
      ...(a.zoom != null ? { zoom: Number(a.zoom) } : {}),
      duration: a.duration == null ? 800 : Number(a.duration),
    })
  },
  async exit_3d_view(a, callMap) {
    return callMap('rpc.ui.map.set_camera', {
      pitch: 0,
      bearing: 0,
      duration: a.duration == null ? 600 : Number(a.duration),
    })
  },
  async zoom_to_layer(a, callMap) {
    const payload: Record<string, unknown> = { layer_id: a.layer_id }
    if (a.duration != null) payload.duration = Number(a.duration)
    if (a.padding != null) payload.padding = Number(a.padding)
    await callMap('rpc.ui.map.zoom_to_layer', payload)
    return { success: true, layer_id: a.layer_id }
  },
  async set_basemap_visibility(a, callMap) {
    const visible = Boolean(a.visible)
    await callMap('rpc.ui.map.set_basemap_visibility', { visible })
    return { success: true, visible }
  },
  async update_layer_style(a, callMap) {
    const changes: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(a)) {
      if (v === undefined || v === null) continue
      changes[k] = v
    }
    if (changes.line_dasharray !== undefined) {
      changes.line_dasharray = coerceNumberList(changes.line_dasharray, true)
    }
    return callMap('rpc.ui.map.update_layer_style', changes)
  },
  async set_layer_label(a, callMap) {
    const payload: Record<string, unknown> = { layer_id: a.layer_id }
    for (const k of ['field', 'visible', 'font_size', 'color', 'halo_color', 'halo_width']) {
      if (a[k] !== undefined && a[k] !== null) payload[k] = a[k]
    }
    await callMap('rpc.ui.map.set_layer_label', payload)
    return { success: true, layer_id: a.layer_id }
  },
  async set_layer_filter(a, callMap) {
    const payload = { layer_id: a.layer_id, filter: filterPayload(a.attribute_filter) }
    await callMap('rpc.ui.map.set_layer_filter', payload)
    return { success: true, ...payload }
  },
  async set_layer_order(a, callMap) {
    const payload: Record<string, unknown> = { layer_id: a.layer_id, position: a.position }
    if (a.target_layer_id != null) payload.target_layer_id = a.target_layer_id
    return callMap('rpc.ui.map.set_layer_order', payload)
  },
  async update_legend_spec(a, callMap) {
    const legend: Record<string, unknown> = {}
    if (a.title !== undefined && a.title !== null) legend.title = a.title
    if (a.labels !== undefined && a.labels !== null) legend.labels = coerceStringMap(a.labels)
    if (a.order !== undefined && a.order !== null) legend.order = coerceStringList(a.order)
    if (a.visible !== undefined && a.visible !== null) legend.visible = a.visible
    return callMap('rpc.ui.map.update_legend_spec', { layer_id: a.layer_id, legend })
  },
  async highlight_features(a, callMap) {
    const style = stylePayload({
      color: (a.color as string) ?? null,
      opacity: (a.opacity as number) ?? null,
      point_size: (a.point_size as number) ?? null,
    })
    const payload: Record<string, unknown> = {
      layer_id: a.layer_id,
      filter: filterPayload(a.attribute_filter),
    }
    if (a.name != null) payload.name = a.name
    if (style != null) payload.style = style
    return callMap('rpc.ui.map.highlight_features', payload)
  },
  async set_point_aggregation(a, callMap) {
    return callMap('rpc.ui.map.set_layer_renderer', {
      layer_id: a.layer_id,
      renderer: 'deck-aggregation',
      aggregation: {
        mode: a.aggregation_mode,
        operation: a.statistic,
        field: a.field,
        radiusPx: a.radius_px,
        sizeM: a.size_m,
        elevationScale: a.elevation_scale,
        palette: a.color_range,
      },
    })
  },
  async set_scatter_style(a, callMap) {
    return callMap('rpc.ui.map.set_layer_renderer', {
      layer_id: a.layer_id,
      renderer: 'deck-scatter',
      scatter: {
        ...(a.radius_px != null ? { radiusPx: a.radius_px } : {}),
        ...(a.color != null ? { color: a.color } : {}),
      },
    })
  },
  async restore_thematic_style(a, callMap) {
    return callMap('rpc.ui.map.set_layer_renderer', { layer_id: a.layer_id, renderer: 'deck-restore' })
  },
  async set_graduated_style(a, callMap) {
    let method = String(a.method ?? 'quantile').replace(/_/g, '-')
    const breaks = a.breaks != null ? coerceNumberList(a.breaks) : null
    if (breaks != null && method === 'quantile') method = 'manual'
    const classes = Math.trunc(Number(a.classes ?? 5))
    const palette = resolveColorRamp(a.palette ?? 'viridis', classes)
    const payload = {
      layer_id: a.layer_id,
      renderer: 'graduated',
      graduated: {
        field: a.field,
        method,
        classes,
        palette,
        ...(breaks != null ? { breaks } : {}),
      },
    }
    const result = await callMap('rpc.ui.map.set_layer_renderer', payload)
    return { success: true, layer_id: a.layer_id, field: a.field, method, classes, ...(result ?? {}) }
  },
  async set_categorized_style(a, callMap) {
    const colors = coerceStringMap(a.colors)
    const categories = coerceStringList(a.categories)
    const payload = {
      layer_id: a.layer_id,
      renderer: 'categorized',
      categorized: {
        field: a.field,
        maxCategories: Math.trunc(Number(a.max_categories ?? 10)),
        otherColor: a.other_color ?? '#cccccc',
        ...(colors != null ? { colors } : {}),
        ...(categories != null ? { categories } : {}),
      },
    }
    const result = await callMap('rpc.ui.map.set_layer_renderer', payload)
    return { success: true, layer_id: a.layer_id, field: a.field, ...(result ?? {}) }
  },
  async set_layer_visual_variables(a, callMap) {
    const payload: Record<string, unknown> = { layer_id: a.layer_id }
    if (a.clear_size) payload.size_variable = null
    else if (a.size_field) {
      payload.size_variable = visualVariablePayload({
        field: a.size_field as string,
        method: a.size_method as string | undefined,
        classes: a.size_classes as number | undefined,
        valueRange: a.size_range,
        values: a.size_values,
        breaks: a.size_breaks,
      })
    }
    if (a.clear_opacity) payload.opacity_variable = null
    else if (a.opacity_field) {
      payload.opacity_variable = visualVariablePayload({
        field: a.opacity_field as string,
        method: a.opacity_method as string | undefined,
        classes: a.opacity_classes as number | undefined,
        valueRange: a.opacity_range,
        values: a.opacity_values,
        breaks: a.opacity_breaks,
      })
    }
    if (a.clear_sort) payload.sort_variable = null
    else if (a.sort_field) {
      let order = String(a.sort_order ?? 'descending').replace(/_/g, '-').toLowerCase()
      if (['desc', 'high', 'higher', 'high-on-top', '高值在上'].includes(order)) order = 'descending'
      else if (['asc', 'low', 'lower', 'low-on-top', '低值在上'].includes(order)) order = 'ascending'
      if (order !== 'ascending' && order !== 'descending') throw new Error("sort_order must be 'ascending' or 'descending'")
      payload.sort_variable = { field: a.sort_field, order }
    }
    if (Object.keys(payload).length === 1) {
      throw new Error('Provide size_field, opacity_field, sort_field, clear_size, clear_opacity, or clear_sort')
    }
    const result = await callMap('rpc.ui.map.update_visual_variables', payload)
    return { success: true, layer_id: a.layer_id, ...(result ?? {}) }
  },
  async add_layer(a, callMap, workspace) {
    const geojsonPath = a.geojson_path as string | undefined
    const geojson = a.geojson
    if (!geojsonPath && !geojson) throw new Error('add_layer requires either geojson_path or geojson')
    const appearance: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(a)) {
      if (['geojson_path', 'geojson', 'name', 'layer_id', 'point_renderer'].includes(k)) continue
      if (v !== undefined && v !== null) appearance[k] = v
    }
    if (appearance.line_dasharray !== undefined) {
      appearance.line_dasharray = coerceNumberList(appearance.line_dasharray, true)
    }
    const id = (a.layer_id as string | undefined) || layerId()
    const payload: Record<string, unknown> = { layer_id: id, appearance, point_renderer: a.point_renderer ?? 'auto' }
    let method = 'rpc.ui.map.add_layer_from_geojson'
    let name = a.name as string | undefined
    if (geojsonPath) {
      const path = resolveWorkspacePath(workspace, geojsonPath)
      if (!existsSync(path)) throw new Error(`File not found: ${geojsonPath}`)
      name = name || basename(path).replace(/\.[^.]+$/, '')
      const lower = path.toLowerCase()
      if (lower.endsWith('.geojson') || lower.endsWith('.json')) {
        method = 'rpc.ui.map.add_layer'
        payload.path = path
      } else if (lower.endsWith('.shp') || lower.endsWith('.gpkg')) {
        // Binary vector decoding stays in the Python executor.
        throw new Error('add_layer_binary_vector_requires_python')
      } else {
        payload.geojson = JSON.parse(readFileSync(path, 'utf-8'))
      }
    } else {
      payload.geojson = typeof geojson === 'string' ? JSON.parse(geojson) : geojson
    }
    payload.name = name || id
    const result = await callMap(method, payload)
    return { name: payload.name, ...(result ?? {}) }
  },
  async remove_layer(a, callMap) {
    const result = await callMap('rpc.ui.map.remove_layer', { layer_id: a.layer_id })
    return Boolean(result?.removed)
  },
}

export const NATIVE_MAP_TOOL_IMPLS: Readonly<Record<string, Impl>> = impls

export function isNativeMapTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(impls, name)
}

/** Execute a canonical map tool in TS; throws on validation/business errors. */
export async function runNativeMapTool(
  canonicalName: string,
  args: Args,
  callMap: MapCall,
  workspace: string | null,
): Promise<unknown> {
  const impl = impls[canonicalName]
  if (!impl) throw new Error(`not a native map tool: ${canonicalName}`)
  return impl(args, callMap, workspace)
}

export function boundMapValue(value: unknown, maxBytes = 48 * 1024): string {
  let text: string
  try {
    text = JSON.stringify(value ?? null)
  } catch {
    text = String(value)
  }
  if (text.length <= maxBytes) return text
  return JSON.stringify({ truncated: true, byteLength: text.length, preview: text.slice(0, maxBytes) })
}
