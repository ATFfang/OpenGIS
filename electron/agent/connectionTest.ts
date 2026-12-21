/** Lightweight "test connection" using the same Pi SDK providers as chat. */
import { Agent } from '@earendil-works/pi-agent-core'
import { buildModel, streamForModel } from './modelAdapter.ts'
import type { RuntimeConfig } from './protocol.ts'

export async function testModelConnection(config: RuntimeConfig): Promise<{ ok: boolean; error?: string }> {
  if (!config.api_key) return { ok: false, error: 'API key is required' }
  try {
    const built = await buildModel(config, {})
    const streamFn = streamForModel(built.model, config, {}, built.claude)
    const agent = new Agent({
      initialState: {
        model: built.model,
        messages: [],
        thinkingLevel: 'off',
        systemPrompt: 'You are a connection test. Reply with OK.',
        tools: [],
      },
      streamFn,
    })
    await agent.prompt('Say OK')
    if (agent.state.errorMessage) return { ok: false, error: agent.state.errorMessage }
    const last = agent.state.messages.at(-1) as
      | { role?: string; content?: Array<{ type?: string; text?: string }> }
      | undefined
    const text = (last?.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('')
    if (!text) return { ok: false, error: 'Empty response from LLM' }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) }
  }
}
