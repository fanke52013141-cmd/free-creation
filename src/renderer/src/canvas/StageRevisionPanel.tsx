import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceTarget } from '@shared/agent-flow/stage-workspace'
import type { StageRevisionReceipt } from '@shared/agent-flow/stage-revision'
import { modalBtn } from '../components/modal-btn'
import { ModalShell } from '../components/ModalShell'
import { unwrap } from './stage-workspace-client'
import { operationId, type StageDraftSession, type DraftSnapshot } from './use-stage-workspace'
import {
  checkReceipt,
  formatDraft,
  revisionMessage,
  type RevisionAPI,
  type ReviewPair,
  type RevisionBase
} from './stage-revision-client'
type Props = {
  target: WorkspaceTarget
  api: RevisionAPI
  session: StageDraftSession
  view: DraftSnapshot
  base?: RevisionBase
  names?: Record<string, string>
  disabled: boolean
  stillCurrent: () => boolean
  onReadFormal?: () => void
  onContinueOriginal?: () => void
}
const label: Record<StageRevisionReceipt['state'], string> = {
  previewed: '已生成预览，尚未采用',
  decision_saved: '决定已保存，待继续',
  published: '已发布，待同步到画布',
  projected: '正式版本已更新',
  cancelled: '已取消，正式稿未变',
  withdrawn: '已撤销未发布决定，原正式稿保留'
}
export function StageRevisionPanel({
  target,
  api,
  session,
  view,
  base,
  names = {},
  disabled,
  stillCurrent,
  onReadFormal,
  onContinueOriginal
}: Props): React.JSX.Element {
  const [receipt, setReceipt] = useState<StageRevisionReceipt | null>(null),
    [pair, setPair] = useState<ReviewPair | null>(null)
  const [busy, setBusy] = useState(false),
    [ready, setReady] = useState(false),
    [uncertain, setUncertain] = useState(false),
    [message, setMessage] = useState('')
  const [bound, setBound] = useState<{ revision: number; version: string } | null>(null)
  const current = useRef(false),
    locked = useRef(false),
    lastId = useRef<string | undefined>(undefined),
    focus = useRef<HTMLButtonElement>(null)
  // ModalShell normally restores focus; a disabled trigger lost it while waiting for IPC.
  const returnFocus = useRef(false),
    actionBox = useRef<HTMLElement>(null)
  useEffect(() => {
    if (pair || busy || !returnFocus.current) return
    returnFocus.current = false
    const other = actionBox.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
    const dest = focus.current && !focus.current.disabled ? focus.current : other
    dest?.focus({ preventScroll: true })
  }, [pair, busy])
  const p = { projectId: target.projectId }
  const callbacks = useRef({ stillCurrent, onReadFormal })
  useEffect(() => {
    callbacks.current = { stillCurrent, onReadFormal }
  }, [stillCurrent, onReadFormal])
  const viable = useCallback((): boolean => current.current && callbacks.current.stillCurrent(), [])
  const display = useCallback(
    (r: StageRevisionReceipt | null, id?: string): void => {
      // Only an authorized scoped discovery may be empty. The exact operation must return
      // its own receipt; null or an absent body cannot forget a potentially committed write.
      if (r === null) {
        if (id !== undefined) throw Error('采用回执与当前操作不一致。')
      } else checkReceipt(r, target.stageKey, id)
      if (!viable()) return
      lastId.current = r?.revisionId
      setReceipt(r)
      setPair(null)
      setUncertain(false)
      setReady(true)
      // Read-only reconciliation after an explicit inspect, not just after a successful write
      // reply. A lost B reply or current-gate reply must not leave the visible formal pane stale.
      if (
        r &&
        (r.state === 'projected' ||
          r.state === 'withdrawn' ||
          (r.state === 'decision_saved' && r.route === 'current_gate'))
      )
        callbacks.current.onReadFormal?.()
    },
    [target.stageKey, viable]
  )
  // Only read on open/reopen; never retry an application, recover a decision or start a job implicitly.
  useEffect(() => {
    current.current = true
    let alive = true
    api
      .flowStageInspectAdoption(target)
      .then(unwrap)
      .then((r) => {
        if (alive) display(r)
      })
      .catch((e) => {
        if (alive && viable()) {
          setMessage(revisionMessage(e))
          setReady(false)
        }
      })
    return () => {
      alive = false
      current.current = false
    }
    // The parent memoizes target and keys this component by stage generation.
    // Varying callbacks are stored separately so ordinary keystrokes never reopen an IPC read.
  }, [api, session, target, display, viable])
  const guarded = async (fn: () => Promise<void>): Promise<void> => {
    if (locked.current || !viable()) return
    locked.current = true
    setBusy(true)
    setMessage('')
    try {
      await fn()
    } catch (e) {
      if (viable()) {
        setMessage(revisionMessage(e))
        setPair(null)
        setUncertain(true)
      }
    } finally {
      locked.current = false
      if (viable()) setBusy(false)
    }
  }
  const inspect = (): void => {
    void guarded(async () => {
      const id = lastId.current
      const reply = await api.flowStageInspectAdoption(id ? { ...p, revisionId: id } : target)
      // The preview request can fail before its ticket exists. An explicit exact negative
      // permits a read-only scoped discovery; it never permits repeating a write blindly.
      if (
        id &&
        !reply.ok &&
        [reply.error.code, reply.error.message].includes('WORKSPACE_NOT_FOUND')
      ) {
        display(unwrap(await api.flowStageInspectAdoption(target)))
        return
      }
      display(unwrap(reply), id)
    })
  }
  const preview = (): void => {
    void guarded(async () => {
      if (!base || !ready || uncertain || view.archived || !(await session.flush()) || !viable())
        return
      const v = session.snapshot(),
        id = operationId()
      if (v.status !== 'saved' || v.branchId !== view.branchId || v.archived) return
      // Keep the fresh request identity before crossing the IPC boundary. An earlier terminal
      // receipt is not evidence about a later preview that may already have committed.
      lastId.current = id
      const raw = await api.flowStagePreviewAdoption({
        ...target,
        branchId: v.branchId,
        expectedRevision: v.revision,
        baseVersionId: base.versionId,
        operationId: id
      })
      if (!viable()) return
      if (
        !raw.ok &&
        [
          'FLOW_STAGE_REVISION_INVALID_DRAFT',
          'FLOW_STAGE_REVISION_UNSUPPORTED',
          'WORKSPACE_ARCHIVED',
          'FLOW_STAGE_REVISION_INPUT_CHANGED',
          'WORKSPACE_BINDING_CHANGED',
          'WORKSPACE_GRANT_REQUIRED'
        ].includes(raw.error.code ?? raw.error.message)
      ) {
        try {
          unwrap(raw)
        } catch (e) {
          setMessage(revisionMessage(e))
          return
        }
      }
      const value = unwrap(raw)
      if (value.state === 'unchanged') {
        display(null)
        setMessage('内容没有变化，未创建新版本。')
        return
      }
      checkReceipt(value, target.stageKey, id)
      display(value, id)
      if (value.state === 'previewed' && 'before' in value && 'after' in value) {
        setBound({ revision: v.revision, version: base.versionId })
        setPair(value)
      }
    })
  }
  const write = (action: 'apply' | 'recover' | 'cancel'): void => {
    void guarded(async () => {
      const r = receipt
      if (!r) return
      if (
        action === 'apply' &&
        (!pair ||
          !bound ||
          !base ||
          view.status !== 'saved' ||
          session.snapshot().revision !== bound.revision ||
          base.versionId !== bound.version ||
          Date.now() >= r.expiresAt)
      )
        throw Error('试稿、基线或预览已变化。请取消旧预览后重新核对。')
      if (pair) returnFocus.current = true
      const input = { ...p, revisionId: r.revisionId }
      // No affirmative flag, actor or editable payload: Apply opens the main-process native confirmation.
      const res =
        action === 'apply'
          ? await api.flowStageApplyAdoption(input)
          : action === 'recover'
            ? await api.flowStageRecoverAdoption(input)
            : await api.flowStageCancelAdoption(input)
      const next = unwrap(res)
      display(next, r.revisionId)
    })
  }
  const outstanding =
    receipt && ['previewed', 'decision_saved', 'published'].includes(receipt.state)
  const pending = !!receipt && receipt.state === 'decision_saved'
  const activeDiff = pair && receipt?.revisionId === pair.revisionId
  const tags = (keys: string[]): React.JSX.Element =>
    keys.length ? (
      <ul>
        {keys.map((k) => (
          <li key={k}>{names[k] || k}</li>
        ))}
      </ul>
    ) : (
      <p>无</p>
    )
  return (
    <section ref={actionBox} className="sw-revision" aria-label="试稿采用">
      <button
        type="button"
        className="sw-primary"
        ref={focus}
        disabled={
          !base ||
          !ready ||
          busy ||
          !!outstanding ||
          uncertain ||
          disabled ||
          view.archived ||
          !view.draft.trim()
        }
        onClick={preview}
      >
        采用新版
      </button>
      {!base && !outstanding && <p>当前没有已核实、可编辑的单项文字或 JSON 基稿。</p>}
      {receipt && !uncertain && (
        <p role="status">
          <strong>{label[receipt.state]}</strong>
          {receipt.versionId && <code> {receipt.versionId}</code>}
        </p>
      )}
      {message && <p role="alert">{message}</p>}
      {(uncertain || !ready) && (
        <button type="button" disabled={busy} onClick={inspect}>
          核对原回执
        </button>
      )}
      {!uncertain && receipt?.state === 'previewed' && !activeDiff && (
        <button type="button" disabled={busy} onClick={() => write('cancel')}>
          取消旧预览
        </button>
      )}
      {!uncertain && pending && receipt.route === 'current_gate' && (
        <div>
          <p>决定已保存到本轮原门，不会重新确认或自动执行。</p>
          {onContinueOriginal ? (
            <button type="button" disabled={busy || disabled} onClick={onContinueOriginal}>
              继续所属流程
            </button>
          ) : (
            <button type="button" disabled={busy || disabled} onClick={() => write('recover')}>
              核对所属流程状态
            </button>
          )}
        </div>
      )}
      {!uncertain &&
        (pending || receipt?.state === 'published') &&
        receipt?.route === 'revision' && (
          <div className="sw-actions">
            <button
              type="button"
              className="sw-primary"
              disabled={busy}
              onClick={() => write('recover')}
            >
              {pending ? '继续本次采用' : '同步已发布版本'}
            </button>
            {pending && (
              <button type="button" disabled={busy} onClick={() => write('cancel')}>
                撤销未发布决定
              </button>
            )}
          </div>
        )}
      {activeDiff && pair && (
        <ModalShell
          title="采用新版：核对差异"
          layer="confirm"
          size="l"
          className="sw-adoption-dialog"
          closeDisabled={busy}
          onClose={() => write('cancel')}
          closeOnOverlay={false}
          footer={
            <>
              <button
                type="button"
                className={modalBtn('secondary')}
                disabled={busy}
                onClick={() => write('cancel')}
              >
                取消
              </button>
              <button
                type="button"
                className={modalBtn('primary')}
                disabled={busy || disabled}
                onClick={() => write('apply')}
              >
                前往桌面确认
              </button>
            </>
          }
        >
          <p>本次只采用试稿，生成费用为零。若之后选择更新下游，费用另行核对。</p>
          <dl>
            <dt>来源</dt>
            <dd>
              {view.name} · 修订 {bound?.revision} · 基稿 <code>{bound?.version}</code>
            </dd>
          </dl>
          <div className="sw-revision-diff">
            <section>
              <h3>原稿</h3>
              <pre>{formatDraft(pair.before)}</pre>
            </section>
            <section>
              <h3>试稿</h3>
              <pre>{formatDraft(pair.after)}</pre>
            </section>
          </div>
          <dl>
            <dt>本步将替换</dt>
            <dd>{names[pair.stageKey] || pair.stageKey}</dd>
            <dt>下游待更新</dt>
            <dd>
              {tags(pair.affected)}
              <small>依赖本步的旧成果保留供核对，不会在此重跑；原审核不作为新版通过凭证。</small>
            </dd>
            <dt>保持不变</dt>
            <dd>{tags(pair.retained)}</dd>
          </dl>
        </ModalShell>
      )}
    </section>
  )
}
