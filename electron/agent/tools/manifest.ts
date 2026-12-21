/**
 * Tool manifest loaded by the TypeScript agent host.
 *
 * The manifest (generated from the live Python registry during migration) is
 * the single source of model-facing tool schemas. The TS dispatcher owns
 * argument validation, consolidated-action resolution, permissions and result
 * bounding. Python implementations are reached through an executor bridge.
 */
import manifestJson from './tool-manifest.json' with { type: 'json' }
import { validateToolArgs } from './map/mapTools.ts'

export type ToolSchemaDef = {
  name: string
  pack: string
  description: string
  parameters: Record<string, unknown>
}

export type ConsolidatedAction = {
  canonical: string
  allowed: string[]
  required: string[]
}

export type ToolManifest = {
  version: number
  generatedBy: string
  profile: string
  tools: ToolSchemaDef[]
  canonicalTools: Record<string, { type: 'function'; function: { name: string; description?: string; parameters?: Record<string, unknown> } }>
  consolidated: Record<string, Record<string, ConsolidatedAction>>
  nativeTools: string[]
}

export const TOOL_MANIFEST = manifestJson as unknown as ToolManifest

export class ToolArgumentError extends Error {}

/** Validate outer arguments and resolve consolidated action -> canonical tool. */
export function resolveToolCall(
  name: string,
  rawArgs: Record<string, unknown>,
  manifest: ToolManifest = TOOL_MANIFEST,
): { canonicalName: string; canonicalArgs: Record<string, unknown>; action?: string } {
  const actions = manifest.consolidated[name]
  if (!actions) {
    const def = manifest.tools.find((t) => t.name === name)
    const canonical = manifest.canonicalTools[name]?.function?.parameters
    const parameters = def?.parameters ?? canonical
    if (!parameters) throw new ToolArgumentError(`Unknown tool: ${name}`)
    const checked = validateToolArgs(parameters as never, rawArgs)
    if (!checked.ok) throw new ToolArgumentError(checked.message)
    return { canonicalName: name, canonicalArgs: checked.args }
  }
  const action = rawArgs.action
  if (typeof action !== 'string' || !(action in actions)) {
    throw new ToolArgumentError(
      `${name}.action must be one of ${Object.keys(actions).join(', ')} (got ${JSON.stringify(action)})`,
    )
  }
  const spec = actions[action]
  const body: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawArgs)) {
    if (key === 'action') continue
    if (value === undefined || value === null) continue
    body[key] = value
  }
  const missing = spec.required.filter((field) => !(field in body))
  if (missing.length) {
    throw new ToolArgumentError(`${name}.${action} requires: ${missing.join(', ')}`)
  }
  const extra = Object.keys(body).filter((field) => !spec.allowed.includes(field))
  if (extra.length) {
    throw new ToolArgumentError(`${name}.${action} does not accept: ${extra.join(', ')}`)
  }
  const canonicalSchema = manifest.canonicalTools[spec.canonical]?.function?.parameters
  const checked = validateToolArgs(canonicalSchema as never, body)
  if (!checked.ok) throw new ToolArgumentError(checked.message)
  return { canonicalName: spec.canonical, canonicalArgs: checked.args, action }
}

export function schemaFor(name: string, manifest: ToolManifest = TOOL_MANIFEST): ToolSchemaDef | undefined {
  return manifest.tools.find((t) => t.name === name)
}

/** RuntimeTool schemas passed to the Pi session (pack is needed for load_tools). */
export function manifestToRuntimeTools(manifest: ToolManifest = TOOL_MANIFEST) {
  return manifest.tools.map((t) => ({
    name: t.name,
    pack: t.pack,
    description: t.description,
    parameters: t.parameters,
  }))
}
