import { beforeEach, describe, expect, it, vi } from 'vitest'

import { scatterPoints } from '@/features/map/engine/DeckLayerManager'
import {
  makeHandledVectorData,
  resolveVectorGeoJSON,
  type MapLayerDefinition,
  type ParsedVectorData,
} from '@/services/geo'
import { flushLayers } from '@/services/layerPersistence'
import { useAssetStore } from './assetStore'
import { hydrateMapLayersForRpc, useMapStore } from './mapStore'

function vectorWithFeature(name: string): ParsedVectorData {
  return {
    kind: 'vector',
    geojson: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [121.4, 31.2] },
          properties: { name },
        },
      ],
    },
    geometryType: 'Point',
    featureCount: 1,
    bbox: { minX: 121.4, minY: 31.2, maxX: 121.4, maxY: 31.2 },
    crs: 'EPSG:4326',
    fields: [{ name: 'name', type: 'string', nullCount: 0, sampleValues: [name] }],
  }
}

function layer(data: ParsedVectorData): MapLayerDefinition {
  return {
    id: 'reused-layer',
    name: 'reused-layer',
    sourceType: 'geojson',
    visible: true,
    style: {
      renderType: 'circle',
      color: '#ef4444',
      opacity: 1,
      strokeColor: '#ffffff',
      strokeWidth: 1,
    },
    data,
    meta: {
      fileName: 'reused-layer.geojson',
      extension: '.geojson',
      sourceType: 'geojson',
      fileSize: 1,
    },
    addedAt: Date.now(),
  }
}

