// O2：只读"待你处理"收件箱聚合。从画布节点派生等待人工的节点清单——
// 纯函数，不写任何状态、不改交互；仅供侧栏收件箱展示与导航。
//
// A1：来源扩到三类，且只认"真的在等人"：
//  1) human-task 节点（status=pending 待提交结果）；
//  2) collaborative 专业 Agent（任务 waiting 且 waitReason/waitKind=human 待人工确认/讨论）；
//  3) 主控 Agent（任务 waiting 且 waitReason=human，即阶段待人工采用或人工确认）。
// A3 引入的 waitReason 优先于旧 waitKind：'active-child'/'pending-review'/'blocked'/'paused'
// 都不是人工待办，不能出现在收件箱里，否则人会一直被迫盯着"假待办"。
import { hasBoundHumanSubmission } from './human-task-submission'
import { humanTaskOwners } from './human-task-ownership'
import { readCompositeWaiting } from '../composite/instance-binding'
import { AgentNodeConfigSchema, HumanTaskInstanceSchema, HumanTaskNodeConfigSchema } from './node-contracts'

export interface HumanInboxShape {
  id: string
  props: { nodeType: string; title?: string; config?: string }
  meta?: Record<string, unknown>
}

export interface HumanInboxItem {
  nodeId: string
  title: string
  kind: 'human-task' | 'collaborative-agent' | 'coordinator' | 'review' | 'input' | 'stalled'
  reason: string
  assignment?: {runId: string; taskId: string; coordinatorNodeId: string}
  humanRole?: { roleId: string; name: string }
}

/** 运行总览里"需要你处理"的一步（deriveFlowSteps 的子集，便于纯函数复用）。 */
export interface HumanInboxStep {
  nodeId: string
  title: string
  kind: string
  state?: string
  needsYou?: boolean
  humanRole?: HumanInboxItem['humanRole']
  compositeWait?: { runId: string; stepKey: string }
}

/** A1：把运行总览里 needsYou 的步骤转成收件箱条目（审核人工复审、返工确认等不在画布 meta 里的事实）。 */
export function humanInboxFromSteps(steps: readonly HumanInboxStep[]): HumanInboxItem[] {
  const items: HumanInboxItem[] = []
  for (const step of steps) {
    if (!step.needsYou) continue
    const ownership = step.humanRole ? { humanRole: step.humanRole } : {}
    if (step.kind === 'review') {
      items.push({
        nodeId: step.nodeId,
        title: step.title,
        ...ownership,
        kind: 'review',
        reason: '待人工复审 / 返工确认'
      })
      continue
    }
    if (step.compositeWait) {
      items.push({
        nodeId: step.nodeId,
        title: step.title,
        kind: 'human-task',
        ...ownership,
        reason: `待提交子流程步骤「${step.compositeWait.stepKey}」的结果`
      })
      continue
    }
    if (step.kind === 'human-task') {
      items.push({ nodeId: step.nodeId, title: step.title, ...ownership, kind: 'human-task', reason: '待提交人工结果' })
      continue
    }
    items.push({
      nodeId: step.nodeId,
      title: step.title,
      ...ownership,
      kind: 'collaborative-agent',
      reason: '待人工确认 / 讨论'
    })
  }
  return items
}

/** 合并两路来源并按节点去重：前者优先（画布实时事实优先于上一帧总览）。 */
export function mergeHumanInbox(
  primary: readonly HumanInboxItem[],
  extra: readonly HumanInboxItem[]
): HumanInboxItem[] {
  const identity = (item: HumanInboxItem): string =>
    item.kind === 'stalled' ? `stalled:${item.nodeId}` : item.nodeId
  const seen = new Set(primary.map(identity))
  const extraByNode = new Map(extra.map((item) => [identity(item), item]))
  return [
    ...primary.map((item) => {
      const humanRole = extraByNode.get(identity(item))?.humanRole
      return humanRole && (!item.humanRole || item.humanRole.roleId === humanRole.roleId)
        ? { ...item, humanRole }
        : item
    }),
    ...[...extraByNode].filter(([key]) => !seen.has(key)).map(([, item]) => item)
  ]
}

/**
 * 需要人补材料的稳定错误码：这些是"流程停在这里等人给输入"，不是技术失败。
 * 只有命中它们才进收件箱，避免把普通失败也变成假待办。
 */
const MISSING_INPUT_GUIDANCE = new Map([
  ['FLOW_CONTEXT_REQUIRED_MISSING', '缺少必需材料。打开对应的流程总览，核对该环节的输入和上游交付。'],
  ['FLOW_CONTEXT_OVER_BUDGET', '材料超过本轮容量。到流程总览精简材料后再继续。'],
  ['FLOW_STAGE_ENTRY_UNMET', '尚未满足进入条件。到流程总览核对该环节的必需输入。'],
  ['AGENT_INPUT_INVALID', '当前材料不符合输入要求。到流程总览核对上游交付。'],
  ['FLOW_INPUT_REQUIRED', '有输入尚未提交。到流程总览核对该环节需要的材料。']
])

