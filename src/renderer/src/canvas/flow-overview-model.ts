import type { FlowRunOverview } from '@shared/agent-flow/run-overview'
import { flowAgentFailureMessage } from '@shared/agent-flow/failure-messages'

/** 流程总览：把运行事实（children/reviews）映射回声明式图结构，得到逐步可读的流程。 */
export type FlowStepState =
  | 'completed'
  | 'running'
  | 'waiting-human'
  | 'waiting-reconcile'
  | 'waiting-execution'
  | 'waiting-tool'
  | 'waiting-host'
  | 'skipped'
  | 'stalled'
  | 'cancelled'
  | 'review-pending'
  | 'review-passed'
  | 'rejected'
  | 'blocked'
  | 'failed'
  | 'gated'
  | 'idle'
  | 'stale'

export interface FlowStep {
  nodeId: string
  title: string
  kind: string
  participation: string
  state: FlowStepState
  roleLabel: string
  humanRole?: { roleId: string; name: string }
  detail?: string
  needsYou: boolean
  adoptionTaskId?: string
  compositeWait?: FlowRunOverview['children'][number]['compositeWait']
  review?: { round: number; maxReworks: number; feedback?: string; state: string }
  gatedBy?: string
}

export interface FlowNow {
  nodeId: string | null
  title: string
  detail: string
  tone: 'human' | 'review' | 'running' | 'done' | 'failed' | 'idle'
  action: 'collaborate' | 'locate' | null
}

const KIND_ROLE: Record<string, string> = {
  agent: '专业',
  capability: '能力',
  'human-task': '人工',
  review: '审核',
  'state-machine': '状态'
}

export const STATE_META: Record<FlowStepState, { label: string; glyph: string; color: string }> = {
  completed: { label: '已完成', glyph: '✓', color: '#34d399' },
  running: { label: '执行中', glyph: '●', color: '#fbbf24' },
  'waiting-human': { label: '等待人工', glyph: '◐', color: '#E0A458' },
  'waiting-reconcile': { label: '等待核对', glyph: '◐', color: '#fbbf24' },
  'waiting-execution': { label: '等待执行结果', glyph: '◷', color: '#fbbf24' },
  'waiting-tool': { label: '等待工具结果', glyph: '⚙', color: '#fbbf24' },
  'waiting-host': { label: '等待宿主恢复', glyph: '↻', color: '#fbbf24' },
  skipped: { label: '已跳过', glyph: '↷', color: '#737f8e' },
  stalled: { label: '流程停滞', glyph: '!', color: '#ff6b6b' },
  cancelled: { label: '已取消', glyph: '×', color: '#737f8e' },
  'review-pending': { label: '审核中', glyph: '●', color: '#00AEBD' },
  'review-passed': { label: '审核通过', glyph: '✓', color: '#34d399' },
  rejected: { label: '已驳回→返工', glyph: '⛔', color: '#ff6b6b' },
  blocked: { label: '已阻断', glyph: '⛔', color: '#ff6b6b' },
  failed: { label: '执行失败', glyph: '✕', color: '#ff6b6b' },
  gated: { label: '门禁拦截', glyph: '🔒', color: '#737f8e' },
  stale: { label: '旧交付已过期', glyph: '↻', color: '#a8916b' },
  idle: { label: '待执行', glyph: '○', color: '#6b7280' }
}

const WAIT_DETAILS: Partial<Record<FlowStepState, string>> = {
  'waiting-reconcile': '执行结果尚未确认，请先核对运行记录再继续。',
  'waiting-execution': '已派发，正在等待执行结果。',
  'waiting-tool': '工具调用仍在等待结果。',
  'waiting-host': '等待执行宿主恢复后继续。'
}

/** 依据边做拓扑排序（Kahn），保持声明顺序作为并列节点的稳定次序。 */
function topoOrder(overview: FlowRunOverview): string[] {
  const graph = overview.graph
  if (!graph) return overview.children.map((child) => child.nodeId)
  const ids = graph.nodes.map((node) => node.nodeId)
  const indegree = new Map<string, number>(ids.map((id) => [id, 0]))
  const next = new Map<string, string[]>(ids.map((id) => [id, []]))
  for (const edge of graph.edges) {
    if (!indegree.has(edge.from) || !indegree.has(edge.to)) continue
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
    next.get(edge.from)!.push(edge.to)
  }
  const queue = ids.filter((id) => (indegree.get(id) ?? 0) === 0)
  const order: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    order.push(id)
    for (const target of next.get(id) ?? []) {
      const remaining = (indegree.get(target) ?? 1) - 1
      indegree.set(target, remaining)
      if (remaining === 0) queue.push(target)
    }
  }
  // 环或不可达节点兜底：按声明顺序补齐，避免总览丢节点。
  for (const id of ids) if (!order.includes(id)) order.push(id)
  return order
}

