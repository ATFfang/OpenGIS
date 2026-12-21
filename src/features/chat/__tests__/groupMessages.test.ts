/**
 * groupMessages —— 让"一轮 agent 回答"只画一个机器人头像的分组逻辑。
 *
 * 关键场景：
 *   - 纯 assistant 消息（reasoning → code → code_result → text）合并成一组
 *   - user 消息每条独立一组
 *   - user → assistant → user → assistant → user → assistant 的多轮对话
 *     groups 数 == user 组数 + assistant 组数
 */

import { describe, expect, it } from 'vitest'
import type { ChatMessage, SayType, AskType } from '@/types/chat'
import { groupMessages, roleOf, splitToolHistory } from '../groupMessages'

let tsCounter = 1_700_000_000_000
function msg(opts: {
  say?: SayType
  ask?: AskType
  text?: string
  partial?: boolean
}): ChatMessage {
  tsCounter += 1
  return {
    ts: tsCounter,
    type: opts.ask ? 'ask' : 'say',
    say: opts.say,
    ask: opts.ask,
    text: opts.text,
    partial: opts.partial,
  }
}

describe('roleOf', () => {
  it('classifies user / system / assistant correctly', () => {
    expect(roleOf(msg({ say: 'user_feedback', text: 'hi' }))).toBe('user')
    expect(roleOf(msg({ say: 'text', text: 'ok' }))).toBe('assistant')
    expect(roleOf(msg({ say: 'reasoning', text: '...' }))).toBe('assistant')
    expect(roleOf(msg({ say: 'code', text: 'print(1)' }))).toBe('assistant')
    expect(roleOf(msg({ say: 'code_result', text: '1' }))).toBe('assistant')
    expect(roleOf(msg({ say: 'tool', text: 'add_layer' }))).toBe('assistant')
    expect(roleOf(msg({ say: 'error', text: 'boom' }))).toBe('assistant')
  })
})

