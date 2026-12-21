/**
 * Electron Main wiring for the TS-owned agent host + persistent Pi runtime.
 *
 * Registers the `pi:*` IPC surface used by the renderer and hosts the
 * renderer→Main request channel (approvals, map channel endpoint).
 */
import { app, ipcMain, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { PiManager } from '../agent/piManager'
import { AgentHost, type HostRunRequest } from '../agent/host'
import type { RuntimeConfig } from '../agent/protocol'
import { testModelConnection } from '../agent/connectionTest'
import { buildExecutionAuth } from '../agent/executionAuth'

export type PiHandlersOptions = {
  getWindow: () => BrowserWindow | null
  getPythonPort: () => number | null
  /** R01: executor-only credential (never exposed to the renderer). */
  getPythonExecutorToken: () => string | null
  getConfig: () => RuntimeConfig
  builtinSkillsDir?: string
}

type RendererRequest = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

export type PiHostHandle = {
  manager: PiManager
  host: AgentHost
  stop: () => Promise<void>
  /** R06 round-2: renderer window closed → reject pending UI requests, cancel active run. */
  onWindowClosed: () => void
}

function runtimeEntryPath(): string {
  if (app.isPackaged) return join(app.getAppPath(), 'out/agent/runtime.cjs')
  return join(app.getAppPath(), 'electron/agent/runtime-entry.ts')
}

function defaultBuiltinSkillsDir(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'python-backend', 'opengis_backend', 'skills', 'builtin')
  return join(app.getAppPath(), 'python-backend', 'opengis_backend', 'skills', 'builtin')
}

