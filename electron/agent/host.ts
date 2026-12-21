/**
 * TypeScript agent host (Main process side of the Pi runtime).
 *
 * Owns: prompt building, conversation transcript persistence, compaction cursor
 * bookkeeping, TS permission decisions, UI MessagePart notifications, dispatch
 * of Python-executed tools (via a callback implemented elsewhere).
 *
 * Replaces the old Python PiBridge host loop.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  PI_PROTOCOL_VERSION,
  type Frame,
  type StartPayload,
  type RuntimeConfig,
  type RuntimeOptions,
  type History,
  type Scope,
  type MapAuthorizeValue,
} from './protocol.ts'
import { TOOL_MANIFEST, resolveToolCall, manifestToRuntimeTools } from './tools/manifest.ts'
import { PermissionRuntime, type ApprovalCallback, type PermissionDecision, type ProfileLike } from './permissions.ts'
import { inferToolPacksForText } from './tools/packs.ts'
import { buildSystemPrompt } from './prompts.ts'
import { skillsPromptForWorkspace } from './skills.ts'
import { injectAttachments, type ChatAttachmentInput } from './attachments.ts'
import { RunStore } from './runStore.ts'
import { workspaceId as makeWorkspaceId, sessionKey as makeSessionKey, modelFingerprint as makeModelFingerprint, sha256 } from './ids.ts'

const DEFAULT_GIS_BUILD_PROFILE: ProfileLike = { name: 'gis-build', permissionLevel: 'safe_write', metadata: {} }

/** Tools whose result path/layer_id are inputs/references, not created artifacts. */
const READ_ONLY_TOOL_NAMES = new Set([
  'list_layers', 'get_layer', 'get_map_state', 'query_features', 'list_directory', 'file_exists',
  'glob', 'grep', 'read_file', 'list_scripts', 'read_script', 'inspect_dataset', 'query_artifact',
  'inspect_layer', 'map_view', 'get_raster_info', 'list_operations', 'get_operation',
  'validate_operation', 'search_files', 'webfetch', 'websearch', 'osm_call', 'datasource_call',
])

/**
 * R01: build the per-run permission runtime. `confirm === false` replicates the
 * old host behaviour: no approval callback is attached, so ASK decisions are
 * blocked instead of prompting (settings text: "When off, actions requiring
 * approval are blocked").
 */
export function buildRunPermissionRuntime(
  options: Record<string, unknown>,
  workspacePath: string | null,
  approvalCallback: ApprovalCallback,
): PermissionRuntime {
  const permission = PermissionRuntime.fromProfile(DEFAULT_GIS_BUILD_PROFILE, workspacePath)
  if (options.confirm !== false) permission.approvalCallback = approvalCallback
  return permission
}

export type HostNotification = { method: string; params: Record<string, unknown> }

export type HostDeps = {
  /** Frame writer (Pi manager). */
  sendFrame: (frame: Frame) => void
  /** Deliver a notification to the renderer (chat.message_part etc). */
  notifyRenderer: (method: string, params: Record<string, unknown>) => void
  /** Ask the renderer a request (approvals / map channel endpoint). */
  requestRenderer: (method: string, params: Record<string, unknown>) => Promise<unknown>
  /** Execute a Python-implemented tool. */
  pythonToolCall: (name: string, args: Record<string, unknown>, callId: string, meta: { runId: string; workspacePath: string | null; conversationId: string | null; generation: number; policyRevision: string; codeTimeout?: number }) => Promise<{ content: string; isError?: boolean }>
  /** R02: cancel in-flight Python tool calls for a run (idempotent, best effort). */
  cancelPythonTools?: (runId: string) => void | Promise<void>
  /** Current model config (from trusted Main settings). */
  getConfig: () => RuntimeConfig
  /** Builtin skill directory (python-backend/opengis_backend/skills/builtin). */
  builtinSkillsDir?: string
}

export type HostRunRequest = {
  conversationId: string
  workspacePath: string | null
  text: string
  options?: Record<string, unknown>
  userInstructions?: string | null
  attachments?: ChatAttachmentInput[]
  config?: RuntimeConfig
}

type TranscriptMessage = {
  role: 'user' | 'assistant' | 'tool'
  content: string
  name?: string
  isError?: boolean
  tool_call_id?: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  _meta?: Record<string, unknown>
}

type HostSession = {
  key: string
  workspaceId: string
  conversationId: string
  workspacePath: string | null
  revision: number
  modelFingerprint: string
  policyRevision: string
  transcript: TranscriptMessage[]
  summary: string
  summaryCutoff: number
  /** runtime transcript index -> transcript raw index (since last reset) */
  offsets: number[]
  /** transcript length already synchronised with the runtime session */
  sentThrough: number
  warm: boolean
  /** R05: last checkpoint persistence error (visible, retried on next save). */
  persistError?: string | null
}

type PendingAssistant = {
  text: string
  calls: Array<{ id: string; name: string; arguments: unknown }>
  results: Array<{ callId: string; name: string; content: string; isError: boolean }>
}

type ActiveRun = {
  runId: string
  scope: Scope
  session: HostSession
  request: HostRunRequest
  permission: PermissionRuntime
  pendingAssistant: PendingAssistant | null
  toolArgs: Map<string, Record<string, unknown>>
  modelReplyIndex: number
  cancelled: boolean
  cancelCleanup?: Promise<string | null>
  mapChannel: { checked: boolean; endpoint: { path: string; token: string } | null; sent: boolean; channel: 'direct' | 'legacy' }
  retried: boolean
  finalized: boolean
  runStore: RunStore | null
  /** R04: pending approval cancellers for this run (supports concurrent approvals). */
  cancelApprovals: Set<() => void>
  /** R05: step counter for archived steps.jsonl. */
  stepCount: number
}

export type HostStartResult = { accepted: boolean; runId?: string; error?: string }

