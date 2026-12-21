/**
 * TypeScript-native file / search / script tools (port of Python builtin file tools).
 *
 * Read-before-write protection: read_file (and read_script) records a fingerprint
 * in the per-run FileReadState; write_file/edit_file reject if the file was not
 * read or changed since.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  rmdirSync,
  renameSync,
  copyFileSync,
  cpSync,
  rmSync,
  writeFileSync,
  lstatSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, basename } from 'node:path'

export type FileToolEnv = {
  workspace: string | null
  readState: FileReadState
  onAssetRefresh?: (path: string) => void
}

type Args = Record<string, unknown>

const MAX_LINE_LEN = 2000
const MAX_BYTES = 50 * 1024
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
const MAX_GLOB_RESULTS = 100
const MAX_GREP_RESULTS = 100

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}
const BINARY_EXTS = new Set([
  '.zip', '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.jar', '.war', '.ear', '.pyc', '.pyo',
  '.o', '.a', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.icns', '.webp', '.pdf', '.doc',
  '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.mp3', '.mp4', '.avi', '.mov', '.wmv', '.flv',
  '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
])

export class FileReadState {
  private fingerprints = new Map<string, string>()

  mark(path: string): void {
    try {
      const resolved = resolve(path)
      if (!existsSync(resolved) || !statSync(resolved).isFile()) return
      this.fingerprints.set(resolved, fingerprint(resolved))
    } catch {
      /* ignore */
    }
  }

  has(path: string): boolean {
    return this.fingerprints.has(resolve(path))
  }

  matches(path: string): boolean {
    const expected = this.fingerprints.get(resolve(path))
    if (!expected) return false
    try {
      return fingerprint(resolve(path)) === expected
    } catch {
      return false
    }
  }
}

function fingerprint(path: string): string {
  const st = statSync(path)
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
  return `${st.size}:${st.mtimeMs}:${hash}`
}

function isBinaryContent(buf: Buffer): boolean {
  if (buf.length === 0) return false
  let nonPrintable = 0
  for (const b of buf) {
    if (b < 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09 && b !== 0x0c && b !== 0x0b) nonPrintable++
  }
  return nonPrintable / buf.length > 0.3
}

function resolvePath(workspace: string | null, raw: string): string {
  if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) return resolve(raw)
  return workspace ? resolve(workspace, raw) : resolve(raw)
}

function withinWorkspace(workspace: string, path: string): boolean {
  const rel = relative(resolve(workspace), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function sanitize(name: string, fallback: string): string {
  return name || fallback
}

// ── glob matching (supports **, *, ?, {a,b}) ─────────────────────────────

export function globToRegExp(pattern: string): RegExp {
  let out = ''
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
          continue
        }
        out += '.*'
        i += 2
        continue
      }
      out += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const end = pattern.indexOf('}', i)
      if (end > i) {
        const alts = pattern.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&'))
        out += `(?:${alts.join('|')})`
        i = end + 1
        continue
      }
    }
    out += /[.+^$()|[\]\\]/.test(ch) ? '\\' + ch : ch
    i += 1
  }
  return new RegExp(`^${out}$`)
}

function matchGlob(relPath: string, pattern: string): boolean {
  const posix = relPath.split('\\').join('/')
  const base = posix.split('/').pop() ?? posix
  if (!pattern.includes('/')) {
    // '*.py' style patterns match the basename anywhere
    return globToRegExp(pattern).test(base)
  }
  return globToRegExp(pattern).test(posix)
}

function walkFiles(root: string, out: string[], skipHidden = true): void {
  let entries: ReturnType<typeof readdirSync> | any[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const name = String(entry.name)
    if (name === '.git' || name === 'node_modules' || (skipHidden && name.startsWith('.'))) continue
    const full = join(root, name)
    if (entry.isDirectory()) walkFiles(full, out, skipHidden)
    else if (entry.isFile()) out.push(full)
  }
}

