import { randomBytes } from 'node:crypto'
import { createConnection, createServer, type Socket } from 'node:net'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

export type MapEndpoint = { path: string; token: string }
type MapRequest = (method: string, params: unknown, call?: MapCallIdentity) => Promise<unknown>

/** R07: identity attached to every map-channel request (dedupe + audit). */
export type MapCallIdentity = {
  runId?: string
  generation?: number
  callId?: string
  seq?: number
}

function mapCallKey(call: unknown): string | null {
  if (!call || typeof call !== 'object') return null
  const c = call as MapCallIdentity
  if (typeof c.callId !== 'string' || !c.callId) return null
  return `${c.runId ?? ''}|${c.callId}|${c.seq ?? ''}`
}

// One authenticated, local-only connection per Pi run. The renderer never
// exposes a TCP port. Only the preload owns the listener and dispatch function.
function pipePath(name: string) {
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\' + name
    : '/tmp/' + name + '.sock'
}

export async function openMapChannel(
  dispatch: MapRequest,
): Promise<MapEndpoint> {
  const name = 'opengis-pi-' + randomBytes(16).toString('hex')
  const path = pipePath(name)
  const token = randomBytes(32).toString('hex')
  let claimed = false
  // R07: remember completed map calls by (runId, callId, seq) so a repeated
  // delivery on this channel returns the same answer instead of re-applying
  // a side-effecting map operation.
  const seenCalls = new Map<string, { value?: unknown; error?: string }>()
  const listener = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    const serve = async () => {
      const lines = createInterface({ input: socket, crlfDelay: Infinity })
      let authenticated = false
      for await (const line of lines) {
        if (!authenticated) {
          if (claimed || line !== token) break
          authenticated = claimed = true
          clearTimeout(expiry)
          listener.close()
          socket.setTimeout(0)
          socket.write('ready\n')
          continue
        }
        const msg = JSON.parse(line)
        const { method, params } = msg
        const call = msg.call as MapCallIdentity | undefined
        const key = mapCallKey(call)
        if (key && seenCalls.has(key)) {
          const previous = seenCalls.get(key)!
          socket.write(JSON.stringify(
            previous.error !== undefined ? { error: previous.error } : { value: previous.value ?? null },
          ) + '\n')
          continue
        }
        try {
          if (
            typeof method !== 'string' ||
            !method.startsWith('rpc.ui.map.') ||
            method === 'rpc.ui.map.set_basemap'
          )
            throw new Error('Unavailable map method')
          const value = await dispatch(method, params, call)
          if (key) {
            if (seenCalls.size > 2000) seenCalls.clear()
            seenCalls.set(key, { value: value ?? null })
          }
          socket.write(JSON.stringify({ value: value ?? null }) + '\n')
        } catch (error) {
          if (key) {
            if (seenCalls.size > 2000) seenCalls.clear()
            seenCalls.set(key, { error: String(error) })
          }
          socket.write(JSON.stringify({ error: String(error) }) + '\n')
        }
      }
    }
    void serve()
      .catch(() => {})
      .finally(() => socket.destroy())
  })
  const expiry = setTimeout(() => listener.close(), 10000)
  expiry.unref()
  listener.listen(path)
  await once(listener, 'listening')
  return { path, token }
}

export class PiMapClient {
  private socket?: Socket
  private replies?: AsyncIterator<string>
  /** R07: effect classification of the most recent failure. */
  lastEffect: 'none' | 'unknown' | 'done' = 'none'

  private async read() {
    const reply = await this.replies?.next()
    if (!reply || reply.done) throw new Error('Map channel disconnected')
    return reply.value
  }

  async request(
    endpoint: MapEndpoint | undefined,
    method: string,
    params: unknown,
    call?: MapCallIdentity,
  ) {
    if (endpoint) {
      const name = endpoint.path.match(/opengis-pi-[a-f0-9]{32}/)?.[0]
      if (!name || endpoint.path !== pipePath(name))
        throw new Error('Invalid map channel address')
      this.close()
      this.lastEffect = 'none'
      const socket = createConnection(endpoint.path)
      this.socket = socket
      socket.on('error', () => socket.destroy())
      socket.setTimeout(65000, () => socket.destroy())
      this.replies = createInterface({ input: socket, crlfDelay: Infinity })[
        Symbol.asyncIterator
      ]()
      socket.write(endpoint.token + '\n')
      if ((await this.read()) !== 'ready')
        throw new Error('Map channel rejected')
    }
    const socket = this.socket
    if (!socket || socket.destroyed) {
      this.lastEffect = 'none'
      throw new Error('Map channel closed')
    }
    socket.setTimeout(65000)
    // The request is now on the wire: from here on a failure means the write
    // may or may not have been applied (sent but unconfirmed).
    this.lastEffect = 'unknown'
    socket.write(JSON.stringify({ method, params, call }) + '\n')
    const reply = JSON.parse(await this.read())
    socket.setTimeout(0)
    if (reply.error) throw new Error(reply.error)
    this.lastEffect = 'done'
    return reply.value
  }

  close() {
    this.socket?.destroy()
    this.socket = undefined
  }
}
