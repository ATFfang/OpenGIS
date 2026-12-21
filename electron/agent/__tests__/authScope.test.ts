import { describe, it, expect } from 'vitest'
import { AgentHost, buildRunPermissionRuntime } from '../host.ts'
import { PermissionRuntime } from '../permissions.ts'
import type { Frame } from '../protocol.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function req(method: string, payload: Record<string, unknown>, extra: Partial<Frame> = {}): Frame {
  return {
    v: 1 as const, kind: 'request', method, requestId: `req-${method}-${Math.random()}`,
    seq: 1, workspaceId: 'w', conversationId: 'c', runId: 'run-stale', generation: 1,
    payload, ...extra,
  } as Frame
}

function makeHost(calls: unknown[]): { host: AgentHost; sent: Frame[] } {
  const sent: Frame[] = []
  const host = new AgentHost({
    sendFrame: (f) => sent.push(f),
    notifyRenderer: () => {},
    requestRenderer: async () => null,
    pythonToolCall: async (...args: unknown[]) => { calls.push(args); return { content: 'EXECUTED' } },
    getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
  })
  return { host, sent }
}

describe('R01 authorization scope without an active run (zero execution)', () => {
  it.each([false, true])('holds the terminal event until cancellation cleanup settles (failure=%s)', async (failure) => {
    const { host } = makeHost([])
    let settleCleanup!: () => void
    let cleanupCalls = 0
    const cleanup = new Promise<void>((resolve, reject) => {
      settleCleanup = () => failure ? reject(new Error('cleanup unavailable')) : resolve()
    })
    host.setDeps({ cancelPythonTools: () => { cleanupCalls += 1; return cleanup } })
    const finished: Record<string, unknown>[] = []
    host.onRunFinished = (_id, payload) => finished.push(payload)
    const runId = 'run-draining'
    ;(host as any).activeRun = {
      runId, scope: { runId, generation: 1 }, finalized: false, cancelled: false,
      cancelApprovals: new Set(), session: { conversationId: 'c', transcript: [] },
    }
    expect(host.sendCancel('user', 'c', runId)).toBe(true)
    expect(host.sendCancel('user', 'c', runId)).toBe(true)
    const terminal = req('run.finished', { status: 'cancelled' }, { kind: 'event', runId })
    await host.handleFrame(terminal)
    expect(await host.startRun({ conversationId: 'c', text: 'next', workspacePath: null })).toEqual({
      accepted: false, error: 'RUN_BUSY',
    })
    expect(finished).toHaveLength(0)
    settleCleanup()
    await new Promise((resolve) => setImmediate(resolve))
    await host.handleFrame(terminal)
    expect(host.activeRunId).toBeNull()
    expect(cleanupCalls).toBe(1)
    expect(finished).toHaveLength(1)
    expect(finished[0].status).toBe(failure ? 'error' : 'cancelled')
  })

  it('tool.execute with no active run is rejected and never calls pythonToolCall', async () => {
    const calls: unknown[] = []
    const { host, sent } = makeHost(calls)
    await host.handleFrame(req('tool.execute', { name: 'execute_code', args: { code: 'print(1)' }, callId: 'c1' }))
    expect(calls.length).toBe(0)
    const response = sent.find((f) => f.kind === 'response' && f.requestId.startsWith('req-'))
    expect(response).toBeTruthy()
    const value = (response!.payload as any).value
    expect(value.isError).toBe(true)
    expect(String(value.content)).toContain('run_not_active')
  })

  it('tool.authorize and map.authorize without active run return RUN_NOT_ACTIVE errors', async () => {
    const calls: unknown[] = []
    const { host, sent } = makeHost(calls)
    await host.handleFrame(req('tool.authorize', { name: 'write_file', args: { path: 'x' } }))
    await host.handleFrame(req('map.authorize', { name: 'update_layer_style', args: { layer_id: 'l' } }))
    const errors = sent
      .filter((f) => f.kind === 'response' && (f.payload as any).ok === false)
      .map((f) => (f.payload as any).error?.code)
    expect(errors).toEqual(['RUN_NOT_ACTIVE', 'RUN_NOT_ACTIVE'])
    expect(calls.length).toBe(0)
  })

  it('a stale-generation frame is ignored (no response, no execution)', async () => {
    const calls: unknown[] = []
    const { host, sent } = makeHost(calls)
    await host.handleFrame(req('tool.execute', { name: 'execute_code', args: { code: 'x' }, callId: 'c2' }, { generation: 99 }))
    expect(sent.length).toBe(0)
    expect(calls.length).toBe(0)
  })

  it('confirm=false detaches the approval callback so ASK tools are blocked', async () => {
    let asked = 0
    const callback = async () => {
      asked += 1
      return { action: 'allow' as const, reason: 'approved', rule: 'test' }
    }
    const on = buildRunPermissionRuntime({ confirm: true }, null, callback)
    const allowed = await on.authorize('delete_file', { path: 'x.txt', recursive: false })
    expect(allowed.action).toBe('allow')
    expect(asked).toBe(1)

    const off = buildRunPermissionRuntime({ confirm: false }, null, callback)
    const blocked = await off.authorize('delete_file', { path: 'x.txt', recursive: false })
    expect(blocked.action).toBe('ask')
    expect(asked).toBe(1) // no prompt was raised
  })

  it('R04: a consumed steer input invalidates a pending approval (deny, no execution)', async () => {
    const pendingAnswers: Array<(v: unknown) => void> = []
    const host = new AgentHost({
      sendFrame: () => {},
      notifyRenderer: () => {},
      requestRenderer: (_m, _p) => new Promise((resolve) => { pendingAnswers.push(resolve) }),
      pythonToolCall: async () => ({ content: 'nope' }),
      getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
    })
    const fakeRun: any = {
      runId: 'run-approval', scope: { runId: 'run-approval' }, finalized: false, cancelApprovals: new Set(),
      session: { conversationId: 'c1', transcript: [], offsets: [] },
    }
    ;(host as any).activeRun = fakeRun
    const decisionPromise = (host as any).askApproval(
      'delete_file', { path: 'x' }, { action: 'ask', reason: 'r', rule: 'r' }, fakeRun.session,
    )
    await new Promise((r) => setTimeout(r, 5))
    expect(pendingAnswers.length).toBe(1)
    await host.handleFrame({
      v: 1, kind: 'event', method: 'input.consumed', requestId: 'e1', seq: 3,
      workspaceId: 'w', conversationId: 'c1', runId: 'run-approval', generation: 1,
      payload: { inputId: 'i1', text: 'change of plan', mode: 'steer' },
    } as Frame)
    const decision = await decisionPromise
    expect(decision.action).toBe('deny')
    expect(fakeRun.cancelApprovals.size).toBe(0)
  })

  it('R10: an empty compaction summary is ignored; a valid one advances the cutoff', async () => {
    const host = new AgentHost({
      sendFrame: () => {}, notifyRenderer: () => {},
      requestRenderer: async () => null, pythonToolCall: async () => ({ content: 'x' }),
      getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
    })
    const session: any = {
      conversationId: 'c', workspacePath: null,
      transcript: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }],
      offsets: [0, 1], summary: '', summaryCutoff: 0,
    }
    const fakeRun: any = { runId: 'r10', scope: { runId: 'r10' }, session, finalized: false, cancelApprovals: new Set() }
    ;(host as any).activeRun = fakeRun
    await host.handleFrame({
      v: 1, kind: 'event', method: 'context.compacted', requestId: 'e1', seq: 1,
      workspaceId: 'w', conversationId: 'c', runId: 'r10', generation: 1,
      payload: { summary: '   ', cutoff: 1 },
    } as Frame)
    expect(session.summaryCutoff).toBe(0)
    expect(session.summary).toBe('')
    await host.handleFrame({
      v: 1, kind: 'event', method: 'context.compacted', requestId: 'e2', seq: 2,
      workspaceId: 'w', conversationId: 'c', runId: 'r10', generation: 1,
      payload: { summary: 'valid summary', cutoff: 1 },
    } as Frame)
    expect(session.summary).toBe('valid summary')
    expect(session.summaryCutoff).toBe(1)
  })

  it('R02: cancel while approval is pending → a late approve must not start the tool call', async () => {
    let resolveAuth: ((d: unknown) => void) | null = null
    const pendingAuth = new Promise((resolve) => { resolveAuth = resolve })
    const fakePermission = { policy: { enforce: true }, authorize: () => pendingAuth }
    const calls: unknown[] = []
    const sent: Frame[] = []
    let cancelNotified = 0
    const host = new AgentHost({
      sendFrame: (f) => sent.push(f),
      notifyRenderer: () => {},
      requestRenderer: async () => null,
      pythonToolCall: async (...args: unknown[]) => { calls.push(args); return { content: 'EXECUTED' } },
      cancelPythonTools: () => { cancelNotified += 1 },
      getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
    })
    const fakeRun: any = {
      runId: 'run-cancel-approval',
      scope: { runId: 'run-cancel-approval', generation: 1 },
      finalized: false, cancelled: false, cancelApprovals: new Set(),
      permission: fakePermission,
      session: { conversationId: 'c1', workspacePath: null, policyRevision: 'p' },
      request: { options: {} },
    }
    ;(host as any).activeRun = fakeRun
    const frame = {
      v: 1, kind: 'request', method: 'tool.execute', requestId: 'req-cancel-approval', seq: 4,
      workspaceId: 'w', conversationId: 'c1', runId: 'run-cancel-approval', generation: 1,
      payload: { name: 'execute_code', args: { code: 'print(1)' }, callId: 'call-1' },
    } as Frame
    const pending = host.handleFrame(frame)
    await new Promise((r) => setTimeout(r, 5)) // let handleToolExecute reach await authorize
    expect(host.sendCancel('user')).toBe(true)
    resolveAuth!({ action: 'allow', reason: 'approved late', rule: 'test' })
    await pending
    expect(calls.length).toBe(0) // zero execution after cancel
    const response = sent.find((f) => f.kind === 'response' && f.requestId === 'req-cancel-approval') as any
    expect(response?.payload?.value?.isError).toBe(true)
    expect(String(response?.payload?.value?.content)).toContain('run_not_active')
    expect(cancelNotified).toBe(1)
  })

  it('R04: control commands need the exact active runId (stale command cannot hit a new run)', async () => {
    const host = new AgentHost({
      sendFrame: () => {}, notifyRenderer: () => {},
      requestRenderer: async () => null, pythonToolCall: async () => ({ content: 'x' }),
      getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
    })
    const fakeRun: any = {
      runId: 'run-new', scope: { runId: 'run-new', generation: 1 },
      finalized: false, cancelled: false, cancelApprovals: new Set(),
      session: { conversationId: 'c1' }, request: { options: {} },
    }
    ;(host as any).activeRun = fakeRun
    // Same conversation but an old runId → must not affect the new run.
    expect(host.sendCancel('user', 'c1', 'run-old')).toBe(false)
    const staleSteer = await host.sendSteer('i', 't', 'c1', 'run-old') as any
    expect(staleSteer.ok).toBe(false)
    const staleWithdraw = await host.sendWithdraw('i', 'c1', 'run-old') as any
    expect(staleWithdraw.ok).toBe(false)
    // Exact identity works.
    expect(host.sendCancel('user', 'c1', 'run-new')).toBe(true)
  })

  it('R10: after two compactions, a rebuilt host restores the latest checkpoint without duplicating messages', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-cp-'))
    try {
      const makeHost = () => new AgentHost({
        sendFrame: () => {}, notifyRenderer: () => {},
        requestRenderer: async () => null, pythonToolCall: async () => ({ content: 'x' }),
        getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
      })
      const host = makeHost()
      const transcript = [
        { role: 'user', content: 'u0' }, { role: 'assistant', content: 'a0' },
        { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' },
      ]
      const session: any = {
        key: 'k', workspaceId: 'ws', conversationId: 'c-cp', workspacePath: ws,
        revision: 5, modelFingerprint: 'f', policyRevision: 'p',
        transcript, summary: '', summaryCutoff: 0, offsets: [0, 1, 2, 3, 4, 5],
        sentThrough: 6, warm: true,
      }
      ;(host as any).sessions.set('k', session)
      const fakeRun: any = {
        runId: 'r-cp', scope: { runId: 'r-cp' }, session,
        finalized: false, cancelled: false, cancelApprovals: new Set(), stepCount: 0,
      }
      ;(host as any).activeRun = fakeRun
      const ev = (id: string, summary: string, cutoff: number, seq: number): Frame => ({
        v: 1, kind: 'event', method: 'context.compacted', requestId: id, seq,
        workspaceId: 'ws', conversationId: 'c-cp', runId: 'r-cp', generation: 1,
        payload: { summary, cutoff },
      } as Frame)
      await host.handleFrame(ev('e1', 'SUMMARY-1', 2, 1))
      expect(session.summary).toBe('SUMMARY-1')
      expect(session.summaryCutoff).toBe(2)
      await host.handleFrame(ev('e2', 'SUMMARY-2', 4, 2))
      expect(session.summary).toBe('SUMMARY-2')
      expect(session.summaryCutoff).toBe(4)
      const stored = JSON.parse(readFileSync(join(ws, '.opengis', 'contexts', 'c-cp.json'), 'utf-8'))
      expect(stored.summary).toBe('SUMMARY-2')
      expect(stored.summary_cutoff).toBe(4)
      expect(stored.messages.length).toBe(6)

      // Simulate a destroyed Runtime: a brand-new host reloads the archive.
      const fresh = makeHost()
      const reloaded = (fresh as any).loadSession(ws, 'c-cp')
      expect(reloaded.summary).toBe('SUMMARY-2')
      expect(reloaded.summaryCutoff).toBe(4)
      expect(reloaded.transcript.length).toBe(6)
      expect(reloaded.transcript.map((m: any) => m.content).join(',')).toBe('u0,a0,u1,a1,u2,a2')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  // ── round-2 regression: real PermissionRuntime + askApproval, only the UI & executor are stubs
  function approvalHarness(renderer: (method: string, params: any) => Promise<any>) {
    const execCalls: unknown[] = []
    const sent: Frame[] = []
    const host = new AgentHost({
      sendFrame: (f) => sent.push(f),
      notifyRenderer: () => {},
      requestRenderer: renderer,
      pythonToolCall: async (...args: unknown[]) => { execCalls.push(args); return { content: 'OK' } },
      getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
    })
    const permission = PermissionRuntime.fromProfile(
      { name: 'gis-build', permissionLevel: 'safe_write', metadata: {} }, null,
    )
    const session: any = { conversationId: 'c1', workspacePath: null, policyRevision: 'p' }
    permission.approvalCallback = (t: any, a: any, d: any) => (host as any).askApproval(t, a, d, session)
    const run: any = {
      runId: 'run-ap', scope: { runId: 'run-ap', generation: 1 },
      finalized: false, cancelled: false, cancelApprovals: new Set(),
      permission, session, request: { options: {} }, stepCount: 0,
    }
    ;(host as any).activeRun = run
    const frame = (callId: string, name: string, args: any): Frame => ({
      v: 1, kind: 'request', method: 'tool.execute', requestId: 'req-' + callId, seq: 1,
      workspaceId: 'w', conversationId: 'c1', runId: 'run-ap', generation: 1,
      payload: { name, args, callId },
    } as Frame)
    return { host, run, execCalls, sent, frame, permission }
  }

  it('round2: user-approved confirm (delete_file) actually executes exactly once', async () => {
    const calls: string[] = []
    const h = approvalHarness(async (method, _params) => { calls.push(method); return { approved: true } })
    await h.host.handleFrame(h.frame('c-ok', 'delete_file', { path: 'x.txt', recursive: false }))
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toEqual(['rpc.ui.ask.confirm'])
    expect(h.execCalls.length).toBe(1)
    const resp = h.sent.find((f) => f.kind === 'response' && f.requestId === 'req-c-ok') as any
    expect(resp?.payload?.value?.isError).not.toBe(true)
  })

  it('round2: user-approved approve_code (pip install risk) actually executes exactly once', async () => {
    const calls: string[] = []
    const h = approvalHarness(async (method, _params) => { calls.push(method); return { approved: true } })
    await h.host.handleFrame(h.frame('c-code', 'execute_code', { code: 'pip install requests' }))
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toEqual(['rpc.ui.ask.approve_code'])
    expect(h.execCalls.length).toBe(1)
  })

  it('round2: denied approval and renderer timeout both deny with zero execution', async () => {
    const denied = approvalHarness(async () => ({ approved: false }))
    await denied.host.handleFrame(denied.frame('c-deny', 'delete_file', { path: 'x.txt', recursive: false }))
    await new Promise((r) => setTimeout(r, 20))
    expect(denied.execCalls.length).toBe(0)

    const timedOut = approvalHarness(async () => { throw new Error('timeout') })
    await timedOut.host.handleFrame(timedOut.frame('c-timeout', 'delete_file', { path: 'x.txt', recursive: false }))
    await new Promise((r) => setTimeout(r, 20))
    expect(timedOut.execCalls.length).toBe(0)
  })

  it('round2: cancel while a real approval is pending → late approve executes nothing', async () => {
    let resolveApproval: ((v: unknown) => void) | null = null
    const h = approvalHarness(async () => new Promise((resolve) => { resolveApproval = resolve }))
    const pending = h.host.handleFrame(h.frame('c-late', 'delete_file', { path: 'x.txt', recursive: false }))
    await new Promise((r) => setTimeout(r, 5))
    expect(h.host.sendCancel('user')).toBe(true)
    resolveApproval!({ approved: true })
    await pending
    await new Promise((r) => setTimeout(r, 20))
    expect(h.execCalls.length).toBe(0)
    expect(h.run.cancelApprovals.size).toBe(0)
  })

  it('round2: switching to another run while approval is pending → late approve executes nothing', async () => {
    let resolveApproval: ((v: unknown) => void) | null = null
    const h = approvalHarness(async () => new Promise((resolve) => { resolveApproval = resolve }))
    const pending = h.host.handleFrame(h.frame('c-switch', 'delete_file', { path: 'x.txt', recursive: false }))
    await new Promise((r) => setTimeout(r, 5))
    ;(h.host as any).activeRun = { ...h.run, runId: 'run-next', scope: { runId: 'run-next', generation: 1 } }
    resolveApproval!({ approved: true })
    await pending
    await new Promise((r) => setTimeout(r, 20))
    expect(h.execCalls.length).toBe(0)
  })

  it('round2: authorizeFromPython re-checks after a delayed inner approval (cancel → deny)', async () => {
    let resolveAuth: ((d: unknown) => void) | null = null
    const fakePermission = { policy: { enforce: true }, authorize: () => new Promise((resolve) => { resolveAuth = resolve }) }
    const host = new AgentHost({
      sendFrame: () => {}, notifyRenderer: () => {},
      requestRenderer: async () => null, pythonToolCall: async () => ({ content: 'x' }),
      getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
    })
    const fakeRun: any = {
      runId: 'run-inner', scope: { runId: 'run-inner', generation: 1 },
      finalized: false, cancelled: false, cancelApprovals: new Set(),
      permission: fakePermission, session: { conversationId: 'c1' }, request: { options: {} },
    }
    ;(host as any).activeRun = fakeRun
    const pending = host.authorizeFromPython('delete_file', { path: 'x' })
    await new Promise((r) => setTimeout(r, 5))
    host.sendCancel('user')
    resolveAuth!({ action: 'allow', reason: 'late', rule: 'test' })
    const decision = await pending
    expect(decision.action).toBe('deny')
    expect(host.canServeCallbacks('run-inner')).toBe(false)
  })

  it('R05 round2: read-tool path/layer results are not artifacts; write tools and nested artifact_id are', () => {
    const recorded: any[] = []
    const host = new AgentHost({
      sendFrame: () => {}, notifyRenderer: () => {},
      requestRenderer: async () => null, pythonToolCall: async () => ({ content: 'x' }),
      getConfig: () => ({ protocol: 'openai', model: 'm', base_url: 'http://x', api_key: 'k' }),
    })
    const run: any = {
      toolArgs: new Map(), stepCount: 0,
      runStore: { recordStep: () => {}, recordArtifact: (a: any) => recorded.push(a) },
    }
    ;(host as any).recordArchivedStep(run, 'get_layer', 'c1', JSON.stringify({ layer_id: 'l1', path: '/tmp/a' }), false)
    expect(recorded.length).toBe(0)
    ;(host as any).recordArchivedStep(run, 'add_layer', 'c2', JSON.stringify({ layer_id: 'newlayer' }), false)
    expect(recorded.some((a) => a.layer_id === 'newlayer')).toBe(true)
    recorded.length = 0
    ;(host as any).recordArchivedStep(run, 'execute_code', 'c3', JSON.stringify({ artifact_id: 'a_1', nested: { artifact_id: 'a_2' } }), false)
    expect(recorded.filter((a) => a.id).map((a) => a.id).sort()).toEqual(['a_1', 'a_2'])
    recorded.length = 0
    ;(host as any).recordArchivedStep(run, 'add_layer', 'c4', JSON.stringify({ layer_id: 'bad' }), true)
    expect(recorded.length).toBe(0)
  })

  it('round2: two concurrent approvals share the run cancel set (cancel revokes both)', async () => {
    const approvals: Array<(v: unknown) => void> = []
    const h = approvalHarness(async () => new Promise((resolve) => { approvals.push(resolve) }))
    const p1 = h.host.handleFrame(h.frame('c-1', 'delete_file', { path: 'a.txt', recursive: false }))
    const p2 = h.host.handleFrame(h.frame('c-2', 'delete_file', { path: 'b.txt', recursive: false }))
    await new Promise((r) => setTimeout(r, 5))
    expect(h.run.cancelApprovals.size).toBe(2)
    expect(h.host.sendCancel('user')).toBe(true)
    expect(h.run.cancelApprovals.size).toBe(0)
    for (const resolve of approvals) resolve({ approved: true })
    await Promise.all([p1, p2])
    await new Promise((r) => setTimeout(r, 20))
    expect(h.execCalls.length).toBe(0)
  })
})
