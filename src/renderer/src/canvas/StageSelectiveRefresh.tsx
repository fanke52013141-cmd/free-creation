import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  RefreshPreviewResult,
  RefreshResult
} from '@shared/agent-flow/selective-refresh-transport'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { operationId } from './use-stage-workspace'
import { unwrap } from './stage-workspace-client'
import {
  type RefreshScope,
  type SelectiveRefreshApi,
  type RefreshHumanWait,
  readRefreshLocator,
  writeRefreshLocator,
  refreshLocatorKey,
  refreshMessage,
  formatRefreshQuote,
  refreshTerminal,
  verifiedRefreshPreview,
  verifiedRefreshReceipt,
  verifiedRefreshDiscovery,
  sameRefreshWait
} from './stage-selective-refresh-client'
import './stage-selective-refresh.css'
type Props = {
  scope: RefreshScope
  api: SelectiveRefreshApi
  staleNodeIds: readonly string[]
  names: Record<string, string>
  disabled?: boolean
  resumeAvailable?: boolean
  onReadRun: () => void
  onOpenHumanGate?: (nodeId: string) => void
  submittedHumanWait?: RefreshHumanWait
  beforeResumeHuman?: (wait: RefreshHumanWait) => Promise<boolean>
}
const titles: Record<RefreshResult['state'], string> = {
  cancelled: '已取消，未执行更新',
  completed: '本次确认范围已更新',
  partial: '选中范围已更新，仍有环节待更新',
  recovery_required: '本次执行结果待核对',
  waiting: '等待本轮人工提交'
}
const reasonLabels: Record<string, string> = {
  data: '输入依赖',
  selector: '选择器',
  condition: '条件路径',
  otherwise: '备选路径',
  review: '重新审核',
  loop: '循环依赖',
  'loop-member': '循环成员',
  'fixed-order': '固定顺序前置'
}
/** Independent D5 intent; only the host's Apply port opens the native confirmation.
 * Reading/discovering/closing a preview never executes or recovers a task. */
