/** Only newly bound, explicitly opted-in flows get this checkpoint. Missing = legacy wall time. */
export interface ExecutionClock {
  policy: 'active-only-v1'
  usedMs: number
  checkpointAt: number
  running: boolean
  wallDeadlineAt?: number
}

export interface CoordinationTiming {
  startedAt?: number
  /** Effective deadline for the current execution segment, also passed to its children. */
  deadlineAt?: number
  executionClock?: ExecutionClock
}

interface TimeBudget {
  maxActiveMs: number
  timePolicy?: ExecutionClock['policy']
  maxWallMs?: number
}

const DEFAULT_MS = 600_000

/** Call once at bind, never on recovery, continue or rework. */
export function startCoordinationClock(
  budget: TimeBudget | undefined,
  now: number
): CoordinationTiming {
  const limit = budget?.maxActiveMs ?? DEFAULT_MS
  if (budget?.timePolicy !== 'active-only-v1') return { startedAt: now, deadlineAt: now + limit }
  const wall = budget.maxWallMs
  return {
    startedAt: now,
    deadlineAt: now + Math.min(limit, wall ?? limit),
    executionClock: {
      policy: 'active-only-v1',
      usedMs: 0,
      checkpointAt: now,
      running: true,
      ...(wall !== undefined ? { wallDeadlineAt: now + wall } : {})
    }
  }
}

/**
 * Close the PREVIOUS interval first. The coordinator owns one continuous interval until all
 * outstanding launches settle. Do not checkpoint a wait just because one sibling is waiting.
 * Persist the returned timing together with the state change. Preflight can discard it.
 * An interrupted, still-open interval is charged through recovery (never renew a lost lease).
 */
export function sampleCoordinationClock(
  timing: CoordinationTiming,
  maxActiveMs: number | undefined,
  now: number,
  running = timing.executionClock?.running ?? true
): { timing: CoordinationTiming; remainingMs: number } {
  const limit = maxActiveMs ?? DEFAULT_MS
  const clock = timing.executionClock
  if (!clock) {
    const startedAt =
      timing.startedAt ?? (timing.deadlineAt === undefined ? now : timing.deadlineAt - limit)
    const deadlineAt = timing.deadlineAt ?? startedAt + limit
    return { timing: { startedAt, deadlineAt }, remainingMs: Math.max(0, deadlineAt - now) }
  }
  // Persisted clocks are JSON, not trusted TypeScript values. Never reset a damaged checkpoint.
  if (
    clock.policy !== 'active-only-v1' ||
    typeof clock.running !== 'boolean' ||
    !Number.isSafeInteger(clock.usedMs) ||
    clock.usedMs < 0 ||
    !Number.isSafeInteger(clock.checkpointAt) ||
    (clock.wallDeadlineAt !== undefined && !Number.isSafeInteger(clock.wallDeadlineAt))
  )
    // Callers pass the whole saved run. Returning it would overwrite a new failed state.
    return {
      timing: { startedAt: timing.startedAt, deadlineAt: now, executionClock: clock },
      remainingMs: 0
    }

  const checkpointAt = Math.max(now, clock.checkpointAt)
  const elapsed = clock.running ? checkpointAt - clock.checkpointAt : 0
  const usedMs = Math.min(limit, clock.usedMs + elapsed)
  const wallMs = (clock.wallDeadlineAt ?? Infinity) - checkpointAt
  const remainingMs = Math.max(0, Math.min(limit - usedMs, wallMs))
  return {
    timing: {
      startedAt: timing.startedAt,
      deadlineAt: now + remainingMs,
      executionClock: { ...clock, usedMs, checkpointAt, running }
    },
    remainingMs
  }
}
