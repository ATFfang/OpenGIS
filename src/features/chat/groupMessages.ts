/**
 * Chat 消息分组工具 —— 让"一轮 agent 回答"只画一个机器人头像。
 *
 * Python 侧 agent runtime 一轮完整回答会依次推多条消息：
 *   reasoning → code → code_result → text(final_answer) / tool
 * 之前 ChatView 每条都套一个 MessageWrapper 画头像，用户会误以为"机器人回答了 N 次"。
 *
 * 本模块把消息按"发言方"聚合成 Group：
 *   - user_feedback                        → role='user'（每条独立一组）
 *   - 其它 assistant 产出                   → 与前一条 assistant 合并
 *
 * 纯函数，无副作用，单元可测。
 */

import type { ChatMessage, MessagePart } from '@/types/chat'

export type MessageRole = 'user' | 'assistant' | 'system'

export interface MessageGroupData {
  role: MessageRole
  items: ChatMessage[]
}

export function roleOf(msg: ChatMessage): MessageRole {
  if (msg.say === 'user_feedback') return 'user'
  return 'assistant'
}

export function splitToolHistory(items: ChatMessage[], live = false) {
  const before: ChatMessage[] = []
  const tools: ChatMessage[] = []
  const after: ChatMessage[] = []
  const active: ChatMessage[] = []
  let reachedTools = false

  for (const message of items) {
    const parts = message.parts ?? []
    if (!parts.some(isToolHistoryPart)) {
      (reachedTools ? after : before).push(message)
      continue
    }
    const opening: MessagePart[] = []
    const history: MessagePart[] = []
    const running: MessagePart[] = []
    const trailing: MessagePart[] = []
    for (const part of parts) {
      if (isToolHistoryPart(part)) {
        reachedTools = true
        if (live && isRunningToolPart(part)) running.push(part)
        else history.push(part)
      } else {
        (reachedTools ? trailing : opening).push(part)
      }
    }
    if (opening.length) before.push({ ...message, parts: opening })
    if (history.length) tools.push(history.length === parts.length ? message : { ...message, parts: history })
    if (running.length) active.push(running.length === parts.length ? message : { ...message, parts: running })
    if (trailing.length) after.push({ ...message, parts: trailing })
  }
  return { before, tools, after, active }
}

export function isRunningToolPart(part: MessagePart): boolean {
  return (part.type === 'tool' || part.type === 'code')
    && (part.status === 'running' || part.status === 'streaming')
}

function isToolHistoryPart(part: MessagePart): boolean {
  return part.type === 'tool' || part.type === 'code' || part.type === 'tool_output'
}

export function groupMessages(messages: ChatMessage[]): MessageGroupData[] {
  const groups: MessageGroupData[] = []
  for (const msg of messages) {
    const role = roleOf(msg)
    const last = groups[groups.length - 1]
    // 只有 assistant 才把连续的消息合并；user / system 每条独立一组。
    if (role === 'assistant' && last && last.role === 'assistant') {
      last.items.push(msg)
    } else {
      groups.push({ role, items: [msg] })
    }
  }
  for (const group of groups) {
    if (group.role !== 'assistant') continue
    // Older sessions combined all model replies under this single part ID.
    // Show that saved answer after the tools from the same run.
    for (const message of [...group.items]) {
      const runId = message.runId
      if (!runId || !message.parts?.some((part) => part.id === `${runId}:text:final`)) continue
      const answerIndex = group.items.indexOf(message)
      let lastToolIndex = group.items.length - 1
      for (; lastToolIndex > answerIndex; lastToolIndex--) {
        const item = group.items[lastToolIndex]
        if (item.runId === runId && (item.say === 'tool' || item.say === 'code' || item.say === 'code_result')) break
      }
      if (lastToolIndex <= answerIndex) continue
      group.items.splice(answerIndex, 1)
      group.items.splice(lastToolIndex, 0, message)
    }
  }
  return groups
}
