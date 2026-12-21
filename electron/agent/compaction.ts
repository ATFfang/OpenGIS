import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core'
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate'
import type { Api, Model, Usage, Message } from '@earendil-works/pi-ai'

type Checkpoint = { text: string; cutoff: number; usage: Usage }

function _textOf(message: AgentMessage): string | null {
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && (part as { type?: string }).type === 'text' ? (part as { text?: string }).text ?? '' : ''))
      .join('')
  }
  return null
}

function _shrinkText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.6)
  const tail = Math.max(0, maxChars - head)
  return (
    text.slice(0, head) +
    `\n...[OpenGIS: truncated ${text.length - head - tail} chars to fit the context window]...\n` +
    (tail > 0 ? text.slice(-tail) : '')
  )
}

function _capMessage(message: AgentMessage, maxChars: number): { message: AgentMessage; changed: boolean } {
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string' && content.length > maxChars) {
    return { message: { ...(message as object), content: _shrinkText(content, maxChars) } as AgentMessage, changed: true }
  }
  if (Array.isArray(content)) {
    let changed = false
    const next = content.map((part) => {
      if (part && (part as { type?: string }).type === 'text') {
        const text = (part as { text?: string }).text ?? ''
        if (text.length > maxChars) {
          changed = true
          return { ...(part as object), text: _shrinkText(text, maxChars) }
        }
      }
      return part
    })
    if (changed) return { message: { ...(message as object), content: next } as AgentMessage, changed }
  }
  return { message, changed: false }
}


// Pi keeps the original transcript. transformContext runs before *each*
// inference, including the next step after a large GIS tool result.
export function piCompaction(
  model: Model<Api>,
  apiKey: string,
  stream: StreamFn,
  previous: string,
  enabled: boolean,
  checkpoint: (value: Checkpoint) => void,
) {
  let cutoff = 0
  let summary = previous
  let checkpointTime = Date.now()
  return async (
    messages: AgentMessage[],
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> => {
    // Pi also records tool declarations and pack changes as system messages.
    // Preserve them, but never count them as persisted conversation entries.
    const system = messages.filter((m) => m.role === 'system')
    const transcript = messages.filter((m) => m.role !== 'system')
    const live = transcript.slice(cutoff)
    const project = (): AgentMessage[] =>
      summary
        ? [
            ...system,
            {
              role: 'user',
              content: '[Earlier conversation summary]\n' + summary,
              timestamp: checkpointTime,
            },
            ...transcript.slice(cutoff),
          ]
        : messages
    const current = project()
    if (!enabled) return current
    const { tokens } = estimateContextTokens(
      current.filter(
        (m): m is Message =>
          m.role === 'system' ||
          m.role === 'user' ||
          m.role === 'assistant' ||
          m.role === 'toolResult',
      ),
    )
    // The CLI SDK stays off the startup path for short conversations.
    if (tokens < model.contextWindow / 2) return current

    // Last-resort bounded recovery for a single oversized entry when no legal
    // split point exists. We never silently drop user input: content is
    // truncated with an explicit marker and only as much as needed.
    const fitOversized = (): AgentMessage[] | null => {
      let working = project()
      for (let attempt = 0; attempt < 8; attempt++) {
        const sized = estimateContextTokens(working.filter(
          (m): m is Message => m.role === 'system' || m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult',
        )).tokens
        if (sized <= model.contextWindow * 0.8) return working
        let largestIndex = -1
        let largestLength = 0
        working.forEach((message, index) => {
          const text = _textOf(message)
          if (text && text.length > largestLength) {
            largestLength = text.length
            largestIndex = index
          }
        })
        if (largestIndex < 0 || largestLength < 200) break
        const nextLimit = Math.max(200, Math.floor(largestLength * 0.5))
        working = working.map((message, index) =>
          index === largestIndex ? _capMessage(message, nextLimit).message : message,
        )
      }
      return null
    }

    const pi = await import('@earendil-works/pi-coding-agent')
    const settings = {
      ...pi.DEFAULT_COMPACTION_SETTINGS,
      reserveTokens: Math.min(
        pi.DEFAULT_COMPACTION_SETTINGS.reserveTokens,
        Math.floor(model.contextWindow / 3),
      ),
      keepRecentTokens: Math.min(
        pi.DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
        Math.floor(model.contextWindow / 4),
      ),
    }
    if (!pi.shouldCompact(tokens, model.contextWindow, settings)) {
      if (tokens > model.contextWindow) {
        const fitted = fitOversized()
        if (fitted) return fitted
        throw new Error(
          'CONTEXT_TOO_LARGE: the request does not fit the model context window and no legal compaction split was found. Reduce the input or raise the context window setting.',
        )
      }
      return project()
    }
    const entries = live.map((message, i) => ({
      type: 'message' as const,
      id: String(i),
      parentId: i ? String(i - 1) : null,
      timestamp: new Date(message.timestamp).toISOString(),
      message,
    }))
    const { firstKeptEntryIndex: cut } = pi.findCutPoint(
      entries,
      0,
      entries.length,
      settings.keepRecentTokens,
    )
    if (!cut) {
      const fitted = fitOversized()
      if (fitted) return fitted
      throw new Error(
        'CONTEXT_TOO_LARGE: no legal compaction cut point exists and the request still exceeds the context window. Reduce the input or raise the context window setting.',
      )
    }
    let summaryResult: { text: string; usage: Usage }
    try {
      summaryResult = await pi.generateSummaryWithUsage(
        live.slice(0, cut),
        model,
        settings.reserveTokens,
        apiKey,
        undefined,
        signal,
        'Preserve GIS layer IDs, paths, CRS, active constraints, tool failures and outstanding user requests.',
        summary || undefined,
        undefined,
        stream,
      )
    } catch (error) {
      // Never advance the cursor when the summary request fails/cancels.
      if (signal?.aborted) throw error
      throw new Error(`CONTEXT_COMPACTION_FAILED: ${String(error)}`)
    }
    const { text, usage } = summaryResult
    signal?.throwIfAborted()
    if (!text.trim()) {
      // An empty summary is a failure, not a checkpoint.
      throw new Error('CONTEXT_COMPACTION_FAILED: Pi returned an empty context summary')
    }
    cutoff += cut
    summary = text
    checkpointTime = Date.now()
    checkpoint({ cutoff, text, usage })
    return project()
  }
}