// ── tool implementations ────────────────────────────────────────────────

export function readFileTool(args: Args, env: FileToolEnv): unknown {
  const filePath = String(args.file_path ?? '')
  const offset = Math.max(1, Number(args.offset ?? 1) || 1)
  const limit = Number(args.limit ?? 2000) || 2000
  const path = resolvePath(env.workspace, filePath)
  let st: ReturnType<typeof statSync>
  try {
    if (!existsSync(path)) {
      let suggestions: string[] = []
      try {
        const parent = dirname(path)
        if (existsSync(parent)) {
          suggestions = readdirSync(parent).filter((n) => n.toLowerCase().includes(basename(path).slice(0, 3).toLowerCase())).slice(0, 5)
        }
      } catch { /* ignore */ }
      return {
        output: `File not found: ${filePath}` + (suggestions.length ? `\nDid you mean:\n${suggestions.map((s) => '- ' + s).join('\n')}` : ''),
        error: 'file_not_found', truncated: false, suggestions,
      }
    }
    st = statSync(path)
  } catch (e) {
    return { output: String(e), error: 'file_access_error', truncated: false }
  }
  if (st.isDirectory()) {
    try {
      const entries = readdirSync(path).sort()
      let listing = entries.slice(0, 100).join('\n')
      if (entries.length > 100) listing += `\n... (${entries.length} total entries, showing first 100)`
      return {
        output: `<path>${filePath}</path>\n<type>directory</type>\n<entries>\n${listing}\n</entries>`,
        error: null, truncated: entries.length > 100,
      }
    } catch (e) {
      return { output: `Permission denied: ${e}`, error: 'permission_denied', truncated: false }
    }
  }
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
  if (IMAGE_MIME_BY_EXT[ext] || ext === '.pdf') {
    env.readState.mark(path)
    const kind = ext === '.pdf' ? 'pdf' : 'image'
    const mime = ext === '.pdf' ? 'application/pdf' : IMAGE_MIME_BY_EXT[ext]
    if (st.size > MAX_ATTACHMENT_BYTES) {
      return {
        output: `<path>${path}</path>\n<type>${kind}</type>\n<note>File is ${st.size} bytes, above attachment limit ${MAX_ATTACHMENT_BYTES} bytes.</note>`,
        error: 'attachment_too_large', truncated: false, type: kind, path, mime, size: st.size,
      }
    }
    const data = readFileSync(path).toString('base64')
    return {
      output: `<path>${path}</path>\n<type>${kind}</type>\n<mime>${mime}</mime>\n<attachment>base64</attachment>`,
      error: null, truncated: false, type: kind, path, mime, encoding: 'base64', content: data, size: st.size,
    }
  }
  let isBin = BINARY_EXTS.has(ext)
  if (!isBin) {
    try {
      isBin = isBinaryContent(readFileSync(path).subarray(0, 4096))
    } catch { /* ignore */ }
  }
  if (isBin) {
    return { output: `<path>${filePath}</path>\n<type>binary</type>\n<note>Binary file (${ext}), not shown.</note>`, error: null, truncated: false }
  }
  try {
    const text = readFileSync(path, 'utf-8')
    const lines = text.split('\n')
    const outLines: string[] = []
    let byteCount = 0
    let truncated = false
    for (let i = offset - 1; i < lines.length; i++) {
      if (outLines.length >= limit) { truncated = true; break }
      let line = lines[i]
      if (line.length > MAX_LINE_LEN) line = line.slice(0, MAX_LINE_LEN) + '...(line truncated)'
      outLines.push(line)
      byteCount += Buffer.byteLength(line)
      if (byteCount > MAX_BYTES) { truncated = true; break }
    }
    const content = outLines.join('\n')
    env.readState.mark(path)
    return {
      output: `<path>${filePath}</path>\n<type>file</type>\n<content>\n${content}\n</content>`,
      error: null, truncated, preview: content.slice(0, 200) + (content.length > 200 ? '...' : ''),
      total_lines: lines.length,
    }
  } catch (e) {
    return { output: `Error reading file: ${e}`, error: String(e), truncated: false }
  }
}

