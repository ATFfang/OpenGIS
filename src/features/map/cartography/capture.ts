import type { Map as MapLibreMap } from 'maplibre-gl'
import type { BasemapSource, MapLayerDefinition } from '@/services/geo'
import { BUILTIN_BASEMAPS } from '@/services/geo'
import { isDeckRenderer } from '@/services/geo/styleNormalization'
import { buildColorRamp } from '@/services/geo/parsers/geotiffParser'
import { useMapStore } from '@/stores/mapStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { MapEngine, mapEngine } from '../engine/MapEngine'
import { buildLegendEntries } from './legend'

type Position = [number, number]
type Bounds = [number, number, number, number]

export interface CaptureOptions {
  widthPx: number
  heightPx: number
  bounds?: Bounds
  extentLayerId?: string
  bearing?: number
  pitch?: number
  visibleLayerIds?: readonly string[]
  hideBasemap?: boolean
  basemapId?: string
  signal?: AbortSignal
}

export class CaptureError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'CaptureError'
  }
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function waitForMap(map: MapLibreMap, event: 'load' | 'idle', signal: AbortSignal) {
  let ready!: () => void
  const promise = new Promise<void>(resolve => { ready = resolve })
  map.on(event, ready)
  try {
    map.triggerRepaint()
    await waitFor(promise, signal)
  } finally {
    map.off(event, ready)
  }
}

function png(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new CaptureError('ENCODE_FAILED', 'Could not encode map PNG')),
    'image/png',
  ))
}

function visibleBounds(map: MapLibreMap): Bounds {
  const view = map.getCanvas().getBoundingClientRect()
  let left = view.left
  let right = view.right
  for (const panel of document.querySelectorAll<HTMLElement>('[data-map-occluder]')) {
    const box = panel.getBoundingClientRect()
    if (box.bottom <= view.top || box.top >= view.bottom || box.right <= view.left || box.left >= view.right) continue
    if (panel.dataset.mapOccluder === 'left') left = Math.max(left, box.right)
    if (panel.dataset.mapOccluder === 'right') right = Math.min(right, box.left)
  }
  if (right - left < 2 || view.height < 2) return map.getBounds().toArray().flat() as Bounds
  const corners = [[left - view.left, 0], [right - view.left, 0],
    [right - view.left, view.height], [left - view.left, view.height]]
    .map(([x, y]) => map.unproject([x, y]))
  return [Math.min(...corners.map(p => p.lng)), Math.max(-85.051129, Math.min(...corners.map(p => p.lat))),
    Math.max(...corners.map(p => p.lng)), Math.min(85.051129, Math.max(...corners.map(p => p.lat)))]
}