/** A1：运行总览 → 收件箱。needsYou 的步骤按类型归类；缺必需材料的阻塞单独标"待补输入"。 */
export function humanInboxFromOverview(
  overview: {
    nodeId: string
    state?: string
    code?: string
    paused?: boolean
    taskId?: string
    contextMaterialWait?: { stageKey: string }
    children?: ReadonlyArray<{nodeId:string;taskId:string;state:string}>
  },
  steps: readonly HumanInboxStep[]
): HumanInboxItem[] {
  const active = !overview.paused && (!overview.state || ['running', 'waiting'].includes(overview.state))
  const items = active ? humanInboxFromSteps(steps) : []
  if (overview.taskId && overview.children) {
    for (const item of items) {
      if (item.kind !== 'human-task') continue
      const child = overview.children.findLast((row) => row.nodeId === item.nodeId)
      if (child?.state === 'waiting')
        item.assignment = { runId: overview.taskId, taskId: child.taskId, coordinatorNodeId: overview.nodeId }
    }
  }
  if (overview.state === 'blocked' && overview.code === 'FLOW_STALLED') {
    items.unshift({
      nodeId: overview.nodeId,
      title: '流程停滞',
      kind: 'stalled',
      reason: '当前没有可推进的步骤，请检查分支条件和上游交付'
    })
  }
  const guide = overview.code ? MISSING_INPUT_GUIDANCE.get(overview.code) : undefined
  const waitingForMaterial = overview.state === 'waiting' && overview.code === 'FLOW_CONTEXT_OVER_BUDGET' &&
    Boolean(overview.contextMaterialWait)
  if (!overview.paused && guide && (overview.state === 'blocked' || waitingForMaterial)) {
    const target = steps.find((step) => step.nodeId === overview.contextMaterialWait?.stageKey)
    items.push({
      nodeId: overview.nodeId,
      title: target ? `「${target.title}」的材料` : '主控流程',
      kind: 'input',
      reason: guide
    })
  }
  return items
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** 任务是否真的在等人：waitReason 优先，缺省回退到旧 waitKind。 */
function waitsForHuman(
  task: { state?: string; waitKind?: string; waitReason?: string } | null
): boolean {
  if (!task || task.state !== 'waiting') return false
  if (typeof task.waitReason === 'string') return task.waitReason === 'human'
  return task.waitKind === 'human'
}

/** 派生等待人工的节点清单（只读）。顺序保持画布形状顺序，便于稳定渲染。 */
export function deriveHumanInbox(shapes: readonly HumanInboxShape[]): HumanInboxItem[] {
  const items: HumanInboxItem[] = []
  const owners = humanTaskOwners(shapes)
  for (const shape of shapes) {
    const title = shape.props.title?.trim() || shape.id
    if (shape.props.nodeType === 'composite') {
      const waiting = readCompositeWaiting(shape.meta)
      if (waiting) items.push({
        nodeId: shape.id,
        title,
        kind: 'human-task',
        reason: `节点流等待人工步骤「${waiting.stepKey}」，回到节点查看如何续跑`
      })
      continue
    }
    if (shape.props.nodeType === 'human-task') {
      // Only the current host overview knows which graph branch has actually been dispatched.
      if (owners.has(shape.id)) continue
      const parsed = HumanTaskInstanceSchema.safeParse(parseJson(shape.meta?.humanTask))
      if (parsed.success && parsed.data.binding) continue
      // Only standalone cards without instances can be submitted immediately.
      const status = parsed.success ? parsed.data.status : 'pending'
      if (status === 'pending') {
        const config = HumanTaskNodeConfigSchema.safeParse(parseJson(shape.props.config))
        const roleId = config.success ? config.data.humanRole : undefined
        const humanRole = roleId ? { roleId, name: roleId } : undefined
        items.push({ nodeId: shape.id, title, ...(humanRole ? { humanRole } : {}), kind: 'human-task', reason: '待提交人工结果' })
      }
      continue
    }
    if (shape.props.nodeType === 'agent') {
      const config = AgentNodeConfigSchema.safeParse(parseJson(shape.props.config))
      if (!config.success) continue
      const task = parseJson(shape.meta?.agentTask) as {
        state?: string
        waitKind?: string
        waitReason?: string
        children?: Array<{ nodeId: string; state: string }>
      } | null
      if (!waitsForHuman(task)) continue
      if (config.data.role === 'coordinator') {
        // A waiting human child has its own action; do not also advertise its parent as a decision.
        if (Array.isArray(task?.children) && task.children.some((child) =>
          child?.state === 'waiting' && owners.get(child.nodeId) === shape.id)) continue
        items.push({
          nodeId: shape.id,
          title,
          kind: 'coordinator',
          reason: '阶段待人工采用 / 确认'
        })
        continue
      }
      if (config.data.interactionMode !== 'collaborative') continue
      const roleId = config.data.humanRole
      items.push({
        ...(roleId ? { humanRole: { roleId, name: roleId } } : {}),
        nodeId: shape.id,
        title,
        kind: 'collaborative-agent',
        reason: '待人工确认 / 讨论'
      })
    }
  }
  return items
}

/** After the current wait is submitted, the next actionable item is the parent resume. */
export function currentHumanInbox(
  shapes: readonly HumanInboxShape[],
  overview: readonly HumanInboxItem[]
): HumanInboxItem[] {
  const byId = new Map(shapes.map((shape) => [shape.id, shape]))
  const items = overview.map((item): HumanInboxItem => {
    const wait = item.assignment
    const shape = byId.get(item.nodeId)
    if (!wait || !shape || shape.props.nodeType !== 'human-task') return item
    const instance = HumanTaskInstanceSchema.safeParse(parseJson(shape.meta?.humanTask))
    const binding = instance.success ? instance.data.binding : undefined
    if (!binding || binding.runId !== wait.runId || binding.taskId !== wait.taskId ||
        !hasBoundHumanSubmission(shape.meta, binding)) return item
    return {
      kind: 'coordinator', nodeId: wait.coordinatorNodeId,
      title: byId.get(wait.coordinatorNodeId)?.props.title || '所属流程',
      reason: '人工结果已提交，请继续所属流程'
    }
  })
  return mergeHumanInbox(deriveHumanInbox(shapes), items)
}
