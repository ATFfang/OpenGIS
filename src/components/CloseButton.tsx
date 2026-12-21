import type { ButtonHTMLAttributes } from 'react'
import { useT } from '@/i18n'

type CloseButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  size?: 'compact' | 'regular' | 'large'
  tone?: 'default' | 'inverse'
}

export function CloseButton({
  size = 'regular', tone = 'default', className = '', title, 'aria-label': label, ...props
}: CloseButtonProps) {
  const t = useT()
  const accessibleLabel = label ?? title ?? t.common.close

  return (
    <button type="button" {...props} aria-label={accessibleLabel} title={title ?? accessibleLabel}
      data-size={size} data-tone={tone} className={`og-close-button ${className}`}>
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
        <path d="m7.2 7.2 9.6 9.6m0-9.6-9.6 9.6" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" />
      </svg>
    </button>
  )
}
