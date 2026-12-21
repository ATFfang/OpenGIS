/**
 * Native map tools executed inside the Pi runtime (T3).
 *
 * The method is selected from this fixed table — never from model input.
 * The renderer's existing zod handlers remain the source of truth for state;
 * Python keeps authority for profile/permission decisions.
 */

export const NATIVE_MAP_METHODS: Readonly<Record<string, string>> = {
  list_layers: 'rpc.ui.map.list_layers',
  get_layer: 'rpc.ui.map.get_layer',
  get_map_state: 'rpc.ui.map.get_state',
  query_features: 'rpc.ui.map.query_features',
  zoom_to_layer: 'rpc.ui.map.zoom_to_layer',
  remove_layer: 'rpc.ui.map.remove_layer',
  update_layer_style: 'rpc.ui.map.update_layer_style',
  set_layer_label: 'rpc.ui.map.set_layer_label',
  set_layer_order: 'rpc.ui.map.set_layer_order',
  set_basemap_visibility: 'rpc.ui.map.set_basemap_visibility',
}

export const NATIVE_MAP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(NATIVE_MAP_METHODS))

/** Never allow a model-supplied RPC name (defence in depth). */
export function mapMethodForTool(name: string): string | null {
  return Object.prototype.hasOwnProperty.call(NATIVE_MAP_METHODS, name)
    ? NATIVE_MAP_METHODS[name]
    : null
}

export type ValidationResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; message: string }

type JsonSchema = {
  type?: string | string[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  additionalProperties?: boolean
  enum?: unknown[]
  items?: JsonSchema
  minItems?: number
  maxItems?: number
  minimum?: number
  maximum?: number
}

function typeOk(schema: JsonSchema, value: unknown): boolean {
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : []
  if (types.length === 0) return true
  return types.some((t) => {
    if (t === 'null') return value === null
    if (t === 'string') return typeof value === 'string'
    if (t === 'number') return typeof value === 'number' && Number.isFinite(value)
    if (t === 'integer') return typeof value === 'number' && Number.isInteger(value)
    if (t === 'boolean') return typeof value === 'boolean'
    if (t === 'array') return Array.isArray(value)
    if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
    return true
  })
}

/** Small JSON-schema subset validator for tool arguments. */
export function validateToolArgs(
  schema: JsonSchema | undefined,
  raw: unknown,
  path = 'args',
): ValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: `${path} must be an object` }
  }
  const args = raw as Record<string, unknown>
  if (!schema) return { ok: true, args }
  if (schema.enum && !schema.enum.includes(args as unknown)) {
    return { ok: false, message: `${path} must be one of ${JSON.stringify(schema.enum)}` }
  }
  if (!typeOk(schema, args)) return { ok: false, message: `${path} has the wrong type` }
  for (const field of schema.required ?? []) {
    if (!(field in args) || args[field] === undefined) {
      return { ok: false, message: `missing required field: ${field}` }
    }
  }
  const properties = schema.properties ?? {}
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue
    const prop = properties[key]
    if (!prop) {
      if (schema.additionalProperties === false) {
        return { ok: false, message: `unknown field: ${key}` }
      }
      continue
    }
    if (!typeOk(prop, value)) {
      return { ok: false, message: `${key} has the wrong type` }
    }
    if (prop.enum && !prop.enum.includes(value)) {
      return { ok: false, message: `${key} must be one of ${JSON.stringify(prop.enum)}` }
    }
    if (typeof value === 'number') {
      if (typeof prop.minimum === 'number' && value < prop.minimum) {
        return { ok: false, message: `${key} must be >= ${prop.minimum}` }
      }
      if (typeof prop.maximum === 'number' && value > prop.maximum) {
        return { ok: false, message: `${key} must be <= ${prop.maximum}` }
      }
    }
    if (Array.isArray(value)) {
      if (typeof prop.minItems === 'number' && value.length < prop.minItems) {
        return { ok: false, message: `${key} needs at least ${prop.minItems} items` }
      }
      if (typeof prop.maxItems === 'number' && value.length > prop.maxItems) {
        return { ok: false, message: `${key} needs at most ${prop.maxItems} items` }
      }
      if (prop.items) {
        for (let i = 0; i < value.length; i++) {
          if (!typeOk(prop.items, value[i])) {
            return { ok: false, message: `${key}[${i}] has the wrong type` }
          }
        }
      }
    }
    if (prop.type === 'object' && prop.properties && value && typeof value === 'object') {
      const nested = validateToolArgs(prop, value, key)
      if (!nested.ok) return nested
    }
  }
  return { ok: true, args }
}

