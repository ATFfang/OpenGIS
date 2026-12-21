import type { ModelPreset } from '@/stores/settingsStore'
import { PROVIDERS, type ProviderConfig } from './providerMap'

export type ModelConnection = Pick<ModelPreset, 'protocol' | 'modelName' | 'apiKey' | 'baseURL'>
export type ConnectionDraft = ModelConnection & { name: string; templateId: string }

export function normalizeConnection(connection: ModelConnection): ModelConnection {
  return {
    protocol: connection.protocol,
    baseURL: connection.baseURL.trim().replace(/\/+$/, ''),
    modelName: connection.modelName.trim(),
    apiKey: connection.apiKey.trim(),
  }
}

export function sameEndpoint(a: ModelConnection, b: ModelConnection): boolean {
  const left = normalizeConnection(a)
  const right = normalizeConnection(b)
  return left.protocol === right.protocol && left.baseURL === right.baseURL
}

export function sameConnection(a: ModelConnection, b: ModelConnection): boolean {
  const left = normalizeConnection(a)
  const right = normalizeConnection(b)
  return sameEndpoint(left, right) && left.modelName === right.modelName && left.apiKey === right.apiKey
}

export function matchProvider(connection: ModelConnection): ProviderConfig | undefined {
  const normalized = normalizeConnection(connection)
  if (!normalized.baseURL) return PROVIDERS.find(provider => provider.id === normalized.protocol)
  return PROVIDERS.find(provider => provider.baseURL && sameEndpoint(normalized, providerConnection(provider)))
}

export function providerConnection(provider?: ProviderConfig): ModelConnection {
  return {
    protocol: provider?.protocol ?? 'openai', baseURL: provider?.baseURL ?? '',
    modelName: provider?.defaultModel ?? '', apiKey: '',
  }
}

export function newConnectionDraft(provider?: ProviderConfig): ConnectionDraft {
  return { ...providerConnection(provider), name: provider?.label ?? '', templateId: provider?.id ?? 'custom' }
}

function parsedEndpoint(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return
    return url
  } catch {
    return undefined
  }
}

export function isLocalConnection(value: string): boolean {
  const hostname = parsedEndpoint(value)?.hostname.toLowerCase()
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

export type ConnectionIssue = 'invalidEndpoint' | 'modelRequired' | 'keyRequired'

export function validateConnection(connection: ModelConnection, requireEndpoint = false): ConnectionIssue | undefined {
  const normalized = normalizeConnection(connection)
  if ((requireEndpoint || normalized.baseURL) && !parsedEndpoint(normalized.baseURL)) return 'invalidEndpoint'
  if (!normalized.modelName) return 'modelRequired'
  if (!normalized.apiKey && !isLocalConnection(normalized.baseURL)) return 'keyRequired'
}
