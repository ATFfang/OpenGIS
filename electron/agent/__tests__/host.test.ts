import { describe, it, expect } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PiManager } from '../piManager.ts'
import { AgentHost } from '../host.ts'
import type { Frame } from '../protocol.ts'

const ENTRY = process.env.OPENGIS_TEST_RUNTIME_ENTRY || fileURLToPath(new URL('../runtime-entry.ts', import.meta.url))

type ProviderScript = { onRequest: (index: number, body: any) => any }

function startProvider(script: ProviderScript): Promise<{ url: string; close: () => Promise<void>; requests: any[] }> {
  const requests: any[] = []
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      requests.push(body)
      const payload = script.onRequest(requests.length, body)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [data, reason] of payload) {
        const chunk = {
          id: 'chatcmpl-host-test', model: 'mock', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: data, finish_reason: reason }],
        }
        res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r())),
        requests,
      })
    })
  })
}

async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 30))
  }
}

describe('Main-owned PiRuntime via PiManager + AgentHost (T2 follow-up)', () => {
  it('runs a conversation through the runtime spawned by the manager; warm 2nd run sends only delta', async () => {
    const provider = await startProvider({
      onRequest: (i) => [
        [{ role: 'assistant', content: `hello ${i}` }, null],
        [{}, 'stop'],
      ],
    })
    const ws = mkdtempSync(join(tmpdir(), 'opengis-host-'))
    const notifications: Array<{ method: string; params: any }> = []
    const config = { protocol: 'openai', model: 'mock', base_url: provider.url, api_key: 'test' }
    let host!: AgentHost
    let manager!: PiManager
    const sentFrames: Frame[] = []
    try {
      manager = new PiManager({
        entry: ENTRY,
        onFrame: (frame) => { void host.handleFrame(frame) },
      })
      host = new AgentHost({
        sendFrame: (frame) => { sentFrames.push(frame); manager.send(frame) },
        notifyRenderer: (method, params) => notifications.push({ method, params }),
        requestRenderer: async () => null,
        pythonToolCall: async () => ({ content: 'should not be called' }),
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      expect(manager.state).toBe('ready')
      expect(manager.pid).toBeGreaterThan(0)

      const finished: any[] = []
      host.onRunFinished = (_rid, payload) => finished.push(payload)
      const r1 = await host.startRun({
        conversationId: 'c1', workspacePath: ws, text: 'first question', options: { auto_condense: false },
      })
      expect(r1.accepted).toBe(true)
      await waitFor(() => finished.length >= 1)
      expect(finished[0].status).toBe('success')
      expect(host.activeRunId).toBe(null)

      // UI notifications: streaming text part and turn end.
      const textParts = notifications.filter((n) => n.method === 'chat.message_part' && n.params.part.type === 'text')
      expect(textParts.length).toBeGreaterThan(0)
      expect(textParts.map((n) => n.params.part.text).join('')).toContain('hello 1')
      expect(notifications.some((n) => n.params.part?.type === 'turn')).toBe(true)

      // Transcript persisted (compatible shape).
      const ctxFile = join(ws, '.opengis', 'contexts', 'c1.json')
      expect(existsSync(ctxFile)).toBe(true)
      const stored = JSON.parse(readFileSync(ctxFile, 'utf-8'))
      expect(stored.messages.length).toBe(2)
      expect(stored.messages[0]).toEqual({ role: 'user', content: 'first question' })

      // R05: the TS RunStore writes the Python-compatible archive layout.
      const runsDir = join(ws, '.opengis', 'runs')
      const runIds = readdirSync(runsDir)
      expect(runIds.length).toBe(1)
      const meta = JSON.parse(readFileSync(join(runsDir, runIds[0], 'meta.json'), 'utf-8'))
      expect(meta.status).toBe('success')
      expect(meta.prompt).toBe('first question')
      expect(meta.finished_at).toBeTruthy()
      const messageParts = readFileSync(join(runsDir, runIds[0], 'message_parts.jsonl'), 'utf-8')
        .split('\n').filter(Boolean).map((l) => JSON.parse(l))
      expect(messageParts.some((p: any) => p.type === 'turn')).toBe(true)
      expect(messageParts.some((p: any) => p.type === 'text' && String(p.text).includes('hello 1'))).toBe(true)

      // Second run: warm delta (1 message) and reset false.
      const r2 = await host.startRun({
        conversationId: 'c1', workspacePath: ws, text: 'second question', options: { auto_condense: false },
      })
      expect(r2.accepted).toBe(true)
      await waitFor(() => finished.length >= 2)
      const startFrames = sentFrames.filter((f) => f.method === 'run.start') as any[]
      expect(startFrames.length).toBe(2)
      expect(startFrames[0].payload.reset).toBe(true)
      expect(startFrames[0].payload.messages.length).toBe(1)
      expect(startFrames[1].payload.reset).toBe(false)
      expect(startFrames[1].payload.messages.length).toBe(1)
      expect(startFrames[1].payload.messages[0].content).toBe('second question')
      // Provider sees growing history on request #2.
      expect(JSON.stringify(provider.requests[1].messages)).toContain('first question')
      expect(JSON.stringify(provider.requests[1].messages)).toContain('hello 1')

      const map3dToolNames = (request: { tools?: Array<{ function: { name: string } }> }) =>
        (request.tools ?? []).map(tool => tool.function.name).filter(name =>
          ['enter_3d_view', 'exit_3d_view', 'set_extrusion_style', 'set_map_camera'].includes(name)).sort()
      for (const request of provider.requests.slice(0, 2)) {
        expect(map3dToolNames(request)).toEqual([
          'enter_3d_view', 'exit_3d_view', 'set_extrusion_style', 'set_map_camera',
        ])
      }
    } finally {
      await manager?.stop()
      await provider.close()
      rmSync(ws, { recursive: true, force: true })
    }
  }, 60_000)

  it('routes non-native tool calls through host pythonToolCall with permission evaluation', async () => {
    const provider = await startProvider({
      onRequest: (i) => {
        if (i === 1) {
          return [
            [{ role: 'assistant', content: '先计算。', tool_calls: [
              { type: 'function', index: 0, id: 'call_1',
                function: { name: 'execute_code', arguments: JSON.stringify({ code: 'print(6*7)' }) } },
            ] }, null],
            [{}, 'tool_calls'],
          ]
        }
        return [
          [{ role: 'assistant', content: '结果是' }, null],
          [{ content: ' 42。\n\n第二段。' }, null],
          [{}, 'stop'],
        ]
      },
    })
    const ws = mkdtempSync(join(tmpdir(), 'opengis-host-'))
    const calls: Array<{ name: string; args: any }> = []
    const notifications: Array<{ method: string; params: any }> = []
    const config = { protocol: 'openai', model: 'mock', base_url: provider.url, api_key: 'test' }
    let host!: AgentHost
    let manager!: PiManager
    try {
      manager = new PiManager({ entry: ENTRY, onFrame: (frame) => { void host.handleFrame(frame) } })
      host = new AgentHost({
        sendFrame: (frame) => manager.send(frame),
        notifyRenderer: (method, params) => notifications.push({ method, params }),
        requestRenderer: async () => ({ approved: true }),
        pythonToolCall: async (name, args) => {
          calls.push({ name, args })
          return { content: '42' }
        },
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      const finished: any[] = []
      host.onRunFinished = (_r, p) => finished.push(p)
      await host.startRun({ conversationId: 'c2', workspacePath: ws, text: 'compute', options: { auto_condense: false } })
      await waitFor(() => finished.length >= 1)
      expect(finished[0].status).toBe('success')
      expect(calls.length).toBe(1)
      expect(calls[0].name).toBe('execute_code')
      expect(calls[0].args.code).toBe('print(6*7)')
      // tool parts + a tool message recorded in the transcript
      expect(notifications.some((n) => n.params.part?.type === 'tool' && n.params.part?.status === 'completed')).toBe(true)
      const parts = notifications.map((n) => n.params.part).filter(Boolean)
      const preamble = parts.findIndex((p) => p.type === 'text' && p.status === 'completed' && p.text === '先计算。')
      const toolResult = parts.findIndex((p) => p.type === 'tool' && p.status === 'completed')
      const finalAnswer = parts.findIndex((p) => p.type === 'text' && p.status === 'completed' && p.text === '结果是 42。\n\n第二段。')
      expect(preamble).toBeGreaterThanOrEqual(0)
      expect(toolResult).toBeGreaterThan(preamble)
      expect(finalAnswer).toBeGreaterThan(toolResult)
      expect(parts[finalAnswer].id).not.toBe(parts[preamble].id)
      const answerDeltas = parts.filter((p) => p.id === parts[finalAnswer].id && p.status === 'streaming')
      expect(answerDeltas.map((p) => p.text).join('')).toBe(parts[finalAnswer].text)
      const stored = JSON.parse(readFileSync(join(ws, '.opengis', 'contexts', 'c2.json'), 'utf-8'))
      expect(stored.messages.some((m: any) => m.role === 'tool' && m.content === '42')).toBe(true)
      const runIds = readdirSync(join(ws, '.opengis', 'runs'))
      const records = readFileSync(join(ws, '.opengis', 'runs', runIds[0], 'tool_calls.jsonl'), 'utf-8')
        .split('\n').filter(Boolean).map((l) => JSON.parse(l))
      expect(records.some((r: any) => r.name === 'execute_code' && r.status === 'completed')).toBe(true)
      // R05 revalidation: steps + step_count are recorded for execute_code.
      const runMeta = JSON.parse(readFileSync(join(ws, '.opengis', 'runs', runIds[0], 'meta.json'), 'utf-8'))
      expect(runMeta.step_count).toBe(1)
      const steps = readFileSync(join(ws, '.opengis', 'runs', runIds[0], 'steps.jsonl'), 'utf-8')
        .split('\n').filter(Boolean).map((l) => JSON.parse(l))
      expect(steps.length).toBe(1)
      expect(steps[0].kind).toBe('execute_code')
      expect(String(steps[0].code)).toContain('print(6*7)')
    } finally {
      await manager?.stop()
      await provider.close()
      rmSync(ws, { recursive: true, force: true })
    }
  }, 60_000)

  it('R03: a runtime crash releases the active run (no RUN_BUSY) and rejects stale frames', async () => {
    // Provider: hold the first model request open forever; answer later requests.
    let requestCount = 0
    const held: any[] = []
    const server: Server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        requestCount += 1
        if (requestCount === 1) { held.push(res); return }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const [delta, reason] of [[{ role: 'assistant', content: 'recovered' }, null], [{}, 'stop']] as any) {
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-crash', model: 'mock', object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`)
        }
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const providerUrl = `http://127.0.0.1:${(server.address() as any).port}/v1`
    const ws = mkdtempSync(join(tmpdir(), 'opengis-host-'))
    const config = { protocol: 'openai', model: 'mock', base_url: providerUrl, api_key: 'test' }
    let host!: AgentHost
    let manager!: PiManager
    try {
      manager = new PiManager({
        entry: ENTRY,
        autoRestart: true,
        onFrame: (frame) => { void host.handleFrame(frame) },
        onCrashed: (generation, code) => host.handleRuntimeCrash(generation, `exit code ${code}`),
      })
      host = new AgentHost({
        sendFrame: (frame) => manager.send(frame),
        notifyRenderer: () => {},
        requestRenderer: async () => null,
        pythonToolCall: async () => ({ content: 'nope' }),
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      const finished: any[] = []
      host.onRunFinished = (_id, payload) => finished.push(payload)
      const r1 = await host.startRun({ conversationId: 'c-crash', workspacePath: ws, text: 'boom', options: { auto_condense: false }, config })
      expect(r1.accepted).toBe(true)
      const t0 = Date.now()
      while (requestCount < 1) {
        if (Date.now() - t0 > 10000) throw new Error('provider never received the first request')
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(host.activeRunId).not.toBe(null)
      // R04: a control command from another conversation must not touch this run.
      const wrong = await host.sendSteer('inp-x', 'hijack', 'other-conversation') as any
      expect(wrong.ok).toBe(false)
      expect(wrong.error.code).toBe('RUN_NOT_ACTIVE')
      expect(host.sendCancel('user', 'other-conversation')).toBe(false)

      const oldGeneration = manager.generation
      process.kill(manager.pid!, 'SIGKILL')
      const t1 = Date.now()
      while (manager.state !== 'ready' || manager.generation === oldGeneration) {
        if (Date.now() - t1 > 20000) throw new Error(`runtime did not auto-restart (state=${manager.state})`)
        await new Promise((r) => setTimeout(r, 30))
      }
      // The crash handler released the old run and emitted one error terminal.
      expect(host.activeRunId).toBe(null)
      expect(finished.length).toBe(1)
      expect(finished[0].status).toBe('error')
      // Stale-generation frames must be ignored.
      await host.handleFrame({ v: 1, kind: 'event', method: 'run.finished', requestId: 'x', seq: 999, workspaceId: '', conversationId: 'c-crash', runId: r1.runId, generation: oldGeneration, payload: { status: 'success' } } as Frame)
      expect(finished.length).toBe(1)

      host.setGeneration(manager.generation)
      const r2 = await host.startRun({ conversationId: 'c-crash', workspacePath: ws, text: 'again', options: { auto_condense: false }, config })
      expect(r2.accepted).toBe(true)
      const t2 = Date.now()
      while (finished.length < 2) {
        if (Date.now() - t2 > 15000) throw new Error('second run did not finish after crash')
        await new Promise((r) => setTimeout(r, 30))
      }
      expect(finished[1].status).toBe('success')
      expect(host.activeRunId).toBe(null)
    } finally {
      for (const res of held) { try { res.destroy() } catch { /* ignore */ } }
      await manager?.stop().catch(() => {})
      await new Promise<void>((r) => server.close(() => r()))
      rmSync(ws, { recursive: true, force: true })
    }
  }, 60000)


  it('R10: system prompt and tool order stay stable across turns; message prefix is append-only', async () => {
    const provider = await startProvider({
      onRequest: (i) => [
        [{ role: 'assistant', content: `hello ${i}` }, null],
        [{}, 'stop'],
      ],
    })
    const ws = mkdtempSync(join(tmpdir(), 'opengis-host-'))
    const config = { protocol: 'openai', model: 'mock', base_url: provider.url, api_key: 'test' }
    let host!: AgentHost
    let manager!: PiManager
    const frames: Frame[] = []
    try {
      manager = new PiManager({ entry: ENTRY, onFrame: (frame) => { void host.handleFrame(frame) } })
      host = new AgentHost({
        sendFrame: (frame) => { frames.push(frame); manager.send(frame) },
        notifyRenderer: () => {},
        requestRenderer: async () => null,
        pythonToolCall: async () => ({ content: 'nope' }),
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      const finished: any[] = []
      host.onRunFinished = (_id, payload) => finished.push(payload)
      await host.startRun({ conversationId: 'c-cache', workspacePath: ws, text: 'first question', options: { auto_condense: false }, config })
      await waitFor(() => finished.length >= 1)
      await host.startRun({ conversationId: 'c-cache', workspacePath: ws, text: 'second question', options: { auto_condense: false }, config })
      await waitFor(() => finished.length >= 2)
      expect(provider.requests.length).toBe(2)
      const r1 = provider.requests[0]
      const r2 = provider.requests[1]
      // The system prompt is stable byte-for-byte between turns.
      expect(r1.messages[0].role).toBe('system')
      expect(r2.messages[0].role).toBe('system')
      expect(r2.messages[0].content).toBe(r1.messages[0].content)
      // The tool schema list (and its order) is stable.
      expect(JSON.stringify(r2.tools)).toBe(JSON.stringify(r1.tools))
      // The second request keeps the first turn as a prefix (prefix-cache friendly).
      const prefix = r2.messages.slice(0, r1.messages.length)
      expect(JSON.stringify(prefix)).toBe(JSON.stringify(r1.messages))
      expect(JSON.stringify(r2.messages)).toContain('second question')
      // R10: switching the model changes the fingerprint → cold reset (never reuse a stale warm session)
      await host.startRun({ conversationId: 'c-cache', workspacePath: ws, text: 'third question', options: { auto_condense: false }, config: { ...config, model: 'mock-2' } })
      await waitFor(() => finished.length >= 3)
      const starts = frames.filter((f) => f.method === 'run.start') as any[]
      expect(starts.length).toBe(3)
      expect(starts[1].payload.reset).toBe(false)
      expect(starts[2].payload.reset).toBe(true)
      expect(starts[2].payload.modelFingerprint).not.toBe(starts[1].payload.modelFingerprint)
    } finally {
      await manager?.stop()
      await provider.close()
      rmSync(ws, { recursive: true, force: true })
    }
  }, 60000)


  it('R10: an oversized single user message is delivered without crashing the run', async () => {
    const provider = await startProvider({
      onRequest: (i) => [[{ role: 'assistant', content: `big-ok-${i}` }, null], [{}, 'stop']],
    })
    const ws = mkdtempSync(join(tmpdir(), 'opengis-host-'))
    const config = { protocol: 'openai', model: 'mock', base_url: provider.url, api_key: 'test' }
    let host!: AgentHost
    let manager!: PiManager
    const big = 'Q'.repeat(50000) + '\nHUGE-END'
    try {
      manager = new PiManager({ entry: ENTRY, onFrame: (frame) => { void host.handleFrame(frame) } })
      host = new AgentHost({
        sendFrame: (frame) => manager.send(frame),
        notifyRenderer: () => {},
        requestRenderer: async () => null,
        pythonToolCall: async () => ({ content: 'nope' }),
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      const finished: any[] = []
      host.onRunFinished = (_id, payload) => finished.push(payload)
      await host.startRun({ conversationId: 'c-big', workspacePath: ws, text: big, options: { auto_condense: false }, config })
      await waitFor(() => finished.length >= 1)
      expect(finished[0].status).toBe('success')
      expect(JSON.stringify(provider.requests[0].messages)).toContain('HUGE-END')
    } finally {
      await manager?.stop()
      await provider.close()
      rmSync(ws, { recursive: true, force: true })
    }
  }, 60000)


  it('R05: context persistence failure is visible to the renderer (persistence_error notification)', async () => {
    const provider = await startProvider({
      onRequest: (i) => [[{ role: 'assistant', content: `ok-${i}` }, null], [{}, 'stop']],
    })
    const ws = mkdtempSync(join(tmpdir(), 'opengis-host-'))
    // A file named .opengis blocks directory creation → every context write fails.
    writeFileSync(join(ws, '.opengis'), 'blocker')
    const config = { protocol: 'openai', model: 'mock', base_url: provider.url, api_key: 'test' }
    let host!: AgentHost
    let manager!: PiManager
    const notifications: Array<{ method: string; params: any }> = []
    try {
      manager = new PiManager({ entry: ENTRY, onFrame: (frame) => { void host.handleFrame(frame) } })
      host = new AgentHost({
        sendFrame: (frame) => manager.send(frame),
        notifyRenderer: (method, params) => notifications.push({ method, params }),
        requestRenderer: async () => null,
        pythonToolCall: async () => ({ content: 'nope' }),
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      const finished: any[] = []
      host.onRunFinished = (_id, payload) => finished.push(payload)
      await host.startRun({ conversationId: 'c-disk', workspacePath: ws, text: 'save fail', options: { auto_condense: false }, config })
      await waitFor(() => finished.length >= 1)
      // The run itself still completes; the failure is reported rather than swallowed.
      expect(finished[0].status).toBe('success')
      expect(notifications.some((n) =>
        n.method === 'rpc.ui.agent.persistence_error' && n.params?.conversationId === 'c-disk'
      )).toBe(true)
    } finally {
      await manager?.stop()
      await provider.close()
      rmSync(ws, { recursive: true, force: true })
    }
  }, 60000)


  it('R05 round2: runs dir unwritable (contexts fine) → run succeeds, archive error is visible', async () => {
    const provider = await startProvider({
      onRequest: (i) => [[{ role: 'assistant', content: `ok-${i}` }, null], [{}, 'stop']],
    })
    const ws = mkdtempSync(join(tmpdir(), 'opengis-host-'))
    mkdirSync(join(ws, '.opengis'), { recursive: true })
    writeFileSync(join(ws, '.opengis', 'runs'), 'blocker') // runs path is a file → archive open fails
    const config = { protocol: 'openai', model: 'mock', base_url: provider.url, api_key: 'test' }
    let host!: AgentHost
    let manager!: PiManager
    const notifications: Array<{ method: string; params: any }> = []
    try {
      manager = new PiManager({ entry: ENTRY, onFrame: (frame) => { void host.handleFrame(frame) } })
      host = new AgentHost({
        sendFrame: (frame) => manager.send(frame),
        notifyRenderer: (method, params) => notifications.push({ method, params }),
        requestRenderer: async () => null,
        pythonToolCall: async () => ({ content: 'nope' }),
        getConfig: () => config,
      })
      await manager.start()
      host.setGeneration(manager.generation)
      const finished: any[] = []
      host.onRunFinished = (_id, payload) => finished.push(payload)
      await host.startRun({ conversationId: 'c-arch', workspacePath: ws, text: 'hello', options: { auto_condense: false }, config })
      await waitFor(() => finished.length >= 1)
      expect(finished[0].status).toBe('success')
      expect(notifications.some((n) =>
        n.method === 'rpc.ui.agent.persistence_error' && String(n.params?.error).includes('运行记录')
      )).toBe(true)
      // contexts is writable and the transcript is still saved
      expect(existsSync(join(ws, '.opengis', 'contexts', 'c-arch.json'))).toBe(true)
    } finally {
      await manager?.stop()
      await provider.close()
      rmSync(ws, { recursive: true, force: true })
    }
  }, 60000)

})
