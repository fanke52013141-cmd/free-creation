import type { ImageGenerationTimingSample } from '@shared/contracts'

/** A deliberately conservative first-run estimate until this provider has local samples. */
export const DEFAULT_IMAGE_GENERATION_ESTIMATE_MS = 60_000

export const IMAGE_GENERATION_MIN_ESTIMATE_MS = 3_000
export const IMAGE_GENERATION_MAX_ESTIMATE_MS = 10 * 60_000

/** Clamp estimates so a malformed or stale local sample cannot make progress unusable. */
export function normalizeImageGenerationEstimate(value: number | null | undefined): number {
  if (!Number.isFinite(value) || value === null || value === undefined || value <= 0) {
    return DEFAULT_IMAGE_GENERATION_ESTIMATE_MS
  }
  return Math.min(
    IMAGE_GENERATION_MAX_ESTIMATE_MS,
    Math.max(IMAGE_GENERATION_MIN_ESTIMATE_MS, value)
  )
}

/**
 * Current canvas batches are sequential requests. An actual multi-output call
 * has one total time; never divide its wall time by N to price parallel calls.
 * Old v1 samples have unknown resolution, usable only as a cold-start hint.
 */
export function estimateImageGenerationDuration(
  samples: readonly ImageGenerationTimingSample[],
  providerKey: string,
  modelKey: string,
  count = 1,
  resolution?: string,
  strategy: 'serial' | 'parallel' | 'batch' = 'serial'
): number {
  const safeCount = Number.isFinite(count) ? Math.max(1, Math.min(9, Math.floor(count))) : 1
  const outputsPerRequest = strategy === 'batch' ? safeCount : 1
  const candidates = samples
    .filter(
      (sample) =>
        sample.providerKey === providerKey &&
        (sample.imageCount ?? 1) === outputsPerRequest &&
        Number.isFinite(sample.durationMs) &&
        sample.durationMs > 0
    )
    .sort((left, right) => right.recordedAt - left.recordedAt)
  const model = candidates.filter((sample) => sample.modelKey === modelKey)
  const exact = model.filter(
    (sample) =>
      sample.resolution === resolution &&
      (resolution !== undefined || sample.imageCount !== undefined)
  )
  const legacy = model.filter((sample) => !sample.resolution && sample.imageCount === undefined)
  const selected = exact.length
    ? exact.slice(0, 10)
    : legacy.length || resolution
      ? legacy.slice(0, 10)
      : candidates
          .filter((sample) => !sample.resolution && sample.imageCount === undefined)
          .slice(0, 20)
  const average = selected.length
    ? selected.reduce((total, sample) => total + sample.durationMs, 0) / selected.length
    : DEFAULT_IMAGE_GENERATION_ESTIMATE_MS
  // Real accepted samples use the storage bounds, not the old cold-start clamps.
  const duration = exact.length
    ? Math.max(100, Math.min(30 * 60_000, average))
    : normalizeImageGenerationEstimate(average)
  return Math.round(duration * (strategy === 'serial' ? safeCount : 1))
}

/**
 * Estimated visual progress only; it is not a provider-reported task percentage.
 * A completed image replaces the overlay immediately; while still running the bar stops at 99%.
 */
export function imageGenerationProgressPercent(elapsedMs: number, estimateMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0
  const safeEstimate = Number.isFinite(estimateMs)
    ? Math.min(30 * 60_000 * 9, Math.max(100, estimateMs))
    : DEFAULT_IMAGE_GENERATION_ESTIMATE_MS
  return Math.min(99, Math.floor((elapsedMs / safeEstimate) * 100))
}
