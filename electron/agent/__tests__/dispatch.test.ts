import { describe, it, expect } from 'vitest'
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  TOOL_MANIFEST,
  ToolArgumentError,
  resolveToolCall,
} from '../tools/manifest.ts'
import { PermissionRuntime, type ProfileLike } from '../permissions.ts'
import { isNativeMapTool, runNativeMapTool } from '../tools/map/nativeMapTools.ts'

describe('TS tool manifest (migration source of truth)', () => {
  it('exposes the map export tools and none of the deleted ones', () => {
    const names = TOOL_MANIFEST.tools.map((t) => t.name)
    expect(names).not.toContain('load_skill')
    expect(names).not.toContain('update_plan')
    expect(names).not.toContain('run_subagent')
    expect(names).not.toContain('run_subagents')
    expect(names).toContain('inspect_layer')
    expect(names).toContain('execute_code')
    expect(names).toContain('map_capture')
    expect(names).toContain('map_compose')
    expect(resolveToolCall('map_compose', { action: 'plan', settings: { dpi: 300 } }).canonicalName).toBe('map_compose')
  })

  it('resolves a consolidated action to the canonical tool', () => {
    const r = resolveToolCall('inspect_layer', { action: 'list' })
    expect(r.canonicalName).toBe('list_layers')
    expect(r.canonicalArgs).toEqual({})
    const g = resolveToolCall('style_layer', { action: 'update', layer_id: 'roads', visible: false })
    expect(g.canonicalName).toBe('update_layer_style')
    expect(g.canonicalArgs).toEqual({ layer_id: 'roads', visible: false })
    expect(g.action).toBe('update')
  })

  it('rejects bad actions, missing required fields and extra fields', () => {
    expect(() => resolveToolCall('style_layer', { action: 'nope' })).toThrow(ToolArgumentError)
    expect(() => resolveToolCall('style_layer', { action: 'update' })).toThrow(/requires: layer_id/)
    expect(() => resolveToolCall('style_layer', { action: 'update', layer_id: 'x', bogus: 1 })).toThrow(
      /does not accept/,
    )
    expect(() => resolveToolCall('style_layer', { action: 'update', layer_id: 5 })).toThrow()
    expect(() => resolveToolCall('unknown_tool', {})).toThrow(ToolArgumentError)
  })

  it('drops null optional fields so omission never clears a style value', () => {
    const r = resolveToolCall('style_layer', { action: 'update', layer_id: 'x', opacity: null })
    expect(r.canonicalArgs).toEqual({ layer_id: 'x' })
  })
})

describe('TS PermissionRuntime port', () => {
  const build: ProfileLike = { name: 'gis-build', permissionLevel: 'safe_write' }

  it('safe_write asks for delete_file and allows other writes', () => {
    const p = PermissionRuntime.fromProfile(build, '/tmp/ws')
    expect(p.evaluate('delete_file', { path: '/tmp/ws/a' }).action).toBe('ask')
    expect(p.evaluate('write_file', { file_path: '/tmp/ws/a' }).action).toBe('allow')
    // external absolute path → ask
    expect(p.evaluate('write_file', { file_path: '/etc/passwd' }).action).toBe('ask')
  })

  it('read_only denies mutating code and file writes', () => {
    const p = PermissionRuntime.fromProfile(
      { name: 'gis-plan', permissionLevel: 'read_only' },
      '/tmp/ws',
    )
    expect(p.evaluate('write_file', { file_path: '/tmp/ws/a' }).action).toBe('deny')
    // read_only sets execute_code to ASK at the profile-rule layer (same as Python)
    expect(p.evaluate('execute_code', { code: "open('/tmp/x','w').write('x')" }).action).toBe('ask')
    expect(p.evaluate('execute_code', { code: 'print(1+1)' }).action).toBe('ask')
    expect(p.evaluate('execute_code', { code: 'import subprocess; subprocess.run("pip install x", shell=True)' }).action).toBe('ask')
  })

  it('approval callback turns ask into a decision', async () => {
    const p = PermissionRuntime.fromProfile(build, '/tmp/ws')
    let asked = 0
    p.approvalCallback = async (name, _args, d) => {
      asked += 1
      return { action: 'allow', reason: `approved:${name}`, rule: d.rule }
    }
    const decided = await p.authorize('delete_file', { path: '/tmp/ws/a' })
    expect(asked).toBe(1)
    expect(decided.action).toBe('allow')
    // allow decisions never call the approval callback
    await p.authorize('write_file', { file_path: '/tmp/ws/a' })
    expect(asked).toBe(1)
  })

  it('applies metadata overrides and wildcard rules', () => {
    const p = PermissionRuntime.fromProfile(
      {
        name: 'x',
        permissionLevel: 'safe_write',
        metadata: { permission_tool_overrides: { write_file: 'deny' }, permission_enforce: false },
      },
      '/tmp/ws',
    )
    expect(p.evaluate('write_file', {}).action).toBe('deny')
    expect(p.policy.enforce).toBe(false)
  })
})

