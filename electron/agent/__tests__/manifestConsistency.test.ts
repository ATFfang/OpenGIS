import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TOOL_MANIFEST, resolveToolCall, schemaFor } from '../tools/manifest.ts'
import { isNativeMapTool } from '../tools/map/nativeMapTools.ts'
import { isNativeFileTool } from '../tools/nativeFileTools.ts'

const MATRIX = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../../docs/tool-migration-matrix.json', import.meta.url)), 'utf-8',
))

describe('R08 tool manifest contract consistency', () => {
  it('has unique visible tools with a resolvable canonical schema', () => {
    const names = TOOL_MANIFEST.tools.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) {
      const inConsolidated = Boolean((TOOL_MANIFEST.consolidated as any)[name])
      const inCanonical = Boolean((TOOL_MANIFEST.canonicalTools as any)[name])
      // Code-only tools (execute_code / run_script_file) have model-facing schemas
      // but intentionally no canonicalTools entry (dump script skips CODE_ONLY_TOOLS).
      const codeOnly = name === 'execute_code' || name === 'run_script_file'
      expect(inConsolidated || inCanonical || codeOnly, `${name} missing from canonical+consolidated`).toBe(true)
      if (!inConsolidated) expect(schemaFor(name)?.name).toBe(name)
    }
  })

  it('every consolidated action maps to an existing canonical schema with valid fields', () => {
    for (const [name, actions] of Object.entries(TOOL_MANIFEST.consolidated as any)) {
      for (const [action, spec] of Object.entries(actions as any)) {
        const canonical = (spec as any).canonical as string
        const schema = (TOOL_MANIFEST.canonicalTools as any)[canonical]
        expect(schema, `${name}.${action} -> ${canonical} missing`).toBeTruthy()
        const parameters = schema.function?.parameters ?? schema.parameters ?? {}
        const props = Object.keys(parameters.properties ?? {})
        for (const f of (spec as any).allowed ?? []) expect(props).toContain(f)
        for (const f of (spec as any).required ?? []) {
          expect((spec as any).allowed ?? []).toContain(f)
          expect(parameters.required ?? []).toContain(f)
        }
      }
    }
  })

  it('nativeTools exactly reflects the TS-native predicates', () => {
    const computed = Object.keys(TOOL_MANIFEST.canonicalTools as any)
      .filter((n) => isNativeMapTool(n) || isNativeFileTool(n))
      .sort()
    expect([...(TOOL_MANIFEST.nativeTools as string[])].sort()).toEqual(computed)
  })

  it('removed legacy tools are absent from manifest and matrix', () => {
    const banned = /subagent|update_plan|load_skill/i
    expect(TOOL_MANIFEST.tools.some((t) => banned.test(t.name))).toBe(false)
    expect(Object.keys(TOOL_MANIFEST.canonicalTools as any).some((n) => banned.test(n))).toBe(false)
    expect(MATRIX.rows.some((r: any) => banned.test(String(r.old_name)))).toBe(false)
  })

  it('docs matrix consolidated actions match the manifest', () => {
    const fromManifest = new Set<string>()
    for (const [name, actions] of Object.entries(TOOL_MANIFEST.consolidated as any)) {
      for (const [action, spec] of Object.entries(actions as any)) {
        fromManifest.add(`${name}|${action}|${(spec as any).canonical}`)
      }
    }
    const fromMatrix = new Set<string>(
      MATRIX.consolidated_actions.map((a: any) => `${a.consolidated}|${a.action}|${a.canonical}`),
    )
    expect(fromMatrix).toEqual(fromManifest)
  })

  it('matrix counts/schema stats agree with the manifest', () => {
    expect(MATRIX.schema_stats?.schema_count_after).toBe(TOOL_MANIFEST.tools.length)
    expect(MATRIX.counts?.total_registered).toBe(MATRIX.rows.length)
    // every manifest visible tool is represented in the matrix rows
    const rowNames = new Set(MATRIX.rows.map((r: any) => r.old_name))
    for (const t of TOOL_MANIFEST.tools) {
      if (t.name === 'execute_code' || t.name === 'run_script_file') continue // CODE_ONLY (not in the registry-based matrix rows)
      expect(rowNames.has(t.name)).toBe(true)
    }
  })

  it('coerces consolidated args without dropping falsy values', () => {
    const resolved = resolveToolCall('style_layer', { action: 'update', layer_id: 'x', opacity: 0 })
    expect(resolved.canonicalName).toBe('update_layer_style')
    expect(resolved.canonicalArgs.opacity).toBe(0)
    expect(resolved.canonicalArgs.layer_id).toBe('x')
    expect('fill_opacity' in resolved.canonicalArgs).toBe(false)
  })
})
