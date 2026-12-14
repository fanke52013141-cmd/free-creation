import type { CompositeManifest } from './manifest'
import { readCompositeInstanceManifest, readCompositeInstanceRef } from './outputs'
import { readStoredNodeRunStatus } from '../engine/run-status'

interface BoundShape {
  props: { config?: string; exec?: string }
  meta?: Record<string, unknown>
}

/** Renderer snapshots and the registered executor share this one wait presentation record. */
export function readCompositeWaiting(meta: Record<string, unknown> | undefined): {
  runId: string
  stepKey: string
} | null {
  const waiting = meta?.compositeWaiting as { runId?: unknown; stepKey?: unknown } | undefined
  if (
    typeof waiting?.runId !== 'string' ||
    waiting.runId !== meta?.compositeRunId ||
    typeof waiting.stepKey !== 'string' ||
    (Boolean(meta?.compositeCanvasRunId) &&
      meta?.compositeCanvasRunId !== (meta?.nodeRun as { runId?: unknown } | undefined)?.runId) ||
    readStoredNodeRunStatus(meta?.nodeRun) !== 'skipped'
  )
    return null
  return { runId: waiting.runId, stepKey: waiting.stepKey }
}

/** A queued launch is already bound to its original version; never replace that binding mid-run. */
export function isCompositeBindingBusy(shape: BoundShape): boolean {
  return (
    ['pending', 'queued', 'running'].includes(shape.props.exec ?? '') ||
    readStoredNodeRunStatus(shape.meta?.nodeRun) === 'running' ||
    readCompositeWaiting(shape.meta) !== null
  )
}

/**
 * Apply the same fixed-version transition to a GUI upgrade and an Agent graph patch.
 * Explicit null/empty values overwrite the previous result through tldraw's meta merge.
 * The persisted run ledger, history records, and already materialized assets are untouched.
 */
export function planCompositeInstanceBinding(
  shape: BoundShape,
  next: CompositeManifest,
  contentHash: string
): {
  props: { config: string; exec?: 'idle'; mediaId?: ''; mediaPath?: ''; mediaMime?: '' }
  meta: Record<string, unknown>
} {
  const previous =
    readCompositeInstanceRef(shape.props.config) ?? readCompositeInstanceManifest(shape)
  const changed =
    !previous ||
    previous.capabilityId !== next.capabilityId ||
    previous.version !== next.version ||
    ('contentHash' in previous &&
      Boolean(previous.contentHash) &&
      previous.contentHash !== contentHash)
  const config = JSON.stringify({
    capabilityId: next.capabilityId,
    version: next.version,
    contentHash
  })
  const meta = { ...shape.meta, compositeManifest: next }
  if (!changed) return { props: { config }, meta }
  return {
    props: { config, exec: 'idle', mediaId: '', mediaPath: '', mediaMime: '' },
    meta: {
      ...meta,
      compositeResultStale: Boolean(
        shape.meta?.compositeResultStale ||
        shape.meta?.compositeRunId ||
        shape.meta?.nodeResult ||
        shape.meta?.pinnedOutput ||
        readStoredNodeRunStatus(shape.meta?.nodeRun) === 'success'
      ),
      compositeRunId: '',
      compositeCanvasRunId: '',
      compositeWaiting: null,
      compositePartial: null,
      nodeRun: null,
      nodeResult: '',
      nodeExtra: '',
      pinnedOutput: '',
      flowAssetRef: ''
    }
  }
}
