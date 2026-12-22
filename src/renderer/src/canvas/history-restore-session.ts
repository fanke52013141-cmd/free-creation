import type {
  CanvasHistoryDocument,
  CanvasRestorePreview,
  CanvasRestoreReceipt
} from '@shared/history-restore'
import { canvasHistoryKey } from '@shared/history-restore'
import type { HistorySnapshotRecord, IpcEnvelope } from '@shared/contracts'
import type { Editor } from 'tldraw'
import { useAppStore } from '../stores/app'
import { useSaveCoordinator, waitForCanvasCommit } from '../stores/save-coordinator'
import { assertCanvasIdle } from './canvas-navigation'

export class CanvasRestoreError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

interface CanvasHistorySession {
  projectId: string
  collect: () => CanvasHistoryDocument
  getEditor: () => Editor | null
  graphVersion: () => number
  isQuarantined: () => boolean
  adopt: (target: CanvasHistoryDocument, version: number) => void
  quarantine: (retainDraft: boolean) => void
}

let activeSession: CanvasHistorySession | null = null
let committing: CanvasHistorySession | null = null
export function isCanvasRestoreCommitting(projectId: string): boolean {
  return committing?.projectId === projectId
}

export function bindCanvasHistorySession(session: CanvasHistorySession): () => void {
  activeSession = session
  return () => {
    if (activeSession === session) activeSession = null
  }
}

function requireCanvasHistorySession(projectId: string): CanvasHistorySession {
  if (
    !activeSession ||
    activeSession.projectId !== projectId ||
    useAppStore.getState().currentProject?.id !== projectId ||
    !activeSession.getEditor()
  )
    throw new CanvasRestoreError('RESTORE_PREVIEW_STALE', '画布已切换，请重新预览')
  if (activeSession.isQuarantined())
    throw new CanvasRestoreError(
      'RESTORE_UNKNOWN',
      '尚无法核实恢复结果。请退出并重启 Free Creation，再打开画布核对。'
    )
  return activeSession
}

function data<T>(result: IpcEnvelope<T>): T {
  if (!result.ok) throw new CanvasRestoreError(result.error.code, result.error.message)
  return result.data
}

export async function captureCanvasHistory(
  projectId: string,
  label: string
): Promise<HistorySnapshotRecord> {
  const session = requireCanvasHistorySession(projectId)
  try {
    assertCanvasIdle(projectId)
  } catch {
    throw new CanvasRestoreError('RESOURCE_BUSY', '当前画布仍有任务，请先停止或等待完成')
  }
  const current = session.collect()
  return data(await window.api.workspace.captureCanvasHistory({ projectId, label, current }))
}

export async function restoreCanvasHistory(
  projectId: string,
  snapshotId: string,
  confirm: (preview: CanvasRestorePreview) => Promise<boolean>
): Promise<CanvasRestoreReceipt | null> {
  const session = requireCanvasHistorySession(projectId)
  const editor = session.getEditor()!
  const checkCurrent = (): void => {
    if (requireCanvasHistorySession(projectId) !== session || session.getEditor() !== editor)
      throw new CanvasRestoreError('RESTORE_PREVIEW_STALE', '画布已切换，请重新预览')
    try {
      assertCanvasIdle(projectId)
    } catch {
      throw new CanvasRestoreError('RESOURCE_BUSY', '当前画布仍有任务，请先停止或等待完成')
    }
  }
  checkCurrent()
  const original = session.collect()
  const originalKey = canvasHistoryKey(original)
  const plan = data(
    await window.api.workspace.previewCanvasRestore({ projectId, snapshotId, current: original })
  )
  checkCurrent()
  if (!(await confirm(plan.preview))) return null
  checkCurrent()
  if (plan.preview.media.missing.length)
    throw new CanvasRestoreError('MEDIA_MISSING', '目标版本的素材文件缺失，未修改画布')
  if (plan.preview.noChange)
    return {
      projectId,
      restoreId: plan.restoreId,
      snapshotId,
      outcome: 'no-change',
      graphVersion: session.graphVersion()
    }
  const stillSame = (): void => {
    checkCurrent()
    if (canvasHistoryKey(session.collect()) !== originalKey)
      throw new CanvasRestoreError('RESTORE_PREVIEW_STALE', '预览期间画布已改动，请重新预览')
  }
  stillSame()
  let prepared: CanvasHistoryDocument
  try {
    prepared = {
      ...plan.target,
      snapshot: editor.store.migrateSnapshot(
        plan.target.snapshot as Parameters<typeof editor.store.migrateSnapshot>[0]
      )
    }
    if (canvasHistoryKey(prepared) !== canvasHistoryKey(plan.target))
      throw new Error('SNAPSHOT_SCHEMA')
  } catch {
    throw new CanvasRestoreError('SNAPSHOT_UNRESTORABLE', '此版本无法与当前画布结构一致地加载')
  }
  // First finish any ordinary save, then recheck exactly what was previewed.
  await waitForCanvasCommit(projectId)
  stillSame()
  if (committing) throw new CanvasRestoreError('RESOURCE_BUSY', '已有画布正在恢复，请稍后重试')
  committing = session
  const priorReadOnly = editor.getInstanceState().isReadonly
  const save = useSaveCoordinator.getState()
  let pausedForRecovery = false
  try {
    editor.updateInstanceState({ isReadonly: true })
    save.setPaused(true)
    const identity = { projectId, restoreId: plan.restoreId }
    let receipt: CanvasRestoreReceipt | null
    try {
      receipt = data(
        await window.api.workspace.commitCanvasRestore({
          ...identity,
          expectedGraphVersion: session.graphVersion()
        })
      )
    } catch (error) {
      if (
        error instanceof CanvasRestoreError &&
        [
          'RESTORE_PREVIEW_STALE',
          'RESOURCE_BUSY',
          'MEDIA_MISSING',
          'SNAPSHOT_UNRESTORABLE',
          'INVALID_INPUT'
        ].includes(error.code)
      )
        throw error
      // A lost result is resolved by ID; never issue a second mutation.
      try {
        receipt = data(await window.api.workspace.readCanvasRestore(identity))
      } catch {
        receipt = null
      }
    }
    if (!receipt || receipt.outcome === 'unknown') {
      pausedForRecovery = true
      session.quarantine(false)
      throw new CanvasRestoreError(
        'RESTORE_UNKNOWN',
        '尚无法核实恢复结果，保存已暂停。请退出并重启 Free Creation，再打开画布核对。'
      )
    }
    if (receipt.outcome === 'not-applied') return receipt
    try {
      stillSame()
      session.adopt(prepared, receipt.graphVersion)
    } catch {
      pausedForRecovery = true
      let preserveNewerEdit = false
      try {
        preserveNewerEdit = canvasHistoryKey(session.collect()) !== originalKey
      } catch {
        /* No readable newer draft to preserve. */
      }
      session.quarantine(preserveNewerEdit)
      throw new CanvasRestoreError(
        'RESTORE_UNKNOWN',
        '磁盘版本已保存，但实况未同步。请退出并重启 Free Creation，再打开画布核对。'
      )
    }
    return receipt
  } finally {
    committing = null
    if (activeSession === session && session.getEditor() === editor) {
      if (!pausedForRecovery) {
        editor.updateInstanceState({ isReadonly: priorReadOnly })
        if (useSaveCoordinator.getState().phase === 'paused') save.setPaused(false)
      }
    }
  }
}
