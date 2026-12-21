import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from 'tldraw'
import type { CanvasRestorePreview, CanvasRestoreReceipt } from '@shared/history-restore'
import { toast } from '../stores/toast'
import { useHistorySnapshots } from '../stores/history-snapshots'
import { restoreCanvasHistory } from './history-restore-session'
import { subscribeSnapshotProposal, updateSnapshotProposal } from './agent-snapshot-proposals'
import type { HistoryRestoreDialogState } from './HistoryRestorePreview'

type Proposal = { projectId: string; snapshotId: string; proposalId: string; expiresAt: number }

type CanvasScope = { projectId: string; editor: Editor | null }

interface Request {
  scope: CanvasScope
  snapshotId: string
  proposal?: Proposal
  state: HistoryRestoreDialogState
  decide?: (accepted: boolean) => void
  timer?: ReturnType<typeof setTimeout>
}

type ReceiptView = { scope: CanvasScope; label: string; checkpointSnapshotId?: string }
type DialogView = { scope: CanvasScope; state: HistoryRestoreDialogState }
interface CanvasRestoreInteraction {
  dialog: HistoryRestoreDialogState | null
  receipt: ReceiptView | null
  busy: boolean
  start: (snapshotId: string, label: string) => void
  close: () => void
  confirm: () => void
  refresh: () => void
}

const UNKNOWN_RESTORE_MESSAGE =
  '恢复结果尚未核实，已暂停保存。当前画布可能仍显示旧内容。请退出并重启 Free Creation，再打开画布核对；不要重复提交恢复。'

const categories = ['nodes', 'edges', 'groups', 'backdrops'] as const
function summarize(preview: CanvasRestorePreview): Record<'added' | 'removed' | 'modified', number> {
  const counts = { added: 0, removed: 0, modified: 0 }
  for (const kind of categories) {
    counts.added += preview.changes[kind].added.count
    counts.removed += preview.changes[kind].removed.count
    counts.modified += preview.changes[kind].modified.count
  }
  return counts
}

function safeError(error: unknown): { code: string; message: string; refresh: boolean } {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  const detail = error instanceof Error ? error.message : ''
  switch (code) {
    case 'RESTORE_PREVIEW_STALE':
      return { code, message: '画布有新变化，请核对新的预览。', refresh: true }
    case 'RESOURCE_BUSY':
      return {
        code,
        message: detail.includes('恢复副本')
          ? '先处理此画布的恢复副本，再重新预览。'
          : detail.includes('保存')
            ? '请等待画布保存完成，再重新预览。'
            : '画布有任务在执行或等待人工输入，请处理后再预览。',
        refresh: true
      }
    case 'SNAPSHOT_UNRESTORABLE':
      return {
        code,
        message: detail.includes('固定节点流')
          ? '这个版本引用的节点流版本不可用，请选择其他版本。'
          : '这个版本无法安全恢复，请选择其他版本。',
        refresh: false
      }
    case 'SNAPSHOT_TOO_LARGE':
      return { code, message: '画布超过可完整备份的大小上限，未恢复。', refresh: false }
    case 'MEDIA_MISSING':
      return { code, message: '缺少此版本用到的素材。补齐后再预览。', refresh: true }
    case 'RESTORE_UNKNOWN':
      return { code, message: UNKNOWN_RESTORE_MESSAGE, refresh: false }
    default:
      return { code: 'RESTORE_FAILED', message: '无法完成恢复。请查看历史记录和当前画布后再试。', refresh: false }
  }
}

type ProposalStatus = Parameters<typeof updateSnapshotProposal>[2]
type ProposalDetails = Parameters<typeof updateSnapshotProposal>[3]

function report(request: Request, status: ProposalStatus, details?: ProposalDetails): boolean {
  if (!request.proposal) return true
  try {
    return updateSnapshotProposal(request.proposal.projectId, request.proposal.proposalId, status, details)
  } catch {
    // An unavailable proposal inbox cannot authorize an edit via this caller.
    return false
  }
}

