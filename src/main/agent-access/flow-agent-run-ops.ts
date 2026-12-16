// F8（第二批）flowAgents 运行控制：flowAgent.run / pause / stop。
//
// 与 F8 第一批（只读观察）的关键区别：这三个动作会**推进内部 Agent 任务**，
// 所以必须使用启动时创建的那一个宿主实例（见 ./flow-bridge.ts），
// 绝不能另建实例——否则外部与 GUI 会各持一个运行上下文，互相覆盖任务事实。
//
// 安全与准入（与 IPC 入口保持同一套）：
// - run 要求目标项目就是当前活动画布：宿主把命令交付给渲染器，没有活动宿主就没有执行者；
// - start/continue 先执行与 IPC 入口相同的 `assertAgentScopeToolCalling` 预检
//   （技能范围内模型必须已通过工具调用验证）——预检失败发生在任何模型请求之前，
//   付费路径不会被偷偷触发；
// - 请求 schema 直接复用内部的 FlowAgentRunSchema / FlowAgentQuerySchema，
//   包括 continue/reconcile/restore 必须携带观测到的任务与等待修订号；
// - 请求 ID / trace / span 由 main 生成，外部不能自造运行身份。
import {
  FlowAgentQuerySchema,
  FlowAgentRunSchema,
  type FlowAgentView
} from '../../shared/agent-flow/desktop-tasks'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { AccessOperationId } from '../../shared/agent-access/registry'
import { DesktopAccessError, type AccessDesktop } from './desktop'
import { previewValue, requestHumanDecision } from './human-decision'
import { flowAgentAccessPort } from './flow-bridge'

/** 本模块负责的操作；service.ts 只做一次分组委托。 */
export const FLOW_AGENT_RUN_OPERATION_IDS: ReadonlySet<AccessOperationId> = new Set([
  'flowAgent.run',
  'flowAgent.pause',
  'flowAgent.stop'
] as AccessOperationId[])

export interface FlowAgentRunContext {
  activeProjectId: () => string | null
  clientId?: string
  onRunning?: () => void
  /** agent.access 的请求/诊断身份，继续传给 coordination/model 事件，避免链路断裂。 */
  diagnostics: { requestId: string; traceId: string; spanId: string }
  /** BL-01：外部触发的人工决定必须在 GUI 由人确认；缺桌面时 fail-closed。 */
  desktop?: AccessDesktop | null
}

/** 准入前失败：明确错误码、无副作用（service 映射为 failed）。 */
function refuse(code: string, detail?: string): never {
  throw new DesktopAccessError(code, false, detail)
}

function fail(error: unknown): never {
  if (error instanceof DesktopAccessError) throw error
  if (error instanceof AgentRuntimeError) throw new DesktopAccessError(error.code, false, error.phase)
  throw error
}

/** 宿主返回 null = 账本里没有这条任务；如实 NOT_FOUND，不编造一个空视图。 */
function requireTask(view: FlowAgentView | null): FlowAgentView {
  if (!view) refuse('NOT_FOUND', 'agent task not found')
  return view
}

