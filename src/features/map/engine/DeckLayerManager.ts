import { indexPoints } from '@/services/geo/spatialIndex'
import { isDeckRenderer } from '@/services/geo/styleNormalization'
import type { DeckAggregationStyle } from '@/services/geo/types'
import type { Map as MapLibreMap, MapGeoJSONFeature, PointLike } from 'maplibre-gl'
import type { Layer } from '@deck.gl/core'
import type { MapboxOverlay } from '@deck.gl/mapbox'
import { Color, createExpression, featureFilter } from '@maplibre/maplibre-gl-style-spec'
import { hasVectorGeoJSON, resolveVectorGeoJSON, type GeoJSONFeature, type MapLayerDefinition, type ParsedVectorData } from '@/services/geo'
import { resolveDeckThematic } from '../renderers/deckThematic'
import { compileLayerFilter } from '../renderers/styleExpressions'

export type MapHit = Pick<MapGeoJSONFeature, 'id' | 'geometry' | 'properties' | 'source' | 'sourceLayer'>
  & { layer: { id: string } }

type ScatterPoint = { position: [number, number]; feature: GeoJSONFeature; row: number; weight: number }

function scatterHit(id: string, point: ScatterPoint): MapHit {
  return {
    id: point.row,
    layer: { id },
    source: id,
    geometry: { type: 'Point', coordinates: point.position },
    properties: point.feature.properties ?? {},
  }
}

export function deckLayerOwner(renderLayerId: string): string | undefined {
  return /^deck\/(?:scatter|heatmap|heatmap-3d|hexagon|grid)\/(.+)$/.exec(renderLayerId)?.[1]
}

function pointPosition(feature: GeoJSONFeature): [number, number] | undefined {
  if (feature.geometry?.type !== 'Point') return undefined
  const coordinates = feature.geometry.coordinates
  if (!Array.isArray(coordinates)) return undefined
  const [lng, lat] = coordinates
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 90) return undefined
  return [lng, lat]
}

export function supportsDeckScatter(data: ParsedVectorData): boolean {
  if (data.geometryType !== 'Point' || (data.sampled && !hasVectorGeoJSON(data.dataHandle))) return false
  const { features } = resolveVectorGeoJSON(data)
  return features.every(feature => !feature.geometry || feature.geometry.type === 'Point')
    && features.some(pointPosition)
}

export function scatterPoints(layer: MapLayerDefinition): ScatterPoint[] {
  if (layer.data.kind !== 'vector') return []
  if (layer.data.sampled && !hasVectorGeoJSON(layer.data.dataHandle)) return []
  const filter = featureFilter(compileLayerFilter(layer.style.filter)).filter
  const aggregation = layer.style.renderType === 'deck-aggregation' ? layer.style.deckAggregation : undefined
  const weightField = aggregation?.operation !== 'count' ? aggregation?.field : undefined
  const points: ScatterPoint[] = []
  resolveVectorGeoJSON(layer.data).features.forEach((feature, row) => {
    const position = pointPosition(feature)
    if (!position) return
    if (!filter({ zoom: 0 }, { type: 1, id: feature.id, properties: feature.properties ?? {} })) return
    const raw = weightField ? feature.properties?.[weightField] : 1
    const weight = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')
      ? Number(raw) : NaN
    if (!Number.isFinite(weight) || (aggregation?.mode === 'heatmap' && weight < 0)) return
    points.push({ position, feature, row, weight })
  })
  return points
}

function rgba(value: string, opacity = 1): [number, number, number, number] {
  const color = Color.parse(value) ?? Color.black
  const [r, g, b] = color.rgb
  return [r * 255, g * 255, b * 255, color.a * opacity * 255]
}