export function deriveFlowSteps(overview: FlowRunOverview): FlowStep[] {
  const graph = overview.graph
  const childByNode = new Map(overview.children.map((child) => [child.nodeId, child]))
  const reviewByNode = new Map(overview.reviews.map((review) => [review.nodeId, review]))
  const nodeById = new Map((graph?.nodes ?? []).map((node) => [node.nodeId, node]))
  // 每个节点的前驱审核（用于"门禁拦截"判定）。
  const reviewPredecessor = new Map<string, string>()
  for (const edge of graph?.edges ?? []) {
    if (nodeById.get(edge.from)?.kind === 'review') reviewPredecessor.set(edge.to, edge.from)
  }
  const order = topoOrder(overview)
  const steps: FlowStep[] = []
  for (const nodeId of order) {
    const node = nodeById.get(nodeId)
    const kind = node?.kind ?? 'agent'
    const participation = node?.participation ?? 'autonomous'
    const title = node?.title ?? childByNode.get(nodeId)?.goal ?? nodeId
    const roleLabel = kind === 'agent' && participation === 'collaborative' ? '人工协同' : KIND_ROLE[kind] ?? '专业'
    const review = reviewByNode.get(nodeId)
    const child = childByNode.get(nodeId)
    const adoptionTaskId = kind === 'capability' && overview.state === 'waiting' &&
      overview.code === 'HUMAN_ADOPTION_REQUIRED' && child?.state === 'waiting' &&
      child.adoptionPending === true && !child.waitKind && !child.compositeWait ? child.taskId : undefined
    let state: FlowStepState = 'idle'
    let detail: string | undefined
    let needsYou = false
    let reviewInfo: FlowStep['review']
    let gatedBy: string | undefined
    if (kind === 'review') {
      const maxReworks = node?.review?.maxReworks ?? 1
      const round = review?.round ?? 0
      reviewInfo = { round, maxReworks, feedback: review?.feedback, state: review?.state ?? 'ready' }
      if (!review || review.state === 'ready') {
        state = 'idle'
        detail = node?.review?.criteria
      } else if (review.state === 'passed') {
        state = 'review-passed'
      } else if (review.state === 'pending') {
        state = 'review-pending'
      } else if (review.state === 'rejected') {
        state = 'rejected'
        detail = review.feedback ?? '审核未通过，等待返工'
      } else if (review.state === 'human-wait' || review.state === 'manual-wait') {
        state = 'waiting-human'
        needsYou = true
        detail = review.feedback ?? '等待人工返工确认'
      }
    } else if (child) {
      if (child.state === 'completed') state = 'completed'
      else if (child.waitKind === 'reconcile') state = 'waiting-reconcile'
      else if (child.waitKind === 'tool') state = 'waiting-tool'
      else if (child.waitKind === 'host') state = 'waiting-host'
      else if (child.state === 'running') state = 'running'
      else if (child.state === 'waiting') {
        if (adoptionTaskId || child.compositeWait || child.waitKind === 'human' || kind === 'human-task' ||
          participation === 'collaborative') {
          state = 'waiting-human'
          needsYou = true
        } else state = 'waiting-execution'
      } else if (child.state === 'blocked') state = 'blocked'
      else if (child.state === 'failed') state = 'failed'
      else if (child.state === 'cancelled') state = 'cancelled'
      else state = 'idle'
      detail = adoptionTaskId ? 'AI 已完成本步。核对产出并采用后，下游才会继续。'
        : child.compositeWait ? `等待提交子流程步骤「${child.compositeWait.stepKey}」的结果`
          : WAIT_DETAILS[state] ?? child.goal
      if (child.state === 'skipped') {
        state = 'skipped'
        detail = '本次执行回执为已跳过'
      }
    }
    if (state === 'idle' && overview.skippedNodeIds?.includes(nodeId)) {
      state = 'skipped'
      detail = '分支条件未满足或必填依赖已跳过'
    }
    if (state === 'idle' && overview.stalledNodeIds?.includes(nodeId)) {
      state = 'stalled'
      detail = '没有满足的上游交付，无法继续执行'
    }
    // 门禁拦截：上游审核未通过且本节点尚未开始。
    const gateReviewId = reviewPredecessor.get(nodeId)
    if (gateReviewId && state === 'idle') {
      const gateReview = reviewByNode.get(gateReviewId)
      if (!gateReview || gateReview.state !== 'passed') {
        state = 'gated'
        gatedBy = nodeById.get(gateReviewId)?.title ?? '审核门禁'
      }
    }
    if (state === 'idle' && overview.staleNodeIds?.includes(nodeId)) {
      state = 'stale'
      detail = '等待重新交付，旧版本保留在历史中'
    }
    const roleId = node?.humanRole ?? (node && participation !== 'autonomous' ? 'owner' : undefined)
    const humanRole = roleId
      ? { roleId, name: graph?.roles?.find((role) => role.roleId === roleId)?.name ?? (roleId === 'owner' ? '我' : roleId) }
      : undefined
    steps.push({ nodeId, title, kind, participation, state, roleLabel, humanRole, detail, needsYou, ...(adoptionTaskId ? { adoptionTaskId } : {}), compositeWait: child?.compositeWait, review: reviewInfo, gatedBy })
  }
  return steps
}