export async function runFlowAgentRunOperation(
  operationId: AccessOperationId,
  input: Record<string, unknown>,
  context: FlowAgentRunContext
): Promise<unknown> {
  const port = flowAgentAccessPort()
  if (!port) refuse('FLOW_AGENTS_UNAVAILABLE', 'flow agent host is not running in this instance')
  const projectId = input.projectId as string
  const nodeId = input.nodeId as string

  if (operationId === 'flowAgent.run') {
    // 运行需要渲染器在场：换项目/未打开时如实拒绝，而不是在没有执行者的情况下伪造受理。
    if (context.activeProjectId() !== projectId)
      refuse('ACTIVE_PROJECT_REQUIRED', 'project.open the target canvas first, then retry flowAgent.run')
    const raw = {
      projectId,
      nodeId,
      action: input.action,
      ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
      ...(input.expectedTaskId !== undefined ? { expectedTaskId: input.expectedTaskId } : {}),
      ...(input.expectedWaitRevision !== undefined
        ? { expectedWaitRevision: input.expectedWaitRevision }
        : {}),
      // 运行身份由 main 生成，并与本次 agent.access 请求/诊断上下文同源。
      requestId: context.diagnostics.requestId,
      traceId: context.diagnostics.traceId,
      spanId: context.diagnostics.spanId
    }
    const parsed = FlowAgentRunSchema.safeParse(raw)
    if (!parsed.success)
      refuse('INVALID_INPUT', parsed.error.issues[0]?.path.join('.') ?? 'flowAgent.run')
    if (['start', 'continue'].includes(parsed.data.action)) {
      try {
        await port.assertAgentScopeToolCalling(projectId, nodeId)
      } catch (error) {
        // 预检失败 = 未发生任何模型请求；如实返回同一错误码（与 GUI 一致）。
        fail(error)
      }
    }
    // P0-2：外部调用 continue 时，若目标正处于人工等待，必须在 GUI 由人确认。
    // 外部不能凭一个 action=continue 就把人工门推过去；拒绝/超时在生效前失败（零副作用）。
    const contextMaterial = input.contextMaterial as string | undefined
    if (contextMaterial !== undefined && parsed.data.action !== 'continue')
      refuse('FLOW_CONTEXT_MATERIAL_UNEXPECTED', 'resume')
    let humanConfirmed: 'desktop-confirm' | undefined
    if (parsed.data.action === 'continue') {
      const inspect = port.collaboration
      const current =
        typeof inspect === 'function'
          ? (inspect.call(port, { projectId, nodeId }) as {
              task?: FlowAgentView
            } | null)
          : null
      const task = port.inspect?.({ projectId, nodeId }) ?? current?.task
      const waitingForHuman = task?.state === 'waiting' && task.waitKind === 'human'
      if (
        contextMaterial !== undefined &&
        (!waitingForHuman || task.code !== 'FLOW_CONTEXT_OVER_BUDGET')
      )
        refuse('FLOW_CONTEXT_MATERIAL_UNEXPECTED', 'resume')
      const pending = task?.humanDecisionPending
      const decided = contextMaterial === undefined && waitingForHuman && pending &&
        !pending.coordinatorNodeId && pending.gateId === task.humanGate?.gateId &&
        pending.taskId === task.taskId && pending.waitRevision === task.waitRevision &&
        parsed.data.expectedTaskId === task.taskId && parsed.data.expectedWaitRevision === task.waitRevision
      // A durable, exact, already-confirmed decision can be consumed without asking for
      // a second decision. The host revalidates the gate on continue; no consent is minted.
      if (waitingForHuman && !decided) {
        const decision = await requestHumanDecision({
          operation: 'flowAgent.run',
          desktop: context.desktop,
          diagnostics: context.diagnostics,
          projectId,
          activeProjectId: context.activeProjectId(),
          prompt: contextMaterial !== undefined
            ? {
                title: '外部 Agent 请求提交替代上下文并继续',
                message: `只有你在这里确认后，才会用下面的替代材料继续当前超限阶段：\n\n${previewValue(contextMaterial)}`,
                confirmText: '提交材料并继续'
              }
            : {
                title: '外部 Agent 请求继续一个人工等待中的任务',
                message:
                  '外部 Agent 想让人工等待中的 Agent 任务继续。只有你在这里确认后才会继续；若节点要求正式采用成果，仍必须先在对应决定门提交。',
                confirmText: '允许继续'
              }
        })
        if (!decision.ok) refuse(decision.code, decision.detail)
        humanConfirmed = 'desktop-confirm'
      }
    }
    const runInput = FlowAgentRunSchema.safeParse({
      ...parsed.data,
      ...(contextMaterial !== undefined ? { contextMaterial } : {}),
      runOrigin: 'external' as const,
      ...(context.clientId ? { externalClientId: context.clientId } : {}),
      ...(humanConfirmed ? { humanConfirmed } : {})
    })
    if (!runInput.success)
      refuse('INVALID_INPUT', runInput.error.issues[0]?.path.join('.') ?? 'flowAgent.run')
    let reply: unknown
    try {
      context.onRunning?.()
      reply = await port.run(runInput.data)
    } catch (error) {
      fail(error)
    }
    const shaped = reply as { task?: FlowAgentView; refs?: unknown; outputs?: unknown; historicalReplay?: true } | null
    if (!shaped || !shaped.task || typeof shaped.task !== 'object')
      refuse('FLOW_AGENT_REPLY_INVALID', 'host reply missing task view')
    if (Array.isArray(shaped.refs) && shaped.refs.length > 128)
      refuse('FLOW_AGENT_REPLY_INVALID', 'too many output references')
    return {
      projectId,
      nodeId,
      task: shaped.task,
      ...(shaped.historicalReplay === true ? { historicalReplay: true } : {}),
      refs: Array.isArray(shaped.refs) ? shaped.refs : [],
      outputs:
        shaped.outputs && typeof shaped.outputs === 'object'
          ? (shaped.outputs as Record<string, unknown>)
          : {}
    }
  }

  // A supplied task identity is checked in the same synchronous turn as the control.
  const query = FlowAgentQuerySchema.safeParse({ projectId, nodeId })
  if (!query.success) refuse('INVALID_INPUT', 'projectId/nodeId')
  let view: FlowAgentView | null
  try {
    if (input.expectedTaskId !== undefined) {
      const current = port.inspect?.(query.data)
      if (!current || current.taskId !== input.expectedTaskId)
        refuse('RESUME_CONFLICT', 'active task changed')
    }
    view = (operationId === 'flowAgent.pause'
      ? port.pause(query.data)
      : port.stop(query.data)) as FlowAgentView | null
  } catch (error) {
    fail(error)
  }
  return { projectId, nodeId, task: requireTask(view) }
}