export class AgentHost {
  private deps: HostDeps
  private sessions = new Map<string, HostSession>()
  private activeRun: ActiveRun | null = null
  private seq = 0
  private generation = 1
  private requestCounter = 0
  private pendingRequests = new Map<string, { method: string; resolve: (r: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  /** Called once when a run is fully finalized (used by manager/tests). */
  onRunFinished?: (runId: string, payload: Record<string, unknown>) => void

  constructor(deps: HostDeps) {
    this.deps = deps
  }

  setGeneration(generation: number): void {
    this.generation = generation
  }

  setDeps(partial: Partial<HostDeps>): void {
    this.deps = { ...this.deps, ...partial }
  }

  get active(): ActiveRun | null {
    return this.activeRun
  }

  get sessionCount(): number {
    return this.sessions.size
  }

  // ── Frame senders ──────────────────────────────────────────────────

  private nextSeq(): number {
    return ++this.seq
  }

  private scopeFor(runId: string, workspaceId: string, conversationId: string): Scope {
    return { workspaceId, conversationId, runId, generation: this.generation }
  }

  private sendRequest(scope: Scope, method: string, payload: unknown, timeoutMs = 60_000): Promise<unknown> {
    const requestId = `host-${++this.requestCounter}-${randomUUID().slice(0, 8)}`
    const frame: Frame = {
      v: PI_PROTOCOL_VERSION,
      kind: 'request',
      method,
      requestId,
      seq: this.nextSeq(),
      workspaceId: scope.workspaceId,
      conversationId: scope.conversationId,
      runId: scope.runId,
      generation: scope.generation,
      payload: payload as Record<string, unknown>,
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        reject(new Error(`host request timeout: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pendingRequests.set(requestId, { method, resolve, reject, timer })
      this.deps.sendFrame(frame)
    })
  }

  private respond(scope: Scope, request: Frame, payload: unknown): void {
    this.deps.sendFrame({
      v: PI_PROTOCOL_VERSION,
      kind: 'response',
      method: request.method,
      requestId: request.requestId,
      seq: this.nextSeq(),
      workspaceId: scope.workspaceId,
      conversationId: scope.conversationId,
      runId: scope.runId,
      generation: scope.generation,
      payload: payload as Record<string, unknown>,
    })
  }

  private emit(scope: Scope, method: string, payload: Record<string, unknown>, callId?: string): void {
    const frame: Frame = {
      v: PI_PROTOCOL_VERSION,
      kind: 'event',
      method,
      requestId: `evt-${++this.requestCounter}`,
      seq: this.nextSeq(),
      workspaceId: scope.workspaceId,
      conversationId: scope.conversationId,
      runId: scope.runId,
      generation: scope.generation,
      payload,
    }
    if (callId) frame.callId = callId
    this.deps.sendFrame(frame)
  }

  // ── Transcript persistence ─────────────────────────────────────────

  private contextPath(session: HostSession): string | null {
    if (!session.workspacePath) return null
    return join(session.workspacePath, '.opengis', 'contexts', `${session.conversationId}.json`)
  }

  private loadSession(workspacePath: string | null, conversationId: string): HostSession {
    const wsid = makeWorkspaceId(workspacePath)
    const key = makeSessionKey(wsid, conversationId)
    const session: HostSession = {
      key, workspaceId: wsid, conversationId, workspacePath,
      revision: 0, modelFingerprint: '', policyRevision: '',
      transcript: [], summary: '', summaryCutoff: 0,
      offsets: [], sentThrough: 0, warm: false,
    }
    const path = this.contextPath(session)
    if (path && existsSync(path)) {
      try {
        const data = JSON.parse(readFileSync(path, 'utf-8'))
        if (Array.isArray(data.messages)) {
          session.transcript = data.messages
            .filter((m: any) => m && ['user', 'assistant', 'tool'].includes(m.role))
            .map((m: any) => {
              const clean: TranscriptMessage = { role: m.role, content: String(m.content ?? '') }
              if (m.name) clean.name = String(m.name)
              if (m.tool_call_id) clean.tool_call_id = String(m.tool_call_id)
              if (m.tool_calls) clean.tool_calls = m.tool_calls
              if (m._meta) clean._meta = m._meta
              if (m.isError) clean.isError = true
              else if (m._meta?.had_error) clean.isError = true
              return clean
            })
        }
        if (typeof data.summary === 'string') session.summary = data.summary
        if (typeof data.summary_cutoff === 'number') session.summaryCutoff = data.summary_cutoff
        if (session.summaryCutoff < 0 || session.summaryCutoff > session.transcript.length) session.summaryCutoff = 0
      } catch {
        /* broken archive: start fresh */
      }
    }
    return session
  }

  private saveSession(session: HostSession): boolean {
    const path = this.contextPath(session)
    if (!path) return true
    try {
      mkdirSync(join(path, '..'), { recursive: true })
      const data = {
        messages: session.transcript,
        summary: session.summary || null,
        summary_cutoff: session.summaryCutoff,
        _meta: {
          conversation_id: session.conversationId,
          message_count: session.transcript.length,
          has_summary: Boolean(session.summary),
        },
      }
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
      renameSync(tmp, path)
      session.persistError = null
      return true
    } catch (e) {
      // R05: do not hide write failures; the next checkpoint save retries.
      const message = String(e)
      const firstTime = session.persistError !== message
      session.persistError = message
      if (firstTime) {
        // R05 revalidation: make disk failures visible in the UI as well.
        try {
          this.deps.notifyRenderer('rpc.ui.agent.persistence_error', {
            conversationId: session.conversationId,
            error: message,
          })
        } catch { /* best effort */ }
      }
      return false
    }
  }

  private rawHistory(messages: TranscriptMessage[]): History[] {
    return messages.map((m) => {
      const h: History = { role: m.role, content: m.content }
      if (m.name) h.name = m.name
      if (m.tool_call_id) h.tool_call_id = m.tool_call_id
      if (m.tool_calls) h.tool_calls = m.tool_calls
      if (m.isError) h.isError = true
      return h
    })
  }

  // ── Run start ──────────────────────────────────────────────────────

  private policyRevision(permission: PermissionRuntime): string {
    return sha256(JSON.stringify({ profile: permission.profile.name, policy: permission.policy }))
  }

  async startRun(request: HostRunRequest): Promise<HostStartResult> {
    if (this.activeRun) return { accepted: false, error: 'RUN_BUSY' }
    const conversationId = request.conversationId || 'default'
    const workspacePath = request.workspacePath || null
    const wsid = makeWorkspaceId(workspacePath)
    const key = makeSessionKey(wsid, conversationId)
    let session = this.sessions.get(key)
    if (!session) {
      session = this.loadSession(workspacePath, conversationId)
      this.sessions.set(key, session)
    }
    if (session.workspacePath !== workspacePath) session.workspacePath = workspacePath

    // Append the new user message to the archive before building the payload.
    // Attached file content is injected exactly like the old Python host did.
    const promptText = injectAttachments(request.text, request.attachments)
    session.transcript.push({ role: 'user', content: promptText })
    const newMessageIndex = session.transcript.length - 1

    const options = request.options ?? {}
    const skillsPrompt = skillsPromptForWorkspace(workspacePath, this.deps.builtinSkillsDir)
    try {
      session.offsets = session.offsets.length ? session.offsets : []
    } catch {
      /* ignore */
    }
    const stablePrompt = buildSystemPrompt({
      workspace: workspacePath,
      autoRender: options.auto_render === undefined ? null : Boolean(options.auto_render),
      userInstructions: request.userInstructions ?? null,
      skillsPrompt,
    })
    const config = request.config ?? this.deps.getConfig()
    const fingerprint = makeModelFingerprint({
      protocol: config.protocol,
      model: config.model,
      baseUrl: config.base_url,
      apiKey: config.api_key,
      options,
      prompt: stablePrompt,
      instructions: request.userInstructions ?? null,
    })
    const permission = buildRunPermissionRuntime(
      options,
      workspacePath,
      async (toolName, args, decision) => this.askApproval(toolName, args, decision, session),
    )
    // confirm=false is a real policy change: ASK tools are blocked without a prompt.
    const policyRevision = this.policyRevision(permission) + (options.confirm === false ? ':confirm-off' : '')

    const canWarm =
      session.warm &&
      session.modelFingerprint === fingerprint &&
      session.policyRevision === policyRevision &&
      session.offsets.length > 0 &&
      session.sentThrough === newMessageIndex

    let messages: History[]
    if (canWarm) {
      messages = this.rawHistory(session.transcript.slice(session.sentThrough))
      session.offsets.push(newMessageIndex)
    } else {
      // Reset / cold start: send from the compaction summary cut-off.
      const start = Math.min(session.summaryCutoff, session.transcript.length)
      messages = this.rawHistory(session.transcript.slice(start))
      session.offsets = []
      for (let i = start; i < session.transcript.length; i++) session.offsets.push(i)
    }

    const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const scope = this.scopeFor(runId, wsid, conversationId)
    const packs = inferToolPacksForText(request.text, { basePacks: ['map', 'map_3d'] })
    const optionsForRuntime: RuntimeOptions = {
      temperature: options.temperature as number | undefined,
      max_tokens: options.max_tokens as number | undefined,
      auto_condense: options.auto_condense as boolean | undefined,
      max_consecutive_mistakes: options.max_consecutive_mistakes as number | undefined,
      reasoning_effort: options.reasoning_effort as RuntimeOptions['reasoning_effort'],
      context_window: options.context_window as number | undefined,
    }
    // Strip undefined keys so the fingerprint comparison stays stable.
    for (const k of Object.keys(optionsForRuntime) as Array<keyof RuntimeOptions>) {
      if (optionsForRuntime[k] === undefined) delete optionsForRuntime[k]
    }
    const payload: StartPayload = {
      config,
      options: optionsForRuntime,
      summary: canWarm ? '' : session.summary || '',
      messages,
      tools: manifestToRuntimeTools(TOOL_MANIFEST),
      packs: [...packs],
      limits: {},
      revision: session.revision,
      reset: !canWarm,
      modelFingerprint: fingerprint,
      policyRevision,
      workspaceId: wsid,
      conversationId,
      sessionKey: key,
      systemPrompt: stablePrompt,
      dynamicSystem: [],
      workspacePath,
    }
    const runStore = new RunStore({
      workspacePath: request.workspacePath ?? null,
      runId,
      prompt: request.text,
      model: config.model,
    })
    const runStoreReady = runStore.open()
    const run: ActiveRun = {
      runId, scope, session, request, permission, runStore: runStoreReady ? runStore : null,
      pendingAssistant: null,
      toolArgs: new Map(),
      modelReplyIndex: 0,
      cancelled: false,
      mapChannel: { checked: false, endpoint: null, sent: false, channel: 'legacy' },
      retried: false,
      finalized: false,
      cancelApprovals: new Set(),
      stepCount: 0,
    }
    this.activeRun = run
    if (!runStoreReady) {
      // R05 round-2: contexts may still be writable while .opengis/runs is not —
      // tell the user the run archive is missing instead of degrading silently.
      try {
        this.deps.notifyRenderer('rpc.ui.agent.persistence_error', {
          conversationId,
          error: `运行记录无法写入：${runStore.errorText ?? 'unknown'}`,
        })
      } catch { /* best effort */ }
    }
    session.modelFingerprint = fingerprint
    session.policyRevision = policyRevision
    session.sentThrough = session.transcript.length

    // Send run.start (await the runtime acceptance response).
    try {
      const reply = await this.sendRequest(scope, 'run.start', payload, 120_000) as { ok?: boolean; value?: any; error?: any }
      if (!reply?.ok) {
        const error = reply?.error ?? {}
        if (error.code === 'REVISION_MISMATCH' && !run.retried) {
          run.retried = true
          // Rebuild with the complete archive from the summary cutoff.
          const start = Math.min(session.summaryCutoff, session.transcript.length)
          session.offsets = []
          for (let i = start; i < session.transcript.length; i++) session.offsets.push(i)
          session.warm = false
          const retryPayload: StartPayload = {
            ...payload,
            messages: this.rawHistory(session.transcript.slice(start)),
            reset: true,
            summary: session.summary || '',
          }
          return await this.startRunAfterRetry(run, retryPayload)
        }
        this.failRunBeforeStart(run, `${error.code ?? 'RUN_REFUSED'}: ${error.message ?? 'run.start refused'}`)
        return { accepted: false, error: `${error.code ?? 'RUN_REFUSED'}` }
      }
    } catch (e) {
      this.failRunBeforeStart(run, String(e))
      return { accepted: false, error: String(e) }
    }
    return { accepted: true, runId }
  }

  private async startRunAfterRetry(run: ActiveRun, retryPayload: StartPayload): Promise<HostStartResult> {
    try {
      const reply = await this.sendRequest(run.scope, 'run.start', retryPayload, 120_000) as { ok?: boolean; error?: any }
      if (!reply?.ok) {
        this.failRunBeforeStart(run, String(reply?.error?.message ?? 'run.start refused after retry'))
        return { accepted: false, error: String(reply?.error?.code ?? 'RUN_REFUSED') }
      }
      return { accepted: true, runId: run.runId }
    } catch (e) {
      this.failRunBeforeStart(run, String(e))
      return { accepted: false, error: String(e) }
    }
  }

  private failRunBeforeStart(run: ActiveRun, message: string): void {
    if (run.finalized) return
    run.finalized = true
    try { run.runStore?.close('error', { error: message }) } catch { /* ignore */ }
    this.emitErrorAndTurnEnd(run, message)
    const session = run.session
    session.warm = false
    session.sentThrough = Math.max(0, session.transcript.length - 1)
    if (this.activeRun === run) this.activeRun = null
  }

  /**
   * R03: a runtime generation died unexpectedly.
   * Reject its pending host requests, release the active run (it otherwise
   * blocks every future start with RUN_BUSY), mark all sessions cold.
   */
  handleRuntimeCrash(generation: number, message = 'Pi runtime exited unexpectedly'): void {
    if (generation !== this.generation) return
    for (const [id, pending] of [...this.pendingRequests]) {
      clearTimeout(pending.timer)
      this.pendingRequests.delete(id)
      pending.reject(new Error(`runtime crashed: ${message}`))
    }
    for (const session of this.sessions.values()) session.warm = false
    const run = this.activeRun
    if (!run) return
    if (run.finalized) { this.activeRun = null; return }
    run.finalized = true
    run.cancelled = true
    this.activeRun = null
    if (!run.cancelCleanup) {
      void Promise.resolve().then(() => this.deps.cancelPythonTools?.(run.runId)).catch(() => {})
    }
    try { run.runStore?.close('error', { error: message }) } catch { /* ignore */ }
    // Record the crash into the transcript; an interrupted write/tool may have an
    // unknown effect, so the next turn is told not to blindly replay it.
    this.appendAssistantText(
      run.session,
      `[运行中断] Pi runtime 异常退出（${message}）。之前的工具调用可能已经产生效果但结果未知；请先核实，不要自动重放写操作。`,
    )
    this.emitErrorAndTurnEnd(run, `Pi runtime 异常退出：${message}`)
    this.saveSession(run.session)
    this.onRunFinished?.(run.runId, { status: 'error', error: message })
  }

  // ── Runtime frame handling ─────────────────────────────────────────

  async handleFrame(frame: Frame): Promise<void> {
    // Frames from a previous runtime generation are stale: ignore them so a
    // restarted runtime's events can never touch the new task.
    if (typeof frame.generation === 'number' && frame.generation !== this.generation) return
    if (frame.kind === 'response') {
      const pending = this.pendingRequests.get(frame.requestId)
      if (pending) {
        clearTimeout(pending.timer)
        this.pendingRequests.delete(frame.requestId)
        pending.resolve(frame.payload)
      }
      return
    }
    if (frame.kind === 'event') {
      this.handleEvent(frame)
      return
    }
    if (frame.kind === 'request') {
      await this.handleRuntimeRequest(frame)
    }
  }

  private handleRuntimeRequest(frame: Frame): void {
    const scope: Scope = {
      workspaceId: frame.workspaceId,
      conversationId: frame.conversationId,
      runId: frame.runId,
      generation: frame.generation,
    }
    if (frame.method === 'tool.execute') {
      void this.handleToolExecute(frame, scope)
      return
    }
    if (frame.method === 'map.authorize') {
      void this.handleMapAuthorize(frame, scope)
      return
    }
    if (frame.method === 'tool.authorize') {
      void this.handleToolAuthorize(frame, scope)
      return
    }
    this.respond(scope, frame, { ok: false, error: { code: 'UNSUPPORTED_HOST_REQUEST', message: `host cannot serve ${frame.method}`, retryable: false, effect: 'none' } })
  }

  private async handleToolExecute(frame: Frame, scope: Scope): Promise<void> {
    const payload = frame.payload as { name?: string; args?: Record<string, unknown>; callId?: string }
    const name = String(payload?.name ?? '')
    const args = (payload?.args ?? {}) as Record<string, unknown>
    const callId = String(payload?.callId ?? frame.callId ?? '')
    const respond = (value: unknown) => this.respond(scope, frame, { ok: true, value })
    try {
      let resolved
      try {
        resolved = resolveToolCall(name, args)
      } catch (e) {
        respond({ content: JSON.stringify({ success: false, error: 'invalid_tool_arguments', message: String(e) }), isError: true })
        return
      }
      const run = this.activeRun
      // R01: a tool.execute request is only valid for the currently active run
      // (same runId + generation). No active run = zero execution.
      if (!run || run.finalized || run.cancelled || run.runId !== scope.runId || run.scope.generation !== this.generation) {
        respond({
          content: JSON.stringify({ success: false, error: 'run_not_active', message: 'no matching active run for this tool call' }),
          isError: true,
        })
        return
      }
      const permission = run.permission
      const decision: PermissionDecision = await permission.authorize(resolved.canonicalName, resolved.canonicalArgs)
      // Re-check scope after a possibly long approval wait (cancel included).
      if (this.activeRun !== run || run.finalized || run.cancelled) {
        respond({
          content: JSON.stringify({ success: false, error: 'run_not_active', message: 'run ended while awaiting approval' }),
          isError: true,
        })
        return
      }
      if (permission.policy.enforce && decision.action !== 'allow') {
        respond({
          content: JSON.stringify({
            success: false,
            error: decision.action === 'ask' ? 'permission_required' : 'permission_denied',
            permission: { action: decision.action, reason: decision.reason, rule: decision.rule },
          }),
          isError: true,
        })
        return
      }
      const result = await this.deps.pythonToolCall(resolved.canonicalName, resolved.canonicalArgs, callId, {
        runId: scope.runId,
        workspacePath: run.session.workspacePath,
        conversationId: run.session.conversationId,
        generation: this.generation,
        policyRevision: run.session.policyRevision,
        codeTimeout: typeof run.request.options?.code_timeout === 'number'
          ? (run.request.options.code_timeout as number) : undefined,
      })
      if (resolved.canonicalName === 'map_compose' && !result.isError
          && this.activeRun === run && !run.cancelled && !run.finalized) {
        const content = this.publishCartographyPreview(run, callId, result.content)
        respond({ content, isError: false })
        return
      }
      respond({ content: result.content, isError: result.isError === true })
    } catch (e) {
      respond({ content: JSON.stringify({ success: false, error: 'tool_execution_failed', message: String(e) }), isError: true })
    }
  }

  private publishCartographyPreview(run: ActiveRun, callId: string, content: string): string {
    const workspace = run.session.workspacePath
    if (!workspace) return content
    let result
    try { result = JSON.parse(content) } catch { return content }
    if (typeof result?.preview_path !== 'string') return content
    const previewPath = result.preview_path
    delete result.preview_path
    const base = /^exports\/cartography\/[a-f0-9]{32}\/(?:[0-9]+\/)?preview\.png$/
    if (result.published === true && base.test(previewPath)) {
      const files: { name: string; path: string }[] = []
      for (const path of Object.values(result.outputs ?? {})) {
        if (typeof path !== 'string'
          || !/^exports\/cartography\/[a-f0-9]{32}\/(?:[0-9]+\/)?map(?:-series)?\.(?:png|pdf|tif)$/.test(path)) continue
        const file = { name: path.split('/').pop()!, path: join(workspace, path) }
        files.push(file)
        run.runStore?.recordArtifact({ kind: 'file', path: file.path, title: file.name })
      }
      this.emitPart(run, {
        id: `${run.runId}:cartography:${callId}`, type: 'artifact', status: 'completed',
        run_id: run.runId, call_id: callId, tool: 'map_compose', text: '',
        data: { kind: 'cartography', preview: join(workspace, previewPath), outputs: files },
        created_at: Date.now() / 1000,
      })
    }
    return JSON.stringify(result)
  }

  private async handleToolAuthorize(frame: Frame, scope: Scope): Promise<void> {
    const payload = frame.payload as { name?: string; args?: Record<string, unknown> }
    const run = this.activeRun
    if (!run || run.finalized || run.cancelled || run.runId !== scope.runId || run.scope.generation !== this.generation) {
      this.respond(scope, frame, { ok: false, error: { code: 'RUN_NOT_ACTIVE', message: 'no active run', retryable: false, effect: 'none' } })
      return
    }
    try {
      const decision = await run.permission.authorize(String(payload?.name ?? ''), (payload?.args ?? {}) as Record<string, unknown>)
      if (this.activeRun !== run || run.finalized || run.cancelled) {
        this.respond(scope, frame, { ok: false, error: { code: 'RUN_NOT_ACTIVE', message: 'run ended while awaiting approval', retryable: false, effect: 'none' } })
        return
      }
      this.respond(scope, frame, {
        ok: true,
        value: { action: decision.action, reason: decision.reason, rule: decision.rule, args: payload?.args ?? {} },
      })
    } catch (e) {
      this.respond(scope, frame, { ok: false, error: { code: 'PERMISSION_ERROR', message: String(e), retryable: false, effect: 'none' } })
    }
  }

  private async handleMapAuthorize(frame: Frame, scope: Scope): Promise<void> {
    const payload = frame.payload as { name?: string; args?: Record<string, unknown>; callId?: string }
    const name = String(payload?.name ?? '')
    const args = (payload?.args ?? {}) as Record<string, unknown>
    const run = this.activeRun
    if (!run || run.finalized || run.cancelled || run.runId !== scope.runId || run.scope.generation !== this.generation) {
      this.respond(scope, frame, { ok: false, error: { code: 'RUN_NOT_ACTIVE', message: 'no active run', retryable: false, effect: 'none' } })
      return
    }
    let decision: PermissionDecision
    try {
      decision = await run.permission.authorize(name, args)
      if (this.activeRun !== run || run.finalized || run.cancelled) {
        this.respond(scope, frame, { ok: false, error: { code: 'RUN_NOT_ACTIVE', message: 'run ended while awaiting approval', retryable: false, effect: 'none' } })
        return
      }
    } catch (e) {
      this.respond(scope, frame, { ok: false, error: { code: 'PERMISSION_ERROR', message: String(e), retryable: false, effect: 'none' } })
      return
    }
    const summary = { action: decision.action, reason: decision.reason, rule: decision.rule }
    if (run.permission.policy.enforce && decision.action !== 'allow') {
      this.respond(scope, frame, { ok: true, value: summary as MapAuthorizeValue })
      return
    }
    const channel = await this.ensureMapChannel(run)
    const value: MapAuthorizeValue = {
      action: 'allow',
      args,
      channel: channel.channel,
    }
    if (channel.channel === 'direct' && !channel.sent && channel.endpoint) {
      value.endpoint = channel.endpoint
      channel.sent = true
    }
    if (decision.rule) value.rule = decision.rule
    this.respond(scope, frame, { ok: true, value })
  }

  private async ensureMapChannel(run: ActiveRun): Promise<ActiveRun['mapChannel']> {
    const state = run.mapChannel
    if (state.checked) return state
    state.checked = true
    try {
      const endpoint = await this.deps.requestRenderer('rpc.agent.open_map_channel', {})
      if (endpoint && typeof endpoint === 'object' && typeof (endpoint as any).path === 'string' && typeof (endpoint as any).token === 'string') {
        state.endpoint = endpoint as { path: string; token: string }
        state.channel = 'direct'
      } else {
        state.channel = 'legacy'
      }
    } catch {
      state.channel = 'legacy'
    }
    return state
  }

  private async askApproval(
    toolName: string,
    args: Record<string, unknown>,
    decision: PermissionDecision,
    session: HostSession,
  ): Promise<PermissionDecision> {
    const requestId = randomUUID().replace(/-/g, '')
    const run = this.activeRun
    // NOTE: the request payload must be *returned* from this async closure;
    // assigning it to an outer variable would make Promise.race resolve
    // undefined and turn a user approval into a denial (round-2 regression).
    const request = (async (): Promise<unknown> => {
      if (toolName === 'execute_code') {
        const code = String(args.code ?? '')
        return await this.deps.requestRenderer('rpc.ui.ask.approve_code', {
          request_id: requestId,
          tool_name: toolName,
          run_id: run?.runId ?? 'pending',
          conversation_id: session.conversationId,
          step: 0,
          code,
          risky_operations: [decision.reason || 'permission required'],
          explanation: decision.reason,
          timeout_seconds: 120,
        }).catch(() => ({ approved: false }))
      }
      let preview: string
      try {
        preview = JSON.stringify(args)
        if (preview.length > 2000) preview = preview.slice(0, 2000) + '...(truncated)'
      } catch {
        preview = ''
      }
      return await this.deps.requestRenderer('rpc.ui.ask.confirm', {
        request_id: requestId,
        tool_name: toolName,
        run_id: run?.runId ?? 'pending',
        conversation_id: session.conversationId,
        question: `Allow agent tool call: ${toolName}?`,
        reason: decision.reason || `Agent requests permission for ${toolName}.`,
        arguments_preview: preview,
        rule: decision.rule,
        danger: true,
        timeout_seconds: 120,
      }).catch(() => ({ approved: false }))
    })()

    let cancelAnswer: ((v: unknown) => void) | null = null
    const cancelled = new Promise<unknown>((resolve) => { cancelAnswer = resolve })
    const cancelThis = () => cancelAnswer?.({ approved: false })
    if (run) run.cancelApprovals.add(cancelThis)
    try {
      const answer = await Promise.race([request, cancelled])
      const approved = Boolean((answer as { approved?: boolean } | null)?.approved)
      return approved
        ? { action: 'allow', reason: `Approved by user: ${decision.reason}`, rule: decision.rule }
        : { action: 'deny', reason: `Denied by user: ${decision.reason}`, rule: decision.rule }
    } finally {
      if (run) run.cancelApprovals.delete(cancelThis)
    }
  }

  // ── Agent event handling ───────────────────────────────────────────

  private currentRun(scope: { runId: string }): ActiveRun | null {
    return this.activeRun && this.activeRun.runId === scope.runId ? this.activeRun : null
  }

  private appendAssistantText(session: HostSession, text: string): void {
    session.transcript.push({ role: 'assistant', content: text })
    session.offsets.push(session.transcript.length - 1)
  }

  private recordToolTurn(run: ActiveRun, pending: PendingAssistant): boolean {
    if (pending.results.length < pending.calls.length) return false
    const byId = new Map(pending.results.map((r) => [r.callId, r]))
    const ordered = pending.calls.map((c) => byId.get(c.id))
    if (ordered.some((x) => !x)) return false
    const session = run.session
    session.transcript.push({
      role: 'assistant',
      content: pending.text ?? '',
      tool_calls: pending.calls.map((c) => ({
        id: c.id,
        type: 'function' as const,
        function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) },
      })),
    })
    session.offsets.push(session.transcript.length - 1)
    for (const result of ordered as Array<{ callId: string; name: string; content: string; isError: boolean }>) {
      session.transcript.push({
        role: 'tool',
        tool_call_id: result.callId,
        name: result.name,
        content: result.content,
        isError: result.isError,
        _meta: { had_error: result.isError },
      })
      session.offsets.push(session.transcript.length - 1)
    }
    // R05 checkpoint: persist after each complete paired tool result.
    this.saveSession(session)
    return true
  }

  private handleEvent(frame: Frame): void {
    const run = this.currentRun(frame)
    if (!run) return
    const payload = frame.payload as Record<string, any>
    const scope = run.scope
    const runId = run.runId

    switch (frame.method) {
      case 'model.delta': {
        const text = String(payload.text ?? '')
        if (!text) break
        this.deps.notifyRenderer('chat.message_part', {
          part: {
            id: `${runId}:text:${run.modelReplyIndex}`, type: 'text', status: 'streaming',
            text, tool: '', call_id: '', run_id: runId, conversation_id: run.session.conversationId,
            data: {}, created_at: Date.now() / 1000,
          },
        })
        break
      }
      case 'model.end': {
        const text = String(payload.text ?? '')
        const calls = (payload.calls ?? []) as Array<{ id: string; name: string; arguments: unknown }>
        if (payload.usage) run.runStore?.recordUsage(payload.usage)
        const textId = `${runId}:text:${run.modelReplyIndex++}`
        if (text.trim()) {
          this.emitPart(run, {
            id: textId, type: 'text', status: 'completed', text,
            run_id: runId, tool: '', call_id: '', created_at: Date.now() / 1000,
          })
        }
        if (calls.length > 0) {
          run.pendingAssistant = { text, calls, results: [] }
        } else if (payload.stopReason === 'stop') {
          this.appendAssistantText(run.session, text)
        }
        break
      }
      case 'tool.start': {
        const callId = String(payload.callId ?? '')
        const name = String(payload.name ?? '')
        const args = (payload.args ?? {}) as Record<string, unknown>
        run.toolArgs.set(callId, args)
        this.emitPart(run, {
          id: `${runId}:tool:${callId}`, type: 'tool', status: 'running',
          tool: name, call_id: callId, run_id: runId,
          text: '', data: { name, args, call_id: callId, run_id: runId, args_hidden: name !== 'execute_code' && Object.keys(args).length > 0 },
          created_at: Date.now() / 1000,
        })
        run.runStore?.recordToolCall({ call_id: callId, name, arguments: args, status: 'running', output: '', error: null })
        break
      }
      case 'tool.end': {
        const callId = String(payload.callId ?? '')
        const name = String(payload.name ?? '')
        const content = String(payload.content ?? '')
        const isError = Boolean(payload.isError)
        this.emitPart(run, {
          id: `${runId}:tool:${callId}`, type: 'tool',
          status: isError ? 'failed' : 'completed',
          tool: name, call_id: callId, run_id: runId, text: '',
          data: {
            name, output: content, error: isError ? content : undefined,
            duration_ms: 0, call_id: callId, run_id: runId, metadata: {},
          },
          created_at: Date.now() / 1000,
        })
        run.runStore?.recordToolCall({
          call_id: callId, name, arguments: run.toolArgs.get(callId) ?? {},
          output: content, error: isError ? content : null,
          status: isError ? 'error' : 'completed',
        })
        this.recordArchivedStep(run, name, callId, content, isError)
        if (run.pendingAssistant) {
          run.pendingAssistant.results.push({ callId, name, content, isError })
          if (this.recordToolTurn(run, run.pendingAssistant)) run.pendingAssistant = null
        }
        break
      }
      case 'context.compacted': {
        const cutoff = Number(payload.cutoff ?? -1)
        const summary = String(payload.summary ?? '')
        const rawOffset = run.session.offsets[cutoff]
        if (
          summary.trim() && Number.isFinite(cutoff) &&
          typeof rawOffset === 'number' && rawOffset > run.session.summaryCutoff &&
          rawOffset < run.session.transcript.length &&
          run.session.transcript[rawOffset]?.role !== 'tool'
        ) {
          const prevSummary = run.session.summary
          const prevCutoff = run.session.summaryCutoff
          run.session.summary = summary
          run.session.summaryCutoff = rawOffset
          // R05: do not advance the persisted checkpoint boundary before the save succeeds.
          if (!this.saveSession(run.session)) {
            run.session.summary = prevSummary
            run.session.summaryCutoff = prevCutoff
          }
        }
        break
      }
      case 'input.consumed': {
        const inputId = String(payload.inputId ?? '')
        const text = String(payload.text ?? '')
        run.session.transcript.push({
          role: 'user', content: text,
          _meta: { input_id: inputId, source: payload.mode },
        })
        run.session.offsets.push(run.session.transcript.length - 1)
        // R04: a consumed steer/follow-up invalidates ALL not-yet-answered approvals
        // for this run (old parameters must not execute after a correction).
        for (const cancel of [...run.cancelApprovals]) {
          try { cancel() } catch { /* ignore */ }
        }
        run.cancelApprovals.clear()
        this.deps.notifyRenderer('rpc.ui.agent.input', {
          status: 'consumed', inputId, mode: payload.mode,
        })
        break
      }
      case 'input.withdrawn': {
        this.deps.notifyRenderer('rpc.ui.agent.input', {
          status: 'cancelled', inputId: payload.inputId, mode: payload.mode,
          reason: payload.reason,
        })
        break
      }
      case 'run.finished': {
        void this.finishAfterCleanup(run, payload)
        break
      }
      default:
        break
    }
  }

  /** R05: archive a step (execute_code / run_script_file) and any artifacts it returned. */
  private recordArchivedStep(run: ActiveRun, name: string, callId: string, content: string, isError: boolean): void {
    const args = run.toolArgs.get(callId) ?? {}
    if (name === 'execute_code' || name === 'run_script_file') {
      run.stepCount += 1
      run.runStore?.recordStep({
        step: run.stepCount,
        kind: name,
        code: name === 'execute_code' ? String(args.code ?? '') : String(args.script_path ?? ''),
        output: content,
        error: isError ? content : null,
        script_path: args.script_path ? String(args.script_path) : null,
      })
    }
    if (isError) return // failed calls never produce artifacts
    let data: any = null
    try { data = JSON.parse(content) } catch { data = null }
    if (!data || typeof data !== 'object') return
    // artifact_id is an explicit reference — accept anywhere in the payload.
    const seenIds = new Set<string>()
    const visit = (value: any, depth: number) => {
      if (depth > 4 || !value || typeof value !== 'object') return
      if (Array.isArray(value)) { for (const v of value) visit(v, depth + 1); return }
      if (typeof value.artifact_id === 'string' && value.artifact_id && !seenIds.has(value.artifact_id)) {
        seenIds.add(value.artifact_id)
        run.runStore?.recordArtifact({ id: value.artifact_id, kind: 'artifact', title: value.title ?? name })
      }
      for (const v of Object.values(value)) if (v && typeof v === 'object') visit(v, depth + 1)
    }
    visit(data, 0)
    // R05 round-2: path / layer_id appear in ordinary read results too (get_layer,
    // inspect_dataset ...); only treat them as artifacts for non-read tools.
    if (READ_ONLY_TOOL_NAMES.has(name)) return
    if (typeof data.path === 'string' && data.path) {
      run.runStore?.recordArtifact({ kind: 'file', path: data.path, title: data.title ?? data.name ?? name })
    }
    if (typeof data.layer_id === 'string' && data.layer_id) {
      run.runStore?.recordArtifact({ kind: 'layer', layer_id: data.layer_id, title: data.title ?? data.name ?? data.layer_id })
    }
  }

  private emitPart(run: ActiveRun, part: Record<string, any>): void {
    this.deps.notifyRenderer('chat.message_part', { part: { ...part, conversation_id: run.session.conversationId } })
    try { run.runStore?.recordMessagePart(part) } catch { /* RunStore captures errors */ }
  }

  private emitErrorAndTurnEnd(run: ActiveRun, message: string): void {
    this.emitPart(run, {
      id: `${run.runId}:error`, type: 'error', status: 'failed', text: message,
      run_id: run.runId, tool: '', call_id: '', data: { error: message }, created_at: Date.now() / 1000,
    })
    this.emitTurnEnd(run, 'failed')
  }

  private emitTurnEnd(run: ActiveRun, outcome: string): void {
    const status = outcome === 'success' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'failed'
    this.emitPart(run, {
      id: `${run.runId}:turn:end`, type: 'turn', status, text: '', tool: '',
      call_id: '', run_id: run.runId,
      data: { kind: 'stream_end', run_id: run.runId, outcome },
      created_at: Date.now() / 1000,
    })
  }

  private async finishAfterCleanup(run: ActiveRun, payload: Record<string, any>): Promise<void> {
    const error = run.cancelCleanup ? await run.cancelCleanup : null
    if (error) {
      this.finalizeRun(run, { ...payload, status: 'error', error })
    } else {
      this.finalizeRun(run, payload)
    }
  }

  private finalizeRun(run: ActiveRun, payload: Record<string, any>): void {
    if (run.finalized || this.activeRun !== run) return
    run.finalized = true
    const session = run.session
    try {
      run.runStore?.close(
        payload.status === 'success' ? 'success' : payload.status === 'cancelled' ? 'cancelled' : 'error',
        { error: payload.status === 'error' ? String(payload.error ?? 'run failed') : null,
          finalAnswer: typeof payload.answer === 'string' ? payload.answer : null },
      )
    } catch { /* RunStore captures errors */ }
    const status = String(payload.status ?? 'error')
    if (typeof payload.revision === 'number') session.revision = payload.revision
    session.warm = true
    session.sentThrough = session.transcript.length
    if (status === 'error') {
      const message = String(payload.error ?? 'run failed')
      this.emitErrorAndTurnEnd(run, message)
    } else {
      this.emitTurnEnd(run, status)
    }
    this.saveSession(session)
    this.activeRun = null
    this.onRunFinished?.(run.runId, payload)
  }

  // ── Control (steer/follow-up/withdraw/cancel) ─────────────────────

  /** The active run, only when it belongs to the given conversation (R04). */
  private runForConversation(conversationId?: string | null, runId?: string | null): ActiveRun | null {
    const run = this.activeRun
    if (!run) return null
    if (conversationId && run.session.conversationId !== conversationId) return null
    if (runId && run.runId !== runId) return null
    return run
  }

  sendCancel(reason = 'user', conversationId?: string | null, runId?: string | null): boolean {
    const run = this.runForConversation(conversationId, runId)
    if (!run) return false
    if (run.cancelled) return true
    run.cancelled = true
    // R02: cancel revokes any pending approval immediately so a late "approve"
    // can never start a new tool call for this run.
    for (const cancel of [...run.cancelApprovals]) {
      try { cancel() } catch { /* ignore */ }
    }
    run.cancelApprovals.clear()
    // R02: stop in-flight Python execution (cancel is sticky for this run).
    run.cancelCleanup = Promise.resolve()
      .then(() => this.deps.cancelPythonTools?.(run.runId))
      .then(() => null, (error: unknown) => `无法确认 Python 执行已结束，工具结果未知。 ${String(error)}`)
    void this.sendRequest(run.scope, 'run.cancel', {}, 5000).catch(() => {})
    return true
  }

  sendSteer(inputId: string, text: string, conversationId?: string | null, runId?: string | null): Promise<unknown> {
    const run = this.runForConversation(conversationId, runId)
    if (!run) return Promise.resolve({ ok: false, error: { code: 'RUN_NOT_ACTIVE', message: 'no active run for this conversation' } })
    return this.sendRequest(run.scope, 'agent.steer', { inputId, text }, 5000)
  }

  sendFollowUp(inputId: string, text: string, conversationId?: string | null, runId?: string | null): Promise<unknown> {
    const run = this.runForConversation(conversationId, runId)
    if (!run) return Promise.resolve({ ok: false, error: { code: 'RUN_NOT_ACTIVE', message: 'no active run for this conversation' } })
    return this.sendRequest(run.scope, 'agent.follow_up', { inputId, text }, 5000)
  }

  sendWithdraw(inputId: string, conversationId?: string | null, runId?: string | null): Promise<unknown> {
    const run = this.runForConversation(conversationId, runId)
    if (!run) return Promise.resolve({ ok: false, error: { code: 'RUN_NOT_ACTIVE', message: 'no active run for this conversation' } })
    return this.sendRequest(run.scope, 'input.withdraw', { inputId }, 5000)
  }

  /** Called via the Python→TS callback for inner execute_code tool permissions. */
  async authorizeFromPython(toolName: string, args: Record<string, unknown>): Promise<{ action: string; reason: string; rule: string }> {
    const run = this.activeRun
    if (!run || run.finalized || run.cancelled) return { action: 'deny', reason: 'no active run or run cancelled', rule: 'ts-host' }
    try {
      const decision = await run.permission.authorize(toolName, args)
      // R02 round-2: a delayed inner approval must not allow a cancelled / replaced run.
      if (this.activeRun !== run || run.finalized || run.cancelled) {
        return { action: 'deny', reason: 'run ended while awaiting approval', rule: 'ts-host' }
      }
      return { action: decision.action, reason: decision.reason, rule: decision.rule }
    } catch (e) {
      return { action: 'deny', reason: String(e), rule: 'ts-host' }
    }
  }

  /** R02 round-2: callbacks/notifications are only valid for a live, non-cancelled run. */
  canServeCallbacks(runId: string): boolean {
    const run = this.activeRun
    return !!run && run.runId === runId && !run.finalized && !run.cancelled
  }

  get activeRunId(): string | null {
    return this.activeRun?.runId ?? null
  }

  /** Remove a session (e.g. workspace switch cleanup). */
  dropSession(conversationId: string, workspacePath: string | null): void {
    const key = makeSessionKey(makeWorkspaceId(workspacePath), conversationId)
    this.sessions.delete(key)
  }

  /** Drop warm runtime state so the next start sends the complete archive. */
  invalidateWarm(): void {
    for (const session of this.sessions.values()) {
      session.warm = false
    }
  }
}
