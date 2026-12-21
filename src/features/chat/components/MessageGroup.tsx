import { type ReactNode, useCallback, useState } from 'react'
import { Check, ChevronRight, Copy, Pencil } from 'lucide-react'
import { useT } from '@/i18n'
import { messagePartsForRender } from '@/services/chatMessageParts'
import type { ChatMessage } from '@/types/chat'
import { splitToolHistory, type MessageRole } from '../groupMessages'

interface MessageGroupProps {
  role: MessageRole
  items: ChatMessage[]
  onEditUser?: (text: string) => void
  highlighted?: boolean
  live?: boolean
  renderMessage: (message: ChatMessage, index: number) => ReactNode
}

export function MessageGroup({
  role,
  items,
  onEditUser,
  highlighted = false,
  live = false,
  renderMessage,
}: MessageGroupProps) {
  const t = useT()

  if (role === 'system') {
    return <div className={`${highlighted ? 'bg-accent-primary/5' : ''} px-5 transition-colors`}>{items.map(renderMessage)}</div>
  }

  if (role === 'user') {
    const userText = extractUserText(items)
    return (
      <div className={`${highlighted ? 'bg-accent-primary/5' : ''} px-5 py-1.5 animate-fade-in group/msg transition-colors`}>
        <div className="flex justify-end">
          <div className="max-w-[85%] min-w-0">
            {items.map(renderMessage)}
            <div className="flex justify-end gap-0.5 mt-1 opacity-0 group-hover/msg:opacity-100 transition-opacity">
              {userText && onEditUser && (
                <MessageActionButton
                  title={t.chat.editAndResend}
                  onClick={() => onEditUser(userText)}
                  icon={<Pencil className="w-3 h-3" />}
                />
              )}
              {userText && <CopyActionButton text={userText} />}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const groupText = items.some((item) => item.say === 'text' && item.partial)
    ? ''
    : extractGroupText(items)
  const { before, tools, after, active } = splitToolHistory(items, live)
  return (
    <div className={`${highlighted ? 'bg-accent-primary/5' : ''} px-5 py-1.5 animate-fade-in group/msg transition-colors`}>
      <div className="min-w-0 space-y-2">
        {before.map(renderMessage)}
        {active.length > 0 && (
          <div role="status" className="space-y-1.5 border-l border-accent-primary/35 pl-3">
            <div className="text-xs font-medium text-text-muted">{t.chat.currentTool}</div>
            {active.map(renderMessage)}
          </div>
        )}
        {tools.length > 0 && (
          <details key={live ? 'completed-tools' : 'tool-history'} className="group/tool-history">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md px-1 py-1 text-xs text-text-muted hover:text-text-primary [&::-webkit-details-marker]:hidden">
              <ChevronRight className="h-3.5 w-3.5 group-open/tool-history:rotate-90" aria-hidden />
              {live ? t.chat.completedTools : t.chat.toolHistory}
            </summary>
            <div className="space-y-2 py-2 pl-4">
              {tools.map(renderMessage)}
            </div>
          </details>
        )}
        {after.map(renderMessage)}
        {groupText && (
          <div className="flex gap-0.5 opacity-0 group-hover/msg:opacity-100 transition-opacity">
            <CopyActionButton text={groupText} />
          </div>
        )}
      </div>
    </div>
  )
}

export function extractGroupText(items: ChatMessage[]): string {
  const parts: string[] = []
  for (const message of items) {
    const messageParts = messagePartsForRender(message)
    if (messageParts.length > 0) {
      for (const part of messageParts) {
        if (part.type === 'text' && part.text?.trim()) {
          parts.push(part.text.trim())
        } else if (part.type === 'code' && part.text?.trim()) {
          parts.push('```python\n' + part.text.trim() + '\n```')
        } else if (part.type === 'tool_output' && part.text?.trim() && !isCodeExecutionOutput(part) && !isOperationToolOutput(part)) {
          parts.push(part.text.trim())
        }
      }
      continue
    }
  }
  return parts.join('\n\n')
}

function isOperationToolOutput(part: ReturnType<typeof messagePartsForRender>[number]): boolean {
  return !!part.tool && OPERATION_TOOLS.has(part.tool)
}

function isCodeExecutionOutput(part: ReturnType<typeof messagePartsForRender>[number]): boolean {
  const data = part.data ?? {}
  return (
    part.tool === 'execute_code'
    || part.tool === 'gis_execute_python'
    || data.stepNumber != null
    || data.step != null
  )
}

const OPERATION_TOOLS = new Set([
  'list_operations',
  'get_operation',
  'validate_operation',
  'run_operation',
  'create_operation',
  'edit_operation',
  'promote_script_to_operation',
])

function extractUserText(items: ChatMessage[]): string {
  for (const message of items) {
    for (const part of messagePartsForRender(message)) {
      if (part.type === 'text' && part.data?.role === 'user' && part.text?.trim()) {
        return part.text.trim()
      }
    }
  }
  return ''
}

function MessageActionButton({
  title,
  onClick,
  icon,
}: {
  title: string
  onClick: () => void
  icon: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="w-6 h-6 rounded-md flex items-center justify-center text-text-muted/70 hover:text-text-primary hover:bg-bg-hover transition-colors"
    >
      {icon}
    </button>
  )
}

function CopyActionButton({ text }: { text: string }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }, [text])

  return (
    <MessageActionButton
      title={t.common.copy}
      onClick={handleCopy}
      icon={copied ? <Check className="w-3 h-3 text-accent-success" /> : <Copy className="w-3 h-3" />}
    />
  )
}
