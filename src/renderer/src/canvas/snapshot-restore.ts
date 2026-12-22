import { stableInputJson } from '@shared/engine/input-fingerprint'
import { isDocumentRecordKey } from './external-reload'

import { checkSnapshotMedia, type SnapshotMediaDiff } from '@shared/history-restore'
export { checkSnapshotMedia, diffSnapshotMedia, extractSnapshotMediaIds } from '@shared/history-restore'

export function snapshotNodeCount(snapshot: unknown): number {
  const store = (snapshot as { store?: Record<string, unknown> } | null)?.store
  return store
    ? Object.values(store).filter(
        (record) =>
          record &&
          typeof record === 'object' &&
          (record as { type?: unknown }).type === 'node-card'
      ).length
    : 0
}

/** Verify persisted content and topology after migration/loading, excluding session state. */
export function verifyRestoredSnapshot(expected: unknown, actual: unknown): void {
  const document = (snapshot: unknown): Record<string, unknown> => {
    const store = (snapshot as { store?: Record<string, unknown> } | null)?.store
    if (!store || typeof store !== 'object' || Array.isArray(store))
      throw new Error('快照缺少画布数据')
    return Object.fromEntries(
      Object.entries(store).filter(
        ([key, record]) =>
          isDocumentRecordKey(key) ||
          (record && typeof record === 'object' && (record as { type?: unknown }).type === 'node-card')
      )
    )
  }
  if (stableInputJson(document(expected)) !== stableInputJson(document(actual))) {
    throw new Error('恢复后的节点内容、连线或素材与版本不一致')
  }
}

export type RestoreStage = 'validation' | 'media-precheck' | 'confirmation' | 'checkpoint' | 'apply'
export type RestoreOutcome =
  | { kind: 'restored' }
  | { kind: 'cancelled'; reason: 'user' | 'context-changed' | 'content-changed' }
  | { kind: 'failed'; stage: RestoreStage; rollback: 'not-needed' | 'succeeded' | 'failed' }

export interface SnapshotRestoreSteps {
  target: unknown
  current: unknown
  prepare: (snapshot: unknown) => unknown
  listAvailableMedia: () => Promise<ReadonlySet<string>>
  confirm: (preview: {
    currentNodes: number
    targetNodes: number
    media: SnapshotMediaDiff
  }) => Promise<boolean>
  saveCheckpoint: () => Promise<void>
  isCurrent: () => boolean
  isUnchanged: () => boolean
  apply: (snapshot: unknown) => void
  verify: (snapshot: unknown) => void
  observe?: (
    event:
      | 'started'
      | 'checkpoint_created'
      | 'completed'
      | 'cancelled'
      | 'failed'
      | 'rollback_completed'
      | 'rollback_failed',
    stage: RestoreStage
  ) => void
}

/** Restoring is a transaction: preview/precheck first, backup before mutation, rollback on failure. */
export async function restoreSnapshotSafely(steps: SnapshotRestoreSteps): Promise<RestoreOutcome> {
  let stage: RestoreStage = 'validation'
  let mutationStarted = false
  const observe = (event: Parameters<NonNullable<SnapshotRestoreSteps['observe']>>[0]): void => {
    try {
      steps.observe?.(event, stage)
    } catch {
      /* Logging cannot alter restoration. */
    }
  }
  const interruption = (): RestoreOutcome | null => {
    const reason = !steps.isCurrent()
      ? 'context-changed'
      : !steps.isUnchanged()
        ? 'content-changed'
        : null
    if (!reason) return null
    observe('cancelled')
    return { kind: 'cancelled', reason }
  }
  observe('started')
  try {
    const prepared = steps.prepare(steps.target)
    stage = 'media-precheck'
    const media = checkSnapshotMedia(prepared, await steps.listAvailableMedia())
    let cancelled = interruption()
    if (cancelled) return cancelled
    stage = 'confirmation'
    const accepted = await steps.confirm({
      currentNodes: snapshotNodeCount(steps.current),
      targetNodes: snapshotNodeCount(prepared),
      media
    })
    cancelled = interruption()
    if (cancelled) return cancelled
    if (!accepted) {
      observe('cancelled')
      return { kind: 'cancelled', reason: 'user' }
    }
    stage = 'checkpoint'
    await steps.saveCheckpoint()
    observe('checkpoint_created')
    cancelled = interruption()
    if (cancelled) return cancelled
    stage = 'apply'
    mutationStarted = true
    steps.apply(prepared)
    steps.verify(prepared)
    observe('completed')
    return { kind: 'restored' }
  } catch {
    observe('failed')
    if (!mutationStarted) return { kind: 'failed', stage, rollback: 'not-needed' }
    try {
      const rollback = steps.prepare(steps.current)
      steps.apply(rollback)
      steps.verify(rollback)
      observe('rollback_completed')
      return { kind: 'failed', stage, rollback: 'succeeded' }
    } catch {
      observe('rollback_failed')
      return { kind: 'failed', stage, rollback: 'failed' }
    }
  }
}
