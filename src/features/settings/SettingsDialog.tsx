import { useEffect, useRef, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '@/i18n'
import { SettingsView } from './SettingsView'

export function SettingsDialog({ onClose, triggerRef }: {
  onClose: () => void
  triggerRef: RefObject<HTMLButtonElement | null>
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const t = useT()

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const trigger = triggerRef.current
    dialog.showModal()
    return () => {
      dialog.close()
      trigger?.focus({ preventScroll: true })
    }
  }, [triggerRef])

  return createPortal(
    <dialog ref={dialogRef} aria-label={t.settings.title}
      className="settings-glass-dialog app-region-no-drag"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); onClose() }}>
      <SettingsView onClose={onClose} />
    </dialog>,
    document.body,
  )
}
