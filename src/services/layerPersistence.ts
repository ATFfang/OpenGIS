/**
 * Layer Persistence Service
 *
 * 把地图图层持久化到 `<workspace>/.opengis/map-layers.json`。
 *
 * 设计目标（修复"图层零持久化"与"跨工作区泄漏"）：
 * - 图层是工作区作用域：打开工作区时加载，切换/关闭工作区前 flush，
 *   切换后清空再加载新工作区的图层。
 * - 使用 Electron IPC（file:read / file:write / file:mkdir）。
 * - 防抖写盘，避免每次 store 变更都打盘。
 * - 优雅降级：没有工作区或非 Electron 环境时静默禁用。
 *
 * 注意：扩展（extension）托管的图层和基于 blob URL 的 image overlay
 * 不适合持久化（blob 重启即失效），这里按 `extension` 字段过滤掉扩展层；
 * image overlay 仍会被写入但重启后 imageUrl 可能失效（已知限制）。
 */

import {
  hasVectorGeoJSON,
  makeSampledVectorData,
  resolveVectorGeoJSON,
  shouldHandleLayer,
  stripVectorHandle,
  type MapLayerDefinition,
  type ParsedVectorData,
} from '@/services/geo'
import { canRestoreVectorFile, getFileInfo, readTextFileForMapLayer } from '@/services/geo/vectorFileSource'

const LAYERS_FILE = '.opengis/map-layers.json'
const DEBOUNCE_MS = 1000

const timers = new Map<string, ReturnType<typeof setTimeout>>()
const writes = new Map<string, Promise<void>>()
const datasetRefs = new WeakMap<ParsedVectorData, Map<string, string>>()
type StoredLayer = MapLayerDefinition & { dataset?: string }

function getLayersFilePath(workspacePath: string): string {
  const base = workspacePath.replace(/\\/g, '/')
  return `${base}/${LAYERS_FILE}`
}

function getOpengisDir(workspacePath: string): string {
  const base = workspacePath.replace(/\\/g, '/')
  return `${base}/.opengis`
}

function serializeLayer(layer: MapLayerDefinition): MapLayerDefinition {
  if (layer.data.kind === 'raster') {
    const { sourceBufferId, ...data } = layer.data
    void sourceBufferId
    const path = data.sourcePath ?? layer.meta?.filePath
    if (data.imageUrl?.startsWith('blob:')) data.imageUrl = undefined
    if (path && data.rasterId) {
      data.tileUrl = undefined
      data.rasterId = undefined
    }
    data.sourcePath = path
    data.rerenderable = Boolean(path)
    return { ...layer, data }
  }
  const size = layer.meta?.fileSize ?? layer.data.handleSizeBytes ?? 0
  if (!shouldHandleLayer(size) && !layer.data.dataHandle) return layer
  if (!canRestoreVectorFile(layer.meta?.filePath)) return { ...layer, data: stripVectorHandle(layer.data) }
  const data = layer.data.sampled
    ? stripVectorHandle(layer.data)
    : makeSampledVectorData(layer.data, size)
  return {
    ...layer,
    data,
  }
}

/**
 * 从工作区加载图层。目录/文件不存在或非 Electron 环境返回空数组。
 */
export async function loadLayers(
  workspacePath: string | null,
): Promise<MapLayerDefinition[]> {
  const api = globalThis.window?.electronAPI
  if (!workspacePath || !api) return []

  const filePath = getLayersFilePath(workspacePath)
  try {
    await writes.get(workspacePath)
    const data = await readJson(api, filePath)
    if (!Array.isArray(data?.layers)) return []
    const layers: MapLayerDefinition[] = []
    for (const { dataset, ...layer } of (data.layers as StoredLayer[]).filter(
      (item) => item && typeof item.id === 'string' && item.data && item.style,
    )) {
      if (layer.data.kind === 'raster') {
        layers.push(serializeLayer(layer))
        continue
      }
      if (dataset && /^[a-f0-9-]{36}$/.test(dataset)) {
        try {
          const full = await readJson(api, `${getOpengisDir(workspacePath)}/datasets/${dataset}.json`)
          if (full?.type !== 'FeatureCollection' || !Array.isArray(full.features)) throw new Error('Invalid dataset')
          const { sampled, sampleFeatureCount, ...metadata } = layer.data
          layer.data = { ...metadata, geojson: full }
        } catch (error) {
          console.warn('[layerPersistence] 数据集读取失败:', dataset, error)
          layer.data = { ...layer.data, sampled: true }
        }
        datasetRefs.set(layer.data, new Map([[workspacePath, dataset]]))
      }
      layers.push(layer)
    }
    return layers
  } catch {
    // 文件不存在 / JSON 损坏 → 视为无持久化数据
    return []
  }
}

