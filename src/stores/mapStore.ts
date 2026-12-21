/**
 * 地图状态管理 Store
 *
 * 集中管理地图图层、底图和基础视图状态。
 * 这是所有地图相关状态的单一数据源。
 * MapEngine (位于 features/map/engine/) 订阅此 store
 * 并同步更改到 MapLibre 实例。
 */
import { create } from 'zustand'
import type { MapLayerDefinition, LayerStyle, BasemapSource, ParsedRasterData, ParsedVectorData } from '@/services/geo'
import {
  BUILTIN_BASEMAPS,
  hasVectorGeoJSON,
  makeHandledVectorData,
  normalizeLayerDefinitionColors,
  normalizeLayerStyleColors,
  resetLayerColorIndex,
} from '@/services/geo'
import type { FeatureInfo } from '@/features/map/identify/FeatureAttributePanel'
import type { BoxSelectFeatureInfo } from '@/features/map/identify/BoxSelectResultPanel'
import type { PinnedImage } from '@/features/map/PinnedImagePanel'

// ─── 视图状态定义 ──────────────────────────────────────────────

export interface ViewState {
  center: [number, number]
  zoom: number
  bearing: number
  pitch: number
}

// ─── Store 接口定义 ─────────────────────────────────────────────

interface MapStore {
  // 状态定义
  layers: MapLayerDefinition[]
  activeLayerId: string | null
  basemap: BasemapSource
  basemapVisible: boolean
  viewState: ViewState
  labelsVisible: boolean
  identifyActive: boolean
  boxSelectActive: boolean
  identifiedFeatures: FeatureInfo[]
  identifyPanelVisible: boolean
  boxSelectedFeatures: BoxSelectFeatureInfo[]
  boxSelectPanelVisible: boolean
  pinnedImages: PinnedImage[]

  // 图层操作方法
  addLayer: (layer: MapLayerDefinition) => void
  addLayers: (layers: MapLayerDefinition[]) => void
  removeLayer: (id: string) => void
  setActiveLayer: (id: string | null) => void
  setLayerVisibility: (id: string, visible: boolean) => void
  setLayerOpacity: (id: string, opacity: number) => void
  updateLayerStyle: (id: string, style: Partial<LayerStyle>, visible?: boolean) => void
  renameLayer: (id: string, name: string) => void
  reorderLayers: (fromIndex: number, toIndex: number) => void
  clearLayers: () => void

  // 底图操作方法
  setBasemap: (basemap: BasemapSource) => void
  setBasemapVisible: (visible: boolean) => void
  setLabelsVisible: (visible: boolean) => void

  // 识别操作方法
  setIdentifyActive: (active: boolean) => void
  setBoxSelectActive: (active: boolean) => void
  setIdentifiedFeatures: (features: FeatureInfo[]) => void
  clearIdentifiedFeatures: () => void
  setBoxSelectedFeatures: (features: BoxSelectFeatureInfo[]) => void
  clearBoxSelectedFeatures: () => void

  // 固定图片操作方法
  addPinnedImage: (image: PinnedImage) => void
  removePinnedImage: (id: string) => void
  renamePinnedImage: (id: string, newName: string) => void
  clearPinnedImages: () => void

  // 视图操作方法
  setViewState: (viewState: Partial<ViewState>) => void

  // 计算辅助方法
  getLayerById: (id: string) => MapLayerDefinition | undefined
  getVisibleLayers: () => MapLayerDefinition[]
}

// ─── 默认底图配置 ──────────────────────────────────────────────

const DEFAULT_BASEMAP = BUILTIN_BASEMAPS.find((b) => b.id === 'carto-voyager-nolabels')!

// ─── Store 实现 ─────────────────────────────────────────────────