describe('TS native map tools', () => {
  it('update_layer_style posts the provided fields unchanged (0/False preserved)', async () => {
    const calls: Array<[string, Record<string, unknown>]> = []
    const callMap = async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params])
      return { success: true }
    }
    const value = await runNativeMapTool(
      'update_layer_style',
      { layer_id: 'roads', opacity: 0, visible: false },
      callMap,
      null,
    )
    expect(value).toEqual({ success: true })
    expect(calls[0][0]).toBe('rpc.ui.map.update_layer_style')
    expect(calls[0][1]).toEqual({ layer_id: 'roads', opacity: 0, visible: false })
  })

  it('set_graduated_style resolves a named palette and method', async () => {
    const calls: Array<[string, any]> = []
    const callMap = async (method: string, params: any) => {
      calls.push([method, params])
      return {}
    }
    const out: any = await runNativeMapTool(
      'set_graduated_style',
      { layer_id: 'poi', field: 'score', method: 'equal_interval', classes: 3, palette: 'blues' },
      callMap,
      null,
    )
    expect(calls[0][0]).toBe('rpc.ui.map.set_layer_renderer')
    expect(calls[0][1].renderer).toBe('graduated')
    expect(calls[0][1].graduated.method).toBe('equal-interval')
    expect(calls[0][1].graduated.palette.length).toBe(3)
    expect(out.success).toBe(true)
  })

  it('set_categorized_style builds the categorized renderer payload', async () => {
    const calls: Array<[string, any]> = []
    const callMap = async (method: string, params: any) => {
      calls.push([method, params])
      return {}
    }
    await runNativeMapTool(
      'set_categorized_style',
      { layer_id: 'lu', field: 'type', max_categories: 4, colors: { a: '#f00' } },
      callMap,
      null,
    )
    const payload = calls[0][1]
    expect(payload.renderer).toBe('categorized')
    expect(payload.categorized.maxCategories).toBe(4)
    expect(payload.categorized.colors).toEqual({ a: '#f00' })
  })

  it('set_layer_filter converts attribute_filter into a filter object', async () => {
    const calls: Array<[string, any]> = []
    const callMap = async (method: string, params: any) => {
      calls.push([method, params])
      return {}
    }
    await runNativeMapTool(
      'set_layer_filter',
      { layer_id: 'poi', attribute_filter: [{ field: 'rating', op: '>=', value: 4.5 }] },
      callMap,
      null,
    )
    expect(calls[0][0]).toBe('rpc.ui.map.set_layer_filter')
    expect(calls[0][1].filter).toEqual({ attribute: [{ field: 'rating', op: '>=', value: 4.5 }] })
    // null clears the filter
    await runNativeMapTool('set_layer_filter', { layer_id: 'poi', attribute_filter: null }, callMap, null)
    expect(calls[1][1].filter).toBeNull()
  })

  it('fly_to with bbox routes to zoom_to_bbox and optional camera', async () => {
    const calls: Array<[string, any]> = []
    const callMap = async (method: string, params: any) => {
      calls.push([method, params])
      return {}
    }
    await runNativeMapTool('fly_to', { bbox: [0, 0, 1, 1], pitch: 30, bearing: 10 }, callMap, null)
    expect(calls.map((c) => c[0])).toEqual(['rpc.ui.map.zoom_to_bbox', 'rpc.ui.map.set_camera'])
    expect(calls[0][1].bbox).toEqual([0, 0, 1, 1])
    expect(calls[1][1].pitch).toBe(30)
  })

  it('add_layer reads a GeoJSON path and sends only the path to the renderer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opengis-map-'))
    try {
      const path = join(dir, 'pts.geojson')
      writeFileSync(path, JSON.stringify({ type: 'FeatureCollection', features: [] }))
      const calls: Array<[string, any]> = []
      const callMap = async (method: string, params: any) => {
        calls.push([method, params])
        return { layer_id: params.layer_id, feature_count: 0 }
      }
      const out: any = await runNativeMapTool(
        'add_layer',
        { geojson_path: 'pts.geojson', color: '#f00', opacity: 0.5, name: 'Pts' },
        callMap,
        dir,
      )
      expect(calls[0][0]).toBe('rpc.ui.map.add_layer')
      expect(calls[0][1].path).toBe(path)
      expect(calls[0][1].name).toBe('Pts')
      expect(out.name).toBe('Pts')
      expect(out.layer_id).toBeTruthy()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports non-map canonical tools as not native', () => {
    expect(isNativeMapTool('list_layers')).toBe(true)
    expect(isNativeMapTool('read_file')).toBe(false)
    expect(isNativeMapTool('execute_code')).toBe(false)
  })
})
