import type { Editor } from 'tldraw'
import type { StoreSnapshotLike } from './external-reload'
import { isDocumentRecordKey } from './external-reload'

// Do not serialize every card on every keystroke. tldraw records are immutable:
// the last committed and the in-flight snapshot can safely share record references.
function sameDocument(a: StoreSnapshotLike, b: StoreSnapshotLike): boolean {
  for (const id of Object.keys(a.store)) {
    if (isDocumentRecordKey(id) && a.store[id] !== b.store[id]) return false
  }
  return Object.keys(b.store).every((id) => !isDocumentRecordKey(id) || id in a.store)
}

export class CanvasSaveSession {
  baseline: StoreSnapshotLike | undefined
  pending: StoreSnapshotLike | undefined
  private projectionOriginal: StoreSnapshotLike | undefined
  get projectionPending(): boolean {
    return this.projectionOriginal !== undefined && this.pending === this.projectionOriginal
  }
  beginProjection(original: StoreSnapshotLike): void {
    this.projectionOriginal = original
    this.pending = original
  }
  finishProjection(original: StoreSnapshotLike): void {
    if (this.projectionOriginal !== original) return
    this.projectionOriginal = undefined
    if (this.pending === original) this.pending = undefined
  }
  reloadId = 0
  ready = false
  private lastWarning = 0
  resetWarning(): void {
    this.lastWarning = 0
  }

  shouldWarn(throttleMs: number): boolean {
    const now = Date.now()
    if (now - this.lastWarning < throttleMs) return false
    this.lastWarning = now
    return true
  }
  needsInitialization = false

  hasUncommittedDocument(editor: Editor | null): boolean {
    if (!editor || !this.ready) throw new Error('画布尚未完成恢复')
    const reference = this.pending ?? this.baseline
    if (this.needsInitialization && !this.pending) return true
    return !reference || !sameDocument(reference, editor.store.getStoreSnapshot('document'))
  }

  /** Only the acknowledged baseline, never a pending candidate, proves that a
   * delivered edit watermark is already represented by the durable document. */
  hasCommittedDocument(editor: Editor | null): boolean {
    return Boolean(editor && this.ready && !this.pending && !this.needsInitialization &&
      this.baseline && sameDocument(this.baseline, editor.store.getStoreSnapshot('document')))
  }

  /** During a projected write the live original is not a second candidate.
   * Closing preserves only independent dirty edits in a separate recovery copy;
   * a normal save keeps its existing sync-save then recovery fallback. */
  closeDisposition(editor: Editor): 'none' | 'normal' | 'recovery-only' {
    const dirty = this.hasUncommittedDocument(editor)
    if (this.projectionPending) return dirty ? 'recovery-only' : 'none'
    return this.pending || dirty ? 'normal' : 'none'
  }

  /** Latest graph reads must reflect new documents and edits that tldraw has not
   * delivered to the debounced listener yet, without triggering a save. */
  isUnsaved(
    editor: Editor,
    state: {
      dirtyVersion: number
      persistedVersion: number
      inFlight: boolean
    }
  ): boolean {
    return (
      state.inFlight ||
      state.dirtyVersion !== state.persistedVersion ||
      this.hasUncommittedDocument(editor)
    )
  }

  hasChanges(
    changes: {
      added: object
      removed: object
      updated: object
    },
    editor: Editor
  ): boolean {
    const records = (this.pending ?? this.baseline)?.store
    if (!records) return true
    return [changes.added, changes.removed, changes.updated].some((group) =>
      Object.keys(group).some(
        (id) =>
          isDocumentRecordKey(id) &&
          editor.store.get(id as Parameters<typeof editor.store.get>[0]) !== records[id]
      )
    )
  }
}
