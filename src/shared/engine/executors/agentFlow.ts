import { terminalAgentResult } from '../../agent-flow/external-root-projection'
import type { NodeExecutor } from '../executor-types'
import { newTraceId, newSpanId } from '../../observability'
import {
  AgentNodeConfigSchema,
  FlowStateSchema,
  StateMachineNodeConfigSchema,
  type FlowState
} from '../../agent-flow/node-contracts'
import { flowAgentFailureMessage } from '../../agent-flow/failure-messages'
export const agentExecutor: NodeExecutor = async (ctx) => {
  if (ctx.externalRootReceipt) {
    const reply = ctx.externalRootReceipt
    const result = terminalAgentResult(reply)
    if (!result || ctx.runId !== reply.task.taskId)
      return { status: 'failed', reason: 'FLOW_PUBLICATION_ROUTE_MISMATCH' }
    ctx.updateMeta?.({ agentTask: JSON.stringify(reply.task) })
    ctx.updateResult(result)
    return { status:'done', artifactOutputPorts:Object.keys(reply.outputs) }
  }
  if (!ctx.gateway.runFlowAgent) return { status: 'failed', reason: '当前宿主未启用画布 Agent' }
  const config = AgentNodeConfigSchema.safeParse(
    (() => {
      try {
        return JSON.parse(ctx.shape.props.config || '{}')
      } catch {
        return null
      }
    })()
  )
  if (!config.success)
    return {
      status: 'failed',
      reason: '当前支持主控与专业 Agent 执行，请检查配置',
      diagnosticPhase: 'input'
    }
  const requestId = ctx.agentRequestId ?? ctx.runId ?? crypto.randomUUID()
  if(ctx.expectedMethodStart && (config.data.role!=='coordinator' ||
     config.data.executionMode!=='graph' || ctx.expectedMethodStart.coordinatorNodeId!==ctx.node.id))
    return {status:'failed', reason:'保存的方法与当前主控不一致，请重新打开流程。',diagnosticPhase:'input'}
  if (config.data.role === 'builder') {
    if (!ctx.gateway.buildFlowAgent) return { status: 'failed', reason: '当前宿主未启用建图' }
    const reply = await ctx.gateway.buildFlowAgent({
      projectId: ctx.projectId,
      nodeId: ctx.node.id,
      action: 'propose',
      requestId,
      traceId: ctx.diagnostics?.traceId ?? newTraceId(),
      spanId: ctx.diagnostics?.spanId ?? newSpanId()
    })
    if (!reply.ok)
      return { status: 'failed', reason: reply.error.message, diagnosticPhase: 'execution' }
    ctx.updateResult(null)
    return { status: 'skipped', reason: '建图预览已保存，请在本节点明确提交图变更' }
  }
  const task = (() => {
    try {
      return JSON.parse((ctx.shape.meta as Record<string, unknown>)?.agentTask as string)
    } catch {
      return null
    }
  })()
  const material = ctx.contextMaterial
  if (material && (task?.state !== 'waiting' || task.code !== 'FLOW_CONTEXT_OVER_BUDGET' ||
      task.taskId !== material.taskId || task.waitRevision !== material.waitRevision))
    return { status: 'failed', reason: '补充材料对应的流程等待状态已变化', diagnosticPhase: 'input' }
  const expectedResume = ctx.expectedAgentResume
  if (expectedResume && (task?.state !== 'waiting' || task.taskId !== expectedResume.taskId ||
      task.waitRevision !== expectedResume.waitRevision))
    return { status: 'failed', reason: '当前流程的等待状态已变化，请重新核对，不会启动新任务。', diagnosticPhase: 'input' }
  if(task?.code==='HUMAN_ADOPTION_REQUIRED'&&task.state==='waiting'&&
      (!expectedResume?.adoptionDigest || !expectedResume.adoptionEventId))
    return {status:'failed',reason:'请在流程总览核对这一批全部候选并明确采用，普通重跑不会推进。',diagnosticPhase:'input'}
  const action = expectedResume ? ('continue' as const) :
    task?.state === 'blocked' ||
    (task?.state === 'waiting' &&
      task.waitKind === 'reconcile' &&
      config.data.role === 'specialist' &&
      !['FLOW_COMMAND_FACTS_VERIFIED', 'FLOW_VIDEO_RECONCILE_READY'].includes(task.code))
      ? task?.recoveryAction === 'restore'
        ? ('restore' as const)
        : ('reconcile' as const)
      : task?.state === 'waiting' && ctx.runId !== task.taskId
        ? ('continue' as const)
        : ('start' as const)
  if(ctx.expectedMethodStart && (action!=='start' || material || expectedResume ||
      (task && !['failed','cancelled','completed'].includes(task.state))))
    return {status:'failed',reason:'当前任务仍在进行，不能把新素材当成继续原任务。',diagnosticPhase:'input'}
  const input = {
    ...(ctx.expectedMethodStart ? {methodVersion:ctx.expectedMethodStart} : {}),
    projectId: ctx.projectId,
    nodeId: ctx.node.id,
    requestId,
    traceId: ctx.diagnostics?.traceId ?? newTraceId(),
    spanId: ctx.diagnostics?.spanId ?? newSpanId(),
    action,
    ...(task ? { expectedTaskId: task.taskId } : {}),
    ...(material ? { contextMaterial: material.text } : {}),
    // 渲染器宿主发起的继续本身就是人的操作（BL-21 人采用 / BL-40 补料都依赖该可信标记）。
    ...(expectedResume?.adoptionDigest?{adoptionDigest:expectedResume.adoptionDigest}:{}),
    ...(action === 'continue' ? expectedResume?.dispatchOnly
      ? { dispatchResume: true as const }
      : { humanConfirmed: 'gui' as const } : {}),
    ...(['waiting', 'blocked'].includes(task?.state)
      ? { eventId: expectedResume?.adoptionEventId??requestId, expectedWaitRevision: task.waitRevision }
      : {})
  }
  let stopRequested = false
  const timer = setInterval(() => {
    if (ctx.signal.cancelled && !stopRequested && ctx.gateway.stopFlowAgent) {
      stopRequested = true
      void ctx.gateway
        .stopFlowAgent({
          projectId: ctx.projectId,
          nodeId: ctx.node.id,
          expectedRequestId: requestId
        })
        .catch(() => {
          ctx.trace?.('execution', 'error', 'Agent 停止未确认，请核对任务状态')
        })
    }
  }, 100)
  let reply: Awaited<ReturnType<NonNullable<typeof ctx.gateway.runFlowAgent>>>
  try {
    reply = await ctx.gateway.runFlowAgent(input)
  } finally {
    clearInterval(timer)
  }
  if (!reply.ok)
    return { status: 'failed', reason: reply.error.message, diagnosticPhase: 'execution' }
  if (reply.data.historicalReplay)
    return { status: 'skipped', reason: '已读取历史运行回执，保留当前任务与交付结果' }
  ctx.updateMeta?.({ agentTask: JSON.stringify(reply.data.task) })
  if (reply.data.task.state !== 'completed') {
    ctx.updateResult(null)
    return {
      status:
        reply.data.task.state === 'waiting' || reply.data.task.state === 'cancelled'
          ? 'skipped'
          : 'failed',
      ...(reply.data.task.state === 'waiting' ? { waiting: true } : {}),
      // Only the reply to this invocation can acknowledge its submission. A cached
      // task on the card, a historical reply or a lost IPC reply is not proof.
      ...((reply.data.task.state === 'waiting' || reply.data.task.state === 'blocked') &&
        typeof reply.data.task.taskId === 'string' && reply.data.task.taskId.length > 0 &&
        Number.isSafeInteger(reply.data.task.waitRevision) && reply.data.task.waitRevision >= 0 &&
        (action === 'start' || reply.data.task.taskId === input.expectedTaskId)
        ? { agentContinuationReceipt: true as const } : {}),
      reason:
        reply.data.task.state === 'waiting'
          ? reply.data.task.waitKind === 'human'
            ? '等待人工确认，请在本节点继续'
            : '执行结果待核对，请确认原命令'
          : flowAgentFailureMessage(reply.data.task.code)
    }
  }
  ctx.updateResult(terminalAgentResult(reply.data)!)
  return { status: 'done', artifactOutputPorts: Object.keys(reply.data.outputs) }
}