export function scatterFillColor(layer: MapLayerDefinition) {
  const opacity = layer.style.opacity
  const expression = resolveDeckThematic(layer)?.colorExpr ?? layer.style.color
  if (typeof expression === 'string') return rgba(expression, opacity)
  const parsed = createExpression(expression)
  if (parsed.result === 'error') return rgba(layer.style.color, opacity)
  const colors = new Map<string, ReturnType<typeof rgba>>()
  const evaluator = parsed.value
  return ({ feature }: ScatterPoint) => {
    const color = evaluator.evaluate({ zoom: 0 }, {
      type: 1, id: feature.id, properties: feature.properties ?? {},
    }) as string
    let channels = colors.get(color)
    if (!channels) {
      channels = rgba(color, opacity)
      colors.set(color, channels)
    }
    return channels
  }
}

export class DeckLayerManager {
  private overlay?: MapboxOverlay
  private loading?: Promise<void>
  private disposed = false
  private revision = 0
  private layers?: typeof import('@deck.gl/layers')
  private aggregation?: Promise<typeof import('@deck.gl/aggregation-layers')>
  private renderedLayers: Layer[] = []
  private selection: { layerId: string; position: [number, number] }[] = []
  private points = new Map<string, {
    data: MapLayerDefinition['data']
    filter: MapLayerDefinition['style']['filter']
    aggregation?: DeckAggregationStyle
    visible: boolean
    values: ScatterPoint[]
    search?: ReturnType<typeof indexPoints>
  }>()

  constructor(private readonly map: MapLibreMap, private readonly capture = false) {}

  isReadyForCapture(): boolean {
    return this.renderedLayers.every(layer => !layer.props.visible
      || (this.map.getLayer(layer.id) && layer.isLoaded))
  }

  async prepare(aggregation = false): Promise<void> {
    if (aggregation) await this.aggregationLayers()
    if (!this.overlay) await (this.loading ??= this.load().finally(() => { this.loading = undefined }))
  }

  private aggregationLayers() {
    return this.aggregation ??= import('@deck.gl/aggregation-layers').catch(error => {
      this.aggregation = undefined
      throw error
    })
  }

  private async load(): Promise<void> {
    if (!this.map.getCanvas().getContext('webgl2')) throw new Error('deck.gl requires WebGL2')
    const [{ MapboxOverlay }, layers] = await Promise.all([
      import('@deck.gl/mapbox'),
      import('@deck.gl/layers'),
    ])
    if (this.disposed) throw new Error('Map changed while loading deck.gl')
    const overlay = new MapboxOverlay({
      interleaved: true,
      layers: [],
      ...(this.capture && {
        onDeviceInitialized: (device) => {
          if (this.disposed || !device.canvasContext) return
          // Keep MapLibre in charge of the fixed export size. Deck reapplies its
          // desktop DPR after this callback, even for interleaved overlays.
          const canvas = this.map.getCanvas()
          device.canvasContext.props.autoResize = false
          this.map.resize()
          device.canvasContext.setDrawingBufferSize(canvas.width, canvas.height)
        },
      }),
    })
    this.map.addControl(overlay)
    this.layers = layers
    this.overlay = overlay
  }

