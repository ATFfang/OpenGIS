import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { LiquidGlassIconButton } from '@/features/chat/components/LiquidGlassIconButton'

describe('LiquidGlassIconButton', () => {
  it('renders a glass host button with aria label and fallback classes', () => {
    const html = renderToString(createElement(
      LiquidGlassIconButton, { tone: 'primary', 'aria-label': 'Send' } as any, 'S',
    ))
    expect(html).toContain('data-glass-host')
    expect(html).toContain('aria-label="Send"')
    expect(html).toContain('bg-accent-primary')
  })
})
