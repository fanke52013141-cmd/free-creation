import {
  RefreshReferenceSchema,
  RefreshDiscoverResultSchema,
  RefreshPreviewResultSchema,
  RefreshResultSchema,
  type RefreshBoundedQuote,
  type RefreshDiscoverInput,
  type RefreshDiscoverResult,
  type RefreshPreviewInput,
  type RefreshPreviewResult,
  type RefreshReference,
  type RefreshResult,
  type RefreshResumeInput
} from '@shared/agent-flow/selective-refresh-transport'

type Envelope<T> = { ok: true; data: T } | { ok: false; error: { code?: string; message: string } }
export type RefreshScope = RefreshDiscoverInput
export interface SelectiveRefreshApi {
  flowStageRefreshDiscover: (input: RefreshScope) => Promise<Envelope<RefreshDiscoverResult>>
  flowStageRefreshPreview: (input: RefreshPreviewInput) => Promise<Envelope<RefreshPreviewResult>>
  flowStageRefreshApply: (input: RefreshReference) => Promise<Envelope<RefreshResult>>
  flowStageRefreshInspect: (input: RefreshReference) => Promise<Envelope<RefreshResult | null>>
  flowStageRefreshRecover: (input: RefreshReference) => Promise<Envelope<RefreshResult>>
  flowStageRefreshResume: (input: RefreshResumeInput) => Promise<Envelope<RefreshResult>>
}
export type RefreshHumanWait = Pick<RefreshResumeInput, 'nodeId' | 'taskId' | 'waitRevision'>
export function selectiveRefreshApi(): SelectiveRefreshApi | undefined {
  const api = (window as Window & { api?: Partial<SelectiveRefreshApi> }).api
  return api &&
    [
      api.flowStageRefreshDiscover,
      api.flowStageRefreshPreview,
      api.flowStageRefreshApply,
      api.flowStageRefreshInspect,
      api.flowStageRefreshRecover,
      api.flowStageRefreshResume
    ].every((f) => typeof f === 'function')
    ? (api as SelectiveRefreshApi)
    : undefined
}
const equalIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && new Set(a).size === a.length && a.every((id) => b.includes(id))
export function verifiedRefreshPreview(
  raw: unknown,
  input: RefreshPreviewInput,
  stale: readonly string[]
): RefreshPreviewResult {
  const parsed = RefreshPreviewResultSchema.safeParse(raw)
  if (!parsed.success) throw Error('FLOW_REFRESH_PREVIEW_CHANGED')
  const value = parsed.data,
    p = value.plan
  if (
    value.operationId !== input.operationId ||
    !equalIds(p.selected, input.selectedNodeIds) ||
    !equalIds(p.approvedCandidate, [...new Set([...p.selected, ...p.required])]) ||
    p.selected.some((id) => p.required.includes(id)) ||
    !equalIds([...p.approvedCandidate, ...p.retainedStale], stale) ||
    p.ready.some((id) => !p.approvedCandidate.includes(id)) ||
    p.skipped.some((id) => !p.approvedCandidate.includes(id))
  )
    throw Error('FLOW_REFRESH_PREVIEW_CHANGED')
  return value
}
export function verifiedRefreshReceipt(
  raw: unknown,
  id: string,
  approved?: readonly string[]
): RefreshResult {
  const parsed = RefreshResultSchema.safeParse(raw)
  if (!parsed.success) throw Error('FLOW_REFRESH_RECEIPT_INVALID')
  const r = parsed.data,
    done = r.completed.map((x) => x.nodeId)
  if (
    r.operationId !== id ||
    new Set(done).size !== done.length ||
    done.some((n) => !r.approvedNodeIds.includes(n) || r.retainedStale.includes(n)) ||
    (r.state === 'cancelled' && (r.approvedNodeIds.length || done.length)) ||
    (r.state !== 'cancelled' && approved && !equalIds(r.approvedNodeIds, approved)) ||
    (r.state === 'completed' && (r.retainedStale.length || !equalIds(done, r.approvedNodeIds))) ||
    (r.state === 'partial' && (!r.retainedStale.length || !equalIds(done, r.approvedNodeIds))) ||
    (r.state === 'waiting' &&
      (!r.approvedNodeIds.includes(r.humanWait.nodeId) || done.includes(r.humanWait.nodeId)))
  )
    throw Error('FLOW_REFRESH_RECEIPT_INVALID')
  return r
}
export function verifiedRefreshDiscovery(raw: unknown): RefreshDiscoverResult {
  const parsed = RefreshDiscoverResultSchema.safeParse(raw)
  if (!parsed.success) throw Error('FLOW_REFRESH_SCOPE_INVALID')
  const d = parsed.data,
    ids = d.staleStageBindings.map((b) => b.nodeId)
  const inFlight = d.receipt?.state === 'waiting' || d.receipt?.state === 'recovery_required'
  // A held operation disables NEW selections without erasing its signed historical rows.
  // Receipt identity restricts every non-selectable row to the admitted/current stale scope.
  const visible = inFlight && d.selectiveRefreshNodeIds.length === 0 && d.receipt
    ? new Set([...d.receipt.approvedNodeIds, ...d.receipt.retainedStale])
    : new Set(d.selectiveRefreshNodeIds)
  if (
    new Set(ids).size !== ids.length ||
    ids.some((id) => !visible.has(id)) ||
    d.selectiveRefreshNodeIds.some((id) => !ids.includes(id)) ||
    (d.resumeAvailable && d.receipt?.state !== 'waiting')
  )
    throw Error('FLOW_REFRESH_SCOPE_INVALID')
  if (d.receipt) verifiedRefreshReceipt(d.receipt, d.receipt.operationId)
  return d
}
export const refreshTerminal = (r: RefreshResult | null): boolean =>
  r !== null && ['cancelled', 'completed', 'partial'].includes(r.state)
