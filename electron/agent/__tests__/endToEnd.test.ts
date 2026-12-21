import { describe, it, expect } from 'vitest'
import { createServer, type Server } from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PiManager } from '../piManager.ts'
import { AgentHost } from '../host.ts'
import type { Frame } from '../protocol.ts'
import { buildExecutionAuth } from '../executionAuth.ts'

const ENTRY = fileURLToPath(new URL('../runtime-entry.ts', import.meta.url))
const EXECUTOR_TOKEN = 'e2e-executor-token'
const BACKEND = resolve(fileURLToPath(new URL('../../../python-backend', import.meta.url)))
const PYTHON = process.env.OPENGIS_TEST_PYTHON || join(
  process.env.HOME || '', 'Library', 'Application Support', 'opengis', 'venv', 'bin', 'python',
)

function freePort(): Promise<number> {
  return new Promise((resolvePort) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as any).port
      srv.close(() => resolvePort(port))
    })
  })
}

async function startPythonBackend(port: number): Promise<{ child: ChildProcess; token: string }> {
  const child = spawn(
    PYTHON,
    ['-m', 'uvicorn', 'opengis_backend.server:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: BACKEND, env: { ...process.env, PYTHONPATH: BACKEND, OPENGIS_EXECUTOR_TOKEN: EXECUTOR_TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let buffer = ''
  let token = ''
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('uvicorn did not become ready: ' + buffer.slice(-1000))), 40_000)
    child.stdout!.on('data', (chunk) => {
      buffer += String(chunk)
      const tokenMatch = buffer.match(/OPENGIS_WS_TOKEN=(\S+)/)
      if (tokenMatch) token = tokenMatch[1]
      if (buffer.includes('OPENGIS_READY')) {
        clearTimeout(timer)
        resolveReady()
      }
    })
    child.stderr!.on('data', (chunk) => {
      buffer += String(chunk)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`uvicorn exited early (${code}): ${buffer.slice(-1000)}`))
    })
  })
  if (!token) token = buffer.match(/OPENGIS_WS_TOKEN=(\S+)/)?.[1] ?? ''
  return { child, token }
}

async function startProvider(): Promise<{ url: string; close: () => Promise<void>; requests: any[] }> {
  const requests: any[] = []
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      requests.push(body)
      const i = requests.length
      const chunks: Array<[any, string | null]> = i === 1
        ? [
            [{ role: 'assistant', content: '', tool_calls: [
              { index: 0, id: 'call_py_1', type: 'function',
                function: { name: 'execute_code', arguments: JSON.stringify({ code: 'print(list_layers())' }) } },
            ] }, null],
            [{}, 'tool_calls'],
          ]
        : i === 2 ? [
            [{ role: 'assistant', content: '', tool_calls: [
              { index: 0, id: 'call_map_plan', type: 'function',
                function: { name: 'map_compose', arguments: JSON.stringify({ action: 'plan', settings: { dpi: 300 } }) } },
            ] }, null],
            [{}, 'tool_calls'],
          ] : [
            [{ role: 'assistant', content: 'e2e done' }, null],
            [{}, 'stop'],
          ]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [delta, reason] of chunks) {
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-e2e', model: 'mock', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason: reason }],
        })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((r) => server.close(() => r())),
    requests,
  }
}

