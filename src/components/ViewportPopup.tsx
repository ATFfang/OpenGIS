import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type PopupPosition = { x: number; y: number }

export function ViewportPopup({
  position,
  anchor,
  className,
  children,
  onClose,
  tooltip = false,
}: {
  position: PopupPosition
  anchor?: HTMLElement | null
  className: string
  children: ReactNode
  onClose: () => void
  tooltip?: boolean
}) {
  const popupRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const popup = popupRef.current
    if (!popup) return
    const gutter = 8
    const place = () => {
      const width = popup.offsetWidth
      const height = popup.offsetHeight
      const trigger = anchor?.getBoundingClientRect()
      const x = trigger ? trigger.right - width : position.x
      const below = trigger ? trigger.bottom + 4 : position.y
      const y = trigger && below + height > window.innerHeight - gutter
        ? trigger.top - height - 4
        : below
      popup.style.left = `${Math.max(gutter, Math.min(x, window.innerWidth - width - gutter))}px`
      popup.style.top = `${Math.max(gutter, Math.min(y, window.innerHeight - height - gutter))}px`
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(popup)

    const dismissOutside = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && !popup.contains(target) && !anchor?.contains(target)) onClose()
    }
    const dismissOnScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !popup.contains(event.target)) onClose()
    }
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('keydown', dismissOnEscape)
    window.addEventListener('scroll', dismissOnScroll, true)
    window.addEventListener('resize', onClose)
    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('keydown', dismissOnEscape)
      window.removeEventListener('scroll', dismissOnScroll, true)
      window.removeEventListener('resize', onClose)
    }
  }, [anchor, onClose, position])

  return createPortal(
    <div
      ref={popupRef}
      role={tooltip ? 'tooltip' : undefined}
      className={`app-region-no-drag fixed z-[9000] max-h-[calc(100dvh-16px)] max-w-[calc(100vw-16px)] overflow-auto ${tooltip ? 'pointer-events-none' : ''} ${className}`}
      onClick={(event) => event.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  )
}