export const AGENT_FLOW_EXECUTION_PENDING = '配置已开放，执行能力待接入'
export const reviewExecutor: NodeExecutor = async (ctx) => {
  if (!ctx.gateway.reviewFlowAssets) return { status: 'failed', reason: '当前宿主未启用 AI 审核' }
  const reply = await ctx.gateway.reviewFlowAssets({
    projectId: ctx.projectId,
    nodeId: ctx.node.id,
    requestId: ctx.agentRequestId ?? ctx.runId ?? crypto.randomUUID(),
    traceId: ctx.diagnostics?.traceId ?? newTraceId(),
    spanId: ctx.diagnostics?.spanId ?? newSpanId()
  })
  if (!reply.ok)
    return { status: 'failed', reason: reply.error.message, diagnosticPhase: 'execution' }
  ctx.updateResult(JSON.stringify(reply.data))
  return { status: 'done' }
}
/** C1 is configuration-only: no gateway call, state mutation or fabricated output. */
export const agentFlowPendingExecutor: NodeExecutor = () => ({
  status: 'skipped',
  reason: AGENT_FLOW_EXECUTION_PENDING
})

// ── 状态机节点独立执行（P2-A 首版：人工事件驱动）──
//
// 迁移权威是一份持久化状态机实例（meta.stateMachine），只有本执行器会推进它；
// UI 只能把「人工提交事件」写进 meta.stateMachinePending，类似聊天面板只写
// 待发送消息。事件来源首版仅限人工提交：模型/上游数据没有把状态改成成功的
// 通道，满足协同规范“模型文字不能直接赋予成功状态”的首版门槛。
// revision 随每次迁移单调递增；提交时携带 expectedRevision，过期提交按
// 修订冲突拒绝。lastEventId 提供事件去重。配置漂移（当前状态不在声明列表）
// 显式失败，不做静默猜测迁移。

