/** Per-run AgentTool set with deferred packs (load_tools) for the Pi runtime. */
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { RuntimeLimits, ToolSchema } from './protocol.ts'

export type ToolExecutionReply = { content: string; isError?: boolean; metadata?: Record<string, unknown> }
export type ExecuteTool = (
  callId: string,
  name: string,
  args: Record<string, unknown>,
) => Promise<ToolExecutionReply>

export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'execute_code',
  'read_file',
  'list_directory',
  'style_layer',
  'update_layer_style',
])

export const PYTHON_TOOLS: ReadonlySet<string> = new Set(['execute_code', 'run_script_file'])

export type ToolSet = {
  visibleTools: () => AgentTool[]
  /** Called when the loop prepares the next turn; returns the next tool list. */
  manager: () => {
    /** True when load_tools activated a pack during the last step. */
    consumeChanged: () => boolean
    current: () => AgentTool[]
  }
  counts: () => { calls: number; code: number }
  activePacks: () => string[]
  deferredPacks: () => Record<string, string[]>
}

export function createToolSet(options: {
  schemas: ToolSchema[]
  packs: string[]
  limits: RuntimeLimits
  execute: ExecuteTool
  /** Extra native handlers: returning undefined falls back to `execute`. */
  nativeExecute?: (callId: string, name: string, args: Record<string, unknown>) => Promise<ToolExecutionReply | undefined>
}): ToolSet {
  const { schemas, limits, execute, nativeExecute } = options
  const active = new Set(options.packs)
  const counts = { calls: 0, code: 0 }
  const maxToolSteps = limits.max_tool_steps ?? 128
  const maxCodeSteps = limits.max_code_steps ?? 64
  let changed = false

  function countToolCall() {
    if (++counts.calls > maxToolSteps) throw new Error('Tool call budget exhausted')
  }

  const deferred = new Map<string, string[]>()
  for (const { name, pack } of schemas) {
    if (active.has(pack) || CORE_TOOL_NAMES.has(name)) continue
    const names = deferred.get(pack) ?? []
    names.push(name)
    deferred.set(pack, names)
  }

  const registered: AgentTool[] = schemas.map(({ pack: _pack, ...schema }) => ({
    ...schema,
    label: schema.name,
    async execute(callId, args, signal) {
      signal?.throwIfAborted()
      countToolCall()
      if (PYTHON_TOOLS.has(schema.name) && ++counts.code > maxCodeSteps) {
        throw new Error('Python execution budget exhausted')
      }
      const safeArgs = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      let reply: ToolExecutionReply | undefined
      if (nativeExecute) {
        // The runtime returns undefined for tools it does not handle natively.
        reply = await nativeExecute(callId, schema.name, safeArgs)
      }
      if (!reply) reply = await execute(callId, schema.name, safeArgs)
      return {
        content: [{ type: 'text', text: reply.content }],
        details: {},
        isError: reply.isError === true,
      }
    },
  }))

  const byName = new Map<string, { tool: AgentTool; pack: string }>()
  schemas.forEach((schema, index) => byName.set(schema.name, { tool: registered[index], pack: schema.pack }))

  const activate: AgentTool = {
    name: 'load_tools',
    label: 'Load OpenGIS tools',
    description: '',
    parameters: { type: 'object' },
    async execute(_id, args) {
      countToolCall()
      if (!args || typeof args !== 'object' || !('pack' in args) || typeof (args as { pack?: unknown }).pack !== 'string') {
        throw new Error('Expected pack')
      }
      const pack = (args as { pack: string }).pack
      const names = deferred.get(pack)
      if (!names) throw new Error('Unknown or unavailable tool group: ' + pack)
      active.add(pack)
      deferred.delete(pack)
      changed = true
      return {
        content: [{ type: 'text', text: 'Enabled: ' + names.join(', ') }],
        details: {},
      }
    },
  }

  function visibleTools(): AgentTool[] {
    const result = registered.filter((tool, i) => CORE_TOOL_NAMES.has(tool.name) || active.has(schemas[i].pack))
    if (deferred.size) {
      result.push({
        ...activate,
        description:
          'Enable a group for the next step before using its tools. ' +
          [...deferred]
            .map(([key, names]) => key + ': ' + names.join(', '))
            .join('; '),
        parameters: {
          type: 'object',
          properties: { pack: { type: 'string', enum: [...deferred.keys()] } },
          required: ['pack'],
        },
      })
    }
    return result
  }

  return {
    visibleTools,
    manager: () => ({
      consumeChanged: () => {
        if (!changed) return false
        changed = false
        return true
      },
      current: visibleTools,
    }),
    counts: () => ({ ...counts }),
    activePacks: () => [...active],
    deferredPacks: () => Object.fromEntries(deferred),
  }
}

/** Names of schema entries (used by tests / diagnostics). */
export function schemaNames(schemas: ToolSchema[]): string[] {
  return schemas.map((s) => s.name)
}
