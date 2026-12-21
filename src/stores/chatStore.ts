/** Chat store. 对话状态管理：消息列表、附件、流式输出。 */
import { create } from 'zustand'
import { v4 as uuid } from 'uuid'
import type { MessagePart, ChatMessage } from '@/types/chat'
import { pythonClient } from '@/services/pythonClient'
import {
  loadConversations,
  persistConversation,
  deleteConversationFile,
  flushAllPendingWrites,
} from '@/services/chatPersistence'
import { upsertMessagePart } from '@/services/chatMessageParts'
import { piControl, piWithdraw } from '@/services/piHostClient'

// ─── 附件类型定义 ──────────────────────────────────────────────
export interface ChatAttachment {
  /** 显示名称（文件名） */
  name: string
  /** 磁盘绝对路径 */
  path: string
  /** 文件类型提示 */
  type: 'file' | 'tool_group'
  /** 文件大小（字节，用于显示） */
  size?: number
  /** 工具组列表（仅 type='tool_group' 时使用） */
  tool_groups?: string[]
}

// ─── T8: steering / follow-up inputs entered while a run is active ──
export type RunningInputMode = 'steer' | 'follow_up'
export type PendingInputStatus = 'pending' | 'consumed' | 'cancelled' | 'failed'
export interface PendingInput {
  inputId: string
  conversationId: string
  mode: RunningInputMode
  text: string
  status: PendingInputStatus
  createdAt: number
}
export type ConversationRunState = 'idle' | 'running' | 'cancelling'

// ─── 对话类型定义 ──────────────────────────────────────────────
export interface Conversation {
  id: string
  title: string
  messages: ChatMessage[]
  createdAt: number
  updatedAt: number
}

// ─── Store 接口定义 ──────────────────────────────────────────────
interface ChatStore {
  conversations: Conversation[]
  activeConversationId: string | null
  isStreaming: boolean
  isCancelling: boolean
  /** T8: per-conversation run state, so switching chats never relies on one global flag. */
  runStates: Record<string, ConversationRunState>
  pendingInputs: PendingInput[]
  _persistenceReady: boolean

  activeConversation: () => Conversation | null

  createConversation: () => string
  deleteConversation: (id: string) => void
  setActiveConversation: (id: string) => void
  setStreaming: (isStreaming: boolean) => void
  clearConversation: (id: string) => void
  renameConversation: (id: string, title: string) => void
  resetConversation: () => void

  /** 从工作区磁盘加载对话。在打开工作区时调用。 */
  loadFromDisk: () => Promise<void>
  /** 刷新所有待写入的数据。在切换工作区或关闭应用前调用。
   *  如果提供了 targetWorkspacePath，则写入该路径而不是当前工作区。 */
  flushToDisk: (targetWorkspacePath?: string | null) => Promise<void>

  sendMessage: (text: string, images?: string[], attachments?: ChatAttachment[]) => Promise<void>
  abortTask: (workspacePathOverride?: string | null) => Promise<void>
  submitRunningInput: (text: string, mode: RunningInputMode) => Promise<{ ok: boolean; error?: string }>
  withdrawRunningInput: (inputId: string) => Promise<void>
  dismissPendingInput: (inputId: string) => void

  _addMessage: (message: ChatMessage) => void
  _updateMessage: (ts: number, updates: Partial<ChatMessage>, conversationId?: string) => void
  _persistActive: (conversationId?: string) => void
}

// ─── 辅助函数：推送当前 LLM 设置到 Python 后端 ──────────────────────
// 仅当配置自上次调用后实际更改时才发送。
let _pendingCodePart: MessagePart | null = null
let _pendingCodePartTimer: ReturnType<typeof setTimeout> | null = null
/** R04: the conversation that owns the buffered code part (captured at enqueue time). */
let _pendingCodePartConversationId: string | null = null

function codePartFlushMs(codeLength: number): number {
  if (codeLength > 24_000) return 240
  if (codeLength > 12_000) return 160
  if (codeLength > 6_000) return 100
  if (codeLength > 2_000) return 66
  return 33
}

function isStreamingCodePart(part: MessagePart): boolean {
  return part.type === 'code' && part.status === 'streaming'
}

function mergeBufferedCodePart(existing: MessagePart, incoming: MessagePart): MessagePart {
  return {
    ...existing,
    ...incoming,
    text: `${existing.text ?? ''}${incoming.text ?? ''}`,
    data: {
      ...(existing.data ?? {}),
      ...(incoming.data ?? {}),
    },
  }
}