export function registerPiHandlers(options: PiHandlersOptions): PiHostHandle {
  const pendingRenderer = new Map<string, RendererRequest>()
  // R01: callback credentials are per execution lease, not a process-global token.
  const callbackLeases = new Map<string, { expiresAt: number; runId: string }>()
  let callbackUrl = ''
  let callbackListening: Promise<void> | null = null
  const notifyRenderer = (method: string, params: Record<string, unknown>) => {
    const win = options.getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('pi:notification', { method, params })
  }

  // R02: in-flight Python tool calls per run (callId → AbortController).
  const activePythonCalls = new Map<string, Map<string, AbortController>>()
  const activeCaptures = new Map<string, Set<string>>()
  const cancelPythonToolRun = async (runId: string) => {
    for (const stagingId of activeCaptures.get(runId) ?? []) {
      notifyRenderer('rpc.ui.map.cancel_layout_capture', { staging_id: stagingId })
    }
    // Always notify Python (even without a registered in-flight HTTP call):
    // the executor service records the cancelled run and rejects any later
    // tool request for it.
    const entries = activePythonCalls.get(runId)
    try {
      const port = options.getPythonPort()
      const token = options.getPythonExecutorToken()
      if (port && token) {
        const response = await fetch(`http://127.0.0.1:${port}/api/tool/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Opengis-Token': token },
          body: JSON.stringify({ run_id: runId, wait_for_cleanup: true }),
          signal: AbortSignal.timeout(35_000),
        })
        if (!response.ok) throw new Error(`Python 取消请求返回 HTTP ${response.status}`)
      } else if (entries?.size) {
        throw new Error('Python 执行服务不可用')
      }
    } finally {
      for (const controller of entries?.values() ?? []) controller.abort()
    }
  }

  const host = new AgentHost({
    sendFrame: (frame) => manager.send(frame),
    notifyRenderer,
    requestRenderer: (method, params) => requestRenderer(method, params),
    pythonToolCall: async (name, args, callId, meta) => {
      const port = options.getPythonPort()
      const executorToken = options.getPythonExecutorToken()
      if (!port) throw new Error('Python sidecar is not ready')
      if (!executorToken) throw new Error('Python executor credential is not available')
      await callbackListening
      if (!host.canServeCallbacks(meta.runId)) throw new Error('Tool run is no longer active')
      const callbackToken = randomBytes(16).toString('hex')
      // R06 revalidation: a long-running code call must be able to callback for
      // its whole execution window (code_timeout), not just a fixed 2 minutes.
      const leaseMs = meta.codeTimeout && meta.codeTimeout > 0
        ? Math.max(120_000, meta.codeTimeout * 1000 + 60_000)
        : 120_000
      callbackLeases.set(callbackToken, { expiresAt: Date.now() + leaseMs, runId: meta.runId })
      const controller = new AbortController()
      let calls = activePythonCalls.get(meta.runId)
      if (!calls) { calls = new Map(); activePythonCalls.set(meta.runId, calls) }
      calls.set(callId, controller)
      try {
        const executionAuth = buildExecutionAuth({
          secret: executorToken, callId, runId: meta.runId, generation: meta.generation,
          name, args, policyRevision: meta.policyRevision,
          workspacePath: meta.workspacePath, conversationId: meta.conversationId,
        })
        const res = await fetch(`http://127.0.0.1:${port}/api/tool/execute`, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'X-Opengis-Token': executorToken },
          body: JSON.stringify({
            name, args, call_id: callId, run_id: meta.runId,
            workspace_path: meta.workspacePath, conversation_id: meta.conversationId,
            callback_url: callbackUrl || undefined,
            callback_token: callbackToken,
            execution_auth: executionAuth,
            code_timeout: meta.codeTimeout,
          }),
        })
        if (!res.ok) throw new Error(`Python tool service HTTP ${res.status}`)
        const payload = (await res.json()) as { success?: boolean; data?: unknown; error?: string }
        if (payload.success) return { content: JSON.stringify(payload.data ?? null), isError: false }
        const detail = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? payload.data : {}
        return { content: JSON.stringify({ ...detail, success: false, error: payload.error ?? 'tool failed' }), isError: true }
      } finally {
        callbackLeases.delete(callbackToken)
        const calls = activePythonCalls.get(meta.runId)
        if (calls) {
          calls.delete(callId)
          if (calls.size === 0) activePythonCalls.delete(meta.runId)
        }
      }
    },
    cancelPythonTools: (runId) => cancelPythonToolRun(runId),
    getConfig: options.getConfig,
    builtinSkillsDir: options.builtinSkillsDir ?? defaultBuiltinSkillsDir(),
  })

  const manager = new PiManager({
    entry: runtimeEntryPath(),
    autoRestart: true,
    onFrame: (frame) => {
      void host.handleFrame(frame).catch(() => {})
    },
    onCrashed: (generation, code) => {
      // R03: release the active run / pending requests for that generation and
      // mark all warm sessions cold. Never leave RUN_BUSY behind a crash.
      host.handleRuntimeCrash(generation, `exit code ${code}`)
    },
  })

  // Local loopback callback channel used by the Python tool executor:
  //  - rpc.ui.* requests from Python tools (e.g. execute_code calling map tools)
  //  - ASK permission decisions from inner execute_code tool calls
  //  - notifications (asset refresh etc.)
  const callbackServer = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url || !req.url.startsWith('/callback')) {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      void (async () => {
        const reply = (obj: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(obj))
        }
        try {
          const msg = JSON.parse(raw || '{}')
          const lease = typeof msg.token === 'string' ? callbackLeases.get(msg.token) : undefined
          if (!lease || lease.expiresAt < Date.now()) {
            reply({ ok: false, error: 'invalid or expired callback lease' })
            return
          }
          if (!host.canServeCallbacks(lease.runId)) {
            reply({ ok: false, error: 'callback lease does not match a live active run' })
            return
          }
          if (msg.kind === 'notify') {
            notifyRenderer(String(msg.method), (msg.params ?? {}) as Record<string, unknown>)
            reply({ ok: true })
            return
          }
          if (msg.kind !== 'request') {
            reply({ ok: false, error: 'unsupported callback kind' })
            return
          }
          if (msg.method === 'opengis.authorize') {
            const p = (msg.params ?? {}) as { tool_name?: string; arguments?: Record<string, unknown> }
            const decision = await host.authorizeFromPython(String(p.tool_name ?? ''), (p.arguments ?? {}) as Record<string, unknown>)
            reply({ ok: true, result: decision })
            return
          }
          if (typeof msg.method === 'string' && msg.method.startsWith('rpc.')) {
            const params = (msg.params ?? {}) as Record<string, unknown>
            const stagingId = msg.method === 'rpc.ui.map.capture_for_layout' && typeof params.staging_id === 'string'
              ? params.staging_id : undefined
            let captures = activeCaptures.get(lease.runId)
            if (stagingId) {
              if (!captures) activeCaptures.set(lease.runId, captures = new Set())
              captures.add(stagingId)
            }
            try {
              const result = await requestRenderer(msg.method, params)
              reply({ ok: true, result })
            } finally {
              if (captures && stagingId) {
                captures.delete(stagingId)
                if (!captures.size) activeCaptures.delete(lease.runId)
              }
            }
            return
          }
          reply({ ok: false, error: `unsupported callback method: ${String(msg.method)}` })
        } catch (e) {
          reply({ ok: false, error: String(e instanceof Error ? e.message : e) })
        }
      })()
    })
  })
  callbackListening = new Promise<void>((resolve) => {
    callbackServer.listen(0, '127.0.0.1', () => {
      const addr = callbackServer.address()
      if (addr && typeof addr === 'object') callbackUrl = `http://127.0.0.1:${addr.port}/callback`
      resolve()
    })
  })

  function requestRenderer(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const win = options.getWindow()
      if (!win || win.isDestroyed()) {
        reject(new Error('renderer window is not available'))
        return
      }
      const id = randomUUID()
      const timer = setTimeout(() => {
        pendingRenderer.delete(id)
        reject(new Error(`renderer request timeout: ${method}`))
      }, 125_000)
      timer.unref?.()
      pendingRenderer.set(id, { resolve, reject, timer })
      win.webContents.send('pi:request', { id, method, params })
    })
  }

  // Forget pending renderer requests when the window goes away.
  const clearPending = () => {
    for (const [, pend] of pendingRenderer) {
      clearTimeout(pend.timer)
      pend.reject(new Error('renderer window closed'))
    }
    pendingRenderer.clear()
  }

  const ensureStarted = async () => {
    await manager.start()
    host.setGeneration(manager.generation)
  }

  ipcMain.handle('pi:start-run', async (_event, request: HostRunRequest) => {
    await ensureStarted()
    return host.startRun(request)
  })
  ipcMain.handle('pi:cancel', async (_event, params?: { conversationId?: string; runId?: string }) => ({
    cancelled: host.sendCancel('user', params?.conversationId ?? null, params?.runId ?? null),
  }))
  ipcMain.handle('pi:steer', async (_event, params: { inputId: string; text: string; conversationId?: string; runId?: string }) => {
    return host.sendSteer(String(params?.inputId ?? ''), String(params?.text ?? ''), params?.conversationId ?? null, params?.runId ?? null)
  })
  ipcMain.handle('pi:follow-up', async (_event, params: { inputId: string; text: string; conversationId?: string; runId?: string }) => {
    return host.sendFollowUp(String(params?.inputId ?? ''), String(params?.text ?? ''), params?.conversationId ?? null, params?.runId ?? null)
  })
  ipcMain.handle('pi:withdraw', async (_event, params: { inputId: string; conversationId?: string; runId?: string }) => {
    return host.sendWithdraw(String(params?.inputId ?? ''), params?.conversationId ?? null, params?.runId ?? null)
  })
  ipcMain.handle('pi:test-connection', async (_event, config: RuntimeConfig) => testModelConnection(config))

  ipcMain.handle('pi:status', async () => ({
    state: manager.state,
    pid: manager.pid,
    generation: manager.generation,
    active_run_id: host.activeRunId,
  }))
  ipcMain.on('pi:response', (_event, msg: { id?: string; ok?: boolean; result?: unknown; error?: string }) => {
    if (!msg?.id) return
    const pending = pendingRenderer.get(msg.id)
    if (!pending) return
    pendingRenderer.delete(msg.id)
    clearTimeout(pending.timer)
    if (msg.ok) pending.resolve(msg.result)
    else pending.reject(new Error(msg.error || 'renderer request failed'))
  })

  // Kick the runtime start eagerly (non-blocking); failures are reported via status.
  void ensureStarted().catch(() => {})

  return {
    manager,
    host,
    onWindowClosed: () => {
      clearPending()
      try { host.sendCancel('window_closed') } catch { /* ignore */ }
    },
    stop: async () => {
      clearPending()
      host.sendCancel('shutdown')
      await manager.stop()
      try {
        callbackServer.close()
      } catch { /* ignore */ }
    },
  }
}