/** Data-only branch badges: duplicate edges to the same target are not forks. */
export function flowBranchTargets(
  edges?: Readonly<NonNullable<FlowRunOverview['graph']>['edges']>
): ReadonlySet<string> {
  const children = new Map<string, Set<string>>()
  for (const edge of edges ?? []) {
    if (edge.kind !== 'data') continue
    let targets = children.get(edge.from)
    if (!targets) {
      targets = new Set<string>()
      children.set(edge.from, targets)
    }
    targets.add(edge.to)
  }
  const branches = new Set<string>()
  for (const targets of children.values()) {
    if (targets.size > 1) for (const id of targets) branches.add(id)
  }
  return branches
}

export function flowProgress(steps: FlowStep[]): { done: number; total: number; percent: number } {
  // A routed-out step is not an obligation and is not a completed delivery.
  const total = steps.filter((step) => step.state !== 'skipped').length
  const done = steps.filter((step) => step.state === 'completed' || step.state === 'review-passed').length
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0 }
}

export function flowWaitReadout(overview: FlowRunOverview, steps: FlowStep[]): FlowStep | null {
  if (overview.state !== 'waiting' || overview.contextMaterialWait ||
      steps.some((step) => step.needsYou)) return null
  // A volatile external result must first be inspected, not presented as routine continuation.
  return steps.find((step) =>
    ['waiting-reconcile', 'waiting-tool', 'waiting-host', 'waiting-execution'].includes(step.state)) ?? null
}

export function flowRunStatus(overview: FlowRunOverview, steps: FlowStep[]): { label: string; color: string } {
  switch (overview.state) {
    case 'completed': return { label: '已完成', color: '#34d399' }
    case 'failed': return { label: '执行失败', color: '#ff6b6b' }
    case 'blocked': return { label: '已阻断', color: '#ff6b6b' }
    case 'cancelled': return { label: '已取消', color: '#9aa4b2' }
  }
  if (overview.paused) return { label: '已暂停派发', color: '#e0a458' }
  if (overview.state === 'ready') return { label: '待启动', color: '#9aa4b2' }
  if (overview.state === 'running') return { label: '执行中', color: '#fbbf24' }
  const label = overview.contextMaterialWait ? '等待补充材料'
    : overview.waitReason === 'human' || steps.some((step) => step.needsYou) ? '等待人工'
    : overview.waitReason === 'pending-review' ? '等待审核'
    : steps.some((step) => step.state === 'waiting-reconcile') ? '等待核对'
    : steps.some((step) => step.state === 'waiting-host') ? '等待宿主恢复'
    : steps.some((step) => step.state === 'waiting-tool') ? '等待工具结果'
    : overview.waitReason === 'active-child' || flowWaitReadout(overview, steps) ? '等待执行结果'
    : '等待继续'
  return { label, color: '#e0a458' }
}