/** Lives at the canvas drawer owner, not the conditionally mounted history tab. */
export function useCanvasHistoryRestore(projectId: string, editor: Editor | null): CanvasRestoreInteraction {
  const scope = useMemo<CanvasScope>(() => ({ projectId, editor }), [projectId, editor])
  const active = useRef<Request | null>(null)
  const [dialogView, setDialog] = useState<DialogView | null>(null)
  const [receipt, setReceipt] = useState<ReceiptView | null>(null)

  const publish = useCallback((request: Request, next: Partial<HistoryRestoreDialogState>): void => {
    request.state = { ...request.state, ...next }
    if (active.current === request) setDialog({ scope: request.scope, state: request.state })
  }, [])

  const close = useCallback((): void => {
    const request = active.current
    if (!request || request.state.phase === 'applying') return
    active.current = null
    clearTimeout(request.timer)
    report(request, 'cancelled')
    request.decide?.(false)
    request.decide = undefined
    setDialog(null)
  }, [])

  const start = useCallback((snapshotId: string, label: string, proposal?: Proposal): void => {
    if (!editor || active.current || (proposal && document.querySelector('.modal-shell-overlay'))) {
      if (proposal) updateSnapshotProposal(projectId, proposal.proposalId, 'blocked', { reason: 'RESOURCE_BUSY' })
      return
    }
    const request: Request = {
      scope,
      snapshotId,
      proposal,
      state: { label, fromAgent: Boolean(proposal), phase: 'checking' }
    }
    active.current = request
    setDialog({ scope, state: request.state })
    if (proposal) {
      request.timer = setTimeout(() => {
        if (active.current !== request || request.state.phase === 'applying') return
        report(request, 'stale', { reason: 'PROPOSAL_EXPIRED' })
        request.decide?.(false)
        request.decide = undefined
        publish(request, { phase: 'notice', message: '这次 Agent 请求已过期。', refresh: false })
      }, Math.max(0, proposal.expiresAt - Date.now()))
    }

    const finish = (result: CanvasRestoreReceipt | null): void => {
      clearTimeout(request.timer)
      if (!result) return // dismissed or an informational preview; no canvas write
      if (result.outcome === 'applied') {
        report(request, 'restored', {
          restoreId: result.restoreId,
          checkpointSnapshotId: result.checkpointSnapshotId,
          graphVersion: result.graphVersion
        })
        if (active.current !== request) return
        active.current = null
        setDialog(null)
        setReceipt({ scope, label: request.state.label, checkpointSnapshotId: result.checkpointSnapshotId })
        toast(`已恢复到「${request.state.label}」。检查点见历史记录。`)
        void useHistorySnapshots.getState().load(projectId, { force: true }).catch(() => {
          toast('画布已恢复；历史记录暂未刷新，请重新打开历史记录。')
        })
      } else if (result.outcome === 'unknown') {
        report(request, 'unknown', { restoreId: result.restoreId, reason: 'RESTORE_UNKNOWN' })
        publish(request, { phase: 'notice', refresh: false, message: UNKNOWN_RESTORE_MESSAGE })
      } else if (result.outcome === 'no-change') {
        report(request, 'blocked', { reason: 'NO_CHANGE' })
        publish(request, { phase: 'unchanged', message: '画布已是此版本，不需要恢复。' })
      } else {
        report(request, 'failed', { restoreId: result.restoreId, reason: 'RESTORE_NOT_APPLIED' })
        publish(request, { phase: 'blocked', message: '此版本未应用，当前画布未替换。请重新预览。', refresh: true })
      }
    }

    // Resolving true is possible only at the desktop dialog's button. IPC calls can only request a
    // preview and observe the result; they cannot resolve this promise.
    void restoreCanvasHistory(projectId, snapshotId, (preview) => {
      if (active.current !== request || request.state.phase !== 'checking') return Promise.resolve(false)
      const next = { label: preview.label || label, timestamp: preview.createdAt, preview }
      if (preview.noChange) {
        report(request, 'blocked', { reason: 'NO_CHANGE' })
        publish(request, { ...next, phase: 'unchanged', message: '画布已是此版本，不需要恢复。' })
        return Promise.resolve(false)
      }
      if (preview.media.missing.length) {
        report(request, 'blocked', { reason: 'MEDIA_MISSING', changes: summarize(preview) })
        publish(request, { ...next, phase: 'blocked', message: '补齐缺少的素材后，才能恢复这个版本。', refresh: true })
        return Promise.resolve(false)
      }
      if (!report(request, 'awaiting_confirmation', { changes: summarize(preview) })) {
        publish(request, { ...next, phase: 'notice', message: '这次 Agent 请求已失效，未恢复画布。' })
        return Promise.resolve(false)
      }
      return new Promise<boolean>((resolve) => {
        request.decide = resolve
        publish(request, { ...next, phase: 'ready' })
      })
    }).then(finish).catch((error: unknown) => {
      clearTimeout(request.timer)
      if (request.state.phase === 'notice' || (active.current !== request && request.state.phase !== 'applying')) return
      const { code, message, refresh } = safeError(error)
      report(request, code === 'RESTORE_UNKNOWN' ? 'unknown'
        : code === 'RESTORE_PREVIEW_STALE' ? 'stale'
        : ['RESOURCE_BUSY', 'SNAPSHOT_UNRESTORABLE', 'SNAPSHOT_TOO_LARGE', 'MEDIA_MISSING'].includes(code) ? 'blocked'
        : 'failed', { reason: code })
      publish(request, { phase: code === 'RESTORE_UNKNOWN' ? 'notice' : 'blocked', message, refresh })
    })
  }, [projectId, editor, publish, scope])

  useLayoutEffect(() => {
    if (!editor) return
    const unsubscribe = subscribeSnapshotProposal(projectId, (proposal) => {
      if (proposal.projectId === projectId) start(proposal.snapshotId, '历史版本', proposal)
    })
    return () => {
      const request = active.current
      if (request) {
        active.current = null
        clearTimeout(request.timer)
        if (request.state.phase !== 'applying') {
          report(request, 'cancelled')
          request.decide?.(false)
          request.decide = undefined
        }
      }
      unsubscribe()
    }
  }, [projectId, editor, start])

  const confirm = (): void => {
    const request = active.current
    if (!request || request.state.phase !== 'ready' || !request.decide) return
    const preview = request.state.preview
    if (!preview || preview.noChange || preview.media.missing.length) return
    const decide = request.decide
    request.decide = undefined
    clearTimeout(request.timer)
    if (!report(request, 'applying', { restoreId: preview.restoreId })) {
      publish(request, { phase: 'notice', message: '这次 Agent 请求已失效，未恢复画布。', refresh: false })
      decide(false)
      return
    }
    publish(request, { phase: 'applying', refresh: false })
    decide(true)
  }

  const refresh = (): void => {
    const request = active.current
    if (!request?.state.refresh || request.state.phase === 'applying') return
    close()
    // A stale Agent proposal is terminal. The user can open a new local preview independently.
    start(request.snapshotId, request.state.label)
  }

  const dialog = dialogView?.scope === scope ? dialogView.state : null
  return { dialog, receipt: receipt?.scope === scope ? receipt : null, busy: Boolean(dialog), start, close, confirm, refresh }
}
