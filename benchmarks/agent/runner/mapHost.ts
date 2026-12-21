/**
 * T1 replay map host — a headless renderer.
 *
 * It runs the *real* Renderer map handlers against the real Zustand map store.
 * There is no MapLibre canvas (that is desktop mode's job), so MapEngine calls
 * are recorded instead of rendered.  The host speaks the same authenticated
 * local map channel the real preload uses.
 *
 * env BENCH_MAP_CONFIG: path to the JSON config written by the Python runner.
 * stdout: exactly one JSON line with the map-channel endpoint, then nothing.
 * stderr: host diagnostics (ignored by the runner).
 */
import { readFileSync, appendFileSync, writeFileSync, statSync } from 'node:fs'
import { HandlerRegistry } from '@/services/rpc/registry'
import { registerAllHandlers } from '@/services/rpc/handlers/register'
import { Dispatcher } from '@/services/rpc/dispatcher'
import { useMapStore } from '@/stores/mapStore'
import { BUILTIN_BASEMAPS } from '@/services/geo'
import { mapEngine } from '@/features/map/engine/MapEngine'
import { openMapChannel } from '../../../electron/agent/mapChannel.ts'

type Config = {
  workspace: string
  snapshotPath: string
  eventLogPath: string
  initial?: {
    mapCalls?: Array<{ method: string; params: Record<string, unknown> }>
    viewState?: Record<string, unknown>
    basemapVisible?: boolean
    labelsVisible?: boolean
  }
  faults?: {
    dropReceiptFor?: string[]
    delayMs?: Record<string, number>
  }
}

const configPath = process.env.BENCH_MAP_CONFIG
if (!configPath) throw new Error('BENCH_MAP_CONFIG is required')
const config = JSON.parse(readFileSync(configPath, 'utf-8')) as Config
const startedAt = performance.now()
const epochStartedAt = Date.now()

function logEvent(type: string, data: Record<string, unknown> = {}): void {
  const entry = {
    type,
    ...data,
    epochMs: Date.now(),
    monotonicMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
  }
  appendFileSync(config.eventLogPath, JSON.stringify(entry) + '\n')
}

logEvent('host.start', { pid: process.pid, workspace: config.workspace })

