/**
 * Electron-Main-side owner of the persistent Pi Runtime child process.
 *
 * Spawns the runtime entry with ELECTRON_RUN_AS_NODE=1, reads its NDJSON stdout,
 * validates frames, forwards them to the agent host and exposes the state
 * machine: start → ready → draining → stopped | crashed.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { validateFrame, type Frame } from './protocol.ts'

export type PiManagerState = 'stopped' | 'starting' | 'ready' | 'draining' | 'crashed' | 'stopping'

export type PiManagerOptions = {
  entry: string
  node?: string
  env?: Record<string, string>
  onFrame: (frame: Frame) => void
  onCrashed?: (generation: number, code: number | null) => void
  startTimeoutMs?: number
  maxRestarts?: number
  restartWindowMs?: number
  autoRestart?: boolean
}

const DEFAULT_START_TIMEOUT = 10_000
const DEFAULT_MAX_RESTARTS = 3
const DEFAULT_RESTART_WINDOW = 60_000

export class PiManager {
  state: PiManagerState = 'stopped'
  generation = 0
  readonly options: PiManagerOptions
  private proc: ChildProcessWithoutNullStreams | null = null
  private readyWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = []
  private startPromise: Promise<void> | null = null
  private restartTimestamps: number[] = []
  private stopping = false
  private lastError: string | null = null

  constructor(options: PiManagerOptions) {
    this.options = options
  }

  get lastErrorText(): string | null {
    return this.lastError
  }

  get pid(): number | null {
    return this.proc?.pid ?? null
  }

  /** Start the runtime. Concurrent callers share the same in-flight promise. */
  start(): Promise<void> {
    if (this.state === 'ready' && this.proc) return Promise.resolve()
    if (this.startPromise) return this.startPromise
    this.stopping = false
    this.state = 'starting'
    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.lastError = String(error)
        this.state = 'crashed'
        this.startPromise = null
        reject(error)
      }
      const timer = setTimeout(() => {
        try {
          this.proc?.kill()
        } catch { /* ignore */ }
        fail(new Error(`Pi runtime did not become ready within ${this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT}ms`))
      }, this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT)
      timer.unref?.()
      this.readyWaiters.push({
        resolve: () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.startPromise = null
          resolve()
        },
        reject: fail,
      })
      this.spawnChild()
    })
    return this.startPromise
  }

  private spawnChild(): void {
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...(this.options.env ?? {}),
      ELECTRON_RUN_AS_NODE: '1',
    }
    const node = this.options.node ?? process.execPath
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(node, [this.options.entry], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams
    } catch (error) {
      this.rejectReady(new Error(`failed to spawn Pi runtime: ${String(error)}`))
      return
    }
    this.proc = child
    this.generation += 1
    const generation = this.generation

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      if (!line.trim()) return
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      const checked = validateFrame(parsed)
      if (!checked.ok) return
      const frame = checked.frame
      if (frame.kind === 'event' && frame.method === 'runtime.ready') {
        if (this.state === 'starting') this.state = 'ready'
        this.resolveReady()
      }
      this.options.onFrame(frame)
    })
    child.stderr?.on('data', (chunk) => {
      // stderr is diagnostic only; never protocol data.
      const text = String(chunk)
      if (text.trim()) this.lastError = text.trim().slice(0, 2000)
    })
    child.on('error', (error) => {
      this.lastError = String(error)
      this.rejectReady(error instanceof Error ? error : new Error(String(error)))
    })
    child.on('exit', (code) => {
      if (this.proc !== child) return
      this.proc = null
      const wasStopping = this.stopping || this.state === 'stopping' || this.state === 'draining'
      if (wasStopping) {
        this.state = 'stopped'
        return
      }
      this.state = 'crashed'
      this.rejectReady(new Error(`Pi runtime exited with code ${code}`))
      this.options.onCrashed?.(generation, code)
      if (this.options.autoRestart) {
        const now = Date.now()
        this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < (this.options.restartWindowMs ?? DEFAULT_RESTART_WINDOW))
        if (this.restartTimestamps.length < (this.options.maxRestarts ?? DEFAULT_MAX_RESTARTS)) {
          this.restartTimestamps.push(now)
          void this.start().catch(() => {})
        }
      }
    })
  }

  private resolveReady(): void {
    const waiters = this.readyWaiters.splice(0)
    for (const w of waiters) w.resolve()
  }

  private rejectReady(error: Error): void {
    const waiters = this.readyWaiters.splice(0)
    for (const w of waiters) w.reject(error)
  }

  send(frame: Frame): void {
    if (!this.proc || this.state === 'stopped' || this.state === 'crashed' || this.state === 'stopping') {
      throw new Error(`Pi runtime is not running (state=${this.state})`)
    }
    this.proc.stdin.write(JSON.stringify(frame) + '\n')
  }

  /** Graceful stop: stop accepting work, cancel active run, then close. */
  async stop(): Promise<void> {
    if (!this.proc) {
      this.state = 'stopped'
      return
    }
    this.stopping = true
    this.state = 'draining'
    const proc = this.proc
    this.state = 'stopping'
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch { /* ignore */ }
        resolve()
      }, 3000)
      timer.unref?.()
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        const frame = {
          v: 1 as const,
          kind: 'request' as const,
          method: 'shutdown',
          requestId: `shutdown-${Date.now()}`,
          seq: 1,
          workspaceId: '',
          conversationId: '',
          runId: '',
          generation: this.generation,
          payload: {},
        }
        proc.stdin.write(JSON.stringify(frame) + '\n')
      } catch {
        /* will be killed by the timeout */
      }
    })
    if (this.proc === proc) this.proc = null
    this.state = 'stopped'
    this.stopping = false
  }
}
