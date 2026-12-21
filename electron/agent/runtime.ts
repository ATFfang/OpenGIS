/**
 * Persistent Pi runtime (T2).
 *
 * One process hosts many sessions. Each session keeps its Agent transcript,
 * compaction state and revision in memory. A run sends only the new user
 * message when the host's committed revision matches; otherwise the host
 * rebuilds from its own archive (``reset: true`` + full history).
 *
 * The public surface (`PiRuntime.handleFrame`) is import-safe: importing this
 * module never reads stdin. `runtime-entry.ts` is the thin stdio entry.
 */
import { Agent, type AgentMessage, type StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model, Usage } from '@earendil-works/pi-ai'
import { piCompaction } from './compaction.ts'
import { buildModel, streamForModel } from './modelAdapter.ts'
import { createToolSet, type ToolSet } from './toolRegistry.ts'
import { PiMapClient, type MapEndpoint } from './mapChannel.ts'
import { boundMapResult } from './tools/map/mapTools.ts'
import { resolveToolCall } from './tools/manifest.ts'
import { boundMapValue, isNativeMapTool, runNativeMapTool } from './tools/map/nativeMapTools.ts'
import { FileReadState, isNativeFileTool, runNativeFileTool } from './tools/nativeFileTools.ts'
import { SessionManager, type SessionRecord } from './sessionManager.ts'
import {
  PI_PROTOCOL_VERSION,
  sameScope,
  validateFrame,
  okReply,
  errorReply,
  failure,
  isReply,
  type Frame,
  type History,
  type Reply,
  type RuntimeOptions,
  type Scope,
  type StartPayload,
  type MapAuthorizeValue,
} from './protocol.ts'

const DEFAULT_MAX_PROVIDER_TURNS = 48
const DEFAULT_MAX_TOOL_STEPS = 128
const DEFAULT_MAX_CODE_STEPS = 64
const MAX_COMPLETED_RUNS = 200
const TOOL_REQUEST_TIMEOUT_MS = 10 * 60 * 1000
const CONTROL_REQUEST_TIMEOUT_MS = 30 * 1000

type PendingInput = {
  inputId: string
  mode: 'steer' | 'follow_up'
  message: AgentMessage
  text: string
}

type ActiveRun = {
  runId: string
  scope: Scope
  session: SessionRecord
  payload: StartPayload
  toolSet: ToolSet
  streamFn: StreamFn
  cancelled: boolean
  finished: boolean
  pendingInputs: Map<string, PendingInput>
  consumedInputIds: Set<string>
  startedAt: number
  mapChannel: 'unknown' | 'direct' | 'legacy'
  fileReadState: FileReadState
}

type CompletedRun = {
  status: 'success' | 'error' | 'cancelled'
  answer?: string
  error?: string
  revision: number
  transcriptLength?: number
}

type PendingHostRequest = {
  resolve: (value: Reply<unknown>) => void
  reject: (error: Error) => void
  scope: Scope
  method: string
  timer: ReturnType<typeof setTimeout>
}

type CounterState = {
  turns: number
  failures: number
  failureLimit: number
  toolSet: ToolSet
  lastToolFailure?: string
}

const TOOL_FAILURE_LIMIT_MESSAGE = 'Stopped after consecutive tool failures'

function toolFailureLimitMessage(counters: CounterState): string {
  return counters.lastToolFailure
    ? `${TOOL_FAILURE_LIMIT_MESSAGE}. ${counters.lastToolFailure}`
    : TOOL_FAILURE_LIMIT_MESSAGE
}

function transcriptLength(messages: AgentMessage[]): number {
  return messages.filter((m) => (m as { role?: string }).role !== 'system').length
}

function scopeOf(frame: Frame): Scope {
  return {
    workspaceId: frame.workspaceId,
    conversationId: frame.conversationId,
    runId: frame.runId,
    generation: frame.generation,
  }
}

