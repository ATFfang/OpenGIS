/**
 * R01: per-call authorization for the TS host → Python executor channel.
 *
 * The HMAC secret is the executor-only token (injected into the Python
 * process env by Main; never exposed to the renderer/model/scripts/logs).
 * The signed material binds: runId, generation, callId, canonical tool name,
 * policyRevision, args digest, issuedAt and expiresAt.
 */
import { createHash, createHmac } from 'node:crypto'

export type ExecutionAuth = {
  callId: string
  runId: string
  generation: number
  name: string
  policyRevision: string
  argsDigest: string
  argsJson: string
  issuedAt: number
  expiresAt: number
  workspacePath: string | null
  conversationId: string | null
  signature: string
}

export function buildExecutionAuth(input: {
  secret: string
  callId: string
  runId: string
  generation: number
  name: string
  args: Record<string, unknown>
  policyRevision: string
  workspacePath?: string | null
  conversationId?: string | null
  ttlSeconds?: number
  nowMs?: number
}): ExecutionAuth {
  const argsJson = JSON.stringify(input.args ?? {})
  const argsDigest = createHash('sha256').update(argsJson).digest('hex')
  const issuedAt = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const expiresAt = issuedAt + Math.max(1, Math.floor(input.ttlSeconds ?? 120))
  const workspacePath = input.workspacePath ?? null
  const conversationId = input.conversationId ?? null
  const material = [
    input.runId, String(input.generation), input.callId, input.name,
    input.policyRevision, argsDigest, String(issuedAt), String(expiresAt),
    workspacePath ?? '', conversationId ?? '',
  ].join('|')
  const signature = createHmac('sha256', input.secret).update(material).digest('hex')
  return {
    callId: input.callId, runId: input.runId, generation: input.generation, name: input.name,
    policyRevision: input.policyRevision, argsDigest, argsJson, issuedAt, expiresAt,
    workspacePath, conversationId, signature,
  }
}