describe('mapStore layer resource ownership', () => {
  beforeEach(() => {
    useMapStore.setState({ layers: [], activeLayerId: null })
  })

  it('keeps newly registered vector data when replacing the same handle', () => {
    const first = makeHandledVectorData(vectorWithFeature('old'), {
      handleId: 'vector:reused-layer',
      sizeBytes: 1,
    })
    useMapStore.getState().addLayer(layer(first))

    const replacement = makeHandledVectorData(vectorWithFeature('new'), {
      handleId: 'vector:reused-layer',
      sizeBytes: 1,
    })
    useMapStore.getState().addLayer(layer(replacement))

    const stored = useMapStore.getState().getLayerById('reused-layer')
    expect(stored?.data.kind).toBe('vector')
    if (!stored || stored.data.kind !== 'vector') return
    expect(resolveVectorGeoJSON(stored.data).features[0].properties?.name).toBe('new')
  })

  it('normalizes colors on direct additions and persisted-style replacement', () => {
    const definition = layer(vectorWithFeature('point'))
    definition.style.strokeColor = 'cccccc'
    definition.style.color = 'none'

    useMapStore.getState().addLayer(definition)

    expect(useMapStore.getState().getLayerById('reused-layer')?.style).toMatchObject({
      color: 'transparent',
      strokeColor: '#cccccc',
    })
  })

  it('reopens deck layers with full file-backed and inline point data', async () => {
    const workspace = '/deck-test'
    const sourcePath = `${workspace}/points.geojson`
    const statePath = `${workspace}/.opengis/map-layers.json`
    const vector = vectorWithFeature('first')
    vector.geojson.features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [120, 32] },
      properties: { name: 'second' },
    })
    vector.featureCount = 2
    const files = new Map([[sourcePath, JSON.stringify(vector.geojson)]])
    const readFile = vi.fn(async (path: string) => ({ success: files.has(path), content: files.get(path) }))
    const writeFile = vi.fn(async (path: string, content: string) => files.set(path, content))
    vi.stubGlobal('window', { electronAPI: {
      readFile,
      ensureDirectory: vi.fn(),
      writeFile,
    } })
    try {
      const file = layer(makeHandledVectorData(vector, {
        handleId: 'saved-file', sizeBytes: 1, sampleFeatures: 1,
      }))
      file.meta.filePath = sourcePath
      file.style.renderType = 'deck-aggregation'
      file.style.deckAggregation = {
        mode: 'hexagon', operation: 'count', radiusPx: 35, sizeM: 250,
        elevationScale: 1, palette: ['#ff0000'],
      }
      const inline = layer(makeHandledVectorData(vector, {
        handleId: 'saved-inline', sizeBytes: 1, sampleFeatures: 1,
      }))
      inline.id = 'inline'
      inline.style.renderType = 'deck-scatter'
      useMapStore.getState().addLayers([file, inline])
      await flushLayers(workspace, useMapStore.getState().layers)

      const persisted = JSON.parse(files.get(statePath)!).layers
      expect(persisted[0].data).toMatchObject({ sampled: true, sampleFeatureCount: 1 })
      expect(persisted[0].data.dataHandle).toBeUndefined()
      expect(persisted[1].data.geojson.features).toHaveLength(1)
      const datasetPath = `${workspace}/.opengis/datasets/${persisted[1].dataset}.json`
      expect(JSON.parse(files.get(datasetPath)!).features).toHaveLength(2)
      useMapStore.getState().clearLayers()
      useAssetStore.setState({ workspacePath: workspace })

      await vi.waitFor(() => {
        const reopened = useMapStore.getState()
        expect(reopened.layers.map(item => [item.id, scatterPoints(item).length])).toEqual([
          [file.id, 2], [inline.id, 2],
        ])
        expect(reopened.layers[0].style.deckAggregation).toEqual(file.style.deckAggregation)
        expect(reopened.activeLayerId).toBe(inline.id)
      })
      expect(readFile).toHaveBeenCalledWith(sourcePath)
      useMapStore.getState().setLayerOpacity(inline.id, 0.5)
      await flushLayers(workspace, useMapStore.getState().layers)
      expect(writeFile.mock.calls.filter(([path]) => path.includes('/datasets/'))).toHaveLength(1)
      expect(JSON.parse(files.get(statePath)!).layers[1]).toMatchObject({
        dataset: persisted[1].dataset,
        style: { opacity: 0.5 },
      })
    } finally {
      useAssetStore.setState({ workspacePath: null })
      await vi.waitFor(() => expect(useMapStore.getState().layers).toHaveLength(0))
      vi.unstubAllGlobals()
    }
  })
  it('shares workspace hydration with RPC and ignores a superseded workspace read', async () => {
    let finishFirstRead!: (result: { success: boolean; content: string }) => void
    const firstRead = new Promise(resolve => { finishFirstRead = resolve })
    const firstLayer = layer(vectorWithFeature('first'))
    const secondLayer = { ...layer(vectorWithFeature('second')), id: 'second' }
    const readFile = vi.fn(async (path: string) => {
      if (path === '/first/.opengis/map-layers.json') return firstRead
      if (path === '/second/.opengis/map-layers.json') {
        return { success: true, content: JSON.stringify({ version: 1, layers: [secondLayer] }) }
      }
      return { success: false }
    })
    vi.stubGlobal('window', { electronAPI: { readFile, ensureDirectory: vi.fn(), writeFile: vi.fn() } })

    try {
      useAssetStore.setState({ workspacePath: '/first' })
      const first = hydrateMapLayersForRpc()
      await vi.waitFor(() => expect(readFile).toHaveBeenCalledWith('/first/.opengis/map-layers.json'))
      useAssetStore.setState({ workspacePath: '/second' })
      await hydrateMapLayersForRpc()

      finishFirstRead({ success: true, content: JSON.stringify({ version: 1, layers: [firstLayer] }) })
      await first
      expect(useMapStore.getState().layers.map(item => item.id)).toEqual(['second'])
      expect(readFile.mock.calls.filter(([path]) => path.endsWith('map-layers.json'))).toHaveLength(2)
    } finally {
      useAssetStore.setState({ workspacePath: null })
      vi.unstubAllGlobals()
    }
  })

})