export function flushBufferedCodePart(
  set: (partial: Partial<ChatStore> | ((state: ChatStore) => Partial<ChatStore>)) => void,
): void {
  if (_pendingCodePartTimer) {
    clearTimeout(_pendingCodePartTimer)
    _pendingCodePartTimer = null
  }
  const part = _pendingCodePart
  const conversationId = _pendingCodePartConversationId
  _pendingCodePart = null
  _pendingCodePartConversationId = null
  if (!part) return
  set((s) => ({
    conversations: s.conversations.map((conversation) =>
      conversation.id === conversationId
        ? upsertNativePartIntoConversation(conversation, part)
        : conversation
    ),
  }))
}

export function enqueueStreamingCodePart(
  part: MessagePart,
  set: (partial: Partial<ChatStore> | ((state: ChatStore) => Partial<ChatStore>)) => void,
  conversationId?: string | null,
): void {
  if (_pendingCodePart && _pendingCodePart.id !== part.id) {
    flushBufferedCodePart(set)
  }
  if (!_pendingCodePart) {
    // R04: capture ownership now; switching the visible conversation while the
    // part is buffered must not redirect it into another conversation.
    _pendingCodePartConversationId = conversationId ?? null
  }
  _pendingCodePart = _pendingCodePart
    ? mergeBufferedCodePart(_pendingCodePart, part)
    : part
  if (_pendingCodePartTimer) return
  _pendingCodePartTimer = setTimeout(() => {
    flushBufferedCodePart(set)
  }, codePartFlushMs((_pendingCodePart.text ?? '').length))
}

function settleRunningStatusCards(
  conv: Conversation | null,
  updateMessage: (ts: number, updates: Partial<ChatMessage>) => void,
  mode: 'completed' | 'failed' | 'cancelled',
): void {
  if (!conv) return
  for (const msg of conv.messages) {
    if (msg.say === 'plan' && msg.planData?.steps?.some((s: any) => s.status === 'in_progress')) {
      const planData = {
        ...msg.planData,
        steps: msg.planData.steps.map((s: any) =>
          s.status === 'in_progress'
            ? { ...s, status: mode === 'completed' ? 'done' : 'failed' }
            : s
        ),
        updatedAt: Date.now(),
      }
      updateMessage(msg.ts, {
        planData,
        parts: msg.parts?.map((part) =>
          part.type === 'plan'
            ? {
                ...part,
                status: mode === 'completed' ? 'completed' : 'failed',
                data: { ...(part.data ?? {}), planData },
              }
            : part
        ),
      })
    }

    if (msg.say === 'subagent' && msg.subagentData?.status === 'running') {
      const finalStatus: NonNullable<ChatMessage['subagentData']>['status'] =
        mode === 'completed' ? 'done' : mode
      const subagentData = {
        ...msg.subagentData,
        status: finalStatus,
        tasks: msg.subagentData.tasks.map((task: any) =>
          task.status === 'running'
            ? { ...task, status: mode === 'completed' ? 'done' : mode }
            : task
        ),
        updatedAt: Date.now(),
      }
      updateMessage(msg.ts, {
        subagentData,
        parts: msg.parts?.map((part) =>
          part.type === 'progress' && part.data?.kind === 'subagent'
            ? {
                ...part,
                status: mode === 'completed' ? 'completed' : mode,
                data: { ...(part.data ?? {}), subagentData },
              }
            : part
        ),
      })
    }
  }
}

function sayTypeForPart(part: MessagePart): ChatMessage['say'] {
  if (part.type === 'reasoning') return 'reasoning'
  if (part.type === 'tool') return 'tool'
  if (part.type === 'tool_output') return 'code_result'
  if (part.type === 'code') return 'code'
  if (part.type === 'artifact') return 'image'
  if (part.type === 'plan') return 'plan'
  if (part.type === 'progress') return 'progress'
  if (part.type === 'error') return 'error'
  return 'text'
}

function messageFromNativePart(part: MessagePart): ChatMessage {
  const data = part.data ?? {}
  const step = typeof data.step === 'number' ? data.step : data.stepNumber
  return {
    ts: Date.now(),
    type: 'say',
    say: sayTypeForPart(part),
    text: part.text ?? '',
    partial: part.status === 'running' || part.status === 'streaming',
    runId: part.runId || part.run_id,
    toolName: part.tool,
    toolCallId: part.callId || part.call_id,
    stepNumber: typeof step === 'number' ? step : undefined,
    codeError: typeof data.error === 'string' ? data.error : null,
    durationMs: typeof data.durationMs === 'number'
      ? data.durationMs
      : typeof data.duration_ms === 'number'
        ? data.duration_ms
        : undefined,
    progressStage: typeof data.stage === 'string' ? data.stage : undefined,
    progressDetail: part.text || progressDetailFromData(data),
    parts: [part],
  }
}

