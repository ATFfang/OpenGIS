/** Identity helpers ported from Python pi_runtime.py (workspaceId, sessionKey, modelFingerprint). */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function workspaceId(workspacePath: string | null | undefined): string {
  if (!workspacePath) return 'window'
  let normalized: string
  try {
    normalized = resolve(workspacePath)
  } catch {
    normalized = String(workspacePath)
  }
  return 'ws_' + sha256(normalized).slice(0, 16)
}

export function sessionKey(workspaceIdValue: string, conversationId: string): string {
  return `${workspaceIdValue}::${conversationId}`
}

export function modelFingerprint(input: {
  protocol: string
  model: string
  baseUrl: string
  apiKey: string
  options: Record<string, unknown>
  prompt: string
  instructions: string | null
}): string {
  const relevant: Record<string, unknown> = {}
  for (const key of ['temperature', 'max_tokens', 'reasoning_effort', 'auto_condense', 'context_window', 'max_consecutive_mistakes']) {
    if (key in input.options) relevant[key] = input.options[key]
  }
  const material = {
    protocol: input.protocol,
    model: input.model,
    base_url: input.baseUrl,
    api_key_sha256: sha256(input.apiKey || ''),
    options: relevant,
    prompt_sha256: sha256(input.prompt || ''),
    instructions_sha256: sha256(input.instructions || ''),
  }
  return sha256(JSON.stringify(material))
}
