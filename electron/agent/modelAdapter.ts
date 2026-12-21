/** Provider/model construction shared by the Pi entries (T2/T6). */
import type { Api, Model } from '@earendil-works/pi-ai'
import { streamSimple as openai } from '@earendil-works/pi-ai/api/openai-completions'
import { streamSimple as anthropic } from '@earendil-works/pi-ai/api/anthropic-messages'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { RuntimeConfig, RuntimeOptions } from './protocol.ts'

export type BuiltModel = {
  model: Model<Api>
  claude: boolean
  /** True when contextWindow came from the catalog or an explicit setting. */
  contextWindowKnown: boolean
  contextWindowEstimated: boolean
}

const FALLBACK_CONTEXT_WINDOW = 128000
const MIN_CONTEXT_WINDOW = 1024

/**
 * Build a pi-ai model without replacing the custom endpoint or sending
 * credentials elsewhere. An explicit `options.context_window` overrides the
 * catalog value for custom endpoints (validated: positive integer, and the
 * output budget is kept inside it).
 */
export async function buildModel(
  config: RuntimeConfig,
  preferences: RuntimeOptions = {},
): Promise<BuiltModel> {
  const claude = config.protocol === 'anthropic'
  const id = config.model.replace(/^(openai|anthropic)\//, '')
  const provider = claude
    ? 'anthropic'
    : id.startsWith('deepseek-')
      ? 'deepseek'
      : 'openai'
  const { getBuiltinModels } = await import('@earendil-works/pi-ai/providers/all')
  const catalog = getBuiltinModels(provider).find((m) => m.id === id) as
    | (Model<Api> & { reasoning?: boolean; thinkingLevelMap?: unknown })
    | undefined
  const explicit = preferences.context_window
  const explicitValid =
    typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= MIN_CONTEXT_WINDOW
  const contextWindow = explicitValid
    ? (explicit as number)
    : (catalog?.contextWindow ?? FALLBACK_CONTEXT_WINDOW)
  let maxTokens = catalog?.maxTokens ?? preferences.max_tokens ?? 8192
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) maxTokens = 8192
  // Never let the declared output budget exceed (or consume) the window.
  if (maxTokens >= contextWindow) {
    maxTokens = Math.max(1, Math.floor(contextWindow / 4))
  }
  const model: Model<Api> = {
    id,
    name: id,
    api: claude ? 'anthropic-messages' : 'openai-completions',
    provider: config.protocol,
    baseUrl:
      config.base_url.trim().replace(/\/+$/, '') ||
      (claude ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'),
    input: ['text'],
    reasoning: catalog?.reasoning ?? false,
    thinkingLevelMap: catalog?.thinkingLevelMap,
    contextWindow,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  return {
    model,
    claude,
    contextWindowKnown: Boolean(catalog?.contextWindow) || explicitValid,
    contextWindowEstimated: !catalog?.contextWindow && !explicitValid,
  }
}

export function streamForModel(
  model: Model<Api>,
  config: RuntimeConfig,
  preferences: RuntimeOptions,
  claude: boolean,
): StreamFn {
  return (_model, context, options) => {
    const opts = {
      ...options,
      apiKey: config.api_key || 'local',
      timeoutMs: 180000,
      temperature: model.reasoning ? undefined : preferences.temperature,
      maxTokens: Math.min(preferences.max_tokens ?? 8192, model.maxTokens),
    }
    return claude
      ? anthropic(model as Model<'anthropic-messages'>, context, opts)
      : openai(model as Model<'openai-completions'>, context, opts)
  }
}

export { FALLBACK_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW }
