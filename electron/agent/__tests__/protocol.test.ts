import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  PI_PROTOCOL_VERSION,
  validateFrame,
  isReply,
  isFrame,
  sameScope,
  type Scope,
} from '../protocol.ts'
import { SessionManager, type SessionRecord } from '../sessionManager.ts'
import { createToolSet, CORE_TOOL_NAMES } from '../toolRegistry.ts'
import {
  NATIVE_MAP_METHODS,
  NATIVE_MAP_TOOL_NAMES,
  boundMapResult,
  mapMethodForTool,
  validateToolArgs,
} from '../tools/map/mapTools.ts'

const CONTRACTS = join(process.cwd(), 'python-backend', 'tests', 'contracts', 'pi-v1')

describe('Pi v1 shared protocol contract', () => {
  const invalid: Record<string, string> = {
    'invalid_version.json': 'PROTOCOL_VERSION_MISMATCH',
    'invalid_missing_scope.json': 'INVALID_FRAME',
    'invalid_seq.json': 'INVALID_FRAME',
    'invalid_kind.json': 'INVALID_FRAME',
  }

  it('validates every valid fixture', () => {
    for (const name of readdirSync(CONTRACTS)) {
      if (!name.startsWith('valid_')) continue
      const frame = JSON.parse(readFileSync(join(CONTRACTS, name), 'utf8'))
      expect(isFrame(frame), name).toBe(true)
      const checked = validateFrame(frame)
      expect(checked.ok, name).toBe(true)
    }
  })

  it('rejects invalid fixtures with a coded failure', () => {
    for (const [name, code] of Object.entries(invalid)) {
      const frame = JSON.parse(readFileSync(join(CONTRACTS, name), 'utf8'))
      const checked = validateFrame(frame)
      expect(checked.ok, name).toBe(false)
      if (!checked.ok) expect(checked.error.code, name).toBe(code)
    }
    const unknown = JSON.parse(readFileSync(join(CONTRACTS, 'unknown_method.json'), 'utf8'))
    expect(validateFrame(unknown).ok).toBe(true) // structural; dispatch rejects the method
    expect(PI_PROTOCOL_VERSION).toBe(1)
  })

  it('validates replies and scopes', () => {
    const valid = JSON.parse(readFileSync(join(CONTRACTS, 'valid_response_tool.json'), 'utf8'))
    expect(isReply(valid.payload)).toBe(true)
    const invalid = JSON.parse(readFileSync(join(CONTRACTS, 'invalid_reply.json'), 'utf8'))
    expect(isReply(invalid.payload)).toBe(false)
    const a: Scope = { workspaceId: 'w', conversationId: 'c', runId: 'r', generation: 1 }
    expect(sameScope(a, { ...a })).toBe(true)
    expect(sameScope(a, { ...a, runId: 'other' })).toBe(false)
  })
})

function sessionRecord(key: string, activeRunId: string | null = null): SessionRecord {
  return {
    key,
    workspaceId: 'w',
    conversationId: key,
    revision: 0,
    modelFingerprint: 'fp',
    policyRevision: 'p',
    agent: null as never,
    activeRunId,
    lastUsed: 0,
    createdAt: 0,
    transform: async (m) => m,
    modelInfo: null as never,
    streamFactory: () => null as never,
  }
}

describe('SessionManager lifecycle (T2)', () => {
  it('evicts idle LRU beyond the cap but never an active session', () => {
    let now = 1000
    const manager = new SessionManager({ maxIdle: 2, ttlMs: 10_000, clock: () => now })
    manager.set(sessionRecord('a'))
    manager.set(sessionRecord('b'))
    manager.touch(manager.get('a')!)
    manager.set(sessionRecord('c'))
    expect(manager.keys()).toEqual(['a', 'c'])
    manager.set(sessionRecord('active', 'run-1'))
    expect(manager.keys()).toContain('active')
    expect(manager.get('active')).toBeDefined()
  })

  it('expires idle sessions after TTL but not leased ones', () => {
    let now = 0
    const manager = new SessionManager({ maxIdle: 8, ttlMs: 100, clock: () => now })
    manager.set(sessionRecord('idle'))
    manager.set(sessionRecord('busy', 'run-1'))
    now = 101
    expect(manager.sweep()).toBe(1) // idle expires; busy survives
    expect(manager.get('idle')).toBeUndefined()
    expect(manager.get('busy')).toBeDefined()
  })

  it('isolates session keys by workspace', () => {
    const manager = new SessionManager({ maxIdle: 8, ttlMs: 1000, clock: () => 0 })
    const a = sessionRecord('ws1::conversation')
    const b = sessionRecord('ws2::conversation')
    manager.set(a)
    manager.set(b)
    expect(manager.keys().length).toBe(2)
    expect(manager.get('ws1::conversation')).toBe(a)
  })
})

