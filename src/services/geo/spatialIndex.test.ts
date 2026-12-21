import { describe, expect, it } from 'vitest'
import { querySpatialFeatures } from './spatialIndex'
import type { GeoJSONFeature, GeoJSONFeatureCollection } from './types'

const feature = (id: string, type: GeoJSONFeature['geometry']['type'], coordinates: unknown): GeoJSONFeature =>
  ({ type: 'Feature', id, geometry: { type, coordinates }, properties: {} })

const collection: GeoJSONFeatureCollection = {
  type: 'FeatureCollection',
  features: [
    feature('point-a', 'Point', [1, 1]),
    feature('point-b', 'Point', [1, 1]),
    feature('diagonal', 'LineString', [[0, 0], [4, 4]]),
    feature('polygon', 'Polygon', [
      [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
      [[2, 2], [6, 2], [6, 6], [2, 6], [2, 2]],
    ]),
  ],
}

describe('spatial query', () => {
  it('retains coincident points and source order when reusing the index', () => {
    expect(querySpatialFeatures(collection, undefined, [1, 1]).map(f => f.id))
      .toEqual(['point-a', 'point-b', 'diagonal', 'polygon'])
    expect(querySpatialFeatures(collection, [0.9, 0.9, 1.1, 1.1]).map(f => f.id))
      .toEqual(['point-a', 'point-b', 'diagonal', 'polygon'])
  })

  it('excludes line bounding-box false positives and polygon holes', () => {
    expect(querySpatialFeatures(collection, [3, 2.2, 3.2, 2.4])).toEqual([])
    expect(querySpatialFeatures(collection, undefined, [3, 2.3])).toEqual([])
    expect(querySpatialFeatures(collection, [8, 8, 9, 9]).map(f => f.id)).toEqual(['polygon'])
  })
})
