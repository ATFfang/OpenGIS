import { useEffect, useState } from 'react'

/**
 * True when the app is in dark mode. The app toggles the `light` class on
 * <html> (see App.tsx); all theme CSS variables follow that class, so we
 * observe it instead of reading the settings store.
 */
export function useIsDarkTheme(): boolean {
  const [dark, setDark] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.documentElement.classList.contains('light'))
  useEffect(() => {
    const root = document.documentElement
    const update = () => setDark(!root.classList.contains('light'))
    update()
    const observer = new MutationObserver(update)
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])
  return dark
}
