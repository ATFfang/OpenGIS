import { describe, it, expect, vi, afterEach } from 'vitest'
import { enqueueStreamingCodePart, flushBufferedCodePart, useChatStore } from './chatStore'
import type { MessagePart } from '@/types/chat'

function makeState() {
  const state: any = {
    activeConversationId: 'conv-B',
    conversations: [
      { id: 'conv-A', messages: [] },
      { id: 'conv-B', messages: [] },
    ],
  }
  const set = (updater: any) => {
    const patch = typeof updater === 'function' ? updater(state) : updater
    Object.assign(state, patch)
  }
  return { state, set }
}

function codePart(text: string): MessagePart {
  return {
    id: 'run-A:code:1', type: 'code', status: 'streaming', text,
    tool: 'execute_code', call_id: 'c1', run_id: 'run-A', data: {},
  } as any
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  useChatStore.setState(useChatStore.getInitialState(), true)
})

it.each([true, false])('holds the cancelling state when Main accepts the request (%s)', async (cancelled) => {
  const piCancel = vi.fn().mockResolvedValue({ cancelled })
  vi.stubGlobal('window', { electronAPI: { piCancel } })
  useChatStore.setState({ activeConversationId: 'conv-A', runStates: { 'conv-A': 'running' }, isStreaming: true })
  await useChatStore.getState().abortTask()
  expect(piCancel).toHaveBeenCalledOnce()
  expect(useChatStore.getState().runStates['conv-A']).toBe(cancelled ? 'cancelling' : 'running')
  expect(useChatStore.getState().isCancelling).toBe(cancelled)
  expect(useChatStore.getState().isStreaming).toBe(!cancelled)
})

describe('R04 streamed code part buffer is pinned to its owning conversation', () => {
  it('flushing after switching the visible conversation writes to A, not B', () => {
    vi.useFakeTimers()
    const { state, set } = makeState()
    enqueueStreamingCodePart(codePart('print(1)'), set, 'conv-A')
    // user switches to B before the flush timer fires
    state.activeConversationId = 'conv-B'
    vi.advanceTimersByTime(1000)
    const a = state.conversations.find((c: any) => c.id === 'conv-A')
    const b = state.conversations.find((c: any) => c.id === 'conv-B')
    expect(JSON.stringify(a.messages)).toContain('print(1)')
    expect(JSON.stringify(b.messages)).not.toContain('print(1)')
  })

  it('explicit flush after a switch also respects the captured conversation', () => {
    const { state, set } = makeState()
    enqueueStreamingCodePart(codePart('print(2)'), set, 'conv-A')
    state.activeConversationId = 'conv-B'
    flushBufferedCodePart(set)
    const b = state.conversations.find((c: any) => c.id === 'conv-B')
    const a = state.conversations.find((c: any) => c.id === 'conv-A')
    expect(JSON.stringify(b.messages)).not.toContain('print(2)')
    expect(JSON.stringify(a.messages)).toContain('print(2)')
  })
})