function createUserMessagePart({
  text,
  images,
  files,
  ts,
}: {
  text: string
  images?: string[]
  files?: string[]
  ts: number
}): MessagePart {
  return {
    id: `user:${ts}`,
    type: 'text',
    status: 'completed',
    text,
    data: {
      role: 'user',
      images: images ?? [],
      files: files ?? [],
    },
    createdAt: ts,
  }
}

function createErrorMessagePart(text: string, ts: number): MessagePart {
  return {
    id: `error:${ts}`,
    type: 'error',
    status: 'failed',
    text,
    createdAt: ts,
  }
}

function upsertNativePartIntoConversation(conv: Conversation, part: MessagePart): Conversation {
  if (part.type === 'turn') return conv
  const messages = [...conv.messages]
  const existingIndex = messages.findIndex((message) =>
    message.parts?.some((candidate) => candidate.id === part.id)
  )
  if (existingIndex >= 0) {
    messages[existingIndex] = applyNativePartToMessage(
      upsertMessagePart(messages[existingIndex], part),
      part,
    )
    return { ...conv, messages, updatedAt: Date.now() }
  }
  messages.push(messageFromNativePart(part))
  return { ...conv, messages, updatedAt: Date.now() }
}

function isOpenPartStatus(status: MessagePart['status'] | undefined): boolean {
  return status === 'pending' || status === 'running' || status === 'streaming'
}

function isTurnScopedPart(part: MessagePart): boolean {
  return (
    part.type === 'text' ||
    part.type === 'reasoning' ||
    part.type === 'tool' ||
    part.type === 'tool_output' ||
    part.type === 'code' ||
    part.type === 'plan' ||
    part.type === 'progress'
  )
}

function settleMessagePartStatus(part: MessagePart, mode: 'completed' | 'failed' | 'cancelled'): MessagePart {
  if (!isTurnScopedPart(part)) return part
  if (!isOpenPartStatus(part.status)) return part
  return { ...part, status: mode }
}

function settledToolStatusForMode(
  current: ChatMessage['toolStatus'] | undefined,
  mode: 'completed' | 'failed' | 'cancelled',
): ChatMessage['toolStatus'] | undefined {
  if (current !== 'pending' && current !== 'running') return current
  return mode === 'failed' || mode === 'cancelled' ? 'failed' : 'completed'
}

function settleConversationForTurnEnd(
  conv: Conversation,
  mode: 'completed' | 'failed' | 'cancelled',
): Conversation {
  let changed = false
  const messages = conv.messages.map((message) => {
    let next = message
    if (message.parts?.length) {
      const parts = message.parts.map((part) => {
        const settled = settleMessagePartStatus(part, mode)
        if (settled !== part) changed = true
        return settled
      })
      next = { ...next, parts }
    }
    if (next.partial) {
      changed = true
      next = { ...next, partial: false }
    }
    if (next.toolStatus === 'pending' || next.toolStatus === 'running') {
      changed = true
      next = { ...next, toolStatus: settledToolStatusForMode(next.toolStatus, mode) }
    }
    return next
  })
  return changed ? { ...conv, messages, updatedAt: Date.now() } : conv
}

function applyNativePartToMessage(message: ChatMessage, part: MessagePart): ChatMessage {
  const mergedPart = message.parts?.find((candidate) => candidate.id === part.id) ?? part
  const partial = mergedPart.status === 'running' || mergedPart.status === 'streaming'
  const data = mergedPart.data ?? {}
  const updates: Partial<ChatMessage> = {
    partial,
    runId: mergedPart.runId || mergedPart.run_id || message.runId,
  }
  if (mergedPart.type === 'text') {
    updates.say = 'text'
    if (mergedPart.text != null) updates.text = mergedPart.text || message.text
  } else if (mergedPart.type === 'reasoning') {
    updates.say = 'reasoning'
    if (mergedPart.text != null) updates.text = mergedPart.text || message.text
  } else if (mergedPart.type === 'code') {
    updates.say = 'code'
    const step = typeof data.step === 'number' ? data.step : data.stepNumber
    if (typeof step === 'number') updates.stepNumber = step
    if (mergedPart.text != null) updates.text = mergedPart.text || message.text
  } else if (mergedPart.type === 'tool') {
    updates.say = 'tool'
    updates.toolName = mergedPart.tool || message.toolName
    updates.toolCallId = mergedPart.callId || mergedPart.call_id || message.toolCallId
    updates.toolStatus = mergedPart.status === 'failed' ? 'failed' : partial ? 'running' : 'completed'
  } else if (mergedPart.type === 'tool_output') {
    updates.say = 'code_result'
    if (mergedPart.text != null) updates.text = mergedPart.text || message.text
    const step = typeof data.step === 'number' ? data.step : data.stepNumber
    if (typeof step === 'number') updates.stepNumber = step
    updates.codeError = typeof data.error === 'string' ? data.error : message.codeError
    updates.durationMs = typeof data.durationMs === 'number'
      ? data.durationMs
      : typeof data.duration_ms === 'number'
        ? data.duration_ms
        : message.durationMs
  } else if (mergedPart.type === 'progress') {
    updates.say = 'progress'
    updates.progressStage = typeof data.stage === 'string' ? data.stage : message.progressStage
    updates.progressDetail = mergedPart.text || progressDetailFromData(data) || message.progressDetail
  } else if (mergedPart.type === 'artifact') {
    updates.say = 'image'
    updates.text = mergedPart.text || message.text
    if (Array.isArray(data.images)) updates.images = data.images as string[]
    if (Array.isArray(data.files)) updates.files = data.files as string[]
  } else if (mergedPart.type === 'error') {
    updates.say = 'error'
    updates.text = mergedPart.text || message.text
  }
  return { ...message, ...updates }
}

