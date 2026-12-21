/**
 * Shared Pi v1 wire contract (host <-> persistent Pi runtime).
 *
 * This file is the TypeScript half of the contract; the Python mirror lives at
 * `python-backend/opengis_backend/agent/runtime_protocol.py`. Both sides
 * validate the same JSON fixtures under
 * `python-backend/tests/contracts/pi-v1/`.
 */

export const PI_PROTOCOL_VERSION = 1 as const

export type Scope = {
  workspaceId: string
  conversationId: string
  runId: string
  generation: number
}

export type FailureEffect = 'none' | 'applied' | 'unknown'

export type Failure = {
  code: string
  message: string
  retryable: boolean
  effect: FailureEffect
  stateLost?: boolean
}

export type Reply<T> = { ok: true; value: T } | { ok: false; error: Failure }

export type FrameKind = 'request' | 'response' | 'event'

export type Frame<T = unknown> = Scope & {
  v: 1
  kind: FrameKind
  method: string
  requestId: string
  seq: number
  callId?: string
  payload: T
}

/** A generation that never matches a live process. */
export const EMPTY_SCOPE: Scope = {
  workspaceId: '',
  conversationId: '',
  runId: '',
  generation: 0,
}

export function emptyScope(): Scope {
  return { ...EMPTY_SCOPE }
}

export function failure(
  code: string,
  message: string,
  options: Partial<Omit<Failure, 'code' | 'message'>> = {},
): Failure {
  return {
    code,
    message,
    retryable: options.retryable ?? false,
    effect: options.effect ?? 'none',
    ...(options.stateLost === undefined ? {} : { stateLost: options.stateLost }),
  }
}

export function okReply<T>(value: T): Reply<T> {
  return { ok: true, value }
}

export function errorReply<T = never>(error: Failure): Reply<T> {
  return { ok: false, error }
}

/** Structural validation only; scope/sequence enforcement is stateful. */
export function isFrame(value: unknown): value is Frame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const f = value as Record<string, unknown>
  return (
    f.v === PI_PROTOCOL_VERSION &&
    (f.kind === 'request' || f.kind === 'response' || f.kind === 'event') &&
    typeof f.method === 'string' &&
    f.method.length > 0 &&
    typeof f.requestId === 'string' &&
    f.requestId.length > 0 &&
    typeof f.seq === 'number' &&
    Number.isInteger(f.seq) &&
    f.seq >= 0 &&
    typeof f.workspaceId === 'string' &&
    typeof f.conversationId === 'string' &&
    typeof f.runId === 'string' &&
    typeof f.generation === 'number' &&
    Number.isInteger(f.generation) &&
    f.generation >= 0 &&
    (f.callId === undefined || typeof f.callId === 'string') &&
    f.payload !== undefined &&
    typeof f.payload === 'object' &&
    f.payload !== null
  )
}

export function validateFrame(value: unknown): { ok: true; frame: Frame } | { ok: false; error: Failure } {
  if (!isFrame(value)) {
    const version = (value as { v?: unknown } | null)?.v
    if (version !== undefined && version !== PI_PROTOCOL_VERSION) {
      return {
        ok: false,
        error: failure('PROTOCOL_VERSION_MISMATCH', `unsupported protocol version: ${String(version)}`),
      }
    }
    return { ok: false, error: failure('INVALID_FRAME', 'frame failed structural validation') }
  }
  return { ok: true, frame: value }
}

export function isReply(payload: unknown): payload is Reply<unknown> {
  if (!payload || typeof payload !== 'object') return false
  const r = payload as Record<string, unknown>
  if (r.ok === true) return 'value' in r
  if (r.ok === false) {
    const e = r.error as Record<string, unknown> | undefined
    return (
      !!e &&
      typeof e.code === 'string' &&
      typeof e.message === 'string' &&
      typeof e.retryable === 'boolean' &&
      (e.effect === 'none' || e.effect === 'applied' || e.effect === 'unknown')
    )
  }
  return false
}

/** Validate that a reply belongs to the same scope as its request. */
export function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.conversationId === b.conversationId &&
    a.runId === b.runId &&
    a.generation === b.generation
  )
}

// ── Methods (fixed strings; model input can never choose these) ──────────