/**
 * 防抖持久化图层。没有工作区时 no-op。
 */
export function persistLayers(
  workspacePath: string | null,
  layers: MapLayerDefinition[],
): void {
  if (!workspacePath || !globalThis.window?.electronAPI) return

  clearTimeout(timers.get(workspacePath))
  timers.set(workspacePath, setTimeout(() => {
    timers.delete(workspacePath)
    void flushLayers(workspacePath, layers)
  }, DEBOUNCE_MS))
}

/** Queue writes per workspace and capture runtime data before layer handles are released. */
export async function flushLayers(workspacePath: string | null, layers: MapLayerDefinition[]): Promise<void> {
  const api = globalThis.window?.electronAPI
  if (!workspacePath || !api) return
  clearTimeout(timers.get(workspacePath))
  timers.delete(workspacePath)
  const snapshots = layers.filter(layer => !layer.extension && !layer.meta?.dynamic).map(layer => ({
    layer,
    full: layer.data.kind === 'vector' && (!layer.data.sampled || hasVectorGeoJSON(layer.data.dataHandle))
      ? resolveVectorGeoJSON(layer.data) : undefined,
  }))
  const dir = getOpengisDir(workspacePath)
  async function write(path: string, payload: unknown) {
    const result = await api!.writeFile(path, JSON.stringify(payload), true)
    if (result?.success === false) throw new Error(result.error)
  }

  const pending = (writes.get(workspacePath) ?? Promise.resolve()).then(async () => {
    await api.ensureDirectory(dir)
    const stored: StoredLayer[] = []
    for (const { layer, full } of snapshots) {
      const source = layer.data
      const size = source.kind === 'vector' ? source.handleSizeBytes ?? layer.meta?.fileSize : undefined
      const existingDataset = source.kind === 'vector' ? datasetRefs.get(source)?.get(workspacePath) : undefined
      if (source.kind !== 'vector' || (!existingDataset && (!full || canRestoreVectorFile(layer.meta?.filePath)
        || (!source.dataHandle && !shouldHandleLayer(size))))) {
        stored.push(serializeLayer(layer))
        continue
      }
      let refs = datasetRefs.get(source)
      if (!refs) datasetRefs.set(source, refs = new Map())
      let dataset = refs.get(workspacePath)
      if (!dataset && full) {
        dataset = crypto.randomUUID()
        await api.ensureDirectory(`${dir}/datasets`)
        await write(`${dir}/datasets/${dataset}.json`, full)
        refs.set(workspacePath, dataset)
      }
      stored.push({ ...layer, dataset, data: makeSampledVectorData(source, size ?? 0) })
    }
    await write(getLayersFilePath(workspacePath), { version: 2, layers: stored })
  }).catch(error => console.error('[layerPersistence] 写入图层失败:', error))
  writes.set(workspacePath, pending)
  await pending
  if (writes.get(workspacePath) === pending) writes.delete(workspacePath)
}

async function readJson(api: NonNullable<Window['electronAPI']>, path: string) {
  const result = await api.readFile(path)
  if (result?.success && result.content) return JSON.parse(result.content)
  const { size } = await getFileInfo(api, path)
  if (!shouldHandleLayer(size)) return null
  return JSON.parse((await readTextFileForMapLayer(api, path, size)).text)
}