export const MAP_RESULT_MAX_BYTES = 48 * 1024
const MAX_FEATURES = 300
const MAX_GEOMETRY_COORDINATES = 2000

function shrinkValue(name: string, value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  const result = value as Record<string, unknown>
  if (name === 'query_features' && Array.isArray(result.features)) {
    let features = result.features as Record<string, unknown>[]
    let clipped = false
    if (features.length > MAX_FEATURES) {
      features = features.slice(0, MAX_FEATURES)
      clipped = true
    }
    features = features.map((feature) => {
      if (!feature || typeof feature !== 'object') return feature
      const geometry = (feature as { geometry?: { type?: unknown; coordinates?: unknown } }).geometry
      if (geometry && geometry.coordinates) {
        const serialized = JSON.stringify(geometry.coordinates)
        if (serialized.length > MAX_GEOMETRY_COORDINATES * 24) {
          clipped = true
          return { ...feature, geometry: { type: geometry.type ?? null, coordinates: null, truncated: true } }
        }
      }
      return feature
    })
    return {
      ...result,
      features,
      returned_count: features.length,
      features_truncated: clipped || Boolean(result.truncated),
    }
  }
  if (name === 'list_layers' && Array.isArray(result.layers) && result.layers.length > 200) {
    return { ...result, layers: result.layers.slice(0, 200), layers_truncated: true }
  }
  return value
}

/** Bound what goes back to the model; never send the full GeoJSON via Python. */
export function boundMapResult(name: string, value: unknown): string {
  let payload: unknown = shrinkValue(name, value)
  let text = JSON.stringify(payload ?? null)
  if (text.length <= MAP_RESULT_MAX_BYTES) return text
  if (name === 'query_features' && payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>
    const features = Array.isArray(obj.features) ? obj.features : []
    let keep = features.length
    while (keep > 0 && JSON.stringify({ ...obj, features: features.slice(0, keep) }).length > MAP_RESULT_MAX_BYTES) {
      keep = Math.floor(keep / 2)
    }
    payload = {
      ...obj,
      features: features.slice(0, keep),
      returned_count: keep,
      features_truncated: true,
      truncated: true,
      original_feature_count: features.length,
    }
    text = JSON.stringify(payload)
  }
  if (text.length > MAP_RESULT_MAX_BYTES) {
    return JSON.stringify({
      truncated: true,
      byteLength: text.length,
      preview: text.slice(0, MAP_RESULT_MAX_BYTES),
    })
  }
  return text
}

/**
 * Consolidated action -> canonical native tool. Only actions whose canonical
 * tool is in the first native batch are resolved here; the rest keep the
 * host-executed (legacy) path.
 */
const CONSOLIDATED_TO_NATIVE: Readonly<Record<string, Record<string, string>>> = {
  inspect_layer: { list: 'list_layers', get: 'get_layer' },
  map_view: { get_state: 'get_map_state', fly_to: 'fly_to', zoom_to_layer: 'zoom_to_layer' },
  style_layer: { update: 'update_layer_style', label: 'set_layer_label', filter: 'set_layer_filter' },
  render_thematic: { categorized: 'set_categorized_style', graduated: 'set_graduated_style' },
  raster: { add: 'add_raster', info: 'get_raster_info', style: 'set_raster_style' },
}

export function resolveNativeConsolidatedCall(
  name: string,
  args: Record<string, unknown>,
): { canonicalName: string; canonicalArgs: Record<string, unknown> } | null {
  const actions = CONSOLIDATED_TO_NATIVE[name]
  if (!actions) return null
  const action = args.action
  if (typeof action !== 'string') return null
  const canonical = actions[action]
  if (!canonical || !NATIVE_MAP_TOOL_NAMES.has(canonical)) return null
  const { action: _action, ...rest } = args
  return { canonicalName: canonical, canonicalArgs: rest }
}
