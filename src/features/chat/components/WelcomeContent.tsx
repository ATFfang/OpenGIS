import { useAssetStore } from '@/stores/assetStore'
import { useT } from '@/i18n'
import OrbLogo from './OrbLogo'

export function WelcomeContent() {
  const t = useT()
  const workspacePath = useAssetStore((s) => s.workspacePath)
  const hasWorkspace = !!workspacePath

  return (
    <div className="flex flex-col items-center justify-center h-full text-center px-6">
      <div className="relative mb-8 animate-fade-in">
        <OrbLogo size={104} />
      </div>

      <h2 className="text-xl font-bold text-text-primary mb-2 animate-fade-in">
        {t.chat.emptyState.title}
      </h2>
      <p className="text-sm text-[color:var(--chat-glass-muted)] mb-8 max-w-[320px] leading-relaxed animate-fade-in">
        {t.chat.emptyState.hint}
      </p>

      {!hasWorkspace && (
        <div className="w-full max-w-[360px] mb-6 animate-fade-in">
          <div className="flex items-start gap-3 bg-amber-500/5 border border-amber-500/20 rounded-xl px-4 py-3">
            <div className="w-5 h-5 rounded-full bg-amber-500/15 flex items-center justify-center shrink-0 mt-0.5">
              <span className="text-amber-500 text-xs">⚠</span>
            </div>
            <div className="text-left">
              <p className="text-[12px] font-medium text-amber-600 dark:text-amber-400">
                {t.chat.emptyState.noWorkspace}
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