export function writeFileTool(args: Args, env: FileToolEnv): unknown {
  const filePath = String(args.file_path ?? '')
  const content = String(args.content ?? '')
  const overwrite = Boolean(args.overwrite ?? false)
  if (!isAbsolute(filePath) && !/^[A-Za-z]:[\\/]/.test(filePath)) {
    return { success: false, error: `Path must be absolute: ${filePath}`, path: filePath }
  }
  const path = resolve(filePath)
  const workspace = env.workspace ? resolve(env.workspace) : process.cwd()
  if (!withinWorkspace(workspace, path)) {
    return { success: false, error: `Path outside workspace not allowed: ${filePath}`, path: filePath, workspace }
  }
  try {
    if (existsSync(path) && !overwrite) {
      if (!env.readState.has(path)) {
        return {
          success: false,
          error: 'Refusing to overwrite an existing file before read_file. Read the current file first, then call write_file again.',
          path, requires_read: true,
        }
      }
      if (!env.readState.matches(path)) {
        return { success: false, error: 'File changed after it was read. Read it again before writing to avoid overwriting user edits.', path, stale_read: true }
      }
    }
    let bom: Buffer = Buffer.alloc(0)
    if (existsSync(path)) {
      const head = readFileSync(path).subarray(0, 3)
      if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) bom = head.subarray(0, 3)
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, Buffer.concat([bom, Buffer.from(content, 'utf-8')]))
    env.readState.mark(path)
    const diagnostics: Array<Record<string, unknown>> = []
    if (path.endsWith('.json')) {
      try { JSON.parse(content) } catch (e) {
        diagnostics.push({ severity: 'error', source: 'json', message: String(e) })
      }
    }
    env.onAssetRefresh?.(path)
    return {
      success: true, path, error: null, diagnostics,
      diagnostic_error_count: diagnostics.filter((d) => d.severity === 'error').length,
    }
  } catch (e) {
    return { success: false, error: String(e), path: filePath }
  }
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function detectLineEnding(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

function textwrapDedent(text: string): string {
  const lines = text.split('\n')
  const indents = lines.filter((l) => l.trim()).map((l) => (l.match(/^[ \t]*/) ?? [''])[0].length)
  if (!indents.length) return text
  const amount = Math.min(...indents)
  if (amount <= 0) return text
  return lines.map((l) => l.slice(amount)).join('\n')
}

function findOccurrences(content: string, needle: string): number[] {
  const out: number[] = []
  if (!needle) return out
  let idx = 0
  while (true) {
    const found = content.indexOf(needle, idx)
    if (found === -1) break
    out.push(found)
    idx = found + 1
  }
  return out
}

function applyRanges(content: string, ranges: Array<[number, number]>, newText: string, replaceAll: boolean): { content?: string; error?: string; replacements?: number } {
  if (ranges.length === 0) return { error: 'not_found' }
  if (!replaceAll && ranges.length > 1) return { error: 'ambiguous' }
  const selected = replaceAll ? ranges : ranges.slice(0, 1)
  let result = content
  for (let i = selected.length - 1; i >= 0; i--) {
    result = result.slice(0, selected[i][0]) + newText + result.slice(selected[i][1])
  }
  return { content: result, replacements: replaceAll ? ranges.length : 1 }
}

function lineStarts(text: string): number[] {
  const offsets = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1)
  return offsets
}