/** "当前"横幅：最该被用户看到的一件事（人工阻塞 > 审核返工 > 执行中 > 完成/失败）。 */
export function deriveNow(overview: FlowRunOverview, steps: FlowStep[]): FlowNow {
  if (overview.state === 'completed') {
    return { nodeId: null, title: '流程已完成', detail: '', tone: 'done', action: null }
  }
  if (overview.state === 'cancelled') {
    return { nodeId: null, title: '流程已取消', detail: '', tone: 'idle', action: null }
  }
  if (overview.state === 'waiting' && overview.contextMaterialWait) {
    const stage = steps.find((step) =>
      step.nodeId === overview.contextMaterialWait?.stageKey
    )
    return {
      nodeId: stage?.nodeId ?? null,
      action: null,
      title: stage ? `${stage.title} · 上下文超限` : '上下文超限',
      detail: '请提交符合原预算的精简材料，流程将从当前阶段继续。',
      tone: 'human'
    }
  }
  const human = steps.find((step) => step.adoptionTaskId) ?? steps.find((step) => step.needsYou)
  if (human) {
    return {
      nodeId: human.nodeId,
      title: `${human.title} · ${human.adoptionTaskId ? '等待采用' : human.state === 'waiting-human' ? '等待人工' : '需要你处理'}`,
      detail: human.detail ?? '等待你的确认后继续。',
      tone: 'human',
      action: human.kind === 'agent' ? 'collaborate' : 'locate'
    }
  }
  const rejected = steps.find((step) => step.state === 'rejected')
  if (rejected) {
    return {
      nodeId: rejected.nodeId,
      title: `${rejected.title} · 审核驳回，返工中`,
      detail: rejected.detail ?? '审核未通过，等待返工。',
      tone: 'review',
      action: 'locate'
    }
  }
  const running = steps.find((step) => step.state === 'running' || step.state === 'review-pending' || step.state === 'waiting-reconcile' || step.state === 'waiting-execution' || step.state === 'waiting-tool' || step.state === 'waiting-host')
  if (running) {
    return {
      nodeId: running.nodeId,
      title: `${running.title} · ${STATE_META[running.state].label}`,
      detail: WAIT_DETAILS[running.state] ?? '',
      tone: 'running',
      action: 'locate'
    }
  }
  const stalled = steps.find((step) => step.state === 'stalled')
  if (stalled) {
    return {
      nodeId: stalled.nodeId,
      title: `${stalled.title} · ${STATE_META.stalled.label}`,
      detail: stalled.detail ?? '请检查上游交付与分支条件。',
      tone: 'failed',
      action: 'locate'
    }
  }
  if (overview.code === 'AGENT_SESSION_LOST') {
    return { nodeId: overview.nodeId, title: '等待宿主恢复', detail: '执行会话已中断，请检查恢复选项。', tone: 'failed', action: 'locate' }
  }
  if (overview.state === 'failed' || overview.state === 'blocked') {
    return {
      nodeId: overview.nodeId, title: overview.state === 'failed' ? '流程执行失败' : '流程已阻断',
      detail: overview.code ? flowAgentFailureMessage(overview.code) : '请核对运行记录后重试。',
      tone: 'failed', action: 'locate'
    }
  }
  return {
    nodeId: overview.nodeId,
    title: overview.paused ? '派发已暂停' : overview.state === 'waiting' ? '等待继续' : '等待启动',
    detail: overview.paused ? '暂停只阻止派发新的步骤，已在执行的步骤可以收尾。'
      : overview.state === 'waiting' ? '核对本轮进度后，可以继续此流程。' : '就绪后可从阶段轨启动流程。',
    tone: 'idle', action: 'locate'
  }
}

const EVENT_LABELS: Record<string, string> = {
  'flow.started': '流程启动',
  'flow.completed': '流程完成',
  'flow.paused': '派发暂停',
  'agent.dispatched': '派发子任务',
  'agent.completed': '子任务交付',
  'human.wait': '等待人工',
  'human.continue': '人工继续',
  'review.started': '审核开始',
  'review.passed': '审核通过',
  'review.rejected': '审核驳回',
  'rework.created': '返工任务已创建'
}

export function eventLabel(event: string): string {
  if (EVENT_LABELS[event]) return EVENT_LABELS[event]
  if (event.startsWith('human.')) return '人工操作'
  if (event.includes('review')) return '审核事件'
  if (event.includes('rework')) return '返工事件'
  return event || '协调事件'
}

export function eventTone(event: string, source: 'user' | 'agent'): 'human' | 'review' | 'agent' {
  if (source === 'user' || event.startsWith('human.')) return 'human'
  if (event.includes('review') || event.includes('rework')) return 'review'
  return 'agent'
}
