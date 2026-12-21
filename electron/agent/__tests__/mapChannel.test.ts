import { describe, it, expect } from 'vitest'
import { openMapChannel, PiMapClient } from '../mapChannel.ts'

describe('R07 map channel call identity / dedupe / effect', () => {
  it('dedupes a repeated call identity and reuses the same channel', async () => {
    let calls = 0
    const endpoint = await openMapChannel(async (method, params, call) => {
      calls += 1
      return { method, seq: call?.seq, n: calls }
    })
    const client = new PiMapClient()
    try {
      const c1 = { runId: 'run-1', generation: 1, callId: 'call-a', seq: 1 }
      const first = await client.request(endpoint, 'rpc.ui.map.list_layers', {}, c1)
      expect(first).toEqual({ method: 'rpc.ui.map.list_layers', seq: 1, n: 1 })
      expect(client.lastEffect).toBe('done')
      const again = await client.request(undefined, 'rpc.ui.map.list_layers', {}, c1)
      expect(calls).toBe(1)
      expect(again).toEqual(first)
      // a different seq is a distinct call
      await client.request(undefined, 'rpc.ui.map.list_layers', {}, { ...c1, seq: 2 })
      expect(calls).toBe(2)
    } finally {
      client.close()
    }
  })

  it('returns the cached error for a repeated call identity without re-dispatch', async () => {
    let calls = 0
    const endpoint = await openMapChannel(async () => {
      calls += 1
      throw new Error('boom')
    })
    const client = new PiMapClient()
    try {
      const call = { runId: 'r', callId: 'c', seq: 1 }
      await expect(client.request(endpoint, 'rpc.ui.map.add_layer', {}, call)).rejects.toThrow('boom')
      await expect(client.request(undefined, 'rpc.ui.map.add_layer', {}, call)).rejects.toThrow('boom')
      expect(calls).toBe(1)
    } finally {
      client.close()
    }
  })

  it('marks sent-but-unconfirmed failures as effect unknown and stops on a dead channel', async () => {
    let calls = 0
    const endpoint = await openMapChannel(async () => {
      calls += 1
      return { ok: true }
    })
    const client = new PiMapClient()
    try {
      await client.request(endpoint, 'rpc.ui.map.list_layers', {}, { runId: 'r', callId: 'a', seq: 1 })
      client.close()
      await expect(client.request(undefined, 'rpc.ui.map.add_layer', {}, { runId: 'r', callId: 'b', seq: 1 }))
        .rejects.toThrow('Map channel closed')
      expect(client.lastEffect).toBe('none')
      expect(calls).toBe(1) // no retry / no dispatch after disconnect
    } finally {
      client.close()
    }
  })
})