function lineWindowRanges(content: string, oldText: string, normalize: (line: string) => string): Array<[number, number]> {
  const contentLines = content.split(/(?<=\n)/)
  const oldLines = oldText.split(/(?<=\n)/)
  if (!oldLines.length) return []
  const oldKey = oldLines.map(normalize)
  const offsets = lineStarts(content)
  const out: Array<[number, number]> = []
  for (let i = 0; i + oldLines.length <= contentLines.length; i++) {
    const block = contentLines.slice(i, i + oldLines.length).map(normalize)
    if (block.every((v, j) => v === oldKey[j])) {
      const start = offsets[i]
      const endOffsetIndex = i + oldLines.length
      const end = endOffsetIndex < offsets.length ? offsets[endOffsetIndex] : content.length
      out.push([start, end])
    }
  }
  return out
}

function indentOfFirstLine(text: string): string {
  for (const line of text.split('\n')) {
    if (line.trim()) return (line.match(/^[ \t]*/) ?? [''])[0]
  }
  return ''
}

function reindent(text: string, oldIndent: string, targetIndent: string): string {
  if (oldIndent === targetIndent) return text
  return text.split('\n').map((line) => (line.startsWith(oldIndent) ? targetIndent + line.slice(oldIndent.length) : line)).join('\n')
}

function applyEditToContent(content: string, oldText: string, newText: string, replaceAll: boolean): { content: string | null; strategy: string | null; error?: string; replacements?: number } {
  const simpleStrategies: Array<[string, string, string]> = [
    ['exact', oldText, newText],
    ['strip_outer_whitespace', oldText.trim(), newText.trim()],
    ['tabs_as_spaces', oldText.replace(/\t/g, '    '), newText.replace(/\t/g, '    ')],
  ]
  for (const [strategy, oldValue, newValue] of simpleStrategies) {
    if (!oldValue) continue
    const indices = findOccurrences(content, oldValue)
    const r = applyRanges(content, indices.map((i) => [i, i + oldValue.length] as [number, number]), newValue, replaceAll)
    if (r.content !== undefined) return { content: r.content, strategy, replacements: r.replacements }
    if (r.error === 'ambiguous') return { content: null, strategy, error: 'ambiguous', replacements: indices.length }
  }
  const lineStrategies: Array<[string, (line: string) => string]> = [
    ['trim_trailing_whitespace', (l) => l.replace(/\s+$/, '')],
    ['normalize_whitespace', (l) => l.trim().replace(/\s+/g, ' ')],
    ['ignore_blank_lines', (l) => (l.trim() ? l.trim().replace(/\s+/g, ' ') : '')],
  ]
  for (const [strategy, key] of lineStrategies) {
    const ranges = lineWindowRanges(content, oldText, key)
    const r = applyRanges(content, ranges, newText, replaceAll)
    if (r.content !== undefined) return { content: r.content, strategy, replacements: r.replacements }
    if (r.error === 'ambiguous') return { content: null, strategy, error: 'ambiguous', replacements: ranges.length }
  }
  const oldDedented = textwrapDedent(oldText)
  if (oldDedented !== oldText) {
    const ranges = lineWindowRanges(content, oldDedented, (l) => l.replace(/\s+$/, ''))
    if (ranges.length) {
      const targetIndent = indentOfFirstLine(content.slice(ranges[0][0], ranges[0][1]))
      const newDedented = textwrapDedent(newText)
      const adjusted = reindent(newDedented, indentOfFirstLine(newDedented), targetIndent)
      const r = applyRanges(content, ranges, adjusted, replaceAll)
      if (r.content !== undefined) return { content: r.content, strategy: 'indentation_adjusted', replacements: r.replacements }
      if (r.error === 'ambiguous') return { content: null, strategy: 'indentation_adjusted', error: 'ambiguous', replacements: ranges.length }
    }
  }
  return { content: null, strategy: null, error: 'not_found', replacements: 0 }
}