export const useMapStore = create<MapStore>((set, get) => ({
  // 初始状态
  layers: [],
  activeLayerId: null,
  basemap: DEFAULT_BASEMAP,
  basemapVisible: true,
  labelsVisible: true,
  identifyActive: false,
  boxSelectActive: false,
  identifiedFeatures: [],
  identifyPanelVisible: false,
  boxSelectedFeatures: [],
  boxSelectPanelVisible: false,
  pinnedImages: [],
  viewState: {
    center: [116.4, 39.9], // Beijing
    zoom: 4,
    bearing: 0,
    pitch: 0,
  },

  // ─── 图层操作方法实现 ─────────────────────────────────────────

  addLayer: (layer) =>
    set((state) => {
      const normalizedLayer = normalizeLayerDefinitionColors(layer)
      const idx = state.layers.findIndex((l) => l.id === layer.id)
      if (idx !== -1) {
        // Replace existing entry with same ID
        const layers = [...state.layers]
        if (layers[idx] !== layer) _releaseLayerResources(layers[idx], normalizedLayer)
        layers[idx] = normalizedLayer
        return { layers, activeLayerId: layer.id }
      }
      return { layers: [...state.layers, normalizedLayer], activeLayerId: layer.id }
    }),

  addLayers: (incoming) =>
    set((state) => {
      // 与 addLayer 保持一致的去重语义：相同 id 替换而非重复追加，
      // 避免拖拽多文件 / id 碰撞时产生两条同 id 记录，进而让
      // MapView 的 diff（基于 Set）和 removeLayer 的 filter 行为错乱。
      const layers = [...state.layers]
      for (const layer of incoming) {
        const normalizedLayer = normalizeLayerDefinitionColors(layer)
        const idx = layers.findIndex((l) => l.id === layer.id)
        if (idx !== -1) {
          if (layers[idx] !== layer) _releaseLayerResources(layers[idx], normalizedLayer)
          layers[idx] = normalizedLayer
        } else {
          layers.push(normalizedLayer)
        }
      }
      return {
        layers,
        activeLayerId:
          incoming.length > 0 ? incoming[incoming.length - 1].id : state.activeLayerId,
      }
    }),

  removeLayer: (id) =>
    set((state) => {
      _releaseLayerResources(state.layers.find((l) => l.id === id))
      return {
        layers: state.layers.filter((l) => l.id !== id),
        activeLayerId: state.activeLayerId === id ? null : state.activeLayerId,
      }
    }),

  setActiveLayer: (id) =>
    set({ activeLayerId: id }),

  setLayerVisibility: (id, visible) =>
    set((state) => ({
      layers: state.layers.map((l) => (l.id === id ? { ...l, visible } : l)),
    })),

  setLayerOpacity: (id, opacity) =>
    set((state) => ({
      layers: state.layers.map((l) =>
        l.id === id ? { ...l, style: { ...l.style, opacity } } : l
      ),
    })),

  updateLayerStyle: (id, styleUpdates, visible) =>
    set((state) => ({
      layers: state.layers.map((l) =>
        l.id === id
          ? { ...l, visible: visible ?? l.visible, style: normalizeLayerStyleColors({ ...l.style, ...styleUpdates }) }
          : l
      ),
    })),

  renameLayer: (id, name) =>
    set((state) => ({
      layers: state.layers.map((l) => (l.id === id ? { ...l, name } : l)),
    })),

  reorderLayers: (fromIndex, toIndex) =>
    set((state) => {
      const layers = [...state.layers]
      const [moved] = layers.splice(fromIndex, 1)
      layers.splice(toIndex, 0, moved)
      return { layers }
    }),

  clearLayers: () => {
    resetLayerColorIndex()
    useMapStore.getState().layers.forEach((layer) => _releaseLayerResources(layer))
    set({ layers: [], activeLayerId: null })
  },

  // ─── 底图操作方法实现 ─────────────────────────────────────────

  setBasemap: (basemap) =>
    set({ basemap }),

  setBasemapVisible: (visible) =>
    set({ basemapVisible: visible }),

  setLabelsVisible: (visible) =>
    set({ labelsVisible: visible }),

  // ─── 识别操作方法实现 ─────────────────────────────────────────

  setIdentifyActive: (active) =>
    set({ identifyActive: active, ...(active ? { boxSelectActive: false } : {}) }),

  setBoxSelectActive: (active) =>
    set({ boxSelectActive: active, ...(active ? { identifyActive: false } : {}) }),

  setIdentifiedFeatures: (features) =>
    set({ identifiedFeatures: features, identifyPanelVisible: features.length > 0 }),

  clearIdentifiedFeatures: () =>
    set({ identifiedFeatures: [], identifyPanelVisible: false }),

  setBoxSelectedFeatures: (features) =>
    set({ boxSelectedFeatures: features, boxSelectPanelVisible: features.length > 0 }),

  clearBoxSelectedFeatures: () =>
    set({ boxSelectedFeatures: [], boxSelectPanelVisible: false }),

  // ─── 固定图片操作方法实现 ─────────────────────────────────────

  addPinnedImage: (image) =>
    set((state) => ({
      pinnedImages: [...state.pinnedImages, image],
    })),

  removePinnedImage: (id) =>
    set((state) => ({
      pinnedImages: state.pinnedImages.filter((img) => img.id !== id),
    })),

  renamePinnedImage: (id, newName) =>
    set((state) => ({
      pinnedImages: state.pinnedImages.map((img) =>
        img.id === id ? { ...img, name: newName } : img
      ),
    })),

  clearPinnedImages: () =>
    set({ pinnedImages: [] }),

  // ─── 视图操作方法实现 ─────────────────────────────────────────

  setViewState: (viewState) =>
    set((state) => ({
      viewState: { ...state.viewState, ...viewState },
    })),

  // ─── 计算辅助方法实现 ─────────────────────────────────────────

  getLayerById: (id) => get().layers.find((l) => l.id === id),

  getVisibleLayers: () => get().layers.filter((l) => l.visible),
}))