  async sync(layers: MapLayerDefinition[], anchors: ReadonlyMap<string, string>): Promise<void> {
    const revision = ++this.revision
    const scatter = layers.filter(layer => isDeckRenderer(layer.style.renderType))
    const ids = new Set(scatter.map(layer => layer.id))
    for (const id of this.points.keys()) {
      if (!ids.has(id)) this.points.delete(id)
    }
    if (!scatter.length) {
      this.renderedLayers = []
      this.drawLayers()
      return
    }

    const aggregation = scatter.some(layer => layer.style.renderType === 'deck-aggregation')
      ? await this.aggregationLayers() : undefined
    if (this.disposed || revision !== this.revision) return
    await this.prepare()
    if (this.disposed || revision !== this.revision || !this.layers) return
    const { ScatterplotLayer } = this.layers
    this.renderedLayers = scatter.map(layer => {
      const { style } = layer
      let entry = this.points.get(layer.id)
      const config = style.renderType === 'deck-aggregation' ? style.deckAggregation : undefined
      if (entry?.data !== layer.data || entry.filter !== style.filter || entry.aggregation !== config) {
        entry = { data: layer.data, filter: style.filter, aggregation: config, visible: false, values: scatterPoints(layer) }
        this.points.set(layer.id, entry)
      }
      const opacity = style.opacity
      entry.visible = layer.visible && opacity > 0
      const anchor = { beforeId: anchors.get(layer.id) }
      if (config && aggregation) {
        const { HeatmapLayer, HexagonLayer, GridLayer } = aggregation
        const props = {
          ...anchor,
          id: `deck/${config.mode}/${layer.id}`,
          data: entry.values,
          visible: layer.visible && opacity > 0,
          opacity,
          getPosition: (point: ScatterPoint) => point.position,
          colorRange: config.palette.map(color => rgba(color)),
        }
        const metric: 'MEAN' | 'SUM' = config.operation === 'mean' ? 'MEAN' : 'SUM'
        const weight = (point: ScatterPoint) => point.weight
        if (config.mode === 'heatmap') {
          return new HeatmapLayer<ScatterPoint>({
            ...props, radiusPixels: config.radiusPx, getWeight: weight, aggregation: metric,
            ...(this.capture && { debounceTimeout: 0 }),
            pickable: false,
          })
        }
        const bins = {
          ...props,
          pickable: true,
          gpuAggregation: false,
          colorScaleType: 'linear' as const,
          colorAggregation: metric,
          elevationAggregation: metric,
          getColorWeight: weight,
          getElevationWeight: weight,
          extruded: config.mode === 'heatmap-3d',
          elevationScale: config.elevationScale,
          coverage: config.mode === 'heatmap-3d' ? 0.92 : 1,
        }
        return config.mode === 'grid'
          ? new GridLayer<ScatterPoint>({ ...bins, cellSize: config.sizeM })
          : new HexagonLayer<ScatterPoint>({ ...bins, radius: config.sizeM })
      }
      return new ScatterplotLayer<ScatterPoint>({
        ...anchor,
        id: `deck/scatter/${layer.id}`,
        data: entry.values,
        visible: layer.visible && opacity > 0,
        pickable: true,
        radiusUnits: 'pixels',
        getRadius: style.radius ?? 4,
        getPosition: point => point.position,
        getFillColor: scatterFillColor(layer),
        updateTriggers: {
          getFillColor: [resolveDeckThematic(layer)?.colorExpr, style.color, opacity],
        },
        stroked: style.strokeWidth > 0,
        lineWidthUnits: 'pixels',
        getLineWidth: style.strokeWidth,
        getLineColor: rgba(style.strokeColor, opacity * (style.strokeOpacity ?? 1)),
      })
    })
    this.drawLayers()
  }

  setSelection(selection: { layerId: string; position: [number, number] }[]) {
    this.selection = selection
    this.drawLayers()
  }

  private drawLayers() {
    if (!this.overlay || !this.layers) return
    const { ScatterplotLayer } = this.layers
    const selected = this.selection.filter(point => this.points.get(point.layerId)?.visible)
    const highlight = selected.length ? [new ScatterplotLayer({
      id: 'opengis-box-selection',
      data: selected,
      getPosition: point => point.position,
      getRadius: 7,
      radiusUnits: 'pixels',
      filled: false,
      stroked: true,
      lineWidthUnits: 'pixels',
      getLineWidth: 2,
      getLineColor: [255, 210, 47, 255],
      pickable: false,
    })] : []
    this.overlay.setProps({ layers: [...this.renderedLayers, ...highlight] })
  }