describe('deferred tool packs (T2/T5)', () => {
  const schemas = [
    { pack: 'map', name: 'list_layers', description: 'l', parameters: { type: 'object' } },
    { pack: 'style', name: 'update_layer_style', description: 's', parameters: { type: 'object' } },
    { pack: 'raster', name: 'add_raster', description: 'r', parameters: { type: 'object' } },
    { pack: 'raster', name: 'set_raster_style', description: 'r2', parameters: { type: 'object' } },
  ]

  it('exposes active packs + core tools, and load_tools for deferred ones', () => {
    const set = createToolSet({ schemas, packs: ['map'], limits: {}, execute: async () => ({ content: 'ok' }) })
    const names = set.visibleTools().map((t) => t.name)
    expect(names).toContain('list_layers')
    expect(names).toContain('update_layer_style') // core tool name is always visible
    expect(names).not.toContain('add_raster')
    expect(names).toContain('load_tools')
    expect(CORE_TOOL_NAMES.has('update_layer_style')).toBe(true)
  })

  it('load_tools activates a pack for the next step only', async () => {
    const calls: string[] = []
    const set = createToolSet({
      schemas,
      packs: ['map'],
      limits: {},
      execute: async (_callId, name) => {
        calls.push(name)
        return { content: 'ok' }
      },
    })
    const modal = set.visibleTools().find((t) => t.name === 'load_tools')!
    await modal.execute('c1', { pack: 'raster' }, undefined)
    const manager = set.manager()
    expect(manager.consumeChanged()).toBe(true)
    expect(manager.consumeChanged()).toBe(false)
    const after = manager.current().map((t) => t.name)
    expect(after).toContain('add_raster')
    expect(after).not.toContain('load_tools') // all packs loaded -> no loader
    // Executing a newly loaded tool routes to the injected executor.
    const tool = manager.current().find((t) => t.name === 'add_raster')!
    await tool.execute('c2', {}, undefined)
    expect(calls).toEqual(['add_raster'])
  })

  it('enforces tool budget', async () => {
    const set = createToolSet({
      schemas,
      packs: ['map'],
      limits: { max_tool_steps: 1 },
      execute: async () => ({ content: 'ok' }),
    })
    const tool = set.visibleTools().find((t) => t.name === 'list_layers')!
    await tool.execute('c1', {}, undefined)
    await expect(tool.execute('c2', {}, undefined)).rejects.toThrow('Tool call budget exhausted')
  })
})

describe('native map tools (T3)', () => {
  it('has the fixed first-batch method table and never derives methods from input', () => {
    expect(Object.keys(NATIVE_MAP_METHODS).length).toBe(10)
    expect(mapMethodForTool('list_layers')).toBe('rpc.ui.map.list_layers')
    expect(mapMethodForTool('get_map_state')).toBe('rpc.ui.map.get_state')
    expect(mapMethodForTool('set_basemap')).toBeNull()
    expect(mapMethodForTool('anything_else')).toBeNull()
    expect(NATIVE_MAP_TOOL_NAMES.has('update_layer_style')).toBe(true)
  })

  it('validates required fields and types against the JSON schema', () => {
    const schema = {
      type: 'object',
      properties: {
        layer_id: { type: 'string' },
        visible: { type: 'boolean' },
        limit: { type: 'number', minimum: 1 },
      },
      required: ['layer_id'],
    }
    expect(validateToolArgs(schema, { layer_id: 'roads', visible: false, limit: 1 }).ok).toBe(true)
    const missing = validateToolArgs(schema, { visible: false })
    expect(missing.ok).toBe(false)
    expect(!missing.ok && missing.message).toContain('layer_id')
    expect(validateToolArgs(schema, { layer_id: 'roads', limit: 0 }).ok).toBe(false)
    expect(validateToolArgs(schema, { layer_id: 5 }).ok).toBe(false)
    expect(validateToolArgs(schema, null).ok).toBe(false)
  })

  it('bounds query results before returning them to the model', () => {
    const features = Array.from({ length: 500 }, (_, i) => ({
      type: 'Feature',
      properties: { i },
      geometry: { type: 'Point', coordinates: [i, i] },
    }))
    const text = boundMapResult('query_features', { features, total_matched: 500 })
    const parsed = JSON.parse(text)
    expect(parsed.features.length).toBeLessThanOrEqual(300)
    expect(parsed.features_truncated).toBe(true)
    expect(text.length).toBeLessThan(48 * 1024 + 200)
  })
})

import { buildModel } from '../modelAdapter.ts'

describe('explicit context window (T6)', () => {
  const config = { protocol: 'openai', model: 'definitely-custom-model', base_url: 'http://127.0.0.1:1/v1', api_key: 'test' }

  it('uses the explicit window and keeps maxTokens inside it', async () => {
    const built = await buildModel(config, { context_window: 4096, max_tokens: 8192 })
    expect(built.model.contextWindow).toBe(4096)
    expect(built.model.maxTokens).toBeLessThan(4096)
    expect(built.contextWindowKnown).toBe(true)
    expect(built.contextWindowEstimated).toBe(false)
  })

  it('marks unknown windows as estimated (128000 fallback)', async () => {
    const built = await buildModel(config, {})
    expect(built.model.contextWindow).toBe(128000)
    expect(built.contextWindowEstimated).toBe(true)
  })
})
