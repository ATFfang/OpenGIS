/** Persistent Pi runtime stdio entry (T2). One process, many sessions. */
import { createInterface } from 'node:readline'
import { PiRuntime } from './runtime.ts'
import type { Frame } from './protocol.ts'

function send(frame: Frame): void {
  process.stdout.write(JSON.stringify(frame) + '\n')
}

let shuttingDown = false
const runtime = new PiRuntime(send, {
  onClose: () => {
    shuttingDown = true
    setImmediate(() => process.exit(0))
  },
})

runtime.ready()

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', (line: string) => {
  if (!line.trim()) return
  let frame: unknown
  try {
    frame = JSON.parse(line)
  } catch {
    return // malformed frames are dropped; the sender sees no response
  }
  void runtime.handleFrame(frame).catch((error) => {
    // Never write diagnostics to stdout: it is the protocol channel.
    process.stderr.write('[pi-runtime] ' + String(error) + '\n')
  })
})
lines.on('close', () => {
  if (!shuttingDown) process.exit(0)
})
process.on('SIGTERM', () => {
  try {
    process.stdin.destroy()
  } catch {}
  process.exit(0)
})
