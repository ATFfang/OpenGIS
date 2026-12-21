import { type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react'
import { FileText, Paperclip, Wrench, X, Zap } from 'lucide-react'
import { GlassLayer } from '@/components/liquid-glass/glass-layer'
import { useIsDarkTheme } from '@/lib/useIsDarkTheme'
import { SendArrowIcon, StopSquareIcon } from './ComposerIcons'
import type { ChatAttachment } from '@/stores/chatStore'
import { useT } from '@/i18n'
import { AttachPanel } from './AttachPanel'
import { LiquidGlassIconButton } from './LiquidGlassIconButton'

/** Softer than the kit defaults: the composer reads as glass without inner shading. */
const COMPOSER_OPTICS = { inner: 0.19, bevel: 0.32, reflection: 0.26, caustic: 0.24, rim: 0.34, rimWidth: 0.55 }
const DARK_COMPOSER_OPTICS = { inner: 0.1, bevel: 0.25, reflection: 0.32, caustic: 0.2, rim: 0.35 }

interface ChatComposerProps {
  inputValue: string
  attachments: ChatAttachment[]
  showAttachPanel: boolean
  isDragOver: boolean
  dragHint: string | null
  isBusy: boolean
  isCancelling: boolean
  textAreaRef: RefObject<HTMLTextAreaElement | null>
  onInputChange: (value: string) => void
  onTextAreaResize: () => void
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void
  onSend: () => void
  onStop: () => void
  /** T8: while busy, send as a correction for the current turn. */
  onSteer?: () => void
  /** T8: while busy, continue after the current answer finishes. */
  onFollowUp?: () => void
  onToggleAttachPanel: () => void
  onCloseAttachPanel: () => void
  onAttachFile: () => void
  onAttachToolGroup: (name: string, groups: string[]) => void
  onRemoveAttachment: (index: number) => void
}

export function ChatComposer({
  inputValue,
  attachments,
  showAttachPanel,
  isBusy,
  isCancelling,
  textAreaRef,
  onInputChange,
  onTextAreaResize,
  onKeyDown,
  onPaste,
  onSend,
  onStop,
  onSteer,
  onFollowUp,
  onToggleAttachPanel,
  onCloseAttachPanel,
  onAttachFile,
  onAttachToolGroup,
  onRemoveAttachment,
  isDragOver,
  dragHint,
}: ChatComposerProps) {
  const t = useT()
  const isDark = useIsDarkTheme()

  return (
    <div className="p-3 pt-2 relative">
      <div
        data-glass-host=""
        className={`
          relative rounded-2xl border bg-[var(--chat-composer-surface)] transition-shadow duration-200
          ${isDragOver ? 'border-accent-primary/45 shadow-[0_0_0_3px_rgba(59,130,246,0.06)]' : isDark ? 'border-border' : 'border-slate-500/10'}
        `}
      >
        <GlassLayer material="tinted" swell={false} pull={false} optics={isDark ? DARK_COMPOSER_OPTICS : COMPOSER_OPTICS} />
        {isDragOver && (
          <div className="absolute inset-0 rounded-2xl bg-accent-primary/5 border border-dashed border-accent-primary/35 pointer-events-none flex items-center justify-center">
            <div className="px-3 py-1.5 rounded-full bg-bg-secondary/90 border border-border text-xs text-text-secondary shadow-sm">
              {dragHint || t.chat.dropToAttach}
            </div>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-2 pb-0">
            {attachments.map((attachment, index) => (
              <div
                key={`${attachment.path}-${index}`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-accent-primary/10 border border-accent-primary/25 text-[11px] text-text-secondary group"
              >
                {attachment.type === 'tool_group' ? (
                  <Wrench className="w-3 h-3 text-amber-400 shrink-0" />
                ) : (
                  <FileText className="w-3 h-3 text-text-muted shrink-0" />
                )}
                <span className="max-w-[120px] truncate">{attachment.name}</span>
                <button
                  onClick={() => onRemoveAttachment(index)}
                  className="w-3.5 h-3.5 rounded-full flex items-center justify-center text-text-muted/60 hover:text-accent-danger hover:bg-accent-danger/10 transition-colors"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textAreaRef}
          value={inputValue}
          onChange={(event) => {
            onInputChange(event.target.value)
            onTextAreaResize()
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          spellCheck={false}
          placeholder={t.chat.placeholder}
          rows={1}
          className="w-full bg-transparent text-[13px] text-text-primary placeholder:text-text-muted/50 py-2.5 pl-4 pr-24 resize-none outline-none max-h-[200px] overflow-y-auto leading-6 align-middle"
          style={{
            minHeight: '44px',
            scrollbarWidth: 'none',
            fontFamily: 'inherit',
          }}
        />

        <div className="absolute right-2 bottom-2 flex items-center gap-0.5">
          <LiquidGlassIconButton
            tone={showAttachPanel || attachments.length > 0 ? 'primary' : 'neutral'}
            onClick={onToggleAttachPanel}
            title={t.chat.attachFile}
            aria-label={t.chat.attachFile}
          >
            <Paperclip className="w-4 h-4" />
          </LiquidGlassIconButton>

          {isBusy && inputValue.trim() && onSteer && onFollowUp && (
            <>
              <button
                onClick={onSteer}
                className="px-2.5 py-1 text-[11px] rounded-full bg-accent-primary/15 text-accent-primary ring-1 ring-inset ring-accent-primary/25 backdrop-blur-sm hover:bg-accent-primary/25 transition-colors"
                title={t.chat.steerAction}
              >
                {t.chat.steerShort}
              </button>
              <button
                onClick={onFollowUp}
                className="px-2.5 py-1 text-[11px] rounded-full bg-bg-tertiary/70 text-text-secondary ring-1 ring-inset ring-border backdrop-blur-sm hover:bg-bg-hover transition-colors"
                title={t.chat.followUpAction}
              >
                {t.chat.followUpShort}
              </button>
            </>
          )}
          {isBusy ? (
            <LiquidGlassIconButton
              tone="danger"
              onClick={onStop}
              disabled={isCancelling}
              aria-label={t.chat.stopGeneration}
              title={t.chat.stopGeneration}
            >
              <StopSquareIcon size={14} />
            </LiquidGlassIconButton>
          ) : (
            <LiquidGlassIconButton
              tone="primary"
              onClick={onSend}
              disabled={isBusy || (!inputValue.trim() && attachments.length === 0)}
              aria-label={t.chat.send}
              title={t.chat.send}
            >
              <SendArrowIcon size={16} />
            </LiquidGlassIconButton>
          )}
        </div>
      </div>

      {showAttachPanel && (
        <AttachPanel
          onAttachFile={onAttachFile}
          onAttachToolGroup={onAttachToolGroup}
          attachedToolGroups={attachments.filter((attachment) => attachment.type === 'tool_group').map((attachment) => attachment.name)}
          onClose={onCloseAttachPanel}
        />
      )}

      {isBusy && (
        <div className="flex items-center justify-end mt-1.5 px-1">
          <span className="text-[10px] text-text-muted/40 flex items-center gap-1">
            <Zap className="w-2.5 h-2.5 text-accent-primary" />
            <span className="text-accent-primary">{isCancelling ? t.chat.cancelling : t.chat.streaming}</span>
          </span>
        </div>
      )}
    </div>
  )
}
