/** Persistent Pi session bookkeeping: identity, LRU and TTL (T2). */
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { BuiltModel } from './modelAdapter.ts'

export type CompactionTransform = (
  messages: AgentMessage[],
  signal?: AbortSignal,
) => Promise<AgentMessage[]>

export type SessionRecord = {
  key: string
  workspaceId: string
  conversationId: string
  revision: number
  modelFingerprint: string
  policyRevision: string
  agent: Agent
  activeRunId: string | null
  lastUsed: number
  createdAt: number
  transform: CompactionTransform
  /** Model metadata built for this session's fingerprint. */
  modelInfo: BuiltModel
  /** Rebuilds the provider stream for this session's config. */
  streamFactory: () => StreamFn
}

export const SESSION_TTL_MS = 15 * 60 * 1000
export const MAX_IDLE_SESSIONS = 8

/**
 * In-memory session cache. Running sessions are never evicted passively.
 * Session keys include the workspace id so two projects with the same
 * conversation id can never share a context.
 */
export class SessionManager {
  private sessions = new Map<string, SessionRecord>()
  readonly maxIdle: number
  readonly ttlMs: number
  private readonly clock: () => number

  constructor(options: { maxIdle?: number; ttlMs?: number; clock?: () => number } = {}) {
    this.maxIdle = options.maxIdle ?? MAX_IDLE_SESSIONS
    this.ttlMs = options.ttlMs ?? SESSION_TTL_MS
    this.clock = options.clock ?? Date.now
  }

  get size(): number {
    return this.sessions.size
  }

  get(key: string): SessionRecord | undefined {
    const session = this.sessions.get(key)
    if (!session) return undefined
    if (session.activeRunId) return session
    if (this.clock() - session.lastUsed > this.ttlMs) {
      this.delete(key)
      return undefined
    }
    return session
  }

  /** Insert/refresh a session, then enforce the idle cap via LRU. */
  set(record: SessionRecord): void {
    const existing = this.sessions.get(record.key)
    if (existing && existing.activeRunId && existing !== record) {
      throw new Error('Cannot replace an active Pi session')
    }
    // Map preserves insertion order: re-inserting makes this the most recent.
    this.sessions.delete(record.key)
    this.sessions.set(record.key, record)
    this.enforce()
  }

  delete(key: string): boolean {
    const session = this.sessions.get(key)
    if (session?.activeRunId) return false
    return this.sessions.delete(key)
  }

  touch(session: SessionRecord): void {
    session.lastUsed = this.clock()
    if (this.sessions.get(session.key) === session) {
      this.sessions.delete(session.key)
      this.sessions.set(session.key, session)
    }
  }

  values(): SessionRecord[] {
    return [...this.sessions.values()]
  }

  keys(): string[] {
    return [...this.sessions.keys()]
  }

  /** Expire idle sessions. Returns how many were evicted. */
  sweep(): number {
    const now = this.clock()
    let removed = 0
    for (const [key, session] of [...this.sessions]) {
      if (session.activeRunId) continue
      if (now - session.lastUsed > this.ttlMs) {
        this.sessions.delete(key)
        removed += 1
      }
    }
    return removed
  }

  private enforce(): void {
    const now = this.clock()
    for (const [key, session] of [...this.sessions]) {
      if (!session.activeRunId && now - session.lastUsed > this.ttlMs) this.sessions.delete(key)
    }
    while (this.sessions.size > this.maxIdle) {
      // Oldest idle (Map insertion order is recency order because of touch()).
      const victim = [...this.sessions.values()].find((s) => !s.activeRunId)
      if (!victim) break
      this.sessions.delete(victim.key)
    }
  }

  clear(): void {
    this.sessions.clear()
  }
}