export const sameRefreshWait = (
  a: RefreshHumanWait | undefined,
  b: RefreshHumanWait | undefined
): boolean =>
  !!a && !!b && a.nodeId === b.nodeId && a.taskId === b.taskId && a.waitRevision === b.waitRevision
/** Opaque scoped locator only. Nothing here grants permission, stores a quote or an outcome. */
export function refreshLocatorKey(scope: RefreshScope): string {
  return (
    'fc:selective-refresh:locator:v1:' +
    JSON.stringify([scope.projectId, scope.coordinatorId, scope.runId])
  )
}
export function readRefreshLocator(scope: RefreshScope): string | null {
  try {
    const value = window.localStorage.getItem(refreshLocatorKey(scope))
    return value === null
      ? null
      : RefreshReferenceSchema.parse({ ...scope, operationId: value }).operationId
  } catch {
    throw Error('FLOW_REFRESH_LOCATOR_UNAVAILABLE')
  }
}
export function writeRefreshLocator(
  scope: RefreshScope,
  id: string,
  previous: string | null
): void {
  RefreshReferenceSchema.parse({ ...scope, operationId: id })
  if (readRefreshLocator(scope) !== previous) throw Error('FLOW_REFRESH_LOCATOR_CHANGED')
  try {
    window.localStorage.setItem(refreshLocatorKey(scope), id)
  } catch {
    throw Error('FLOW_REFRESH_LOCATOR_UNAVAILABLE')
  }
  if (readRefreshLocator(scope) !== id) throw Error('FLOW_REFRESH_LOCATOR_UNAVAILABLE')
}
/** The current host quotes CNY. Display its exact integer-cent conversion, and
 * keep the raw minor unit count visible. Unknown currencies stay in raw units. */
export function formatRefreshQuote(quote: RefreshBoundedQuote): string {
  const amount = quote.maxMinorUnits
  if (quote.currency === 'CNY') {
    const whole = Math.trunc(amount / 100),
      cents = String(amount % 100).padStart(2, '0')
    return `CNY ${whole}.${cents}（${amount} 最小货币单位）`
  }
  return `${amount} ${quote.currency} 最小货币单位`
}
export function refreshMessage(error: unknown): string {
  const code =
    error instanceof Error ? ((error as Error & { code?: string }).code ?? error.message) : ''
  return (
    (
      {
        FLOW_REFRESH_COST_UNVERIFIED: '费用未知，禁止提交或继续本次更新。',
        FLOW_REFRESH_PREVIEW_CHANGED: '范围、版本或费用凭据已变化。请重新核对，不能沿用旧预览。',
        FLOW_REFRESH_SCOPE_INVALID: '选择范围已失效，请重新读取待更新环节。',
        FLOW_REFRESH_SCOPE_UNSUPPORTED: '本次范围包含尚不能安全更新的环节，请缩小范围或核对原因。',
        FLOW_REFRESH_RECOVERY_REQUIRED: '本次操作尚未结清。先核对原回执，不重复提交或重新确认。',
        FLOW_REFRESH_RECEIPT_INVALID: '返回的回执与本次更新不符，正式结果未核实。',
        FLOW_REFRESH_LOCATOR_CHANGED: '同一流程的回执定位已变化。请先核对，避免重复提交。',
        FLOW_REFRESH_LOCATOR_UNAVAILABLE: '原回执定位当前不可用，暂不可提交更新。',
        FLOW_COMMAND_OUTCOME_UNKNOWN: '有外部执行结果未知；禁止重复发送。请先核对原任务。',
        FLOW_STAGE_REVISION_BUSY: '先完成或安全撤销在途采用，之后才能更新下游。',
        AGENT_TASK_BUSY: '该流程或环节已有任务运行，请先核对原任务。',
        HUMAN_TASK_REVISION_CONFLICT: '人工提交或所属任务尚未核实，请回到对应环节确认本轮交付。',
        WORKSPACE_FORBIDDEN: '当前许可不足，不能确认或继续本次更新。',
        WORKSPACE_ACCESS_DENIED: '本次没有有效授权，不能继续更新。'
      } as Record<string, string>
    )[code] ?? (error instanceof Error ? error.message : '没有取得有效回执。')
  )
}
