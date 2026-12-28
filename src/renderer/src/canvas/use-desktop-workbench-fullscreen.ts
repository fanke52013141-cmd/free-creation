import { useEffect } from 'react'

export function useDesktopWorkbenchFullscreen(active = true): void {
  useEffect(() => {
    const root = document.documentElement
    const chrome = window.api?.windowChrome
    if (!active || !chrome || !root.classList.contains('desktop-window-overlay') ||
        root.classList.contains('is-os-fullscreen')) return

    // Windows draws its caption buttons above the renderer, including portals.
    let open = true
    void chrome.setFullscreen(true).then((full) => {
      if (open) root.classList.toggle('is-os-fullscreen', full)
    }).catch(() => undefined)
    return () => {
      open = false
      void chrome.setFullscreen(false).then((full) => {
        root.classList.toggle('is-os-fullscreen', full)
      }).catch(() => undefined)
    }
  }, [active])
}
