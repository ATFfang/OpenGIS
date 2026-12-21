import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FileReadState,
  isNativeFileTool,
  runNativeFileTool,
  globToRegExp,
} from '../tools/nativeFileTools.ts'
import { resolveToolCall } from '../tools/manifest.ts'

function envFor(ws: string) {
  return { workspace: ws, readState: new FileReadState() }
}

describe('TS native file tools', () => {
  it('read_file paginates and records read state; write_file requires the read', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-files-'))
    try {
      const env = envFor(ws)
      const path = join(ws, 'a.txt')
      writeFileSync(path, 'line1\nline2\nline3\nline4\n')
      const res: any = runNativeFileTool('read_file', { file_path: path, offset: 2, limit: 2 }, env)
      expect(res.error).toBeNull()
      expect(res.output).toContain('line2')
      expect(res.output).toContain('line3')
      expect(res.output).not.toContain('line4')
      expect(res.total_lines).toBe(5)

      const beforeRead = envFor(ws)
      const refused: any = runNativeFileTool('write_file', { file_path: path, content: 'x' }, beforeRead)
      expect(refused.success).toBe(false)
      expect(refused.requires_read).toBe(true)

      const ok: any = runNativeFileTool('write_file', { file_path: path, content: 'new' }, env)
      expect(ok.success).toBe(true)
      expect(readFileSync(path, 'utf-8')).toBe('new')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('rejects writes outside the workspace and stale reads', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-files-'))
    try {
      const env = envFor(ws)
      const outside = join(tmpdir(), 'opengis-outside-' + Math.random() + '.txt')
      const res: any = runNativeFileTool('write_file', { file_path: outside, content: 'x', overwrite: true }, env)
      expect(res.success).toBe(false)
      expect(res.error).toMatch(/outside workspace/)

      const path = join(ws, 'b.txt')
      writeFileSync(path, 'one')
      runNativeFileTool('read_file', { file_path: path }, env)
      writeFileSync(path, 'changed by user')
      const stale: any = runNativeFileTool('write_file', { file_path: path, content: 'two' }, env)
      expect(stale.success).toBe(false)
      expect(stale.stale_read).toBe(true)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('edit_file requires read, replaces uniquely, supports batch edits atomically', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-files-'))
    try {
      const env = envFor(ws)
      const path = join(ws, 'code.py')
      writeFileSync(path, 'a = 1\nb = 2\n')
      const noRead: any = runNativeFileTool('edit_file', { file_path: path, old_string: 'a = 1', new_string: 'a = 3' }, env)
      expect(noRead.success).toBe(false)
      expect(noRead.requires_read).toBe(true)

      runNativeFileTool('read_file', { file_path: path }, env)
      const ambiguous: any = runNativeFileTool('edit_file', { file_path: path, old_string: ' = ', new_string: '=' }, env)
      expect(ambiguous.success).toBe(false)

      const ok: any = runNativeFileTool('edit_file', {
        file_path: path,
        edits: [
          { old_string: 'a = 1', new_string: 'a = 10' },
          { old_string: 'b = 2', new_string: 'b = 20' },
        ],
      }, env)
      expect(ok.success).toBe(true)
      expect(readFileSync(path, 'utf-8')).toBe('a = 10\nb = 20\n')

      // edit_file keeps read state updated after a successful edit.
      const again: any = runNativeFileTool('edit_file', { file_path: path, old_string: 'a = 10', new_string: 'a = 11' }, env)
      expect(again.success).toBe(true)

      // Failure in one edit leaves the file untouched.
      const failed: any = runNativeFileTool('edit_file', {
        file_path: path,
        edits: [
          { old_string: 'b = 20', new_string: 'b = 21' },
          { old_string: 'does not exist', new_string: 'x' },
        ],
      }, env)
      expect(failed.success).toBe(false)
      expect(readFileSync(path, 'utf-8')).toBe('a = 11\nb = 20\n')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('directory tools: create, list, copy, move, delete, exists', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-files-'))
    try {
      const env = envFor(ws)
      const dir = join(ws, 'sub')
      const created: any = runNativeFileTool('create_directory', { path: dir }, env)
      expect(created.success).toBe(true)
      writeFileSync(join(dir, 'x.geojson'), '{}')
      writeFileSync(join(dir, 'y.csv'), 'a,b')
      const listed: any = runNativeFileTool('list_directory', { path: dir, pattern: '*.geojson' }, env)
      expect(listed.entries.map((e: any) => e.name)).toEqual(['x.geojson'])
      expect(runNativeFileTool('file_exists', { path: join(dir, 'x.geojson') }, env)).toMatchObject({ exists: true, is_file: true })
      const copied: any = runNativeFileTool('copy_file', { src: join(dir, 'y.csv'), dst: join(ws, 'copy.csv') }, env)
      expect(copied.success).toBe(true)
      const moved: any = runNativeFileTool('move_file', { src: join(ws, 'copy.csv'), dst: join(ws, 'copy2.csv') }, env)
      expect(moved.success).toBe(true)
      expect(existsSync(join(ws, 'copy2.csv'))).toBe(true)
      const del: any = runNativeFileTool('delete_file', { path: dir, recursive: true }, env)
      expect(del.success).toBe(true)
      expect(existsSync(dir)).toBe(false)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('search_files resolves to canonical glob/grep and finds files/content', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-files-'))
    try {
      const env = envFor(ws)
      mkdirSync(join(ws, 'src'))
      writeFileSync(join(ws, 'src', 'a.ts'), 'export const x = 1\n// TODO fix\n')
      writeFileSync(join(ws, 'readme.txt'), 'hello TODO\n')
      const globCall = resolveToolCall('search_files', { action: 'glob', pattern: '**/*.ts', path: '.' })
      expect(globCall.canonicalName).toBe('glob')
      const g: any = runNativeFileTool('glob', globCall.canonicalArgs, env)
      expect(g.count).toBe(1)
      expect(g.output).toContain('a.ts')
      expect(g.output).not.toContain('readme.txt')
      const grepCall = resolveToolCall('search_files', { action: 'grep', pattern: 'TODO', path: '.', include: '*.ts' })
      const r: any = runNativeFileTool('grep', grepCall.canonicalArgs, env)
      expect(r.matches).toBe(1)
      expect(r.output).toContain('TODO')
      expect(r.output).not.toContain('readme.txt')
      expect(globToRegExp('*.py').test('a.py')).toBe(true)
      expect(globToRegExp('**/*.py').test('a/b/c.py')).toBe(true)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('list_scripts / read_script enforce the workspace script/ boundary', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-files-'))
    try {
      const env = envFor(ws)
      mkdirSync(join(ws, 'script'))
      writeFileSync(join(ws, 'script', 'demo.py'), 'print(1)\n')
      writeFileSync(join(ws, 'script', 'demo.metadata.json'), JSON.stringify({ description: 'demo script' }))
      writeFileSync(join(ws, 'outside.py'), 'print(2)\n')
      const listed: any = runNativeFileTool('list_scripts', {}, env)
      expect(listed.success).toBe(true)
      expect(listed.scripts.some((s: any) => s.name === 'demo.py')).toBe(true)
      const read: any = runNativeFileTool('read_script', { script_path: 'script/demo.py' }, env)
      expect(read.success).toBe(true)
      expect(read.content).toContain('print(1)')
      expect(() => runNativeFileTool('read_script', { script_path: 'outside.py' }, env)).toThrow(/script/)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('exposes the file tool name set', () => {
    expect(isNativeFileTool('read_file')).toBe(true)
    expect(isNativeFileTool('glob')).toBe(true)
    expect(isNativeFileTool('inspect_dataset')).toBe(false)
  })
})