export interface StateMachineInstance {
  schemaVersion: 1
  /** 状态机实例绑定的任务标识；首版派生自节点 ID，保存重开保持稳定。 */
  taskId: string
  stateNodeId: string
  revision: number
  state: string
  lastEventId?: string
  /** 已应用的事件历史（仅 ID/事件/迁移/修订/来源，不含用户正文）。 */
  history: Array<{
    eventId: string
    event: string
    from: string
    to: string
    revision: number
    at: number
    /** O1：事件来源。human=人工提交；agent=协调器可信投影（仅账本回执/资产/审核事实）。缺省 human（存量兼容）。 */
    source?: 'human' | 'agent'
  }>
}

export interface StateMachinePendingEvent {
  eventId: string
  event: string
  expectedRevision: number
  /**
   * O1：事件来源。外部 flowStateMachine.submitEvent 只允许 human（默认）；
   * agent 仅由协调器内部可信投影写入（来源限定为账本回执/资产登记/审核结论），
   * 外部接口拒绝 agent，守住"模型文字不能直接赋予成功状态"。
   */
  source?: 'human' | 'agent'
}

const STATE_MACHINE_MAX_HISTORY = 200

export function projectFlowPhase(
  instance: StateMachineInstance | null,
  states: readonly string[],
  initialState: string,
  projection: import('../../agent-flow/desktop-tasks').FlowPhaseProjection & {
    stateNodeId: string
    event: string
    eventId: string
  }
): StateMachineInstance | null {
  const sameTask = instance?.taskId === projection.taskId ? instance : null
  if (!states.includes(projection.phase) ||
      (sameTask && sameTask.revision >= projection.revision) ||
      (instance && !sameTask && projection.event !== 'flow.started')) return null
  const entry: StateMachineInstance['history'][number] = {
    eventId: projection.eventId,
    event: projection.event,
    from: sameTask?.state ?? initialState,
    to: projection.phase,
    revision: projection.revision,
    at: Date.now(),
    source: 'agent'
  }
  return {
    schemaVersion: 1,
    taskId: projection.taskId,
    stateNodeId: projection.stateNodeId,
    state: projection.phase,
    revision: projection.revision,
    lastEventId: projection.eventId,
    history: [...(sameTask?.history ?? []), entry].slice(-STATE_MACHINE_MAX_HISTORY)
  }
}