describe('end-to-end: TS host → Python tool executor → TS callback (map) → back', () => {
  it('execute_code calls list_layers via the callback channel', async () => {
    const port = await freePort()
    const backend = await startPythonBackend(port)
    const provider = await startProvider()
    const ws = mkdtempSync(join(tmpdir(), 'opengis-e2e-'))
    const notifications: Array<{ method: string; params: any }> = []
    const rendererRequests: Array<{ method: string; params: any }> = []
    const fallbackToken = 'e2e-callback-token'
    let host!: AgentHost
    let manager!: PiManager
    let callbackUrl = ''
    const config = { protocol: 'openai', model: 'mock', base_url: provider.url, api_key: 'test' }
    try {
      const requestRenderer = async (method: string, params: any) => {
        rendererRequests.push({ method, params })
        if (method === 'rpc.agent.open_map_channel') return null
        if (method.startsWith('rpc.ui.ask.')) return { approved: true }
        if (method === 'rpc.ui.map.list_layers') return { layers: [{ id: 'roads' }], count: 1 }
        return {}
      }
      const callbackServer = createServer((req, res) => {
        let raw = ''
        req.on('data', (c) => (raw += c))
        req.on('end', () => {
          void (async () => {
            try {
              const msg = JSON.parse(raw || '{}')
              if (msg.token !== fallbackToken) throw new Error('bad callback token')
              let out: any = { ok: true }
              if (msg.kind === 'notify') {
                notifications.push({ method: msg.method, params: msg.params })
                out = { ok: true }
              } else if (msg.method === 'opengis.authorize') {
                const d = await host.authorizeFromPython(msg.params.tool_name, msg.params.arguments ?? {})
                out = { ok: true, result: d }
              } else if (String(msg.method).startsWith('rpc.')) {
                out = { ok: true, result: await requestRenderer(msg.method, msg.params ?? {}) }
              } else out = { ok: false, error: 'unknown' }
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(out))
            } catch (e) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: String(e) }))
            }
          })()
        })
      })
      await new Promise<void>((r) => callbackServer.listen(0, '127.0.0.1', () => r()))
      callbackUrl = `http://127.0.0.1:${(callbackServer.address() as any).port}/callback`

      manager = new PiManager({ entry: ENTRY, onFrame: (frame: Frame) => { void host.handleFrame(frame) } })
      host = new AgentHost({
        sendFrame: (frame) => manager.send(frame),
        notifyRenderer: (method, params) => notifications.push({ method, params }),
        requestRenderer,
        pythonToolCall: async (name, args, callId, meta) => {
          const res = await fetch(`http://127.0.0.1:${port}/api/tool/execute`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Opengis-Token': EXECUTOR_TOKEN },
            body: JSON.stringify({
              name, args, call_id: callId, run_id: meta.runId,
              workspace_path: meta.workspacePath, conversation_id: meta.conversationId,
              callback_url: callbackUrl, callback_token: fallbackToken,
              execution_auth: buildExecutionAuth({
                secret: EXECUTOR_TOKEN, callId, runId: meta.runId, generation: meta.generation,
                name, args, policyRevision: meta.policyRevision,
                workspacePath: meta.workspacePath, conversationId: meta.conversationId,
              }),
            }),
          })
          const payload = await res.json() as any
          return { content: JSON.stringify(payload.data ?? null), isError: payload.success !== true }
        },
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      const finished: any[] = []
      host.onRunFinished = (_id, p) => finished.push(p)
      const started = await host.startRun({
        conversationId: 'e2e', workspacePath: ws, text: 'list layers from code',
        options: { auto_condense: false }, config,
      })
      expect(started.accepted).toBe(true)
      const startedAt = Date.now()
      while (finished.length === 0) {
        if (Date.now() - startedAt > 45_000) throw new Error('e2e run did not finish')
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(finished[0].status).toBe('success')
      // The Python tool callback requested map layer data through the TS host.
      expect(rendererRequests.some((r) => r.method === 'rpc.ui.map.list_layers')).toBe(true)
      const toolParts = notifications.filter((n) => n.params?.part?.type === 'tool')
      expect(toolParts.length).toBeGreaterThan(0)
      const completed = toolParts.find((n) => n.params.part.status === 'completed')
      expect(completed?.params.part.data.output ?? '').toContain('roads')
      const mapPlan = toolParts.find(n => n.params.part.tool === 'map_compose' && n.params.part.status === 'completed')
      expect(JSON.parse(mapPlan?.params.part.data.output ?? '{}').capture_px).toEqual([2598, 1890])
      // R05 round-2: the existing rpc.runs.list / rpc.runs.get API reads the TS RunStore archive.
      const callRpc = async (method: string, params: any) => {
        const r = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        return await r.json() as any
      }
      const listJson = await callRpc('rpc.runs.list', { workspace_path: ws, limit: 10 })
      const runs = listJson?.result?.runs ?? listJson?.runs ?? []
      expect(runs.some((r: any) => r.run_id === started.runId)).toBe(true)
      const detailJson = await callRpc('rpc.runs.get', { workspace_path: ws, run_id: started.runId })
      const detail = detailJson?.result ?? detailJson
      expect(detail.status).toBe('ok')
      expect(detail.meta.status).toBe('success')
      expect(detail.tool_calls.some((c: any) => c.name === 'execute_code')).toBe(true)
      expect(detail.steps.length).toBeGreaterThan(0)
      expect(detail.message_parts.some((p: any) => p.type === 'turn')).toBe(true)
      await new Promise<void>((r) => callbackServer.close(() => r()))
    } finally {
      await manager?.stop().catch(() => {})
      await provider.close()
      try { backend.child.kill() } catch { /* ignore */ }
      rmSync(ws, { recursive: true, force: true })
    }
  }, 90_000)
})