// ─── 持久化 & 工作区作用域隔离 ──────────────────────────────────
//
// 修复两个问题：
//   1) 图层零持久化：重启 / 重开工作区后图层全部消失。
//   2) 跨工作区泄漏：切换工作区时上一工作区的图层残留进新工作区。
//
// 图层是工作区作用域：打开工作区时从 `<workspace>/.opengis/map-layers.json`
// 加载，变更时防抖写盘，切换工作区时先 flush 上一份状态、清空、再加载新的。

import { useAssetStore } from './assetStore'
import { loadRasterPath } from '@/services/geo/rasterLoader'
import { parseCSV, parseGeoJSON, parseKML } from '@/services/geo/parsers'
import { canRestoreVectorFile, getExtensionLower, getFileInfo, readTextFileForMapLayer } from '@/services/geo/vectorFileSource'
import { loadLayers, persistLayers, flushLayers } from '@/services/layerPersistence'
import { loadMapView, persistMapView, flushMapView } from '@/services/mapViewPersistence'
import { releaseVectorGeoJSON } from '@/services/geo'
import { releaseRasterBuffer } from '@/services/geo/rasterSourceRegistry'
import { releaseImageUrl } from '@/services/rpc/handlers/_image_url'

// 加载完成前不要把"空图层"写回磁盘，否则会用空数据覆盖已有持久化。
let _layerPersistReady = false
let _viewPersistReady = false
let _isApplyingPersistedView = false

function _releaseLayerResources(layer: MapLayerDefinition | undefined, replacement?: MapLayerDefinition) {
  if (!layer) return
  if (layer.data.kind === 'vector') {
    if (
      layer.data.dataHandle
      && replacement?.data.kind === 'vector'
      && replacement.data.dataHandle === layer.data.dataHandle
    ) {
      return
    }
    releaseVectorGeoJSON(layer.data.dataHandle)
    return
  }
  if (
    layer.data.sourceBufferId
    && replacement?.data.kind === 'raster'
    && replacement.data.sourceBufferId === layer.data.sourceBufferId
  ) {
    return
  }
  releaseRasterBuffer(layer.data.sourceBufferId)
  const imageUrl = layer.data.imageUrl
  const ext = layer.meta.extension?.toLowerCase()
  const isOwnedGeoTiffBlob =
    layer.sourceType === 'geotiff'
    && (ext === '.tif' || ext === '.tiff')
    && typeof imageUrl === 'string'
    && imageUrl.startsWith('blob:')
  if (isOwnedGeoTiffBlob) {
    try {
      URL.revokeObjectURL(imageUrl)
    } catch {
      // Best-effort cleanup only.
    }
    return
  }
  const filePath = layer.meta?.filePath
  if (typeof filePath === 'string' && typeof imageUrl === 'string' && imageUrl.startsWith('blob:')) {
    releaseImageUrl(filePath)
  }
}