function progressDetailFromData(data: Record<string, unknown>): string | undefined {
  if (typeof data.detail === 'string') return data.detail
  if (typeof data.message === 'string') return data.message
  return undefined
}


// ─── 订阅后端 Agent 通知（一次性，首次访问 store 时） ──────────────────────
let _unsubscribeBridge: (() => void) | null = null
/** runId → conversationId; set from the start-run receipt (R04). */
const _runConversation = new Map<string, string>()
/** conversationId → currently active runId (for exact-identity control commands, R04). */
const _conversationRunId = new Map<string, string>()

function installNotificationBridge(
  set: (partial: Partial<ChatStore> | ((state: ChatStore) => Partial<ChatStore>)) => void,
  get: () => ChatStore,
) {
  // 如果已经安装，先取消上一份订阅，防止内存泄漏
  if (_unsubscribeBridge) {
    _unsubscribeBridge()
    _unsubscribeBridge = null
  }

  const handleNotification = (method: string, params: any) => {
    const state = get()
    if (!state.activeConversationId) return

    /** Resolve the owning conversation of a run-scoped notification (R04). */
    const resolveTargetConversation = (p: any): string | null => {
      const runId = String(p?.run_id ?? p?.runId ?? p?.data?.run_id ?? '')
      if (runId) {
        const conversationId = _runConversation.get(runId) ?? p?.conversation_id
        if (typeof conversationId !== 'string') return null
        const currentRunId = _conversationRunId.get(conversationId)
        if (currentRunId && currentRunId !== runId) return null
        if (!currentRunId && state.runStates[conversationId] === 'idle') return null
        return conversationId
      }
      return state.activeConversationId
    }

    switch (method) {
      case 'chat.message_part': {
        const part = (params?.part ?? params) as MessagePart | undefined
        if (!part?.id || !part.type) break
        const targetConversationId = resolveTargetConversation(part)
        if (!targetConversationId) break
        if (isStreamingCodePart(part)) {
          enqueueStreamingCodePart(part, set, targetConversationId)
          break
        }
        flushBufferedCodePart(set)
        if (part.type === 'turn' && part.data?.kind === 'stream_end') {
          const outcome = String(part.data?.outcome ?? 'success')
          const mode: 'completed' | 'failed' | 'cancelled' =
            outcome === 'cancelled' ? 'cancelled' : outcome === 'failed' ? 'failed' : 'completed'
          const conv = get().conversations.find((c) => c.id === targetConversationId) ?? null
          if (conv) settleRunningStatusCards(conv, (ts, u) => get()._updateMessage(ts, u, targetConversationId), mode)
          set((s) => ({
            conversations: s.conversations.map((conversation) =>
              conversation.id === targetConversationId
                ? settleConversationForTurnEnd(conversation, mode)
                : conversation
            ),
            runStates: { ...s.runStates, [targetConversationId]: 'idle' },
            ...(s.activeConversationId === targetConversationId
              ? { isStreaming: false, isCancelling: false }
              : {}),
          }))
          get()._persistActive(targetConversationId)
          const finishedRunId = String((part as any).run_id ?? '')
          if (finishedRunId && _conversationRunId.get(targetConversationId) === finishedRunId) {
            _conversationRunId.delete(targetConversationId)
          }
          if (finishedRunId) _runConversation.delete(finishedRunId)
          break
        }
        set((s) => ({
          conversations: s.conversations.map((conversation) =>
            conversation.id === targetConversationId
              ? upsertNativePartIntoConversation(conversation, part)
              : conversation
          ),
        }))
        if (part.type === 'error') {
          const conv = get().conversations.find((c) => c.id === targetConversationId) ?? null
          if (conv) settleRunningStatusCards(conv, (ts, u) => get()._updateMessage(ts, u, targetConversationId), 'failed')
          set((s) => ({
            conversations: s.conversations.map((conversation) =>
              conversation.id === targetConversationId
                ? settleConversationForTurnEnd(conversation, 'failed')
                : conversation
            ),
            runStates: { ...s.runStates, [targetConversationId]: 'idle' },
            ...(s.activeConversationId === targetConversationId
              ? { isStreaming: false, isCancelling: false }
              : {}),
          }))
          get()._persistActive(targetConversationId)
        }
        if (part.type === 'tool' && (part.status === 'completed' || part.status === 'failed')) {
          const metadata = ((part.data?.metadata || {}) as Record<string, unknown>)
          const codeStep = metadata.code_step as number | undefined
          const scriptPath = metadata.script_path as string | undefined
          const scriptAbsPath = metadata.script_abs_path as string | undefined
          if (codeStep != null && (scriptPath || scriptAbsPath)) {
            const conv = get().conversations.find((c) => c.id === targetConversationId) ?? null
            if (conv) {
              for (let i = conv.messages.length - 1; i >= 0; i--) {
                const m = conv.messages[i]
                if (m.say === 'code' && m.stepNumber === codeStep) {
                  get()._updateMessage(m.ts, {
                    scriptPath,
                    scriptAbsPath,
                    runId: part.runId || part.run_id,
                  }, targetConversationId)
                  break
                }
                if (m.say === 'code' && (m.stepNumber ?? 0) < codeStep) break
              }
            }
          }
        }
        break
      }
      case 'chat.cancelled': {
        flushBufferedCodePart(set)
        const targetConversationId = resolveTargetConversation(params) ?? state.activeConversationId
        if (targetConversationId) {
          const cancelConv = get().conversations.find((c) => c.id === targetConversationId) ?? null
          if (cancelConv) {
            settleRunningStatusCards(cancelConv, (ts, u) => get()._updateMessage(ts, u, targetConversationId), 'cancelled')
          }
          set((s) => ({
            conversations: s.conversations.map((conversation) =>
              conversation.id === targetConversationId
                ? settleConversationForTurnEnd(conversation, 'cancelled')
                : conversation
            ),
            runStates: { ...s.runStates, [targetConversationId]: 'idle' },
            ...(s.activeConversationId === targetConversationId
              ? { isStreaming: false, isCancelling: false }
              : {}),
          }))
          get()._persistActive(targetConversationId)
        }
        break
      }
      case 'rpc.ui.agent.persistence_error': {
        // R05: disk write failure for this conversation's context checkpoint.
        const convId = params?.conversationId as string | undefined
        const message = String(params?.error ?? '')
        if (!convId) break
        const ts = Date.now()
        const text = `⚠️ 保存失败：${message}`
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === convId
              ? { ...c, messages: [...c.messages, { ts, type: 'say', say: 'error', text, parts: [createErrorMessagePart(text, ts)] }] }
              : c
          ),
        }))
        break
      }
      case 'chat.title_generated': {
        // 从 LLM 自动生成的标题
        const convId = params?.conversation_id as string
        const title = params?.title as string
        if (convId && title) {
          set((s) => ({
            conversations: s.conversations.map((c) =>
              c.id === convId ? { ...c, title } : c
            ),
          }))
          get()._persistActive()
        }
        break
      }
      case 'rpc.ui.agent.input': {
        const inputId = params?.inputId as string | undefined
        const status = params?.status as string | undefined
        if (inputId && status) {
          set((s) => ({
            pendingInputs: s.pendingInputs.map((p) =>
              p.inputId === inputId
                ? { ...p, status: status === 'consumed' ? 'consumed' : 'cancelled' }
                : p
            ),
          }))
        }
        break
      }
      // rpc.ui.map.* 通知由 src/services/rpc/ 处理函数消费，
      // 不是这里。
    }
  }
  const unsubPython = pythonClient.onNotification(handleNotification)
  const unsubPi = (typeof window !== 'undefined' && window.electronAPI?.onPiNotification)
    ? window.electronAPI.onPiNotification(handleNotification)
    : null
  _unsubscribeBridge = () => {
    unsubPython()
    unsubPi?.()
  }
}