function coerceEdits(args: Args): { edits?: Array<{ old_string: string; new_string: string; replace_all: boolean }>; error?: string } {
  const replaceAllDefault = Boolean(args.replace_all ?? false)
  if (args.edits !== undefined && args.edits !== null) {
    const edits = args.edits
    if (!Array.isArray(edits) || edits.length === 0) return { error: 'edits must be a non-empty array when provided' }
    const out = []
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i] as Record<string, unknown>
      if (!e || typeof e !== 'object') return { error: `edits[${i + 1}] must be an object` }
      const oldS = e.old_string ?? e.old
      const newS = e.new_string ?? e.new
      if (typeof oldS !== 'string' || typeof newS !== 'string') return { error: `edits[${i + 1}] must include string old_string and new_string` }
      out.push({ old_string: oldS, new_string: newS, replace_all: Boolean(e.replace_all ?? replaceAllDefault) })
    }
    return { edits: out }
  }
  if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
    return { error: 'Provide old_string/new_string, or provide edits=[{old_string, new_string, replace_all?}, ...]' }
  }
  return { edits: [{ old_string: args.old_string, new_string: args.new_string, replace_all: replaceAllDefault }] }
}

export function editFileTool(args: Args, env: FileToolEnv): unknown {
  const filePath = String(args.file_path ?? '')
  const path = resolve(filePath)
  if (!existsSync(path)) return { success: false, error: `File not found: ${filePath}`, diff: null }
  if (!statSync(path).isFile()) return { success: false, error: `Not a file: ${filePath}`, diff: null }
  const original = readFileSync(path, 'utf-8')
  if (!env.readState.has(path)) {
    return { success: false, error: 'Refusing to edit before read_file. Read the current file first so the edit is based on the latest content.', diff: null, requires_read: true }
  }
  if (!env.readState.matches(path)) {
    return { success: false, error: 'File changed after it was read. Read it again before editing.', diff: null, stale_read: true }
  }
  const coerced = coerceEdits(args)
  if (coerced.error || !coerced.edits) return { success: false, error: coerced.error ?? 'invalid edits', diff: null }
  if (coerced.edits.length > 20) return { success: false, error: 'Too many edits for one edit_file call; limit is 20 edits.', diff: null }
  for (let i = 0; i < coerced.edits.length; i++) {
    if (coerced.edits[i].old_string === coerced.edits[i].new_string) {
      return { success: false, error: `edits[${i + 1}] old_string and new_string must be different`, diff: null, edit_index: i + 1 }
    }
  }
  const ending = detectLineEnding(original)
  let result = normalizeLineEndings(original)
  let totalReplacements = 0
  const applied: Array<Record<string, unknown>> = []
  for (let i = 0; i < coerced.edits.length; i++) {
    const e = coerced.edits[i]
    const appliedResult = applyEditToContent(
      result, normalizeLineEndings(e.old_string), normalizeLineEndings(e.new_string), e.replace_all,
    )
    if (appliedResult.content === null) {
      return {
        success: false,
        error: `edits[${i + 1}] old_string not found uniquely in ${filePath}. No changes were written.`,
        diff: null, match_strategy: appliedResult.strategy, edit_index: i + 1,
      }
    }
    result = appliedResult.content
    totalReplacements += appliedResult.replacements ?? 0
    applied.push({ index: i + 1, match_strategy: appliedResult.strategy, replacements: appliedResult.replacements ?? 0 })
  }
  if (ending !== '\n') result = result.split('\n').join(ending)
  try {
    writeFileSync(path, result)
  } catch (e) {
    return { success: false, error: `Failed to write file: ${e}`, diff: null }
  }
  env.readState.mark(path)
  env.onAssetRefresh?.(path)
  const oldLines = original.split('\n')
  const newLines = result.split('\n')
  let additions = 0
  let deletions = 0
  for (const line of newLines) if (!oldLines.includes(line)) additions++
  for (const line of oldLines) if (!newLines.includes(line)) deletions++
  const diff = `--- ${filePath}\n+++ ${filePath}\n@@ -1 +1 @@\n(-${oldLines.length} lines / +${newLines.length} lines)`
  return {
    success: true, error: null, diff, path,
    match_strategy: applied.length === 1 ? applied[0].match_strategy : 'multiple',
    edit_count: applied.length, edits: applied, replacements: totalReplacements,
    additions, deletions,
  }
}