function _applyLoadedLayers(layers: MapLayerDefinition[]) {
  const normalizedLayers = layers.map(normalizeLayerDefinitionColors)
  useMapStore.setState({
    layers: normalizedLayers,
    activeLayerId:
      normalizedLayers.length > 0 ? normalizedLayers[normalizedLayers.length - 1].id : null,
  })
  void restoreMapVectorSources()
  void restoreMapRasterSources()
}

const vectorRestores = new WeakMap<ParsedVectorData, Promise<MapLayerDefinition>>()

export async function restoreMapVectorSource(layer: MapLayerDefinition): Promise<MapLayerDefinition> {
  const source = layer.data
  const filePath = layer.meta?.filePath
  const api = globalThis.window?.electronAPI
  if (
    source.kind !== 'vector' || !source.sampled || hasVectorGeoJSON(source.dataHandle)
    || !canRestoreVectorFile(filePath) || !api?.readFile
  ) return layer

  const existing = vectorRestores.get(source)
  if (existing) return existing
  const workspace = useAssetStore.getState().workspacePath
  const restore = async () => {
    const fileInfo = await getFileInfo(api, filePath)
    const { text, sourceFile } = await readTextFileForMapLayer(api, filePath, fileInfo.size ?? layer.meta?.fileSize)
    const ext = getExtensionLower(filePath)
    const parsed = ext === '.kml' ? await parseKML(text, layer.name)
      : ext === '.csv' || ext === '.tsv' ? parseCSV(text, layer.name)
        : parseGeoJSON(text, layer.name)
    const state = useMapStore.getState()
    const current = state.getLayerById(layer.id)
    if (useAssetStore.getState().workspacePath !== workspace || current?.data !== source) return layer

    const size = fileInfo.size ?? layer.meta?.fileSize ?? new TextEncoder().encode(text).byteLength
    const data = makeHandledVectorData(parsed, {
      handleId: `vector:${layer.id}:restored:${crypto.randomUUID()}`,
      sizeBytes: size,
      sourceFile,
    })
    const restored = { ...current, data, meta: { ...current.meta, fileSize: size } }
    _releaseLayerResources(current, restored)
    useMapStore.setState({ layers: state.layers.map(item => item === current ? restored : item) })
    return restored
  }
  const pending = restore().catch(error => {
    console.warn('[mapStore] Could not restore vector:', filePath, error)
    return layer
  }).finally(() => vectorRestores.delete(source))
  vectorRestores.set(source, pending)
  return pending
}

async function restoreMapVectorSources(): Promise<void> {
  const workspace = useAssetStore.getState().workspacePath
  for (const layer of useMapStore.getState().layers) {
    if (useAssetStore.getState().workspacePath !== workspace) return
    if (layer.data.kind === 'vector' && layer.data.sampled) await restoreMapVectorSource(layer)
  }
}

const rasterRestores = new WeakSet<ParsedRasterData>()

export async function restoreMapRasterSources(refreshTiles = false): Promise<void> {
  const workspace = useAssetStore.getState().workspacePath
  for (const layer of useMapStore.getState().layers) {
    const data = layer.data
    if (useAssetStore.getState().workspacePath !== workspace) return
    if (data.kind !== 'raster' || !data.sourcePath || rasterRestores.has(data)) continue
    const tiled = data.source === 'tile-xyz' || data.source === 'tile-wmts'
    if (tiled ? data.tileUrl && !refreshTiles : data.imageUrl) continue
    rasterRestores.add(data)
    try {
      const style = { ...(layer.style.raster ?? data.rasterStyle), opacity: layer.style.opacity }
      const restored = await loadRasterPath(data.sourcePath, style, tiled ? 'tiles' : 'auto')
      const state = useMapStore.getState()
      const current = state.getLayerById(layer.id)
      if (useAssetStore.getState().workspacePath !== workspace || current?.data !== data) {
        if (restored.data.imageUrl?.startsWith('blob:')) URL.revokeObjectURL(restored.data.imageUrl)
        continue
      }
      useMapStore.setState({
        layers: state.layers.map(item => item.id === layer.id ? {
          ...item,
          data: restored.data,
          style: { ...item.style, raster: restored.data.rasterStyle },
        } : item),
      })
    } catch (error) {
      console.warn('[mapStore] Could not restore raster:', data.sourcePath, error)
    } finally {
      rasterRestores.delete(data)
    }
  }
}