// ─── Store 实现 ──────────────────────────────────────────────
export const useChatStore = create<ChatStore>((set, get) => {
  // 延迟桥接安装，直到首次使用 store，以便
  // pythonClient 有机会连接。
  setTimeout(() => installNotificationBridge(set, get), 0)

  return {
    conversations: [],
    activeConversationId: null,
    isStreaming: false,
    isCancelling: false,
    runStates: {},
    pendingInputs: [],
    _persistenceReady: false,

    activeConversation: () => {
      const state = get()
      return state.conversations.find((c) => c.id === state.activeConversationId) ?? null
    },

    createConversation: () => {
      const id = uuid()
      const conversation: Conversation = {
        id,
        title: 'New Conversation',
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      set((state) => ({
        conversations: [conversation, ...state.conversations],
        activeConversationId: id,
      }))
      return id
    },

    deleteConversation: (id) => {
      // 从磁盘删除
      import('@/stores/assetStore').then(({ useAssetStore }) => {
        const wp = useAssetStore.getState().workspacePath
        deleteConversationFile(wp, id)
      })
      set((state) => {
        const conversations = state.conversations.filter((c) => c.id !== id)
        const newActiveId = state.activeConversationId === id
          ? conversations[0]?.id ?? null
          : state.activeConversationId
        return {
          conversations,
          activeConversationId: newActiveId,
        }
      })
    },

    setActiveConversation: (id) => {
      set((state) => {
        const runState = state.runStates[id] ?? 'idle'
        return {
          activeConversationId: id,
          isStreaming: runState === 'running',
          isCancelling: runState === 'cancelling',
        }
      })
    },
    setStreaming: (isStreaming) => set((s) => ({
      isStreaming,
      isCancelling: false,
      runStates: s.activeConversationId
        ? { ...s.runStates, [s.activeConversationId]: isStreaming ? 'running' : 'idle' }
        : s.runStates,
    })),

    renameConversation: (id, title) => {
      set((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === id ? { ...c, title, updatedAt: Date.now() } : c
        ),
      }))
      get()._persistActive()
    },

    clearConversation: (id) => {
      set((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === id ? { ...c, messages: [], updatedAt: Date.now() } : c
        ),
      }))
      get()._persistActive()
    },

    resetConversation: () => {
      const state = get()
      if (state.activeConversationId) {
        void window.electronAPI?.piCancel(state.activeConversationId ?? undefined, _conversationRunId.get(state.activeConversationId) ?? undefined).catch(() => {})
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === s.activeConversationId
              ? { ...c, messages: [], updatedAt: Date.now() }
              : c
          ),
          isStreaming: false,
          isCancelling: false,
        }))
        get()._persistActive()
      }
    },

    loadFromDisk: async () => {
      const { useAssetStore } = await import('@/stores/assetStore')
      const workspacePath = useAssetStore.getState().workspacePath
      if (!workspacePath) {
        set({ _persistenceReady: false })
        return
      }
      try {
        const loaded = await loadConversations(workspacePath)
        // Chat rendering is MessagePart-first. Persisted rows without parts
        // are discarded at load time.
        for (const conv of loaded) {
          conv.messages = conv.messages.filter((msg) => Array.isArray(msg.parts) && msg.parts.length > 0)
        }
        set({
          conversations: loaded,
          activeConversationId: loaded[0]?.id ?? null,
          _persistenceReady: true,
        })
      } catch (e) {
        console.error('[chatStore] loadFromDisk 失败:', e)
        set({ _persistenceReady: true })
      }
    },

    flushToDisk: async (targetWorkspacePath?: string | null) => {
      const wp = targetWorkspacePath !== undefined
        ? targetWorkspacePath
        : (await import('@/stores/assetStore')).useAssetStore.getState().workspacePath
      await flushAllPendingWrites(wp, get().conversations)
    },

    sendMessage: async (text, images, attachments) => {
      const state = get()
      if (state.isStreaming || state.isCancelling) {
        console.warn('[chatStore] sendMessage ignored while agent is busy/cancelling')
        return
      }
      let conversationId = state.activeConversationId
      if (!conversationId) {
        conversationId = get().createConversation()
      }

      // 根据第一条消息自动生成标题
      const conv = get().conversations.find((c) => c.id === conversationId)
      const isFirstUserMessage = !conv || !conv.messages.some((m) => m.say === 'user_feedback')
      if (conv && isFirstUserMessage) {
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === conversationId
              ? { ...c, title: text.slice(0, 50) + (text.length > 50 ? '...' : '') }
              : c
          ),
        }))
      }

      // 立即回显用户消息
      const userMessageTs = Date.now()
      const userFiles = attachments?.map((a) => a.name)
      get()._addMessage({
        ts: userMessageTs,
        type: 'say',
        say: 'user_feedback',
        text,
        images,
        files: userFiles,
        parts: [createUserMessagePart({
          text,
          images,
          files: userFiles,
          ts: userMessageTs,
        })],
      })

      set((s) => ({
        isStreaming: true,
        isCancelling: false,
        runStates: { ...s.runStates, [conversationId]: 'running' },
      }))

      try {
        // 确保后端在聊天前拥有最新的 LLM 配置

        // 传递当前打开的工作区（如果有），以便后端可以
        // 在 <workspace>/script/ 下持久化 agent 步骤脚本。如果没有工作区，则回退到
        // <appdata>/opengis/agent-runs/<run_id>/。
        const { useAssetStore } = await import('./assetStore')
        const workspacePath = useAssetStore.getState().workspacePath

        if (!workspacePath) {
          const ts = Date.now()
          const text = '⚠️ 请先打开一个工作目录。Agent 需要工作目录来存储脚本和分析结果。'
          get()._addMessage({
            ts,
            type: 'say',
            say: 'error',
            text,
            parts: [createErrorMessagePart(text, ts)],
          })
          set({ isStreaming: false, isCancelling: false })
          return
        }

        const { useSettingsStore: settingsStore } = await import('./settingsStore')
        const settings = settingsStore.getState()
        const userInstructions = settings.agent.customInstructions || undefined

        const agentOptions = {
          max_tokens: settings.model.maxTokens,
          ...(settings.model.contextWindow > 0 ? { context_window: settings.model.contextWindow } : {}),
          reasoning_effort: settings.model.reasoningEffort,
          auto_condense: settings.agent.useAutoCondense,
          max_consecutive_mistakes: settings.agent.maxConsecutiveMistakes,
          code_timeout: settings.agent.codeExecutionTimeout,
          auto_render: settings.agent.autoRenderResults,
          confirm: settings.agent.requireConfirmation,
        }
        const api = typeof window !== 'undefined' ? window.electronAPI : undefined
        if (!api?.piStartRun) throw new Error('TS agent host IPC 不可用（Electron preload 未加载）')
        // Main-owned TS agent host (persistent Pi runtime).
        const accepted = await api.piStartRun({
          conversationId,
          workspacePath: workspacePath || null,
          text,
          userInstructions: userInstructions ?? null,
          options: agentOptions,
          attachments: attachments?.map((a) => ({
            name: a.name,
            path: a.path,
            type: a.type,
            tool_groups: a.tool_groups,
          })),
          config: {
            protocol: settings.model.protocol,
            model: settings.model.modelName,
            base_url: settings.model.baseURL || '',
            api_key: settings.model.apiKey,
          },
        })
        if (!accepted?.accepted) {
          throw new Error(accepted?.error || 'agent run refused')
        }
        if (accepted.runId && get().runStates[conversationId] !== 'idle') {
          _runConversation.set(accepted.runId, conversationId)
          _conversationRunId.set(conversationId, accepted.runId)
        }
      } catch (error: any) {
        console.error('[chatStore] agent run start 失败:', error)
        const rawMsg = error?.message || String(error)
        // 人性化常见的前端错误
        let friendlyMsg = rawMsg
        if (rawMsg.includes('WebSocket') || rawMsg.includes('not connected')) {
          friendlyMsg = '⚠️ 后端服务未连接，请检查 Python 后端是否正常运行。'
        } else if (rawMsg.includes('timeout')) {
          friendlyMsg = '⚠️ 请求超时，请检查网络连接后重试。'
        } else {
          friendlyMsg = `⚠️ 发送失败：${rawMsg}`
        }
        const ts = Date.now()
        get()._addMessage({
          ts,
          type: 'say',
          say: 'error',
          text: friendlyMsg,
          parts: [createErrorMessagePart(friendlyMsg, ts)],
        })
        set((s) => ({
          runStates: { ...s.runStates, [conversationId]: 'idle' },
          ...(s.activeConversationId === conversationId
            ? { isStreaming: false, isCancelling: false }
            : {}),
        }))
      }
    },

    abortTask: async (_workspacePathOverride?: string | null) => {
      const activeConversationId = get().activeConversationId
      if (!activeConversationId || get().runStates[activeConversationId] !== 'running') return
      const runId = _conversationRunId.get(activeConversationId)
      set((s) => ({
        isStreaming: false,
        isCancelling: true,
        runStates: { ...s.runStates, [activeConversationId]: 'cancelling' },
      }))
      try {
        const result = await window.electronAPI?.piCancel(activeConversationId, runId)
        if (result?.cancelled) return
      } catch (e) {
        console.warn('[chatStore] piCancel failed:', e)
      }
      if (_conversationRunId.get(activeConversationId) !== runId) return
      set((s) => {
        if (s.runStates[activeConversationId] !== 'cancelling') return {}
        return {
          ...(s.activeConversationId === activeConversationId
            ? { isCancelling: false, isStreaming: true }
            : {}),
          runStates: { ...s.runStates, [activeConversationId]: 'running' },
        }
      })
    },

    submitRunningInput: async (text, mode) => {
      const trimmed = text.trim()
      if (!trimmed) return { ok: false, error: 'EMPTY' }
      const state = get()
      const conversationId = state.activeConversationId
      if (!conversationId) return { ok: false, error: 'NO_CONVERSATION' }
      const inputId = uuid()
      try {
        const result = await piControl(mode, inputId, trimmed, conversationId, _conversationRunId.get(conversationId))
        if (result?.ok) {
          // Echo the user message exactly once, only after the runtime queued it.
          const ts = Date.now()
          get()._addMessage({
            ts, type: 'say', say: 'user_feedback', text: trimmed,
            parts: [createUserMessagePart({ text: trimmed, ts })],
          })
          set((s) => ({
            pendingInputs: [
              ...s.pendingInputs,
              { inputId, conversationId, mode, text: trimmed, status: 'pending', createdAt: ts },
            ],
          }))
          return { ok: true }
        }
        if (result?.status === 'not_active') {
          // No active run: the input is sent as a normal new request instead of
          // being silently dropped or rewritten.
          await get().sendMessage(trimmed)
          return { ok: true }
        }
        return { ok: false, error: result?.error || 'REQUEST_FAILED' }
      } catch (e: any) {
        return { ok: false, error: e?.message || String(e) }
      }
    },

    withdrawRunningInput: async (inputId) => {
      try {
        const withdrawConv = get().activeConversationId ?? undefined
        const withdrawn = await piWithdraw(inputId, withdrawConv, withdrawConv ? _conversationRunId.get(withdrawConv as string) : undefined)
        if (withdrawn) {
          set((s) => ({
            pendingInputs: s.pendingInputs.map((p) =>
              p.inputId === inputId ? { ...p, status: 'cancelled' } : p
            ),
          }))
        }
      } catch (e) {
        console.warn('[chatStore] withdraw input failed:', e)
      }
    },

    dismissPendingInput: (inputId) => {
      set((s) => ({ pendingInputs: s.pendingInputs.filter((p) => p.inputId !== inputId) }))
    },

    _addMessage: (message) => {
      set((state) => ({
        conversations: state.conversations.map((c) => {
          if (c.id === state.activeConversationId) {
            return {
              ...c,
              messages: [...c.messages, message],
              updatedAt: Date.now(),
            }
          }
          return c
        }),
      }))
      get()._persistActive()
    },

    _updateMessage: (ts, updates, conversationId) => {
      set((state) => {
        const targetId = conversationId ?? state.activeConversationId
        return {
          conversations: state.conversations.map((c) => {
            if (c.id === targetId) {
              return {
                ...c,
                messages: c.messages.map((m) =>
                  m.ts === ts ? { ...m, ...updates } : m
                ),
              }
            }
            return c
          }),
        }
      })
      // 仅在消息最终确定时持久化（不是 partial/streaming）
      if (!updates.partial) {
        get()._persistActive(conversationId)
      }
    },

    _persistActive: (conversationId) => {
      const state = get()
      if (!state._persistenceReady) return
      const conv = conversationId
        ? state.conversations.find((c) => c.id === conversationId) ?? null
        : state.activeConversation()
      if (!conv) return
      import('@/stores/assetStore').then(({ useAssetStore }) => {
        const wp = useAssetStore.getState().workspacePath
        persistConversation(wp, conv)
      })
    },
  }
})