export function parseStateMachineInstance(raw: unknown): StateMachineInstance | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const value = JSON.parse(raw) as StateMachineInstance
    if (
      value?.schemaVersion !== 1 ||
      typeof value.taskId !== 'string' ||
      typeof value.stateNodeId !== 'string' ||
      typeof value.revision !== 'number' ||
      !Number.isInteger(value.revision) ||
      value.revision < 1 ||
      typeof value.state !== 'string' ||
      !Array.isArray(value.history)
    ) {
      return null
    }
    return value
  } catch {
    return null
  }
}

export function parseStateMachinePending(raw: unknown): StateMachinePendingEvent | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const value = JSON.parse(raw) as StateMachinePendingEvent
    if (typeof value?.eventId !== 'string' || !value.eventId) return null
    if (typeof value?.event !== 'string' || !value.event) return null
    if (typeof value?.expectedRevision !== 'number' || !Number.isInteger(value.expectedRevision)) {
      return null
    }
    if (value.source !== undefined && value.source !== 'human' && value.source !== 'agent') {
      return null
    }
    return value
  } catch {
    return null
  }
}

/** 正式 out-state 输出：持久化实例 → flow.state@1 契约（严格字段）。 */
export function stateMachineFlowState(instance: StateMachineInstance): FlowState {
  return FlowStateSchema.parse({
    schemaVersion: 1,
    taskId: instance.taskId,
    stateNodeId: instance.stateNodeId,
    revision: instance.revision,
    state: instance.state,
    ...(instance.lastEventId ? { lastEventId: instance.lastEventId } : {})
  })
}

/**
 * O1：可信事件投影的纯迁移计算（与 stateMachineExecutor 同一修订 CAS / 去重 / 合法性语义）。
 * 仅来源 agent 的内部协调器投影使用：把协调器已核对的可信事实（账本回执/资产登记/审核结论）
 * 投影到画布状态机实例，使可见节点随节点完成自动推进。修订冲突 / 重复事件 / 非法迁移返回 null
 * （调用方按失败处理，不静默改状态）。纯函数，渲染器权威动作与单测共用。
 */
export function projectTrustedStateMachineEvent(
  instance: StateMachineInstance,
  transitions: Array<{ from: string; event: string; to: string }>,
  pending: StateMachinePendingEvent
): StateMachineInstance | null {
  if (pending.expectedRevision !== instance.revision) return null
  if (instance.lastEventId && pending.eventId === instance.lastEventId) return null
  const transition = transitions.find(
    (item) => item.from === instance.state && item.event === pending.event
  )
  if (!transition) return null
  const nextRevision = instance.revision + 1
  return {
    ...instance,
    state: transition.to,
    revision: nextRevision,
    lastEventId: pending.eventId,
    history: [
      ...instance.history,
      {
        eventId: pending.eventId,
        event: pending.event,
        from: transition.from,
        to: transition.to,
        revision: nextRevision,
        at: Date.now(),
        source: 'agent' as const
      }
    ].slice(-STATE_MACHINE_MAX_HISTORY)
  }
}