function listDirectoryTool(args: Args, env: FileToolEnv): unknown {
  const path = resolvePath(env.workspace, String(args.path ?? ''))
  try {
    if (!statSync(path).isDirectory()) return { entries: [], count: 0, path, error: `Not a directory: ${path}` }
    const pattern = typeof args.pattern === 'string' && args.pattern ? args.pattern : null
    let names = readdirSync(path)
    if (pattern) names = names.filter((n) => globToRegExp(pattern).test(n))
    names.sort()
    const entries = names.map((name) => {
      try {
         const st = statSync(join(path, name))
        return { name, is_file: st.isFile(), is_dir: st.isDirectory(), size: st.isFile() ? st.size : null }
      } catch {
        return { name, is_file: false, is_dir: false, size: null }
      }
    })
    return { entries, count: entries.length, path, error: null }
  } catch (e) {
    return { entries: [], count: 0, path, error: String(e) }
  }
}

export function isNativeFileTool(name: string): boolean {
  return NATIVE_FILE_TOOL_NAMES.has(name)
}

const NATIVE_FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read_file', 'write_file', 'edit_file', 'list_directory', 'create_directory', 'delete_file',
  'move_file', 'copy_file', 'file_exists', 'glob', 'grep', 'list_scripts', 'read_script',
  'update_user_instructions',
])

export { NATIVE_FILE_TOOL_NAMES }

// ── remaining simple file tools ─────────────────────────────────────────