// ─── 当工作区更改时自动加载对话 ──────────────────────
import { useAssetStore } from '@/stores/assetStore'

useAssetStore.subscribe((state, prev) => {
  if (state.workspacePath !== prev.workspacePath) {
    const store = useChatStore.getState()
    // 将上一工作区对话刷新到上一工作区路径，
    // 然后在从新工作区加载之前清除内存状态。
    const doLoad = () => {
      // 清除内存中的对话，以便过期数据永远不会被待处理的防抖写入
      // 写入新工作区
      useChatStore.setState({
        conversations: [],
        activeConversationId: null,
        isStreaming: false,
        isCancelling: false,
        runStates: {},
        pendingInputs: [],
        _persistenceReady: false,
      })
      useChatStore.getState().loadFromDisk()
    }
    const settleCurrentRun = store.isStreaming || store.isCancelling
      ? store.abortTask(prev.workspacePath).catch((e) => {
          console.warn('[chatStore] failed to abort active run before workspace switch:', e)
        })
      : Promise.resolve()
    const flushOldWorkspace = prev.workspacePath
      ? settleCurrentRun.then(() => store.flushToDisk(prev.workspacePath))
      : settleCurrentRun
    flushOldWorkspace.then(doLoad).catch((e) => {
      console.error('[chatStore] failed to switch workspace conversations:', e)
      doLoad()
    })
  }
})

// 如果加载此模块时工作区已设置，则触发初始加载
setTimeout(() => {
  const wp = useAssetStore.getState().workspacePath
  if (wp) {
    useChatStore.getState().loadFromDisk()
  }
}, 100)
