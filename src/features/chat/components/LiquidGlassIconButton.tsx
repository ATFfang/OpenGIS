import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { GlassLayer } from '@/components/liquid-glass/glass-layer'

/**
 * Liquid-glass icon button for the chat composer (send / stop).
 *
 * The glass effect comes from Liquid Glass UI's standalone GlassLayer engine
 * (MIT, vendored under src/components/liquid-glass — only the WebGL layer; the
 * button itself is our own so we don't need @ui-sdk). `material="tinted"` takes
 * the colour from the host's own CSS background; the layer falls back to the
 * plain host look on the first paint and when WebGL2 is unavailable.
 */
export function LiquidGlassIconButton({
  tone,
  children,
  className = '',
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone: 'primary' | 'danger' | 'neutral'; children: ReactNode }) {
  const toneClass =
    tone === 'danger' ? 'bg-accent-danger text-white'
      : tone === 'neutral' ? 'bg-bg-tertiary text-text-secondary'
        : 'bg-accent-primary text-white'
  return (
    <button
      type="button"
      data-glass-host=""
      {...rest}
      disabled={disabled}
      className={`relative inline-flex h-8 w-8 shrink-0 cursor-pointer select-none items-center justify-center rounded-full font-semibold outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 ${toneClass} ${className}`}
    >
      <GlassLayer material="tinted" disabled={disabled} pull={false} />
      <span className="pointer-events-none relative z-[1] inline-flex items-center justify-center">{children}</span>
    </button>
  )
}
