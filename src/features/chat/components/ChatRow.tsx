import { memo } from 'react'
import type { MessagePart, ChatMessage } from '@/types/chat'
import { messagePartsForRender } from '@/services/chatMessageParts'
import { MessagePartRow } from './MessagePartRow'

interface ChatRowProps {
  message: ChatMessage
  rowKey: string
  isExpanded: boolean
  onToggleExpand: (key: string) => void
}

const ChatRow = memo(({ message, rowKey, isExpanded, onToggleExpand }: ChatRowProps) => {
  if (message.say === 'text' && message.parts?.length &&
      message.parts.every((part) => part.type === 'text' && !part.text?.trim())) return null
  return (
    <div className="relative">
      <ChatRowContent
        message={message}
        rowKey={rowKey}
        isExpanded={isExpanded}
        onToggleExpand={onToggleExpand}
      />
    </div>
  )
})

ChatRow.displayName = 'ChatRow'
export default ChatRow

const ChatRowContent = memo(({ message, rowKey, isExpanded, onToggleExpand }: ChatRowProps) => {
  const parts = messagePartsForRender(message)
  const handleToggle = () => onToggleExpand(rowKey)

  if (parts.length === 0) return <div className="h-px" aria-hidden />
  return (
    <MessagePartsRenderer
      message={message}
      parts={parts}
      isExpanded={isExpanded}
      onToggleExpand={handleToggle}
    />
  )
})

ChatRowContent.displayName = 'ChatRowContent'

function MessagePartsRenderer({
  message,
  parts,
  isExpanded,
  onToggleExpand,
}: {
  message: ChatMessage
  parts: MessagePart[]
  isExpanded: boolean
  onToggleExpand: () => void
}) {
  return (
    <div className="space-y-1.5">
      {parts.map((part, index) => (
        <MessagePartRow
          key={part.id || `${message.ts}:${index}`}
          message={message}
          part={part}
          isExpanded={isExpanded}
          onToggleExpand={onToggleExpand}
        />
      ))}
    </div>
  )
}
