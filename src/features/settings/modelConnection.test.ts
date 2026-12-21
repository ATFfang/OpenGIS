import { describe, expect, it } from 'vitest'
import { matchProvider, newConnectionDraft, sameConnection, sameEndpoint, validateConnection } from './modelConnection'
import { PROVIDERS } from './providerMap'

describe('provider connections', () => {
  it('fills a template without inheriting credentials from another provider', () => {
    const openai = PROVIDERS.find(provider => provider.id === 'openai')!
    const deepseek = PROVIDERS.find(provider => provider.id === 'deepseek')!
    const original = { ...newConnectionDraft(openai), apiKey: 'previous-credential' }
    const next = newConnectionDraft(deepseek)
    expect(next).toMatchObject({ baseURL: deepseek.baseURL, modelName: deepseek.defaultModel, apiKey: '' })
    expect(sameEndpoint(original, next)).toBe(false)
    expect(validateConnection(next, true)).toBe('keyRequired')
  })

  it('recognizes normalized endpoints only when the protocol also matches', () => {
    const connection = { ...newConnectionDraft(PROVIDERS[0]), apiKey: 'fixture' }
    expect(matchProvider({ ...connection, baseURL: ` ${connection.baseURL}/ ` })?.id).toBe('openai')
    expect(matchProvider({ ...connection, protocol: 'anthropic' })).toBeUndefined()
    expect(sameConnection(connection, { ...connection, modelName: 'other' })).toBe(false)
  })

  it('allows keyless loopback and rejects unsupported URLs and incomplete drafts', () => {
    const local = { ...newConnectionDraft(), baseURL: 'http://localhost:11434/v1', modelName: 'local-model' }
    expect(validateConnection(local, true)).toBeUndefined()
    expect(validateConnection({ ...local, baseURL: 'http://localhost.example/v1' }, true)).toBe('keyRequired')
    expect(validateConnection({ ...local, baseURL: 'https://secret@host.example/v1' }, true)).toBe('invalidEndpoint')
    expect(validateConnection({ ...local, modelName: '' }, true)).toBe('modelRequired')
  })
})