export const HOST_TO_RUNTIME = {
  runStart: 'run.start',
  runCancel: 'run.cancel',
  steer: 'agent.steer',
  followUp: 'agent.follow_up',
  withdraw: 'input.withdraw',
  shutdown: 'shutdown',
} as const

export const RUNTIME_TO_HOST = {
  toolExecute: 'tool.execute',
  mapAuthorize: 'map.authorize',
  mapOpen: 'map.open_channel',
} as const

export const RUNTIME_EVENTS = {
  ready: 'runtime.ready',
  runAccepted: 'run.accepted',
  modelStart: 'model.start',
  modelDelta: 'model.delta',
  modelEnd: 'model.end',
  toolStart: 'tool.start',
  toolEnd: 'tool.end',
  mapApplied: 'map.applied',
  compacted: 'context.compacted',
  inputConsumed: 'input.consumed',
  inputWithdrawn: 'input.withdrawn',
  runFinished: 'run.finished',
} as const

/** Every method that a peer is allowed to send. Anything else is rejected. */
export const ALLOWED_METHODS: ReadonlySet<string> = new Set([
  ...Object.values(HOST_TO_RUNTIME),
  ...Object.values(RUNTIME_TO_HOST),
  ...Object.values(RUNTIME_EVENTS),
])

export type History = {
  role: string
  content: string
  name?: string
  isError?: boolean
  tool_call_id?: string
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  /** Archive index in the Python ContextManager (host-internal, opaque to Pi). */
  offset?: number
  /** Set for steer / follow-up inputs so consumption can be confirmed. */
  inputId?: string
}

export type ToolSchema = {
  pack: string
  name: string
  description: string
  parameters: object
}

export type RuntimeConfig = {
  protocol: string
  model: string
  base_url: string
  api_key: string
}

export type RuntimeOptions = {
  temperature?: number
  max_tokens?: number
  auto_condense?: boolean
  max_consecutive_mistakes?: number
  reasoning_effort?: 'low' | 'medium' | 'high'
  /** Explicit context window for custom endpoints (validated host-side). */
  context_window?: number
}

export type RuntimeLimits = {
  max_provider_turns?: number
  max_tool_steps?: number
  max_code_steps?: number
}

export type StartPayload = {
  config: RuntimeConfig
  options?: RuntimeOptions
  summary?: string
  messages: History[]
  tools: ToolSchema[]
  packs: string[]
  limits: RuntimeLimits
  /** Host-committed revision this delta builds on. */
  revision: number
  /** True = rebuild session state from the full history in ``messages``. */
  reset: boolean
  modelFingerprint: string
  policyRevision: string
  workspaceId: string
  conversationId: string
  sessionKey: string
  /** The last message(s) the host added since the last committed revision. */
  newMessageCount?: number
  /** Extra stable system sections the host wants merged (already in messages). */
  contextWindow?: number
  /** Stable system prompt (host separates it from the conversation messages). */
  systemPrompt?: string
  /** Normalized workspace path for TS-native file/map tools (never credentials). */
  workspacePath?: string | null
  /** Per-turn dynamic system sections (project memory, confirmations...). */
  dynamicSystem?: string[]
}

export type RunFinishedPayload = {
  status: 'success' | 'error' | 'cancelled'
  answer?: string
  error?: string
  revision: number
  /** Number of transcript messages after this run (for offset reconciliation). */
  transcriptLength?: number
  usage?: unknown
}

export type CheckpointPayload = {
  summary: string
  /** Index into the session transcript (not a provider message offset). */
  cutoff: number
  usage?: unknown
}

export type ToolRequestPayload = {
  name: string
  args: Record<string, unknown>
  callId: string
}

export type ToolReplyValue = {
  content: string
  isError?: boolean
  metadata?: Record<string, unknown>
  truncated?: boolean
}

export type MapAuthorizePayload = {
  name: string
  args: Record<string, unknown>
  callId: string
}

export type MapAuthorizeValue = {
  action: 'allow' | 'ask' | 'deny'
  reason?: string
  rule?: string
  endpoint?: { path: string; token: string } | null
  channel?: 'direct' | 'legacy'
  args?: Record<string, unknown>
  authorization?: string
}

export type MapOpenValue = { endpoint: { path: string; token: string } | null }

export type InputPayload = {
  inputId: string
  text: string
  expectedRevision?: number
}

export type InputConsumedPayload = {
  inputId: string
  mode: 'steer' | 'follow_up'
  text: string
}