const impls: Record<string, (args: Args, env: FileToolEnv) => unknown> = {
  read_file: readFileTool,
  write_file: writeFileTool,
  edit_file: editFileTool,
  list_directory: listDirectoryTool,
  create_directory(args, env) {
    const p = resolvePath(env.workspace, String(args.path ?? ''))
    try {
      const existed = existsSync(p)
      mkdirSync(p, { recursive: true })
      env.onAssetRefresh?.(p)
      return { success: true, path: p, created: !existed, error: null }
    } catch (e) {
      return { success: false, path: p, created: false, error: String(e) }
    }
  },
  delete_file(args, env) {
    const p = resolvePath(env.workspace, String(args.path ?? ''))
    try {
      if (!existsSync(p)) return { success: true, path: p, error: null }
      if (statSync(p).isDirectory()) {
        if (args.recursive) rmSync(p, { recursive: true, force: true })
        else rmdirSync(p)
      } else unlinkSync(p)
      env.onAssetRefresh?.(dirname(p))
      return { success: true, path: p, error: null }
    } catch (e) {
      return { success: false, path: p, error: String(e) }
    }
  },
  move_file(args, env) {
    const src = String(args.src ?? '')
    const dst = String(args.dst ?? '')
    try {
      const dest = resolve(dst)
      mkdirSync(dirname(dest), { recursive: true })
      renameSync(src, dest)
      env.onAssetRefresh?.(dirname(src)); env.onAssetRefresh?.(dest)
      return { success: true, src, dst, error: null }
    } catch (e) {
      return { success: false, src, dst, error: String(e) }
    }
  },
  copy_file(args, env) {
    const src = String(args.src ?? '')
    const dst = String(args.dst ?? '')
    try {
      const dest = resolve(dst)
      mkdirSync(dirname(dest), { recursive: true })
      if (statSync(src).isDirectory()) cpSync(src, dest, { recursive: true })
      else copyFileSync(src, dest)
      env.onAssetRefresh?.(dest)
      return { success: true, src, dst, error: null }
    } catch (e) {
      return { success: false, src, dst, error: String(e) }
    }
  },
  file_exists(args, env) {
    const p = resolvePath(env.workspace, String(args.path ?? ''))
    try {
      if (!existsSync(p)) return { exists: false, path: p, is_file: false, is_dir: false, size: null, error: null }
      const st = statSync(p)
      return { exists: true, path: p, is_file: st.isFile(), is_dir: st.isDirectory(), size: st.isFile() ? st.size : null, error: null }
    } catch (e) {
      return { exists: false, path: p, is_file: false, is_dir: false, size: null, error: String(e) }
    }
  },
  glob(args, env) {
    const pattern = String(args.pattern ?? '')
    const root = resolvePath(env.workspace, String(args.path ?? env.workspace ?? '.'))
    try {
      if (!existsSync(root)) return { output: `Path not found: ${root}`, count: 0, truncated: false, error: 'path_not_found', search_path: root }
      const files: string[] = []
      const st = statSync(root)
      if (st.isDirectory()) walkFiles(root, files)
      else files.push(root)
      let items = files
        .filter((f) => matchGlob(relative(root, f).split('\\').join('/'), pattern) || matchGlob(basename(f), pattern))
        .map((f) => {
          try { return { path: f, mtime: statSync(f).mtimeMs } } catch { return { path: f, mtime: 0 } }
        })
      items.sort((a, b) => b.mtime - a.mtime)
      const truncated = items.length > MAX_GLOB_RESULTS
      items = items.slice(0, MAX_GLOB_RESULTS)
      let output = items.map((i) => i.path).join('\n')
      if (truncated) output += `\n(Results are truncated: showing first ${MAX_GLOB_RESULTS} results...)`
      return { output, count: items.length, truncated, error: null, search_path: root }
    } catch (e) {
      return { output: String(e), count: 0, truncated: false, error: String(e), search_path: root }
    }
  },
  grep(args, env) {
    const pattern = String(args.pattern ?? '')
    const root = resolvePath(env.workspace, String(args.path ?? env.workspace ?? '.'))
    const include = typeof args.include === 'string' && args.include ? args.include : null
    try {
      const re = new RegExp(pattern)
      const files: string[] = []
      if (statSync(root).isDirectory()) walkFiles(root, files)
      else files.push(root)
      if (include) {
        const includeRe = globToRegExp(include)
        const needle = include.includes('/') ? include : include.replace(/^\*\*\//, '')
        const filtered = files.filter((f) => includeRe.test(basename(f)) || includeRe.test(relative(root, f).split('\\').join('/')) || globToRegExp(needle.replace(/^\*\*\//, '')).test(basename(f)))
        files.length = 0
        files.push(...filtered)
      }
      const items: Array<{ file: string; line: number; text: string }> = []
      for (const f of files) {
        try {
          if (statSync(f).size > 5 * 1024 * 1024) continue
          const lines = readFileSync(f, 'utf-8').split('\n')
          for (let i = 0; i < lines.length; i++) {
            if (re.test(lines[i])) {
              items.push({ file: f, line: i + 1, text: lines[i].trim() })
              if (items.length >= MAX_GREP_RESULTS) break
            }
          }
        } catch { /* skip unreadable */ }
        if (items.length >= MAX_GREP_RESULTS) break
      }
      const truncated = items.length >= MAX_GREP_RESULTS
      items.sort((a, b) => {
        try { return statSync(b.file).mtimeMs - statSync(a.file).mtimeMs } catch { return 0 }
      })
      const seen = new Set<string>()
      const outLines: string[] = []
      for (const it of items) {
        if (!seen.has(it.file)) { outLines.push(`${it.file}:`); seen.add(it.file) }
        outLines.push(`  Line ${it.line}: ${it.text}`)
      }
      const output = `Found ${items.length} matches${truncated ? ` (showing first ${MAX_GREP_RESULTS})` : ''}\n` + outLines.join('\n')
      return { output, matches: items.length, truncated, error: null, search_path: root }
    } catch (e) {
      return { output: String(e), matches: 0, truncated: false, error: String(e), search_path: root }
    }
  },
  list_scripts(args, env) {
    const workspace = env.workspace
    if (!workspace) return { success: false, error: 'A workspace is required to inspect reusable scripts.' }
    const scriptRoot = join(workspace, 'script')
    if (!existsSync(scriptRoot)) return { success: true, scripts: [], script_root: scriptRoot }
    const limit = Math.max(1, Math.min(100, Number(args.limit ?? 20) || 20))
    const needle = String(args.query ?? '').trim().toLowerCase()
    const kind = String(args.kind ?? '').trim().toLowerCase()
    const files: string[] = []
    walkFiles(scriptRoot, files)
    const records = files
      .filter((f) => f.endsWith('.py'))
      .map((f) => {
        let meta: Record<string, any> = {}
        try { meta = JSON.parse(readFileSync(f.replace(/\.py$/, '.metadata.json'), 'utf-8')) } catch { /* ignore */ }
        const st = statSync(f)
        return {
          id: relative(workspace, f).split('\\').join('/'),
          path: relative(workspace, f).split('\\').join('/'),
          abs_path: f, name: basename(f),
          semantic_name: meta.semantic_name || basename(f, '.py'),
          description: meta.description || '',
          run_id: meta.run_id ?? null, step: meta.step ?? null,
          timestamp: meta.timestamp ?? null, loop_kind: meta.loop_kind ?? null,
          has_error: Boolean(meta.has_error), size_bytes: st.size, mtime: st.mtimeMs,
        }
      })
      .filter((r) => {
        if (needle) {
          const hay = [r.name, r.path, r.semantic_name, r.description, r.run_id].join(' ').toLowerCase()
          if (!hay.includes(needle)) return false
        }
        if (kind === 'error' && !r.has_error) return false
        if (kind === 'ok' && r.has_error) return false
        return true
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
    return { success: true, scripts: records, script_root: scriptRoot }
  },
  read_script(args, env) {
    const workspace = env.workspace
    if (!workspace) return { success: false, error: 'A workspace is required to inspect reusable scripts.' }
    const raw = String(args.script_path ?? '')
    const path = resolvePath(workspace, raw)
    const scriptRoot = resolve(workspace, 'script')
    if (!path.endsWith('.py')) throw new Error(`script_path must point to a .py file: ${raw}`)
    if (path !== scriptRoot && !path.startsWith(scriptRoot + '/')) {
      throw new Error(`script_path must be under the workspace script directory: ${raw}`)
    }
    if (!existsSync(path)) return { success: false, error: `script not found: ${raw}` }
    env.readState.mark(path)
    const content = readFileSync(path, 'utf-8')
    const limit = Math.max(1000, Math.min(200000, Number(args.max_chars ?? 20000) || 20000))
    let metadata: Record<string, unknown> = {}
    try { metadata = JSON.parse(readFileSync(path.replace(/\.py$/, '.metadata.json'), 'utf-8')) } catch { /* ignore */ }
    return {
      success: true,
      path: relative(workspace, path).split('\\').join('/'),
      abs_path: path, metadata, content: content.slice(0, limit),
      truncated: content.length > limit, size_chars: content.length,
    }
  },
  update_user_instructions(args, env) {
    const entry = String(args.entry ?? '').trim()
    const home = homedir()
    const filePath = join(home, '.opengis', 'user_instructions.md')
    let current = ''
    try { current = readFileSync(filePath, 'utf-8').trim() } catch { /* new file */ }
    const line = `[agent] ${entry}`
    let newContent = current ? current + '\n' + line : line
    let lines = newContent.split('\n')
    while (lines.join('\n').length > 2000) {
      const idx = lines.findIndex((l) => l.startsWith('[agent]'))
      if (idx < 0) break
      lines.splice(idx, 1)
    }
    const final = lines.join('\n')
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, final + '\n', 'utf-8')
    return { content: final, appended: line }
  },
}

export function runNativeFileTool(name: string, args: Args, env: FileToolEnv): unknown | undefined {
  const impl = impls[name]
  if (!impl) return undefined
  return impl(args, env)
}