let workspaceGeneration = 0
let hydration: Promise<void> | undefined

function _loadLayersForWorkspace(workspacePath: string): Promise<void> {
  if (hydration) return hydration
  const generation = workspaceGeneration
  const pending = Promise.all([loadLayers(workspacePath), loadMapView(workspacePath)])
    .then(([loaded, loadedView]) => {
      if (generation !== workspaceGeneration) return
      const state = useMapStore.getState()
      const existingIds = new Set(state.layers.map(layer => layer.id))
      _applyLoadedLayers([...loaded.filter(layer => !existingIds.has(layer.id)), ...state.layers])
      if (loadedView) {
        _isApplyingPersistedView = true
        useMapStore.getState().setViewState(loadedView)
        _isApplyingPersistedView = false
      }
      if (state.layers.length) persistLayers(workspacePath, useMapStore.getState().layers)
    })
    .catch(error => console.error('[mapStore] 加载持久化地图状态失败:', error))
    .finally(() => {
      if (generation !== workspaceGeneration) return
      hydration = undefined
      _layerPersistReady = true
      _viewPersistReady = true
    })
  hydration = pending
  return pending
}

export async function hydrateMapLayersForRpc(): Promise<void> {
  const workspace = useAssetStore.getState().workspacePath
  if (workspace && !_layerPersistReady) await _loadLayersForWorkspace(workspace)
}

export async function flushMapStateToDisk(
  targetWorkspacePath?: string | null,
): Promise<void> {
  const wp = targetWorkspacePath ?? useAssetStore.getState().workspacePath
  if (!wp) return
  await hydrateMapLayersForRpc()
  if (useAssetStore.getState().workspacePath !== wp) return
  const state = useMapStore.getState()
  await Promise.all([
    flushLayers(wp, state.layers),
    flushMapView(wp, state.viewState),
  ])
}

// 图层变更 → 防抖持久化到当前工作区。
useMapStore.subscribe((state, prev) => {
  if (state.layers === prev.layers) return
  if (!_layerPersistReady) return
  if (!_persistableLayersChanged(state.layers, prev.layers)) return
  const wp = useAssetStore.getState().workspacePath
  persistLayers(wp, state.layers)
})

// 视口变更 → 防抖持久化到当前工作区。
useMapStore.subscribe((state, prev) => {
  if (state.viewState === prev.viewState) return
  if (!_viewPersistReady || _isApplyingPersistedView) return
  const wp = useAssetStore.getState().workspacePath
  persistMapView(wp, state.viewState)
})

useAssetStore.subscribe((state, prev) => {
  if (state.workspacePath === prev.workspacePath) return
  const map = useMapStore.getState()
  if (_layerPersistReady) void flushLayers(prev.workspacePath, map.layers)
  if (_viewPersistReady) void flushMapView(prev.workspacePath, map.viewState)

  workspaceGeneration++
  hydration = undefined
  _layerPersistReady = false
  _viewPersistReady = false
  map.clearLayers()
  map.clearBoxSelectedFeatures()
  map.clearIdentifiedFeatures()
  if (state.workspacePath) void _loadLayersForWorkspace(state.workspacePath)
})

queueMicrotask(() => { void hydrateMapLayersForRpc() })

function _persistableLayersChanged(
  nextLayers: MapLayerDefinition[],
  prevLayers: MapLayerDefinition[],
): boolean {
  const next = nextLayers.filter((layer) => !layer.extension && !layer.meta?.dynamic)
  const prev = prevLayers.filter((layer) => !layer.extension && !layer.meta?.dynamic)
  if (next.length !== prev.length) return true
  return next.some((layer, index) => layer !== prev[index])
}
