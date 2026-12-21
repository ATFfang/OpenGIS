/**
 * Renderer-side bridge for the TS agent host (Main-owned Pi runtime).
 *
 * - `installPiHostBridge()` serves Main→renderer requests (approval UI, map
 *   channel endpoint) by reusing the existing registered RPC handlers.
 * - control reply normalization helpers for steer/follow-up/withdraw.
 */
import { ALL_HANDLER_GROUPS } from '@/services/rpc/handlers/register'

export type PiControlResult = { ok: boolean; status?: string; error?: string; input_id?: string }

export function normalizePiControlReply(reply: unknown): PiControlResult {
  const r = (reply ?? {}) as { ok?: boolean; value?: any; error?: any }
  if (r.ok === true) {
    const value = r.value ?? {}
    return { ok: true, status: 'queued', input_id: value.input_id }
  }
  const err = r.error ?? {}
  const code = typeof err === 'string' ? err : (err.code ?? 'UNKNOWN')
  return {
    ok: false,
    status: code === 'RUN_NOT_ACTIVE' ? 'not_active' : 'error',
    error: code,
  }
}

export function piHostAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.electronAPI?.piStartRun)
}

/** Register the Main→renderer request dispatcher once. Returns an unsubscribe fn. */
export function installPiHostBridge(): (() => void) | null {
  if (typeof window === 'undefined' || !window.electronAPI?.onPiRequest) return null
  return window.electronAPI.onPiRequest(async (method: string, params: any) => {
    for (const group of Object.values(ALL_HANDLER_GROUPS)) {
      const handler = (group as Record<string, unknown>)[method]
      if (typeof handler === 'function') {
        return await (handler as (p: any) => unknown)(params)
      }
    }
    throw new Error(`No renderer handler for ${method}`)
  })
}

export async function piStartRun(request: Record<string, unknown>): Promise<{ accepted: boolean; runId?: string; error?: string }> {
  return window.electronAPI!.piStartRun(request)
}

export async function piControl(
  mode: 'steer' | 'follow_up', inputId: string, text: string, conversationId?: string, runId?: string,
): Promise<PiControlResult> {
  const api = window.electronAPI
  if (!api) return { ok: false, status: 'error', error: 'NO_ELECTRON_API' }
  try {
    const reply = mode === 'steer'
      ? await api.piSteer(inputId, text, conversationId, runId)
      : await api.piFollowUp(inputId, text, conversationId, runId)
    return normalizePiControlReply(reply)
  } catch (e: any) {
    return { ok: false, status: 'error', error: String(e?.message ?? e) }
  }
}

export async function piWithdraw(inputId: string, conversationId?: string, runId?: string): Promise<boolean> {
  const api = window.electronAPI
  if (!api) return false
  try {
    const reply = (await api.piWithdraw(inputId, conversationId, runId)) as any
    if (reply?.ok === true) return Boolean(reply.value?.withdrawn)
    if (reply?.withdrawn !== undefined) return Boolean(reply.withdrawn)
    return false
  } catch {
    return false
  }
}

export async function piCancel(conversationId?: string, runId?: string): Promise<boolean> {
  const api = window.electronAPI
  if (!api) return false
  try {
    const result = await api.piCancel(conversationId, runId)
    return Boolean(result?.cancelled)
  } catch {
    return false
  }
}