/** Convert host History entries into pi AgentMessage values. */
export function historyMessages(messages: History[], model: Model<Api>): AgentMessage[] {
  const result: AgentMessage[] = []
  for (const m of messages) {
    const timestamp = Date.now()
    if (m.role === 'user') {
      const message: AgentMessage = {
        role: 'user',
        content: m.content,
        timestamp,
      } as AgentMessage
      if (m.inputId) (message as { inputId?: string }).inputId = m.inputId
      result.push(message)
    } else if (m.role === 'assistant') {
      const content: AssistantMessage['content'] = []
      if (m.content) content.push({ type: 'text', text: m.content })
      for (const call of m.tool_calls ?? []) {
        const args = call.function.arguments
        content.push({
          type: 'toolCall',
          id: call.id,
          name: call.function.name,
          arguments: typeof args === 'string' ? JSON.parse(args || '{}') : args,
        })
      }
      result.push({
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        content,
        timestamp,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { ...model.cost, total: 0 },
        },
        stopReason: m.tool_calls?.length ? 'toolUse' : 'stop',
      } as AgentMessage)
    } else if (m.role === 'tool' && m.tool_call_id) {
      result.push({
        role: 'toolResult',
        toolCallId: m.tool_call_id,
        toolName: m.name || 'tool',
        content: [{ type: 'text', text: m.content }],
        isError: m.isError === true,
        timestamp,
      } as AgentMessage)
    }
  }
  return result
}

export class PiRuntime {
  private sessions: SessionManager
  private send: (frame: Frame) => void
  private active: ActiveRun | null = null
  private completed = new Map<string, CompletedRun>()
  private pending = new Map<string, PendingHostRequest>()
  private requestCounter = 0
  private seqCounter = 0
  private generation: number
  private closed = false
  private onClose?: () => void
  private mapClient = new PiMapClient()

  constructor(
    send: (frame: Frame) => void,
    options: { sessions?: SessionManager; generation?: number; onClose?: () => void } = {},
  ) {
    this.send = send
    this.sessions = options.sessions ?? new SessionManager()
    this.generation = options.generation ?? 1
    this.onClose = options.onClose
  }

  get sessionCount(): number {
    return this.sessions.size
  }

  get activeRunId(): string | null {
    return this.active?.runId ?? null
  }

  private nextSeq(): number {
    return ++this.seqCounter
  }

  private nextRequestId(prefix: string): string {
    return `${prefix}_${++this.requestCounter}`
  }

  private makeFrame(
    scope: Scope,
    kind: Frame['kind'],
    method: string,
    payload: unknown,
    options: { requestId?: string; callId?: string } = {},
  ): Frame {
    const frame: Frame = {
      v: PI_PROTOCOL_VERSION,
      kind,
      method,
      requestId: options.requestId ?? this.nextRequestId('evt'),
      seq: this.nextSeq(),
      workspaceId: scope.workspaceId,
      conversationId: scope.conversationId,
      runId: scope.runId,
      generation: scope.generation,
      payload,
    }
    if (options.callId !== undefined) frame.callId = options.callId
    return frame
  }

  private emit(scope: Scope, method: string, payload: unknown, callId?: string): void {
    this.send(this.makeFrame(scope, 'event', method, payload, callId ? { callId } : {}))
  }

  private respond(scope: Scope, request: Frame, reply: Reply<unknown>): void {
    this.send(
      this.makeFrame(scope, 'response', request.method, reply, { requestId: request.requestId }),
    )
  }

  /** Emit runtime.ready (called by the stdio entry after listeners are wired). */
  ready(): void {
    const scope: Scope = {
      workspaceId: '',
      conversationId: '',
      runId: '',
      generation: this.generation,
    }
    this.emit(scope, 'runtime.ready', {
      protocolVersion: PI_PROTOCOL_VERSION,
      capabilities: [
        'run.start',
        'run.cancel',
        'agent.steer',
        'agent.follow_up',
        'input.withdraw',
        'context.compacted',
        'session.reuse',
      ],
      generation: this.generation,
      sessions: this.sessions.size,
    })
  }

  // ── Frame dispatch ────────────────────────────────────────────────

  async handleFrame(raw: unknown): Promise<void> {
    if (this.closed) return
    const checked = validateFrame(raw)
    if (!checked.ok) return
    const frame = checked.frame
    if (frame.kind === 'response') {
      this.handleResponse(frame)
      return
    }
    if (frame.kind === 'event') return // host does not send events in v1
    await this.handleRequest(frame as Frame<Record<string, unknown>>)
  }

  private handleResponse(frame: Frame): void {
    const pending = this.pending.get(frame.requestId)
    if (!pending) return // late or unknown response
    if (pending.method !== frame.method || !sameScope(pending.scope, frame)) return
    if (!isReply(frame.payload)) return
    clearTimeout(pending.timer)
    this.pending.delete(frame.requestId)
    pending.resolve(frame.payload as Reply<unknown>)
  }