function legend(layer: MapLayerDefinition) {
  if (layer.style.legend?.visible === false || layer.style.opacity <= 0) return null
  const title = layer.style.legend?.title || layer.name
  if (layer.data.kind === 'raster') {
    const { rasterStyle: style, source, bandCount, bandStats } = layer.data
    if (source !== 'image' || !style || (bandCount >= 3 && style.mode !== 'singleband')) return null
    const band = Math.min(Math.max(1, style.band ?? 1), bandCount)
    const min = style.min ?? bandStats?.[band - 1]?.min
    const max = style.max ?? bandStats?.[band - 1]?.max
    if (min == null || max == null || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null
    const color = buildColorRamp(style, min, max)
    const colors = Array.from({ length: 65 }, (_, i) => {
      const [r, g, b, a] = color(style.reverse ? 1 - i / 64 : i / 64)
      return '#' + [r, g, b, a * 255].map(value => Math.round(value).toString(16).padStart(2, '0')).join('')
    })
    return { title, geometry: 'raster', entries: [],
      ramp: { colors, label: `Band ${band}`, domain: [min, max] } }
  }
  const aggregation = layer.style.renderType === 'deck-aggregation' ? layer.style.deckAggregation : undefined
  const geometry = layer.data.kind === 'vector' ? layer.data.geometryType.toLowerCase() : 'raster'
  return {
    title,
    geometry,
    entries: aggregation ? [] : buildLegendEntries(layer),
    ramp: aggregation?.palette.length ? {
      colors: aggregation.palette,
      label: aggregation.field ? `${aggregation.operation}(${aggregation.field})` : aggregation.operation,
      domain: null,
    } : null,
  }
}

function metadata(map: MapLibreMap, width: number, height: number, ratio: number,
  layers: MapLayerDefinition[], basemap: BasemapSource | null) {
  const w = width / ratio
  const h = height / ratio
  const coordinate = (x: number, y: number): Position => map.unproject([x, y]).toArray()
  const center = coordinate(w / 2, h / 2)
  const north = center[1] < 85 && map.getPitch() === 0 ? map.project([center[0], Math.min(center[1] + 0.01, 85)]) : null
  const footprint = [coordinate(0, 0), coordinate(w, 0), coordinate(w, h), coordinate(0, h)]
  const longitude = footprint.map(point => point[0])
  const latitude = footprint.map(point => point[1])
  const bounds = [Math.min(...longitude), Math.min(...latitude), Math.max(...longitude), Math.max(...latitude)]
  const attributions = Object.values(map.getStyle().sources).flatMap(source =>
    'attribution' in source && typeof source.attribution === 'string' && source.attribution ? [source.attribution] : [])
  const layerFacts = layers.map(layer => ({
    id: layer.id, name: layer.name, renderer: layer.style.renderType,
    sourceName: layer.meta.fileName,
    aggregation: layer.style.renderType === 'deck-aggregation' ? layer.style.deckAggregation : undefined,
    opacity: layer.style.opacity, strokeWidth: layer.style.strokeWidth,
    strokeColor: layer.style.strokeColor, legend: legend(layer),
  }))
  return {
    schemaVersion: 1,
    captureId: crypto.randomUUID(),
    capturedAt: new Date().toISOString(),
    widthPx: width,
    heightPx: height,
    projection: 'EPSG:3857',
    basemapId: basemap?.id ?? null,
    camera: { center, zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch(), pixelRatio: ratio },
    logicalViewport: [w, h],
    footprint,
    bounds,
    crossesAntimeridian: Math.floor((bounds[0] + 180) / 360) !== Math.floor((bounds[2] + 180) / 360),
    measurement: map.getPitch() === 0 ? {
      sampleWidthFraction: 0.2,
      endpoints: [coordinate(w * 0.4, h / 2), coordinate(w * 0.6, h / 2)],
      northVector: north ? [north.x - w / 2, north.y - h / 2] : null,
    } : null,
    layers: layerFacts,
    attributions: [...new Set([basemap?.attribution, ...attributions].filter((value): value is string => Boolean(value)))],
    warnings: [
      ...(layers.some(layer => layer.style.renderType === 'deck-aggregation')
        ? ['Aggregation color legends use relative intensity. Numeric domains are unavailable.'] : []),
      ...(layers.some((layer, i) => layer.data.kind === 'raster' && !layerFacts[i].legend && layer.style.legend?.visible !== false)
        ? ['Raster legends are omitted because the rendered color mapping is unavailable.'] : []),
      ...(map.getPitch() !== 0 ? ['Perspective framing depends on the export aspect ratio.'] : []),
    ],
  }
}

export type CaptureMetadata = ReturnType<typeof metadata>
let capturing = false

/** Render the current project in a separate map. Layer data is shared read-only. */
export async function captureCurrentMap(options: CaptureOptions): Promise<{ image: Blob; metadata: CaptureMetadata }> {
  const { widthPx, heightPx, signal } = options
  const pixelRatio = 2
  const logicalWidth = Math.ceil(widthPx / pixelRatio)
  const logicalHeight = Math.ceil(heightPx / pixelRatio)
  if (![widthPx, heightPx].every(size => Number.isInteger(size) && size >= 2 && size <= 8192)
      || logicalWidth * logicalHeight * pixelRatio ** 2 > 18_000_000) {
    throw new CaptureError('SIZE_LIMIT', 'Use dimensions up to 8192 px and at most 18 megapixels')
  }
  if (capturing) throw new CaptureError('RENDER_BUSY', 'A map capture is already running')
  if (signal?.aborted) throw new CaptureError('CANCELLED', 'Map capture cancelled')
  const current = mapEngine.getMap()
  const state = useMapStore.getState()
  const showLabels = useSettingsStore.getState().appearance.showMapLabels
  const requested = options.visibleLayerIds && new Set(options.visibleLayerIds)
  const chosen = state.layers.filter(layer => requested ? requested.has(layer.id) : layer.visible)
  const supported = chosen.filter(layer => !layer.extension)
  if (supported.length !== chosen.length || (requested && supported.length !== requested.size)) {
    throw new CaptureError('SOURCE_UNAVAILABLE', 'Some selected layers cannot be rebuilt in the export renderer')
  }
  const layers = supported.map(layer => ({ ...layer, visible: true }))
  const pitch = options.pitch ?? current?.getPitch() ?? state.viewState.pitch
  const bearing = options.bearing ?? current?.getBearing() ?? state.viewState.bearing
  const layerExtent = options.extentLayerId && state.layers.find(layer => layer.id === options.extentLayerId)?.data.bbox
  if (options.extentLayerId && !layerExtent) throw new CaptureError('INVALID_EXTENT', 'Requested layer has no extent')
  const bounds = options.bounds ?? (layerExtent
    ? [layerExtent.minX, layerExtent.minY, layerExtent.maxX, layerExtent.maxY] as Bounds
    : pitch === 0 && current?.getPitch() === 0 ? visibleBounds(current) : undefined)
  const center = current?.getCenter().toArray() ?? state.viewState.center
  const zoom = current?.getZoom() ?? state.viewState.zoom
  const basemap = options.basemapId ? BUILTIN_BASEMAPS.find(item => item.id === options.basemapId) : state.basemap
  if (!basemap) throw new CaptureError('SOURCE_UNAVAILABLE', 'Unknown export basemap')
  const hideBasemap = options.hideBasemap ?? !state.basemapVisible
  const controller = new AbortController()
  const abort = () => controller.abort(new CaptureError('CANCELLED', 'Map capture cancelled'))
  const timeout = window.setTimeout(() => controller.abort(new CaptureError('RENDER_TIMEOUT', 'Map resources did not finish rendering')), 30_000)
  signal?.addEventListener('abort', abort, { once: true })
  const container = document.createElement('div')
  container.setAttribute('aria-hidden', 'true')
  Object.assign(container.style, {
    position: 'fixed', left: `-${logicalWidth + 10}px`, top: '0', pointerEvents: 'none',
    width: `${logicalWidth}px`, height: `${logicalHeight}px`,
  })
  const engine = new MapEngine()
  capturing = true
  try {
    document.body.appendChild(container)
    const map = engine.init({
      container, basemap, center, zoom, bearing, pitch,
      capture: {
        pixelRatio,
        maxCanvasSize: [widthPx + (widthPx % 2), heightPx + (heightPx % 2)],
        blankBasemap: hideBasemap,
        glyphs: current?.getStyle()?.glyphs,
      },
    })
    map.on('error', event => {
      controller.abort(new CaptureError('SOURCE_UNAVAILABLE', event.error.message))
    })
    const canvas = map.getCanvas()
    canvas.addEventListener('webglcontextlost', () => {
      controller.abort(new CaptureError('SOURCE_UNAVAILABLE', 'Export WebGL context was lost'))
    }, { signal: controller.signal })
    if (canvas.width < widthPx || canvas.height < heightPx) {
      throw new CaptureError('SIZE_LIMIT', `GPU provided only ${canvas.width} × ${canvas.height} pixels`)
    }
    if (bounds) {
      const camera = map.cameraForBounds([[bounds[0], bounds[1]], [bounds[2], bounds[3]]],
        { bearing, padding: 2, maxZoom: 19 })
      if (!camera) throw new CaptureError('INVALID_EXTENT', 'The requested map bounds cannot be framed')
      map.jumpTo({ ...camera, pitch })
    }
    await waitForMap(map, 'load', controller.signal)
    engine.setLabelsVisible(showLabels)
    for (const layer of layers) engine.syncLayer(layer)
    const mounted = new Set(engine.getManagedLayerIds()
      .filter(id => !!map.getLayer(id)).map(id => engine.getDefIdFromRenderLayerId(id)))
    for (const layer of layers) {
      if (!isDeckRenderer(layer.style.renderType) && !mounted.has(layer.id)) {
        throw new CaptureError('SOURCE_UNAVAILABLE', `Could not mount layer ${layer.name}`)
      }
    }
    engine.applyLayerOrder(layers.map(layer => layer.id))
    await waitFor(engine.syncDeckLayersAsync(layers), controller.signal)
    do {
      await waitForMap(map, 'idle', controller.signal)
    } while (!engine.isDeckReadyForCapture())
    if (!map.areTilesLoaded()) throw new CaptureError('SOURCE_UNAVAILABLE', 'Some map tiles did not finish loading')
    if (canvas.width !== logicalWidth * pixelRatio || canvas.height !== logicalHeight * pixelRatio) {
      throw new CaptureError('SIZE_LIMIT', `Final canvas has ${canvas.width} × ${canvas.height} pixels`)
    }
    const result = metadata(map, widthPx, heightPx, pixelRatio, layers, hideBasemap ? null : basemap)
    let output = canvas
    if (canvas.width !== widthPx || canvas.height !== heightPx) {
      output = document.createElement('canvas')
      output.width = widthPx
      output.height = heightPx
      const context = output.getContext('2d')
      if (!context) throw new CaptureError('ENCODE_FAILED', 'Cannot crop to requested pixel dimensions')
      context.drawImage(canvas, 0, 0)
    }
    return { image: await waitFor(png(output), controller.signal), metadata: result }
  } finally {
    window.clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
    controller.abort()
    try {
      engine.destroy()
    } finally {
      container.remove()
      capturing = false
    }
  }
}
