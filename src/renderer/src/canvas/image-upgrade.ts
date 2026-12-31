// Only original previews go through this queue. Keep running decodes counted even
// when the card disappears, and share the result across identical media URLs.
const pending = new Map<string, Set<() => void>>()
const active = new Set<string>()

function pump(): void {
  for (const [url, listeners] of pending) {
    if (active.size >= 2) break
    if (active.has(url)) continue
    active.add(url)
    const image = new Image()
    image.src = url
    void image
      .decode()
      .then(
        () => listeners.forEach((show) => show()),
        () => {} // Keep the readable thumbnail on failure.
      )
      .finally(() => {
        active.delete(url)
        pending.delete(url)
        pump()
      })
  }
}

export function requestOriginal(url: string, show: () => void): () => void {
  const listeners = pending.get(url) ?? new Set<() => void>()
  listeners.add(show)
  pending.set(url, listeners)
  pump()
  return () => {
    listeners.delete(show)
    if (!listeners.size && !active.has(url)) pending.delete(url)
  }
}
