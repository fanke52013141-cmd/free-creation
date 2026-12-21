// Product limits for local in-flight work, not a vendor quota or a rate per minute.
export const DEFAULT_PROJECT_CONCURRENCY = 4
export const MAX_PROJECT_CONCURRENCY = 8
export const DEFAULT_PROVIDER_CONCURRENCY = 2
export const PROCESS_GENERATION_CONCURRENCY = 8

export function normalizeProjectConcurrency(value: unknown): number {
  const n = typeof value === 'string' && /^[1-8]$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_PROJECT_CONCURRENCY
    ? n : DEFAULT_PROJECT_CONCURRENCY
}

export function generationConcurrencyKey(projectId: string): string {
  return 'generationConcurrency:' + projectId
}