  pick(point: PointLike | [PointLike, PointLike], radius = 0, includeOverlaps = false): MapHit[] {
    const overlay = this.overlay
    if (!overlay) return []
    const xy = (value: PointLike) => Array.isArray(value) ? value : [value.x, value.y]
    let results
    const indexedHits: MapHit[] = []
    if (Array.isArray(point) && typeof point[0] !== 'number') {
      const [a, b] = (point as [PointLike, PointLike]).map(xy)
      const xLow = Math.min(a[0], b[0])
      const yLow = Math.min(a[1], b[1])
      const xHigh = Math.max(a[0], b[0])
      const yHigh = Math.max(a[1], b[1])
      const corners = [[xLow, yLow], [xHigh, yLow], [xLow, yHigh], [xHigh, yHigh]]
        .map(corner => this.map.unproject(corner as [number, number]))
      const center = this.map.getCenter().lng
      const nearestLng = (lng: number) => lng + 360 * Math.round((center - lng) / 360)
      const lngs = corners.map(point => point.lng)
      const lats = corners.map(point => point.lat)
      const west = Math.min(...lngs)
      const east = Math.max(...lngs)
      const south = Math.min(...lats)
      const north = Math.max(...lats)
      for (const [owner, entry] of this.points) {
        if (entry.aggregation || !entry.visible) continue
        entry.search ??= indexPoints(entry.values, row => row.position)
        const min = west - 360 * Math.floor((west + 180) / 360)
        const max = min + east - west
        const rows = max - min >= 360 ? entry.search([-180, south, 180, north])
          : max <= 180 ? entry.search([min, south, max, north])
            : [...entry.search([min, south, 180, north]), ...entry.search([-180, south, max - 360, north])]
        for (const row of rows) {
          const point = entry.values[row]
          const lng = point.position[0]
          const projected = [nearestLng(lng), nearestLng(lng) - 360, nearestLng(lng) + 360]
            .map(value => this.map.project([value, point.position[1]]))
          if (projected.some(pixel => pixel.x >= xLow && pixel.x <= xHigh && pixel.y >= yLow && pixel.y <= yHigh)) {
            indexedHits.push(scatterHit(`deck/scatter/${owner}`, point))
          }
        }
      }
      results = overlay.pickObjects({
        x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]),
        width: Math.max(1, Math.abs(a[0] - b[0])),
        height: Math.max(1, Math.abs(a[1] - b[1])),
      })
    } else {
      const [x, y] = xy(point as PointLike)
      results = overlay.pickMultipleObjects({ x, y, radius, depth: 16 })
    }
    const hits = results.flatMap<MapHit>(({ layer, object, coordinate }) => {
      if (!layer || !object) return []
      const owner = deckLayerOwner(layer.id)
      if (!owner) return []
      const config = this.points.get(owner)?.aggregation
      if (config) {
        const bin = object as { row: number; col: number; count: number; colorValue: number; position?: [number, number]; points?: ScatterPoint[] }
        const position = bin.position ?? bin.points?.[0]?.position ?? coordinate
        if (!position || !Number.isFinite(bin.colorValue)) return []
        return [{
          id: `${bin.col}:${bin.row}`,
          layer: { id: layer.id },
          source: layer.id,
          geometry: { type: 'Point', coordinates: position.slice(0, 2) },
          properties: { count: bin.count, value: bin.colorValue, operation: config.operation, field: config.field ?? null },
        }]
      }
      const point = object as ScatterPoint
      return [scatterHit(layer.id, point)]
    })
    const unique = new Map<string, MapHit>()
    for (const hit of [...hits, ...indexedHits]) unique.set(`${hit.layer.id}:${hit.id}`, hit)
    if (includeOverlaps) {
      for (const hit of hits) {
        const owner = deckLayerOwner(hit.layer.id)
        const entry = owner && this.points.get(owner)
        if (!entry || entry.aggregation || !entry.visible || hit.geometry.type !== 'Point') continue
        const [x, y] = hit.geometry.coordinates
        entry.search ??= indexPoints(entry.values, point => point.position)
        for (const row of entry.search([x, y, x, y])) {
          const overlap = scatterHit(hit.layer.id, entry.values[row])
          unique.set(`${overlap.layer.id}:${overlap.id}`, overlap)
        }
      }
    }
    return [...unique.values()]
  }

  dispose(): void {
    this.disposed = true
    this.overlay?.finalize()
    this.overlay = undefined
    this.points.clear()
  }
}