export function StageSelectiveRefresh({
  scope,
  api,
  staleNodeIds,
  names,
  disabled = false,
  resumeAvailable = false,
  onReadRun,
  onOpenHumanGate,
  submittedHumanWait,
  beforeResumeHuman
}: Props): React.JSX.Element | null {
  const [open, setOpen] = useState(false),
    [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<RefreshPreviewResult | null>(null),
    [receipt, setReceipt] = useState<RefreshResult | null>(null)
  const [locator, setLocator] = useState<string | null>(null),
    [ready, setReady] = useState(false),
    [uncertain, setUncertain] = useState(false)
  const [busy, setBusy] = useState(false),
    [expiredOperation, setExpiredOperation] = useState<string | null>(null),
    [message, setMessage] = useState('')
  const alive = useRef(false),
    lock = useRef(false),
    storedId = useRef<string | null>(null),
    callback = useRef(onReadRun)
  useEffect(() => {
    callback.current = onReadRun
  }, [onReadRun])
  const read = useCallback(async (): Promise<void> => {
    const local = readRefreshLocator(scope)
    storedId.current = local
    const found = verifiedRefreshDiscovery(unwrap(await api.flowStageRefreshDiscover(scope)))
    if (!alive.current) return
    let current = found.receipt
    // Discover is host truth. A local opaque locator closes the remaining ambiguity
    // if a write reply was lost before it became discoverable.
    if (local && current?.operationId !== local && (!current || refreshTerminal(current))) {
      setLocator(local)
      setUncertain(true)
      const raw = unwrap(await api.flowStageRefreshInspect({ ...scope, operationId: local }))
      if (!alive.current) return
      if (raw === null) throw Error('FLOW_REFRESH_RECOVERY_REQUIRED')
      const exact = verifiedRefreshReceipt(raw, local)
      if (!current || !refreshTerminal(exact)) current = exact
    }
    setLocator(current?.operationId ?? local)
    if (!current && local) throw Error('FLOW_REFRESH_RECOVERY_REQUIRED')
    setReceipt(current)
    setUncertain(false)
    setReady(true)
    if (current) callback.current()
  }, [scope, api])
  useEffect(() => {
    alive.current = true
    let live = true
    // Schedule the external read as a cancellable task, not a synchronous effect update.
    const timer = window.setTimeout(() => {
      void read().catch((e) => {
        if (live && alive.current) {
          setMessage(refreshMessage(e))
          setReady(true)
          setUncertain(true)
        }
      })
    }, 0)
    return () => {
      window.clearTimeout(timer)
      live = false
      alive.current = false
    }
  }, [read])
  useEffect(() => {
    const key = refreshLocatorKey(scope)
    const changed = (e: StorageEvent): void => {
      if (e.key === key && !lock.current) {
        setUncertain(true)
        setPreview(null)
        setMessage('回执定位已变化，请核对原回执。')
      }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [scope])
  useEffect(() => {
    if (!preview) return
    const left = Math.min(preview.expiresAt, preview.quote.expiresAt) - Date.now()
    const timer = window.setTimeout(
      () => setExpiredOperation(preview.operationId),
      Math.max(0, Math.min(left, 2147483647))
    )
    return () => window.clearTimeout(timer)
  }, [preview])
  const expired = preview !== null && preview.operationId === expiredOperation
  const guarded = async (fn: () => Promise<void>, write = false): Promise<void> => {
    if (lock.current || !alive.current) return
    lock.current = true
    setBusy(true)
    setMessage('')
    try {
      await fn()
    } catch (e) {
      if (alive.current) {
        setMessage(refreshMessage(e))
        if (write) {
          setUncertain(true)
          setPreview(null)
        }
      }
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  const needsReceipt = uncertain || (!!locator && !refreshTerminal(receipt))
  const choices = selected.filter((id) => staleNodeIds.includes(id))
  const planned = preview ? [...preview.plan.approvedCandidate, ...preview.plan.retainedStale] : []
  const scopeChanged =
    !!preview &&
    (planned.length !== staleNodeIds.length || planned.some((id) => !staleNodeIds.includes(id)))
  const mayPlan = ready && !needsReceipt && !busy && !disabled
  const applyEnabled =
    !!preview &&
    mayPlan &&
    !expired &&
    !scopeChanged &&
    !preview.plan.blockers.length &&
    !preview.plan.skipped.length
  const name = (id: string): string => names[id] || id
  const items = (ids: readonly string[]): React.JSX.Element =>
    ids.length ? (
      <ul>
        {ids.map((id) => (
          <li key={id}>{name(id)}</li>
        ))}
      </ul>
    ) : (
      <p>无</p>
    )
  const requestPreview = (): void => {
    if (!mayPlan || !choices.length) return
    void guarded(async () => {
      setPreview(null)
      setSelected(choices)
      const input = { ...scope, operationId: operationId(), selectedNodeIds: choices }
      const result = verifiedRefreshPreview(
        unwrap(await api.flowStageRefreshPreview(input)),
        input,
        staleNodeIds
      )
      if (alive.current) {
        setExpiredOperation(
          Date.now() >= Math.min(result.expiresAt, result.quote.expiresAt)
            ? result.operationId
            : null
        )
        setPreview(result)
      }
    })
  }
  const acceptReceipt = (value: RefreshResult): void => {
    if (!alive.current) return
    setReceipt(value)
    setLocator(value.operationId)
    setUncertain(false)
    setPreview(null)
    setSelected([])
    callback.current()
  }
  const apply = (): void => {
    if (!preview || !applyEnabled) return
    const ticket = preview
    void guarded(async () => {
      if (Date.now() >= Math.min(ticket.expiresAt, ticket.quote.expiresAt))
        throw Error('FLOW_REFRESH_PREVIEW_CHANGED')
      const input = { ...scope, operationId: ticket.operationId }
      // The locator is saved before the native prompt. No affirmative flag, new
      // scope, quote, selected node list, human body or consent goes to Apply.
      writeRefreshLocator(scope, input.operationId, storedId.current)
      storedId.current = input.operationId
      setLocator(input.operationId)
      setUncertain(true)
      setPreview(null)
      acceptReceipt(
        verifiedRefreshReceipt(
          unwrap(await api.flowStageRefreshApply(input)),
          input.operationId,
          ticket.plan.approvedCandidate
        )
      )
    }, true)
  }
  const recover = (): void => {
    if (
      uncertain ||
      !locator ||
      receipt?.state !== 'recovery_required' ||
      receipt.code === 'AGENT_TASK_BUSY' ||
      disabled
    )
      return
    void guarded(async () => {
      acceptReceipt(
        verifiedRefreshReceipt(
          unwrap(await api.flowStageRefreshRecover({ ...scope, operationId: locator })),
          locator,
          receipt.approvedNodeIds
        )
      )
    }, true)
  }
  const human = receipt?.state === 'waiting' && !uncertain ? receipt.humanWait : undefined
  const mayResume =
    !!human && resumeAvailable && !!beforeResumeHuman && sameRefreshWait(human, submittedHumanWait)
  const resume = (): void => {
    if (!receipt || !human || !mayResume || disabled || busy || !beforeResumeHuman) return
    void guarded(async () => {
      if (!(await beforeResumeHuman(human)) || !alive.current)
        throw Error('HUMAN_TASK_REVISION_CONFLICT')
      // Only the exact new C4 wait; the user submitted through the ordinary trusted
      // human workbench. Main still rechecks the saved submission and live permission.
      acceptReceipt(
        verifiedRefreshReceipt(
          unwrap(
            await api.flowStageRefreshResume({
              ...scope,
              operationId: receipt.operationId,
              ...human
            })
          ),
          receipt.operationId,
          receipt.approvedNodeIds
        )
      )
    }, true)
  }
  const close = (): void => {
    if (lock.current) return
    setOpen(false)
    setPreview(null)
    setSelected([])
  }
  if (!staleNodeIds.length && !locator && !uncertain) return null
  return (
    <section className="ass-refresh-bar" aria-label="选择性更新">
      <div>
        <strong>
          {staleNodeIds.length ? staleNodeIds.length + ' 个环节待更新' : '本流程更新记录'}
        </strong>
        <span> · 旧结果保留供回看，不作为当前有效交付。</span>
        {receipt && !uncertain && <span role="status"> · {titles[receipt.state]}</span>}
        {uncertain && <span role="status"> · 原回执待核对</span>}
      </div>
      <button
        className="ass-ghost-btn"
        type="button"
        disabled={!ready || busy}
        onClick={() => setOpen(true)}
      >
        {needsReceipt || !staleNodeIds.length ? '核对更新记录' : '更新待更新环节'}
      </button>
      {open && (
        <ModalShell
          title="选择性更新"
          size="l"
          layer="confirm"
          className="ass-refresh-dialog"
          closeDisabled={busy}
          closeOnEscape={!busy}
          closeOnOverlay={false}
          onClose={close}
          footer={
            <>
              <button
                type="button"
                className={modalBtn('secondary')}
                disabled={busy}
                onClick={close}
              >
                {preview ? '取消预览' : '关闭'}
              </button>
              {preview ? (
                <button
                  type="button"
                  className={modalBtn('primary')}
                  disabled={!applyEnabled}
                  onClick={apply}
                >
                  前往桌面确认
                </button>
              ) : staleNodeIds.length && !needsReceipt ? (
                <button
                  type="button"
                  className={modalBtn('primary')}
                  disabled={!mayPlan || !choices.length}
                  onClick={requestPreview}
                >
                  核对范围与费用
                </button>
              ) : null}
            </>
          }
        >
          {message && (
            <p role="alert" className="ass-refresh-alert">
              {message}
            </p>
          )}
          {receipt && !uncertain && (
            <section className="ass-refresh-receipt" aria-label="原更新回执">
              <h3>{titles[receipt.state]}</h3>
              <dl>
                <dt>本次已确认范围</dt>
                <dd>{items(receipt.approvedNodeIds)}</dd>
                <dt>已经核实的结果</dt>
                <dd>
                  {receipt.completed.length ? (
                    <ul>
                      {receipt.completed.map((row) => (
                        <li key={row.nodeId}>
                          {name(row.nodeId)}
                          {row.outputRefs.map((ref) => (
                            <code key={ref.versionId}>{ref.versionId}</code>
                          ))}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>无</p>
                  )}
                </dd>
                <dt>保留待更新</dt>
                <dd>{items(receipt.retainedStale)}</dd>
              </dl>
              {receipt.code && <p role="status">{refreshMessage(Error(receipt.code))}</p>}
            </section>
          )}
          {needsReceipt && (
            <section className="ass-refresh-reconcile">
              <p>只核对本次原回执。不会自动再次确认、重发模型请求或补发未执行步骤。</p>
              <button
                className="ass-chip-btn"
                type="button"
                disabled={busy}
                onClick={() => void guarded(read, true)}
              >
                核对原回执
              </button>
              {!uncertain &&
                receipt?.state === 'recovery_required' &&
                receipt.code !== 'AGENT_TASK_BUSY' && (
                  <button
                    className="ass-chip-btn"
                    type="button"
                    disabled={busy || disabled}
                    onClick={recover}
                  >
                    核对已提交结果
                  </button>
                )}
            </section>
          )}
          {human && (
            <section className="ass-refresh-reconcile" aria-label="本轮人工任务">
              <p>
                等待「{name(human.nodeId)}」本人提交本轮交付。只继续原任务，不沿用旧稿或旧批准。
              </p>
              {onOpenHumanGate && (
                <button
                  className="ass-chip-btn"
                  type="button"
                  disabled={busy || disabled}
                  onClick={() => {
                    close()
                    onOpenHumanGate(human.nodeId)
                  }}
                >
                  打开待提交环节
                </button>
              )}
              <button
                className="ass-chip-btn"
                type="button"
                disabled={busy || disabled || !mayResume}
                onClick={resume}
              >
                继续本次更新
              </button>
              {!resumeAvailable ? (
                <small>原执行授权当前不可用。只能核对原回执，不会自动续跑。</small>
              ) : (
                !mayResume && <small>请在对应人工环节核对输入并完成新提交。</small>
              )}
            </section>
          )}
          {!needsReceipt && !preview && staleNodeIds.length > 0 && (
            <fieldset className="ass-refresh-choices">
              <legend>选择本次需要更新的目标</legend>
              <p>未选择的旧结果继续保留，必要前置由流程核对。此处不会执行。</p>
              {staleNodeIds.map((id) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={choices.includes(id)}
                    disabled={!mayPlan}
                    onChange={(e) =>
                      setSelected((old) =>
                        e.target.checked
                          ? [...old.filter((n) => n !== id), id]
                          : old.filter((n) => n !== id)
                      )
                    }
                  />
                  {name(id)} <small>待更新</small>
                </label>
              ))}
            </fieldset>
          )}
          {preview && (
            <section className="ass-refresh-plan" aria-label="更新核对清单">
              <p>本次更新独立于采用新版，不重做未获准的环节。</p>
              <dl>
                <dt>你选择的目标</dt>
                <dd>{items(preview.plan.selected)}</dd>
                <dt>额外必需前置</dt>
                <dd>
                  {items(preview.plan.required)}
                  {preview.plan.reasons.length > 0 && (
                    <ul>
                      {preview.plan.reasons.map((r) => (
                        <li key={JSON.stringify(r)}>
                          {name(r.nodeId)} → {name(r.neededBy)} · {reasonLabels[r.reason]}
                        </li>
                      ))}
                    </ul>
                  )}
                </dd>
                <dt>实际拟更新范围</dt>
                <dd>{items(preview.plan.approvedCandidate)}</dd>
                <dt>未选择，保留待更新</dt>
                <dd>{items(preview.plan.retainedStale)}</dd>
                <dt>本次可核实费用上限</dt>
                <dd>
                  <strong>{formatRefreshQuote(preview.quote)}</strong>
                  <p>仅此范围和报价有效。另需桌面本人确认。</p>
                </dd>
                <dt>报价有效期</dt>
                <dd>
                  {new Date(Math.min(preview.expiresAt, preview.quote.expiresAt)).toLocaleString(
                    'zh-CN'
                  )}
                </dd>
              </dl>
              {preview.plan.blockers.map((b) => (
                <p role="alert" key={JSON.stringify(b)}>
                  {name(b.nodeId)}：{refreshMessage(Error(b.code))}
                </p>
              ))}
              {!!preview.plan.skipped.length && (
                <p role="alert">
                  以下环节不能安全纳入当前更新：{preview.plan.skipped.map(name).join('、')}
                </p>
              )}
              {expired && <p role="alert">预览或报价已过期。请取消后重新核对。</p>}
              {scopeChanged && <p role="alert">待更新范围已变化，请取消后重新核对。</p>}
              <button
                type="button"
                className="ass-chip-btn"
                disabled={busy}
                onClick={() => setPreview(null)}
              >
                调整选择
              </button>
            </section>
          )}
        </ModalShell>
      )}
    </section>
  )
}
