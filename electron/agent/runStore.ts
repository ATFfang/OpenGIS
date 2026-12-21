/**
 * R05: TypeScript RunStore — writes the same on-disk layout as the old
 * Python RunArchive (`.opengis/runs/<run_id>/`), so the existing Runs UI and
 * Python `rpc.runs.list/get` readers keep working.
 *
 * Files: meta.json (atomic rewrite), tool_calls.jsonl, message_parts.jsonl,
 * events.jsonl, steps.jsonl, artifacts.jsonl, llm_usage.jsonl, final_answer.md.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type RunStoreStatus = 'running' | 'success' | 'error' | 'cancelled'

export type RunStoreOptions = {
  workspacePath: string | null
  runId: string
  prompt: string
  model?: string
}

export class RunStore {
  readonly runId: string
  readonly dir: string | null
  readonly errors: string[] = []
  private meta: Record<string, any>
  private closed = false

  constructor(options: RunStoreOptions) {
    this.runId = options.runId
    this.dir = options.workspacePath
      ? join(options.workspacePath, '.opengis', 'runs', options.runId)
      : null
    this.meta = {
      run_id: options.runId,
      status: 'running',
      prompt: options.prompt,
      workspace_path: options.workspacePath ?? null,
      model: options.model ?? '',
      pre_sha: null,
      post_sha: null,
      scripts_dir: null,
      created_at: new Date().toISOString(),
      finished_at: null,
      step_count: 0,
      tool_call_count: 0,
      message_part_count: 0,
      risky_ops: [],
      error: null,
    }
  }

  /** Create the run directory and initial files. Returns false on IO failure. */
  open(): boolean {
    if (!this.dir) return false
    try {
      mkdirSync(this.dir, { recursive: true })
      for (const name of [
        'steps.jsonl', 'tool_calls.jsonl', 'artifacts.jsonl', 'events.jsonl',
        'message_parts.jsonl', 'llm_usage.jsonl',
      ]) {
        const path = join(this.dir, name)
        if (!existsSync(path)) writeFileSync(path, '', 'utf-8')
      }
      return this.flushMeta()
    } catch (e) {
      this.errors.push(String(e))
      return false
    }
  }

  private flushMeta(): boolean {
    if (!this.dir) return false
    try {
      const path = join(this.dir, 'meta.json')
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(this.meta, null, 2), 'utf-8')
      renameSync(tmp, path)
      return true
    } catch (e) {
      this.errors.push(String(e))
      return false
    }
  }

  private append(name: string, entry: Record<string, unknown>): boolean {
    if (!this.dir) return false
    try {
      appendFileSync(join(this.dir, name), JSON.stringify(entry) + '\n', 'utf-8')
      return true
    } catch (e) {
      this.errors.push(String(e))
      return false
    }
  }

  recordMessagePart(part: Record<string, any>): void {
    if (this.append('message_parts.jsonl', {
      ...part, run_id: this.runId, ts: new Date().toISOString(),
    })) {
      this.meta.message_part_count = Number(this.meta.message_part_count || 0) + 1
    }
  }

  recordToolCall(entry: Record<string, any>): void {
    const record = {
      call_id: entry.call_id ?? '',
      name: entry.name ?? '',
      arguments: entry.arguments ?? {},
      output: entry.output ?? '',
      error: entry.error ?? null,
      duration_ms: entry.duration_ms ?? null,
      status: entry.status ?? (entry.error ? 'error' : 'completed'),
      metadata: entry.metadata ?? {},
      ts: new Date().toISOString(),
    }
    if (this.append('tool_calls.jsonl', record)) {
      if (record.status === 'completed' || record.status === 'error' || record.status === 'cancelled') {
        this.meta.tool_call_count = Number(this.meta.tool_call_count || 0) + 1
      }
    }
  }

  recordStep(entry: Record<string, any>): void {
    const record = {
      step: entry.step ?? (Number(this.meta.step_count || 0) + 1),
      kind: entry.kind ?? '',
      code: entry.code ?? '',
      output: entry.output ?? '',
      error: entry.error ?? null,
      script_path: entry.script_path ?? null,
      ts: new Date().toISOString(),
    }
    if (this.append('steps.jsonl', record)) {
      this.meta.step_count = Number(this.meta.step_count || 0) + 1
    }
  }

  recordArtifact(entry: Record<string, any>): void {
    const record = { ...entry, run_id: this.runId, ts: new Date().toISOString() }
    if (this.append('artifacts.jsonl', record)) {
      this.meta.artifact_count = Number(this.meta.artifact_count || 0) + 1
    }
  }

  recordUsage(usage: Record<string, unknown>): void {
    this.append('llm_usage.jsonl', { run_id: this.runId, usage, ts: new Date().toISOString() })
  }

  /** Finalise the archive (idempotent). */
  close(status: RunStoreStatus, extra: { error?: string | null; finalAnswer?: string | null } = {}): void {
    if (this.closed) return
    this.closed = true
    this.meta.status = status
    this.meta.finished_at = new Date().toISOString()
    if (extra.error != null) this.meta.error = extra.error
    if (this.dir && extra.finalAnswer) {
      try {
        writeFileSync(join(this.dir, 'final_answer.md'), extra.finalAnswer, 'utf-8')
      } catch (e) {
        this.errors.push(String(e))
      }
    }
    this.flushMeta()
  }

  get errorText(): string | null {
    return this.errors.length ? this.errors.slice(-3).join('; ') : null
  }
}
