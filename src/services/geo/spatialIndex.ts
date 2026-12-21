import KDBush from 'kdbush'
import type { GeoJSONFeature, GeoJSONFeatureCollection } from './types'

type Point = [number, number]
type Bounds = [number, number, number, number]

export function indexPoints<T>(rows: readonly T[], position: (row: T) => Point | undefined) {
  const ids: number[] = []
  const points: Point[] = []
  rows.forEach((row, index) => {
    const point = position(row)
    if (point && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
      points.push(point)
      ids.push(index)
    }
  })
  const index = new KDBush(points.length)
  for (const [x, y] of points) index.add(x, y)
  index.finish()
  return (bounds: Bounds) => index.range(...bounds).map(id => ids[id])
}

function inBox([x, y]: Point, [west, south, east, north]: Bounds) {
  return x >= west && x <= east && y >= south && y <= north
}

function intersectsSegment(a: Point, b: Point, bounds: Bounds): boolean {
  let start = 0
  let end = 1
  for (const axis of [0, 1] as const) {
    const delta = b[axis] - a[axis]
    const min = bounds[axis]
    const max = bounds[axis + 2]
    if (!delta) {
      if (a[axis] < min || a[axis] > max) return false
      continue
    }
    const t1 = (min - a[axis]) / delta
    const t2 = (max - a[axis]) / delta
    start = Math.max(start, Math.min(t1, t2))
    end = Math.min(end, Math.max(t1, t2))
  }
  return start <= end
}

function intersectsLine(points: Point[], bounds: Bounds) {
  return points.some((point, i) => i === 0 ? inBox(point, bounds) : intersectsSegment(points[i - 1], point, bounds))
}

function ringContains(ring: Point[], [x, y]: Point) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function intersectsPolygon(rings: Point[][], bounds: Bounds) {
  if (rings.some(ring => intersectsLine(ring, bounds))) return true
  const corner: Point = [bounds[0], bounds[1]]
  const [outer, ...holes] = rings
  return Boolean(outer && ringContains(outer, corner) && !holes.some(ring => ringContains(ring, corner)))
}

function intersects(geometry: GeoJSON.Geometry | null, bounds: Bounds): boolean {
  if (!geometry) return false
  switch (geometry.type) {
    case 'Point': return inBox(geometry.coordinates as Point, bounds)
    case 'MultiPoint': return (geometry.coordinates as Point[]).some(point => inBox(point, bounds))
    case 'LineString': return intersectsLine(geometry.coordinates as Point[], bounds)
    case 'MultiLineString': return (geometry.coordinates as Point[][]).some(line => intersectsLine(line, bounds))
    case 'Polygon': return intersectsPolygon(geometry.coordinates as Point[][], bounds)
    case 'MultiPolygon': return (geometry.coordinates as Point[][][]).some(polygon => intersectsPolygon(polygon, bounds))
    case 'GeometryCollection': return geometry.geometries.some(child => intersects(child, bounds))
  }
}

const indexes = new WeakMap<GeoJSONFeatureCollection, {
  search: ReturnType<typeof indexPoints>
  otherRows: number[]
}>()

export function querySpatialFeatures(collection: GeoJSONFeatureCollection, bbox?: Bounds, point?: Point): GeoJSONFeature[] {
  const { features } = collection
  if (!bbox && !point) return features
  let index = indexes.get(collection)
  if (!index) {
    const otherRows: number[] = []
    const search = indexPoints(features, (feature) =>
      feature.geometry?.type === 'Point' ? feature.geometry.coordinates : undefined)
    features.forEach((feature, i) => {
      if (feature.geometry && feature.geometry.type !== 'Point') otherRows.push(i)
    })
    index = { search, otherRows }
    indexes.set(collection, index)
  }
  const pointBounds: Bounds | undefined = point && [point[0], point[1], point[0], point[1]]
  const bounds = pointBounds ?? bbox!
  const rows = index.search(bounds)
  for (const row of index.otherRows) {
    if (intersects(features[row].geometry as GeoJSON.Geometry, bounds)) rows.push(row)
  }
  return rows.sort((a, b) => a - b).map(row => features[row]).filter(feature =>
    !pointBounds || !bbox || intersects(feature.geometry as GeoJSON.Geometry, bbox))
}