// The real handler code expects a renderer-like window with the preload's
// file API.  This is a read-only bridge to the disposable temp workspace.
const windowShim: Record<string, unknown> = {
  electronAPI: {
    readFile: async (filePath: string) => {
      try {
        return { success: true, content: readFileSync(filePath, 'utf-8') }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    },
    readFileAsBuffer: async (filePath: string) => {
      try {
        const buf = readFileSync(filePath)
        return {
          success: true,
          buffer: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    },
    getFileInfo: async (filePath: string) => {
      try {
        return { success: true, info: { size: statSync(filePath).size } }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    },
  },
}
;(globalThis as any).window = windowShim

const registry = new HandlerRegistry()
registerAllHandlers(registry)
const dispatcher = new Dispatcher({ registry })

const READ_ONLY = new Set([
  'rpc.ui.map.list_layers',
  'rpc.ui.map.get_layer',
  'rpc.ui.map.get_state',
  'rpc.ui.map.get_raster_info',
  'rpc.ui.map.get_legend_spec',
  'rpc.ui.map.query_features',
])

type EngineCall = { method: string; args: unknown[]; monotonicMs: number }
const engineCalls: EngineCall[] = []
function spyEngine(method: 'fitBounds' | 'flyTo' | 'setCamera' | 'setBasemapVisible' | 'setLayerVisibility' | 'applyLayerOrder') {
  const original = (mapEngine as any)[method].bind(mapEngine)
  ;(mapEngine as any)[method] = (...args: unknown[]) => {
    engineCalls.push({ method, args, monotonicMs: Math.round((performance.now() - startedAt) * 1000) / 1000 })
    try {
      return original(...args)
    } catch {
      return undefined
    }
  }
}
;['fitBounds', 'flyTo', 'setCamera', 'setBasemapVisible', 'setLayerVisibility', 'applyLayerOrder'].forEach((m) => spyEngine(m as any))

function resetStore(): void {
  useMapStore.setState({
    layers: [],
    activeLayerId: null,
    basemap: BUILTIN_BASEMAPS.find((b) => b.id === 'osm-streets') ?? BUILTIN_BASEMAPS[0],
    basemapVisible: true,
    viewState: { center: [116.4, 39.9], zoom: 4, bearing: 0, pitch: 0 },
    labelsVisible: true,
  })
}

type DispatchRecord = {
  seq: number
  method: string
  ok: boolean
  error?: string
  startedMonotonicMs: number
  endedMonotonicMs: number
  epochMs: number
  readOnly: boolean
}

const dispatches: DispatchRecord[] = []
let ready = false
let initialDispatches = 0

async function dispatch(method: string, params: unknown): Promise<unknown> {
  const seq = dispatches.length + 1
  const startedMonotonicMs = Math.round((performance.now() - startedAt) * 1000) / 1000
  const epochMs = Date.now()
  logEvent('map.start', { seq, method })
  if (method === 'bench.seedRawLayer') {
    // Initial-state seeding only: the benchmark fixture opens a map that already
    // contains a layer (e.g. a raster) exactly as a restored project would.
    const layer = (params as any)?.layer
    if (!layer || typeof layer.id !== 'string') throw new Error('bench.seedRawLayer requires a layer')
    useMapStore.getState().addLayer(layer)
    const endedSeed = Math.round((performance.now() - startedAt) * 1000) / 1000
    dispatches.push({
      seq, method, ok: true, startedMonotonicMs, endedMonotonicMs: endedSeed,
      epochMs, readOnly: false,
    })
    logEvent('map.end', { seq, method, ok: true })
    return { seeded: layer.id }
  }
  const response = await dispatcher.handleRequest({
    jsonrpc: '2.0',
    id: `bench-${seq}`,
    method,
    params,
  })
  const ok = !('error' in response && response.error)
  const endedMonotonicMs = Math.round((performance.now() - startedAt) * 1000) / 1000
  const errorText = ok ? undefined : JSON.stringify((response as any).error).slice(0, 2000)
  dispatches.push({
    seq, method, ok, error: errorText,
    startedMonotonicMs, endedMonotonicMs, epochMs,
    readOnly: READ_ONLY.has(method),
  })
  logEvent('map.end', { seq, method, ok, error: errorText, readOnly: READ_ONLY.has(method) })
  if (!ok) {
    const err = new Error(errorText || 'map handler failed')
    ;(err as any).code = 'MAP_HANDLER_ERROR'
    throw err
  }
  const faultDelay = config.faults?.delayMs?.[method]
  if (faultDelay && ready) await new Promise((r) => setTimeout(r, faultDelay))
  if (ready && config.faults?.dropReceiptFor?.includes(method)) {
    // Applied on the renderer, but the caller never receives the receipt.
    logEvent('map.receiptLost', { seq, method })
    throw new Error('benchmark: receipt lost after apply')
  }
  return (response as any).result
}

function summarizeData(data: any): Record<string, unknown> {
  if (!data || typeof data !== 'object') return { kind: String(data) }
  const out: Record<string, unknown> = { kind: data.kind }
  for (const key of ['geometryType', 'featureCount', 'bbox', 'crs', 'fields', 'width', 'height', 'bandCount', 'nodata', 'source', 'sampled']) {
    if (data[key] !== undefined) out[key] = data[key]
  }
  if (Array.isArray(data.fields)) {
    out.fields = data.fields.map((f: any) => (typeof f === 'string' ? f : f?.name)).filter(Boolean)
  }
  if (data.featureCount === undefined && data.geojson?.features) {
    out.featureCount = data.geojson.features.length
  }
  if (data.geojson?.features?.length) {
    out.sample = data.geojson.features.slice(0, 2).map((f: any) => f.properties)
  }
  return out
}

function snapshot(): Record<string, unknown> {
  const state = useMapStore.getState()
  return {
    layers: state.layers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      visible: layer.visible,
      sourceType: layer.sourceType,
      style: layer.style,
      data: summarizeData(layer.data),
      meta: {
        fileName: layer.meta?.fileName,
        extension: layer.meta?.extension,
        dynamic: layer.meta?.dynamic,
      },
    })),
    activeLayerId: state.activeLayerId,
    basemapId: state.basemap?.id ?? null,
    basemapVisible: state.basemapVisible,
    labelsVisible: state.labelsVisible,
    viewState: state.viewState,
    dispatches,
    engineCalls,
    initialDispatches,
    mapWrites: dispatches.filter((d) => d.ok && !d.readOnly).length,
    mapErrors: dispatches.filter((d) => !d.ok).length,
    host: { startedAt: epochStartedAt, pid: process.pid },
  }
}

async function main(): Promise<void> {
  if ((config as any).stubs?.rasterStyle) {
    // Deterministic stand-in for the local raster tile service's style endpoint.
    // The real handler still validates the request, mutates the store and
    // returns the updated raster metadata.
    let revision = 0
    const originalFetch = (globalThis as any).fetch?.bind(globalThis)
    ;(globalThis as any).fetch = async (input: any, init?: any) => {
      const url = String(input)
      if (url.includes('/api/rasters/') && url.endsWith('/style') && String(init?.method || '').toUpperCase() === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        revision += 1
        const payload = {
          style: body,
          style_revision: revision,
          info: { band_stats: [{ min: 1, max: 20, mean: 10.37, p2: 1, p98: 20 }] },
        }
        return { ok: true, status: 200, json: async () => payload }
      }
      if (originalFetch) return originalFetch(input, init)
      throw new Error('fetch unavailable in map host')
    }
  }
  resetStore()
  const initial = config.initial ?? {}
  if (initial.viewState) {
    useMapStore.setState({ viewState: { ...useMapStore.getState().viewState, ...initial.viewState } })
  }
  if (initial.basemapVisible !== undefined) useMapStore.setState({ basemapVisible: initial.basemapVisible })
  if (initial.labelsVisible !== undefined) useMapStore.setState({ labelsVisible: initial.labelsVisible })
  for (const call of initial.mapCalls ?? []) {
    await dispatch(call.method, call.params ?? {})
  }
  initialDispatches = dispatches.length
  dispatches.length = 0
  engineCalls.length = 0
  ready = true
  logEvent('host.initialized', { layers: useMapStore.getState().layers.length, initialDispatches })

  const endpoint = await openMapChannel(async (method, params) => dispatch(method, params))
  // The runner reads exactly this one JSON line from stdout per channel.
  process.stdout.write(JSON.stringify({ endpoint }) + '\n')

  // Every agent.run() creates a new Pi session/route and therefore performs a
  // fresh channel handshake. The real application opens one channel per run;
  // the replay host mirrors that by opening a new single-use channel on demand.
  const openAnotherChannel = async () => {
    const next = await openMapChannel(async (method, params) => dispatch(method, params))
    process.stdout.write(JSON.stringify({ endpoint: next }) + '\n')
  }

  let finished = false
  const writeSnapshot = () => {
    try {
      writeFileSync(config.snapshotPath, JSON.stringify(snapshot(), null, 2))
      logEvent('host.snapshot', { layers: useMapStore.getState().layers.length })
    } catch (error) {
      process.stderr.write('snapshot write failed: ' + String(error) + '\n')
    }
  }
  const finish = () => {
    if (finished) return
    finished = true
    writeSnapshot()
    process.exit(0)
  }

  const stdin = process.stdin
  stdin.setEncoding('utf8')
  let buffer = ''
  stdin.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      if (!line) continue
      try {
        const command = JSON.parse(line)
        if (command.op === 'new-channel') {
          void openAnotherChannel().catch((error) => {
            process.stderr.write('new-channel failed: ' + String(error) + '\n')
          })
        } else if (command.op === 'snapshot') {
          writeSnapshot()
          process.stdout.write(JSON.stringify({ snapshot: true }) + '\n')
        } else if (command.op === 'quit') {
          finish()
        }
      } catch (error) {
        process.stderr.write('bad host command: ' + String(error) + '\n')
      }
    }
  })
  stdin.on('end', finish)
  stdin.on('close', finish)
}

main().catch((error) => {
  logEvent('host.error', { error: String(error) })
  process.stderr.write(String(error?.stack ?? error) + '\n')
  process.exit(1)
})