  private async handleRequest(frame: Frame<Record<string, unknown>>): Promise<void> {
    const method = frame.method
    const scope = scopeOf(frame)
    switch (method) {
      case 'run.start':
        await this.handleRunStart(frame as Frame<StartPayload>)
        return
      case 'run.cancel':
        this.handleCancel(frame)
        return
      case 'agent.steer':
        this.handleInput(frame, 'steer')
        return
      case 'agent.follow_up':
        this.handleInput(frame, 'follow_up')
        return
      case 'input.withdraw':
        this.handleWithdraw(frame)
        return
      case 'shutdown':
        await this.handleShutdown(frame)
        return
      default:
        this.respond(scope, frame, errorReply(failure('UNKNOWN_METHOD', `unknown method: ${method}`)))
    }
  }

  private async handleRunStart(frame: Frame<StartPayload>): Promise<void> {
    const scope = scopeOf(frame)
    const payload = frame.payload
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages)) {
      this.respond(scope, frame, errorReply(failure('INVALID_PAYLOAD', 'run.start requires messages')))
      return
    }
    if (this.active) {
      if (this.active.runId === frame.runId) {
        this.respond(scope, frame, okReply({ accepted: true, duplicate: true, revision: this.active.session.revision }))
        return
      }
      this.respond(scope, frame, errorReply(failure('RUN_BUSY', 'another run is active', { retryable: true })))
      return
    }
    const done = this.completed.get(frame.runId)
    if (done) {
      this.respond(scope, frame, okReply({ accepted: true, duplicate: true, revision: done.revision }))
      return
    }

    const key = payload.sessionKey || `${payload.workspaceId}::${payload.conversationId}`
    let session = this.sessions.get(key)
    let rebuilt = false

    if (payload.reset) {
      rebuilt = true
    } else if (
      !session ||
      session.revision !== payload.revision ||
      session.modelFingerprint !== payload.modelFingerprint ||
      session.policyRevision !== payload.policyRevision
    ) {
      this.respond(
        scope,
        frame,
        errorReply(
          failure('REVISION_MISMATCH', 'session state is missing or stale; rebuild required', {
            retryable: true,
          }),
        ),
      )
      return
    }

    try {
      if (rebuilt || !session) {
        session = await this.buildSession(payload, key, frame, scope)
        this.sessions.set(session)
      }
    } catch (error) {
      this.respond(
        scope,
        frame,
        errorReply(failure('RUN_START_FAILED', String(error), { retryable: false })),
      )
      return
    }

    // Per-run state and budget counters (reset every run, conversation stays).
    const failuresAllowed = payload.options?.max_consecutive_mistakes ?? Infinity
    const counters: CounterState = { turns: 0, failures: 0, failureLimit: failuresAllowed, toolSet: null as unknown as ToolSet }
    const modelInfo = session.modelInfo
    const streamFn: StreamFn = (_model, context, options) => {
      if (counters.failures >= counters.failureLimit) {
        throw new Error(toolFailureLimitMessage(counters))
      }
      if (++counters.turns > (payload.limits?.max_provider_turns ?? DEFAULT_MAX_PROVIDER_TURNS)) {
        throw new Error('Pi turn budget exhausted')
      }
      const base = session!.streamFactory()
      return base(_model, context, options)
    }
    const toolSet = createToolSet({
      schemas: payload.tools ?? [],
      packs: payload.packs ?? [],
      limits: payload.limits ?? {},
      execute: async (callId, name, args) => this.executeTool(session!, frame.runId, scope, callId, name, args),
      nativeExecute: async (callId, name, args) =>
        this.executeNativeMapTool(session!, frame.runId, scope, callId, name, args),
    })
    counters.toolSet = toolSet
    this.currentCounters = counters

    // Reset per-run tools and thinking level on the persistent agent.
    session.agent.state.model = modelInfo.model
    session.agent.state.thinkingLevel = modelInfo.model.reasoning
      ? (payload.options?.reasoning_effort ?? 'off')
      : 'off'
    session.agent.state.tools = toolSet.visibleTools()
    this.applyDynamicSystem(session, payload.dynamicSystem)

    // Build the current prompt message.
    let promptMessage: AgentMessage | undefined
    try {
      const incoming = payload.messages.filter((m) => m.role !== 'system')
      if (rebuilt) {
        const converted = historyMessages(incoming, modelInfo.model)
        promptMessage = converted.pop()
        if (!promptMessage || promptMessage.role !== 'user') {
          throw new Error('Missing current user prompt')
        }
        // Prior messages were seeded into initialState at build time.
      } else {
        if (incoming.length !== 1 || incoming[0].role !== 'user') {
          throw new Error('Warm run expects exactly one new user message')
        }
        promptMessage = historyMessages(incoming, modelInfo.model)[0]
      }
    } catch (error) {
      this.respond(scope, frame, errorReply(failure('INVALID_DELTA', String(error), { retryable: true })))
      return
    }

    const run: ActiveRun = {
      runId: frame.runId,
      scope,
      session,
      payload,
      toolSet,
      streamFn,
      cancelled: false,
      finished: false,
      pendingInputs: new Map(),
      consumedInputIds: new Set(),
      startedAt: Date.now(),
      mapChannel: 'unknown',
      fileReadState: new FileReadState(),
    }
    this.active = run
    session.activeRunId = frame.runId
    if (typeof payload.revision === 'number') session.revision = payload.revision

    this.respond(
      scope,
      frame,
      okReply({ accepted: true, duplicate: false, resumed: !rebuilt, revision: session.revision }),
    )
    this.emit(scope, 'run.accepted', { resumed: !rebuilt, revision: session.revision })
    void this.executeRun(run, promptMessage)
  }

  // `handleRunStart` is synchronous in control flow; the class fields below
  // let the shared stream/tool closures find per-run state.
  private currentCounters: CounterState | null = null

  private async buildSession(
    payload: StartPayload,
    key: string,
    frame: Frame<StartPayload>,
    scope: Scope,
  ): Promise<SessionRecord> {
    const built = await buildModel(payload.config, payload.options ?? {})
    const stableSystem = (
      payload.systemPrompt ||
      payload.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
    ).trim()
    const convo = payload.messages.filter((m) => m.role !== 'system')
    const converted = historyMessages(convo, built.model)
    const promptMessage = converted.pop()
    if (!promptMessage || promptMessage.role !== 'user') throw new Error('Missing current user prompt')
    if (payload.reset === false) throw new Error('buildSession requires reset history')

    const streamFactory = () =>
      streamForModel(built.model, payload.config, payload.options ?? {}, built.claude)

    const streamRouter: StreamFn = (_model, context, options) => {
      const fn = this.active ? this.active.streamFn : streamFactory()
      return fn(_model, context, options)
    }

    let sessionRef: SessionRecord
    const transform = piCompaction(
      built.model,
      payload.config.api_key || 'local',
      streamRouter,
      payload.summary ?? '',
      payload.options?.auto_condense !== false,
      (value) => {
        if (!this.active) return
        this.emit(this.active.scope, 'context.compacted', {
          summary: value.text,
          cutoff: value.cutoff,
          usage: value.usage,
        })
      },
    )

    const agent = new Agent({
      initialState: {
        model: built.model,
        messages: converted,
        thinkingLevel: built.model.reasoning
          ? (payload.options?.reasoning_effort ?? 'off')
          : 'off',
        systemPrompt: stableSystem,
        tools: [],
      },
      sessionId: payload.conversationId,
      toolExecution: 'sequential',
      beforeToolCall: async () => {
        const counters = this.currentCounters
        if (counters && counters.failures >= counters.failureLimit) {
          return { block: true, reason: toolFailureLimitMessage(counters) }
        }
        return undefined
      },
      prepareNextTurnWithContext: ({ context }) => {
        const run = this.active
        if (!run) return undefined
        if (!run.toolSet.manager().consumeChanged()) return undefined
        return { context: { ...context, tools: run.toolSet.visibleTools() } }
      },
      streamFn: streamRouter,
      transformContext: transform,
    })

    sessionRef = {
      key,
      workspaceId: payload.workspaceId,
      conversationId: payload.conversationId,
      revision: payload.revision ?? 0,
      modelFingerprint: payload.modelFingerprint,
      policyRevision: payload.policyRevision,
      agent,
      activeRunId: null,
      lastUsed: Date.now(),
      createdAt: Date.now(),
      transform,
      modelInfo: built,
      streamFactory,
    }

    agent.subscribe((event) => this.onAgentEvent(sessionRef, event))
    return sessionRef
  }

  private applyDynamicSystem(session: SessionRecord, sections: string[] | undefined): void {
    const clean = (sections ?? []).map((s) => s.trim()).filter(Boolean)
    const messages = session.agent.state.messages.filter(
      (m) => !(m as { _opengisDynamicSystem?: boolean })._opengisDynamicSystem,
    )
    if (clean.length) {
      messages.push({
        role: 'system',
        content: clean.join('\n\n'),
        timestamp: Date.now(),
        _opengisDynamicSystem: true,
      } as unknown as AgentMessage)
    }
    session.agent.state.messages = messages
  }

  private async executeRun(run: ActiveRun, prompt: AgentMessage): Promise<void> {
    let status: 'success' | 'error' | 'cancelled' = 'success'
    let answer: string | undefined
    let error: string | undefined
    try {
      await run.session.agent.prompt(prompt)
      const last = run.session.agent.state.messages.at(-1)
      if (run.cancelled) {
        status = 'cancelled'
      } else if (run.session.agent.state.errorMessage) {
        status = 'error'
        error = run.session.agent.state.errorMessage
      } else if (last?.role === 'assistant' && last.stopReason === 'stop') {
        const text = last.content
          .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
          .map((c) => c.text)
          .join('')
        answer = text
        status = 'success'
      } else if (last?.role === 'assistant' && last.stopReason === 'aborted') {
        status = 'cancelled'
      } else {
        status = 'error'
        error =
          last?.role === 'assistant'
            ? last.errorMessage || last.stopReason
            : 'Incomplete Pi turn'
      }
    } catch (err) {
      if (run.cancelled) status = 'cancelled'
      else {
        status = 'error'
        error = String(err)
      }
    }
    this.finishRun(run, { status, answer, error })
  }

  private finishRun(run: ActiveRun, result: Omit<CompletedRun, 'revision'>): void {
    if (run.finished) return
    run.finished = true
    const session = run.session
    const revision = (session.revision ?? 0) + 1
    session.revision = revision
    session.activeRunId = null
    session.lastUsed = Date.now()
    const record: CompletedRun = {
      ...result,
      revision,
      transcriptLength: transcriptLength(session.agent.state.messages),
    }
    this.completed.set(run.runId, record)
    while (this.completed.size > MAX_COMPLETED_RUNS) {
      const oldest = this.completed.keys().next().value as string
      this.completed.delete(oldest)
    }
    this.sessions.touch(session)
    // Pending inputs that were never consumed are clearly withdrawn.
    for (const pending of run.pendingInputs.values()) {
      this.emit(run.scope, 'input.withdrawn', {
        inputId: pending.inputId,
        mode: pending.mode,
        text: pending.text,
        reason: result.status === 'cancelled' ? 'cancelled' : 'run_finished',
      })
    }
    run.pendingInputs.clear()
    this.emit(run.scope, 'run.finished', {
      status: result.status,
      answer: result.answer,
      error: result.error,
      revision,
      transcriptLength: record.transcriptLength,
    })
    if (this.active === run) {
      this.active = null
      this.currentCounters = null
    }
    // A map channel is per run: close it so the next run negotiates a fresh one.
    try {
      this.mapClient.close()
    } catch {
      /* ignore */
    }
  }

  // ── Agent events ──────────────────────────────────────────────────

  private onAgentEvent(session: SessionRecord, event: { type: string; [key: string]: unknown }): void {
    const run = this.active
    if (!run || run.session !== session) return
    const scope = run.scope

    if (event.type === 'message_start') {
      const message = event.message as AgentMessage & { inputId?: string }
      if (message?.role === 'user') {
        const inputId = message.inputId
        let pending: PendingInput | undefined
        if (inputId) pending = run.pendingInputs.get(inputId)
        if (!pending) {
          // Fallback: match by text for SDKs that copy messages.
          pending = [...run.pendingInputs.values()].find(
            (p) => p.text === String(message.content ?? ''),
          )
        }
        if (pending) {
          run.pendingInputs.delete(pending.inputId)
          run.consumedInputIds.add(pending.inputId)
          this.emit(scope, 'input.consumed', {
            inputId: pending.inputId,
            mode: pending.mode,
            text: pending.text,
          })
        }
      }
      return
    }

    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent as
        | { type?: string; delta?: string }
        | undefined
      if (update?.type === 'text_delta' && typeof update.delta === 'string') {
        this.emit(scope, 'model.delta', { text: update.delta })
      }
      return
    }

    if (event.type === 'message_end') {
      const message = event.message as
        | (AssistantMessage & { role: 'assistant' })
        | { role: 'toolResult'; toolCallId: string; toolName: string; content: any[]; isError?: boolean }
        | { role: 'user' | 'system' | string; content?: unknown }
      if (message.role === 'assistant') {
        const assistant = message as AssistantMessage
        const text = assistant.content
          .filter((c: any) => c.type === 'text')
          .map((c: any) => c.text)
          .join('')
        const calls = assistant.content
          .filter((c: any) => c.type === 'toolCall')
          .map((c: any) => ({ id: c.id, name: c.name, arguments: c.arguments }))
        if (assistant.stopReason === 'aborted') run.cancelled = true
        const counters = this.currentCounters
        if (counters) {
          // toolResult messages carry the true success/failure signal; the
          // assistant message alone is not counted.
        }
        this.emit(scope, 'model.end', {
          text,
          usage: assistant.usage,
          calls,
          stopReason: assistant.stopReason,
          errorMessage: assistant.errorMessage,
        })
        return
      }
      if (message.role === 'toolResult') {
        const result = message as {
          toolCallId: string
          toolName: string
          content: any[]
          isError?: boolean
        }
        const counters = this.currentCounters
        const content = result.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n')
        if (counters) {
          counters.failures = result.isError ? counters.failures + 1 : 0
          if (!result.isError) counters.lastToolFailure = undefined
          else if (!content.includes(TOOL_FAILURE_LIMIT_MESSAGE)) {
            let detail = content
            try {
              const error = JSON.parse(content)
              detail = [error?.error, error?.message].filter(value => typeof value === 'string').join(' · ') || detail
            } catch { /* Tool errors may also be plain text. */ }
            counters.lastToolFailure = `${result.toolName}: ${detail.replace(/\s+/g, ' ').trim().slice(0, 280)}`
          }
        }
        this.emit(
          scope,
          'tool.end',
          {
            callId: result.toolCallId,
            name: result.toolName,
            content,
            isError: result.isError === true,
          },
          result.toolCallId,
        )
      }
      return
    }

    if (event.type === 'tool_execution_start') {
      this.emit(
        scope,
        'tool.start',
        { callId: event.toolCallId, name: event.toolName, args: event.args },
        String(event.toolCallId),
      )
    }
  }

  // ── Host calls ─────────────────────────────────────────────────────

  private requestHost<T>(
    scope: Scope,
    method: string,
    payload: unknown,
    options: { callId?: string; timeoutMs?: number } = {},
  ): Promise<Reply<T>> {
    const requestId = this.nextRequestId('host')
    const frame = this.makeFrame(scope, 'request', method, payload, {
      requestId,
      ...(options.callId ? { callId: options.callId } : {}),
    })
    const timeoutMs = options.timeoutMs ?? CONTROL_REQUEST_TIMEOUT_MS
    return new Promise<Reply<T>>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        resolve(
          errorReply(
            failure('HOST_TIMEOUT', `no host reply for ${method}`, {
              retryable: false,
              effect: 'unknown',
            }),
          ),
        )
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(requestId, {
        resolve: resolve as (value: Reply<unknown>) => void,
        reject: () => {},
        scope,
        method,
        timer,
      })
      this.send(frame)
    })
  }

  private async executeTool(
    session: SessionRecord,
    runId: string,
    scope: Scope,
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; isError?: boolean; metadata?: Record<string, unknown> }> {
    const reply = await this.requestHost<{ content: string; isError?: boolean }>(
      scope,
      'tool.execute',
      { name, args, callId },
      { callId, timeoutMs: TOOL_REQUEST_TIMEOUT_MS },
    )
    if (!reply.ok) {
      return {
        content: JSON.stringify({
          success: false,
          error: reply.error.code,
          message: reply.error.message,
          stateLost: reply.error.stateLost,
        }),
        isError: true,
      }
    }
    return reply.value
  }

  /** Implemented with T3 (native map tools). Returns undefined to use host execution. */
  private async executeNativeMapTool(
    session: SessionRecord,
    runId: string,
    scope: Scope,
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; isError?: boolean } | undefined> {
    const run = this.active
    if (!run || run.runId !== runId || run.session !== session) return undefined

    // Resolve consolidated action -> canonical tool and validate against the
    // TS-owned manifest before permissions or dispatch (outer name never grants
    // authority).
    let canonicalName: string
    let canonicalArgs: Record<string, unknown>
    try {
      const resolved = resolveToolCall(name, args)
      canonicalName = resolved.canonicalName
      canonicalArgs = resolved.canonicalArgs
    } catch (error) {
      return {
        content: JSON.stringify({
          success: false,
          error: 'invalid_tool_arguments',
          message: String(error instanceof Error ? error.message : error),
        }),
        isError: true,
      }
    }

    // Binary vector formats are decoded and reprojected in Python.
    if (
      canonicalName === 'add_layer' &&
      typeof canonicalArgs.geojson_path === 'string' &&
      /\.(?:shp|gpkg)$/i.test(canonicalArgs.geojson_path)
    ) {
      return undefined
    }

    if (isNativeFileTool(canonicalName)) {
      // File tools write/delete; they must go through the same policy as host tools.
      const authReply = await this.requestHost<{ action: 'allow' | 'ask' | 'deny'; reason?: string; rule?: string; args?: Record<string, unknown> }>(
        scope,
        'tool.authorize',
        { name: canonicalName, args: canonicalArgs, callId },
        { callId, timeoutMs: 60_000 },
      )
      if (!authReply.ok) {
        return {
          content: JSON.stringify({ success: false, error: authReply.error.code, message: authReply.error.message }),
          isError: true,
        }
      }
      const fileAuth = authReply.value
      if (!fileAuth || fileAuth.action !== 'allow') {
        return {
          content: JSON.stringify({
            success: false,
            error: fileAuth?.action === 'ask' ? 'permission_required' : 'permission_denied',
            permission: { action: fileAuth?.action ?? 'deny', reason: fileAuth?.reason ?? '', rule: fileAuth?.rule ?? '' },
          }),
          isError: true,
        }
      }
      try {
        if (run.cancelled) throw new Error('Run cancelled before file execution')
        const value = runNativeFileTool(canonicalName, fileAuth.args ?? canonicalArgs, {
          workspace: run.payload.workspacePath ?? null,
          readState: run.fileReadState,
        })
        if (value === undefined) return undefined
        return { content: JSON.stringify(value ?? null), isError: false }
      } catch (error) {
        return {
          content: JSON.stringify({
            success: false,
            error: 'file_tool_error',
            message: String(error),
          }),
          isError: true,
        }
      }
    }

    if (!isNativeMapTool(canonicalName)) return undefined

    const authReply = await this.requestHost<MapAuthorizeValue>(
      scope,
      'map.authorize',
      { name: canonicalName, args: canonicalArgs, callId },
      { callId, timeoutMs: 60_000 },
    )
    if (!authReply.ok) {
      return {
        content: JSON.stringify({ success: false, error: authReply.error.code, message: authReply.error.message }),
        isError: true,
      }
    }
    const auth = authReply.value
    if (!auth || auth.action !== 'allow') {
      return {
        content: JSON.stringify({
          success: false,
          error: auth?.action === 'ask' ? 'permission_required' : 'permission_denied',
          permission: { action: auth?.action ?? 'deny', reason: auth?.reason ?? '', rule: auth?.rule ?? '' },
        }),
        isError: true,
      }
    }
    const channel = auth.channel ?? (auth.endpoint ? 'direct' : 'legacy')
    if (channel !== 'direct') {
      // The host routes supported fallback tools through the Python executor.
      run.mapChannel = 'legacy'
      return undefined
    }
    run.mapChannel = 'direct'
    const endpoint = (auth.endpoint ?? undefined) as MapEndpoint | undefined
    const finalArgs = (auth.args ?? canonicalArgs) as Record<string, unknown>
    try {
      let mapSeq = 0
      const callMap = (method: string, params: Record<string, unknown>) => {
        if (run.cancelled) throw new Error('Run cancelled before map execution')
        return this.mapClient.request(endpoint, method, params, {
          runId: run.runId,
          generation: scope.generation,
          callId,
          seq: ++mapSeq,
        })
      }
      const value = await runNativeMapTool(
        canonicalName,
        finalArgs,
        callMap,
        run.payload.workspacePath ?? null,
      )
      this.emit(scope, 'map.applied', { callId, name, canonicalTool: canonicalName, ok: true }, callId)
      return {
        content:
          canonicalName === 'query_features'
            ? boundMapResult(canonicalName, value)
            : boundMapValue(value),
        isError: false,
      }
    } catch (error) {
      // R07: only claim "unknown" when something was actually sent.
      const effect = this.mapClient.lastEffect === 'unknown' ? 'unknown' : 'none'
      return {
        content: JSON.stringify({
          success: false,
          error: 'map_tool_error',
          message: String(error),
          effect,
        }),
        isError: true,
      }
    }
  }

  // ── Control requests ───────────────────────────────────────────────

  private handleCancel(frame: Frame): void {
    const scope = scopeOf(frame)
    const run = this.active
    if (!run || run.runId !== frame.runId) {
      this.respond(scope, frame, okReply({ cancelled: false }))
      return
    }
    run.cancelled = true
    try {
      run.session.agent.clearAllQueues()
      run.session.agent.abort()
    } catch {
      /* abort is best effort */
    }
    this.respond(scope, frame, okReply({ cancelled: true }))
  }

  private handleInput(frame: Frame, mode: 'steer' | 'follow_up'): void {
    const scope = scopeOf(frame)
    const run = this.active
    if (!run || run.runId !== frame.runId) {
      this.respond(
        scope,
        frame,
        errorReply(failure('RUN_NOT_ACTIVE', 'no active run to accept this input', { retryable: false })),
      )
      return
    }
    const payload = frame.payload as { inputId?: string; text?: string; expectedRevision?: number }
    const text = payload?.text
    const inputId = payload?.inputId
    if (!inputId || typeof text !== 'string' || !text.trim()) {
      this.respond(scope, frame, errorReply(failure('INVALID_PAYLOAD', 'inputId and text are required')))
      return
    }
    if (typeof payload.expectedRevision === 'number' && payload.expectedRevision !== run.session.revision) {
      this.respond(
        scope,
        frame,
        errorReply(failure('REVISION_MISMATCH', 'expectedRevision does not match the active run', { retryable: true })),
      )
      return
    }
    if (run.pendingInputs.has(inputId) || run.consumedInputIds.has(inputId)) {
      this.respond(scope, frame, okReply({ queued: true, duplicate: true }))
      return
    }
    const message = {
      role: 'user',
      content: text,
      timestamp: Date.now(),
      inputId,
    } as unknown as AgentMessage
    if (mode === 'steer') run.session.agent.steer(message)
    else run.session.agent.followUp(message)
    run.pendingInputs.set(inputId, { inputId, mode, message, text })
    this.respond(scope, frame, okReply({ queued: true, duplicate: false }))
  }

  private handleWithdraw(frame: Frame): void {
    const scope = scopeOf(frame)
    const run = this.active
    if (!run || run.runId !== frame.runId) {
      this.respond(scope, frame, okReply({ withdrawn: false, reason: 'RUN_NOT_ACTIVE' }))
      return
    }
    const payload = frame.payload as { inputId?: string }
    const inputId = payload?.inputId
    const target = inputId ? run.pendingInputs.get(inputId) : undefined
    if (!inputId || !target) {
      this.respond(scope, frame, okReply({ withdrawn: false }))
      return
    }
    // SDK v1.10 only supports clearing whole queues: rebuild the remaining
    // inputs in their original order (by ID, never reordering).
    const remaining = [...run.pendingInputs.values()].filter((p) => p.inputId !== inputId)
    run.session.agent.clearAllQueues()
    for (const entry of remaining) {
      if (entry.mode === 'steer') run.session.agent.steer(entry.message)
      else run.session.agent.followUp(entry.message)
    }
    run.pendingInputs.delete(inputId)
    this.emit(scope, 'input.withdrawn', {
      inputId,
      mode: target.mode,
      text: target.text,
      reason: 'withdrawn',
    })
    this.respond(scope, frame, okReply({ withdrawn: true }))
  }

  private async handleShutdown(frame: Frame): Promise<void> {
    const run = this.active
    if (run && !run.finished) {
      run.cancelled = true
      try {
        run.session.agent.abort()
      } catch {}
    }
    this.respond(scopeOf(frame), frame, okReply({ stopping: true }))
    this.closed = true
    // Reject all pending host requests.
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.resolve(errorReply(failure('RUNTIME_CLOSED', 'runtime is shutting down')))
      this.pending.delete(id)
    }
    this.onClose?.()
  }

  get generationNumber(): number {
    return this.generation
  }

  /** Diagnostics used by contract tests. */
  inspect(): { sessions: number; activeRunId: string | null; generation: number } {
    return { sessions: this.sessions.size, activeRunId: this.active?.runId ?? null, generation: this.generation }
  }
}

// The prepareNextTurn closure needs the runtime instance. Avoid globalThis
// hacks in library use by attaching an explicit setter used by the entry.
export function attachRuntimeGlobals(runtime: PiRuntime): void {
  ;(globalThis as unknown as { __opengisRuntime?: PiRuntime }).__opengisRuntime = runtime
}

export type { SessionRecord, Usage }
