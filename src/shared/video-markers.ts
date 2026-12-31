export const MAX_VIDEO_MARKERS = 256

export function videoMarkerTimes(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((time): time is number => Number.isSafeInteger(time) && time >= 0))]
    .sort((a, b) => a - b).slice(0, MAX_VIDEO_MARKERS)
}

/** Media IDs are values so project import can remap them with other media references. */
export function readVideoMarkers(value: unknown): { mediaId: string; timesMs: number[] }[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) =>
    item && typeof item === 'object' && typeof item.mediaId === 'string' && item.mediaId.length <= 200
      ? [{ mediaId: item.mediaId, timesMs: videoMarkerTimes(item.timesMs) }]
      : []
  )
}

export function persistedVideoMarkers(snapshot: unknown, nodeId: string): ReturnType<typeof readVideoMarkers> {
  const root = snapshot as { store?: Record<string, { meta?: { videoMarkers?: unknown } }> } | undefined
  return readVideoMarkers(root?.store?.[nodeId]?.meta?.videoMarkers)
}

export function resolveVideoMarkerSnap(
  timeMs: number,
  markers: readonly number[],
  msPerPixel: number,
  held: number | null,
  min: number,
  max: number
): number | null {
  const valid = (marker: number): boolean => marker >= min && marker <= max
  if (held !== null && valid(held) && Math.abs(timeMs - held) <= 12 * msPerPixel) return held
  let nearest: number | null = null
  let distance = 7 * msPerPixel
  for (const marker of markers) {
    const delta = Math.abs(timeMs - marker)
    if (!valid(marker) || delta > distance) continue
    nearest = marker
    distance = delta
  }
  return nearest
}