export const stateMachineExecutor: NodeExecutor = (ctx) => {
  const meta = ctx.shape.meta
  const parsedConfig = StateMachineNodeConfigSchema.safeParse(
    (() => {
      try {
        return JSON.parse(ctx.shape.props.config || '{}')
      } catch {
        return null
      }
    })()
  )
  if (!parsedConfig.success) {
    return { status: 'failed', reason: '状态机配置无效，请在设置中修复', diagnosticPhase: 'input' }
  }
  const config = parsedConfig.data
  const states = new Set(config.states)

  // 1) 读取或初始化权威实例。迁移在闭包里重绑定，用 ref 保持单一权威引用。
  const instanceRef: { current: StateMachineInstance } = { current: null as never }
  const existing = parseStateMachineInstance(meta?.stateMachine)
  if (existing && existing.stateNodeId !== ctx.node.id) {
    return {
      status: 'failed',
      reason: '状态机实例与节点不匹配，请重置本节点的状态机任务后重试',
      diagnosticPhase: 'input'
    }
  }
  instanceRef.current = existing ?? {
    schemaVersion: 1,
    taskId: `state-machine:${ctx.node.id}`,
    stateNodeId: ctx.node.id,
    revision: 1,
    state: config.initialState,
    history: []
  }
  if (!states.has(instanceRef.current.state)) {
    return {
      status: 'failed',
      reason: `当前阶段「${instanceRef.current.state}」已不在声明的阶段列表中；请修改配置或重置状态机任务`,
      diagnosticPhase: 'input'
    }
  }

  // 2) 应用待处理的人工提交事件（若有）。损坏的提交按输入失败处理，
  // 不静默当作「没有事件」——那会掩盖一次真实的用户操作。
  const pendingRaw = meta?.stateMachinePending
  if (typeof pendingRaw === 'string' && pendingRaw.trim() && !parseStateMachinePending(pendingRaw)) {
    return {
      status: 'failed',
      reason: '待应用的事件提交格式无效；请在本卡片重新提交该事件',
      diagnosticPhase: 'input'
    }
  }
  const pending = parseStateMachinePending(pendingRaw)
  let transitionApplied = ''
  if (pending) {
    if (pending.expectedRevision !== instanceRef.current.revision) {
      return {
        status: 'failed',
        reason: `状态修订冲突：提交基于修订 ${pending.expectedRevision}，当前已是修订 ${instanceRef.current.revision}。请在卡片重新提交该事件`,
        diagnosticPhase: 'input'
      }
    }
    if (
      instanceRef.current.lastEventId &&
      pending.eventId === instanceRef.current.lastEventId
    ) {
      return {
        status: 'failed',
        reason: '该事件已应用到当前状态，无需重复提交',
        diagnosticPhase: 'input'
      }
    }
    const transition = config.transitions.find(
      (item) => item.from === instanceRef.current.state && item.event === pending.event
    )
    if (!transition) {
      return {
        status: 'failed',
        reason: `未声明的转换：当前阶段「${instanceRef.current.state}」不存在事件「${pending.event}」`,
        diagnosticPhase: 'input'
      }
    }
    const nextRevision = instanceRef.current.revision + 1
    const applied: StateMachineInstance = {
      ...instanceRef.current,
      state: transition.to,
      revision: nextRevision,
      lastEventId: pending.eventId,
      history: [
        ...instanceRef.current.history,
        {
          eventId: pending.eventId,
          event: pending.event,
          from: transition.from,
          to: transition.to,
          revision: nextRevision,
          at: Date.now(),
          source: pending.source ?? 'human'
        }
      ].slice(-STATE_MACHINE_MAX_HISTORY)
    }
    instanceRef.current = applied
    transitionApplied = pending.event
    ctx.trace?.('execution', 'info', `状态迁移 ${transition.from} -> ${transition.to}（事件 ${pending.event}，修订 ${nextRevision}）`)
    // tldraw 对 meta 是浅合并：删键不生效，用空串表示「已消费」（解析侧视为无事件）。
    ctx.updateMeta?.({ stateMachinePending: '' })
  }

  // 3) 持久化实例并投影正式 out-state 输出。
  const finalInstance = instanceRef.current
  ctx.updateMeta?.({ stateMachine: JSON.stringify(finalInstance) })
  const flowState = stateMachineFlowState(finalInstance)
  ctx.updateResult(JSON.stringify(flowState))
  if (!transitionApplied) {
    ctx.trace?.(
      'execution',
      'info',
      `状态机处于阶段「${finalInstance.state}」（修订 ${finalInstance.revision}），没有待应用事件`
    )
  }
  return { status: 'done' }
}