describe('groupMessages', () => {
  it('returns [] for empty input', () => {
    expect(groupMessages([])).toEqual([])
  })

  it('merges a full assistant turn (reasoning → code → code_result → text) into ONE group', () => {
    const messages = [
      msg({ say: 'user_feedback', text: '加载 csv' }),
      msg({ say: 'reasoning', text: 'Let me think...' }),
      msg({ say: 'code', text: 'add_layer("data.csv")' }),
      msg({ say: 'code_result', text: '{"layer_id": "L1"}' }),
      msg({ say: 'text', text: '已经加载完成。' }),
    ]
    const groups = groupMessages(messages)

    // 1 user + 1 merged assistant = 2 groups
    expect(groups).toHaveLength(2)
    expect(groups[0].role).toBe('user')
    expect(groups[0].items).toHaveLength(1)
    expect(groups[1].role).toBe('assistant')
    // 关键：4 条 assistant 消息全合并到同一组（同一个头像）
    expect(groups[1].items).toHaveLength(4)
    expect(groups[1].items.map((m) => m.say)).toEqual([
      'reasoning',
      'code',
      'code_result',
      'text',
    ])
  })

  it('keeps user messages in separate groups (does not merge consecutive user messages)', () => {
    const messages = [
      msg({ say: 'user_feedback', text: 'hi' }),
      msg({ say: 'user_feedback', text: 'another' }),
    ]
    const groups = groupMessages(messages)
    // 两条 user 消息各自独立，不合并
    expect(groups).toHaveLength(2)
    expect(groups.every((g) => g.role === 'user' && g.items.length === 1)).toBe(true)
  })

  it('handles multi-round conversation (U → A → U → A)', () => {
    const messages = [
      msg({ say: 'user_feedback', text: 'q1' }),
      msg({ say: 'reasoning', text: 'think1' }),
      msg({ say: 'text', text: 'ans1' }),
      msg({ say: 'user_feedback', text: 'q2' }),
      msg({ say: 'code', text: 'do2' }),
      msg({ say: 'code_result', text: 'out2' }),
      msg({ say: 'text', text: 'ans2' }),
    ]
    const groups = groupMessages(messages)
    expect(groups.map((g) => g.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(groups[1].items).toHaveLength(2) // reasoning + text
    expect(groups[3].items).toHaveLength(3) // code + code_result + text
  })

  it('assistant → user_feedback breaks the group (even if next is assistant again)', () => {
    const messages = [
      msg({ say: 'text', text: 'a1' }),
      msg({ say: 'user_feedback', text: 'interrupt' }),
      msg({ say: 'text', text: 'a2' }),
    ]
    const groups = groupMessages(messages)
    expect(groups).toHaveLength(3)
    expect(groups[0].items[0].text).toBe('a1')
    expect(groups[2].items[0].text).toBe('a2')
  })

  it('preserves message order inside each group', () => {
    const m1 = msg({ say: 'reasoning', text: '1' })
    const m2 = msg({ say: 'code', text: '2' })
    const m3 = msg({ say: 'code_result', text: '3' })
    const groups = groupMessages([m1, m2, m3])
    expect(groups).toHaveLength(1)
    expect(groups[0].items).toEqual([m1, m2, m3])
  })

  it('moves only the legacy combined answer behind tools from its own run', () => {
    const oldAnswer: ChatMessage = {
      ...msg({ say: 'text', text: 'old answer' }),
      runId: 'old',
      parts: [{ id: 'old:text:final', type: 'text', status: 'completed', text: 'old answer' }],
    }
    const oldTool = { ...msg({ say: 'tool' }), runId: 'old' }
    const newPreamble = { ...msg({ say: 'text', text: 'new preamble' }), runId: 'new' }
    const newTool = { ...msg({ say: 'tool' }), runId: 'new' }
    expect(groupMessages([oldAnswer, oldTool, newPreamble, newTool])[0].items)
      .toEqual([oldTool, oldAnswer, newPreamble, newTool])
  })

  it('collects every tool, code, and output part while keeping answer text outside', () => {
    const mixed: ChatMessage = {
      ...msg({ say: 'text' }),
      parts: [
        { id: 'intro', type: 'text', status: 'completed' },
        { id: 'call-1', type: 'tool', status: 'completed' },
        { id: 'code-1', type: 'code', status: 'completed' },
        { id: 'explanation', type: 'text', status: 'completed' },
      ],
    }
    const output: ChatMessage = {
      ...msg({ say: 'code_result' }),
      parts: [
        { id: 'output-1', type: 'tool_output', status: 'completed' },
        { id: 'call-2', type: 'tool', status: 'completed' },
      ],
    }
    const answer = msg({ say: 'text', text: 'Final answer' })
    const result = splitToolHistory([mixed, output, answer])
    expect(result.before[0].parts?.map((part) => part.id)).toEqual(['intro'])
    expect(result.tools.flatMap((row) => row.parts?.map((part) => part.id)))
      .toEqual(['call-1', 'code-1', 'output-1', 'call-2'])
    expect(result.after[0].parts?.map((part) => part.id)).toEqual(['explanation'])
    expect(result.after[1]).toBe(answer)
  })

  it('separates the live tool from finished calls and restores complete history after the turn', () => {
    const done = { id: 'done', type: 'tool', status: 'completed' } as const
    const first = { id: 'first', type: 'tool', status: 'running' } as const
    const next = { id: 'next', type: 'tool', status: 'running' } as const
    const parts = (items: ChatMessage[]) => items.flatMap(row => row.parts?.map(part => part.id) ?? [])
    const initial = splitToolHistory([{ ...msg({ say: 'tool' }), parts: [done, first] }], true)
    expect(parts(initial.active)).toEqual(['first'])
    expect(parts(initial.tools)).toEqual(['done'])

    const message = { ...msg({ say: 'tool' }), parts: [done, { ...first, status: 'failed' } as const, next] }
    const running = splitToolHistory([message], true)
    expect(parts(running.active)).toEqual(['next'])
    expect(parts(running.tools)).toEqual(['done', 'first'])

    const finished = splitToolHistory([message])
    expect(finished.active).toEqual([])
    expect(parts(finished.tools)).toEqual(['done', 'first', 'next'])
  })
})
