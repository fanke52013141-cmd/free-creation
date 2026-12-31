import { matchPublicationInputs } from '@shared/agent-flow/publication-route'
import { hasFixedFlowAssetMarker } from '@shared/engine/output-visibility'
import { sameFixedBinding, verifyFixedVersion } from './fixed-version-proof'
import { canvasVisibility, prepareTaskRead } from './resultFreshness'
// 工作流执行编排层（契约规范 P3 / 路线图 R1 / R4）。
//
// 这里只保留运行器：拓扑排序 → 收集输入 → 契约校验 → 按节点执行器执行
// → 读取 shape 投影输出 → 输出契约校验 → 登记。节点专属执行逻辑已迁移到
// engine/executors/* 下各节点自注册的执行器；新增普通节点无需改动本文件。
//
// 运行器对每个节点注入统一的 runSubflow 钩子（循环控制节点用它驱动下游循环体
// 子流程逐项执行；非循环节点不会调用它），保持「运行器零节点特判」。
//
// 节点卡片内的手动生成与全局运行共用同一输出投影（nodes/nodeValues.ts），
// 因此执行器只需把运行结果写回 shape props / meta，投影交给运行器统一处理。
import { missingFrameImages } from './storyboard-media'
import { humanTaskContext } from '@shared/agent-flow/human-task-view'
import type { Editor, TLShapeId } from 'tldraw'
import { compositeVersionKey } from '@shared/composite/expansion'
import { runCompositeIsolated } from '../composite/run-composite'
import type { CanvasEdge, CanvasNode, ExecStatus, PortDecl, ProviderSummary } from '@shared/types'
import type { FlowAssetVersion } from '@shared/agent-flow/assets'
import { commandInputInjections, SCOPED_LEASE_PREFIX } from '@shared/agent-flow/command-inputs'
import type { CompositeRunRequest } from '@shared/engine/composite-run-contract'
import { deriveGraph } from '../canvas/graph'
import { markUndoPoint } from '../canvas/history'
import { materializeArtifact, materializeArtifactGrid, materializeDocumentArtifact } from '../canvas/artifact-materializer'
import type { NodeCardShape, NodeCardProps } from '../canvas/NodeCardShape'
import { agentOutputValue } from '@shared/agent-flow/video-adapter'
import {
  buildOutputPackets,
  collectContractInputs,
  type CollectedContractInputs,
  type ContractInputInjection,
  type ContractOutputs,
  portsOf
} from './contracts'
import type { NodeExecutionContext, NodeExecutionResult, SubflowRequest } from './executor-types'
import { readStoredNodeRunStatus } from '@shared/engine/run-status'
import type { NodeMetaPatch, ProducedArtifact } from '@shared/engine/executor-types'
import { firstFrameInjections, FRAME_ITEM_KIND } from '@shared/engine/storyboard-frames'
import { stableInputJson } from '@shared/engine/input-fingerprint'
import { inputText, iterationItemValue } from '@shared/engine/inputs'
import { boundedIterationId } from '@shared/engine/executors/iterate'
import { mergedPrompt } from '@shared/engine/helpers'
import { createExecutionGateway } from './rendererGateway'
import { parseSpeechConfig } from '@shared/speech'
import { parseAsrSubtitleConfig } from '@shared/engine/executors/asrSubtitle'
import { COMPOSITE_DISPATCH_STOPPED } from '../composite/dispatch-gate'
import { checkpointIterationStep, restoreIterationStep } from './iteration-step'
import {
  preflightAgentDecisionModels,
  preflightReviewDecisionModels,
  preflightWorkflowImageModels
} from './agent-model-preflight'
import { placeFlowAsset } from '../canvas/flow-asset-actions'
import { operationPatchViolation } from '@shared/engine/node-invariants'
import { currentNodeFingerprint, fingerprintNodeInputs, scopedCommandTopology } from './resultFreshness'
import { useAppStore } from '../stores/app'
import { recipeParams } from '@shared/artifact-recipe'
import { recipeGateway, withExternalRunGateway } from './recipeGateway'
import { runCodeTransform } from './codeRuntime'
import { getNodeType } from '../nodes/registry'
import { projectNodeOutputs, type NodeValue } from '../nodes/nodeValues'
import { toast } from '../stores/toast'
import { useConfirmStore } from '../stores/confirm'
import { deriveRunPlan, formatRunPlan, paidReruns, type RunPlanEntry } from './run-plan'
import { compileIterationGraph, type IterationGraphPlan } from './topology'
import { connectionLaneResolver } from './connection-lanes'
import { runReadyCanvasSegments } from './ready-canvas-segments'
import { prepareIsolatedCompositeStep } from './isolated-composite-topology'
import { iterationBodyFingerprint } from './iteration-fingerprint'
import { ownsLane, prepareIterationProjection, type IterationProjection } from '../canvas/iteration-projection'
import { useEngineStore, issueSummary, type RunError } from './store'
import { mergeChatReply } from '@shared/engine/chat-data'
import { nodeLifetime } from './node-lifetime'
import { hasBackgroundGeneration, trackBackgroundGenerationRun } from './background-image-runs'
import { nodeAgentSettings } from '@shared/engine/skill-agent'
import { useEditorStore } from '../stores/editor'
import type { IpcEnvelope } from '@shared/contracts'
import { acquireNodeResource, hasNodeTask, useResourceQueue, withReleasedSlot } from './resource-queue'
import {
  appendNodeRunHistory,
  appendNodeRunTrace,
  inputSources,
  readNodeRunRecord,
  snapshotRunInputs,
  snapshotRunOutputs,
  type NodeRunRecord,
  type NodeRunPhase,
  type NodeRunStatus
} from './runRecord'
import {
  iterationLaneArtifactPosition,
  setIterationLaneStatus,
  updateIterationLaneGen,
  updateIterationLanePrompt
} from '../canvas/iteration-lanes'
import { redactDiagnosticText } from '@shared/diagnostics'
import {
  DiagnosticsProducer,
  newNodeExecutionId,
  newProducerId,
  newSpanId,
  newTraceId,
  type DiagnosticsStatus
} from '@shared/observability'
import { emitDiagnosticsEvent } from './diagnosticsReporter'
import { captureRunWorkload, timingSampleKey } from './run-workload'
import { isGenerationOperation } from '@shared/generation-timing'
import type { GenerationObserver } from './generation-observer'
import { dispatchedGenerationEstimate, generationEstimateKey } from '../canvas/generation-time-estimate'
import type { FlowCommandCancellation, FlowCommandGrant } from '@shared/agent-flow/commands'
import {
  AgentFlowAssetRefSchema,
  AgentNodeConfigSchema,
  getAgentModelBindingStatus,
  type AgentFlowAssetRef
} from '@shared/agent-flow/node-contracts'
import { AgentOutputSetSchema, agentOutputSetMatchesAssets } from '@shared/agent-flow/agent-outputs'
import { canonicalFlowJson } from '@shared/agent-flow/semantic-revision'
import {
  collectWorkflowInputGaps,
  compositeFormExtras,
  expandFormInput,
  missingWorkflowPorts,
  workflowInputValue,
  type WorkflowInputOptions
} from './workflow-inputs'

export interface NodeCommandRunOptions {
  grant: FlowCommandGrant
  beforeExecutor: () => Promise<void>
}

interface RunControl {
  cancelled: boolean
  paused: boolean
  resumeWaiters: Array<() => void>
  /** 取消订阅回调：停止时同步触发，让进行中的本地媒体调用立即请求终止。 */
  cancelListeners: Array<() => void>
  /** CancelSignal 订阅入口；已停止时立即执行监听器。 */
  onCancel(listener: () => void): () => void
}

interface WorkflowContext {
  backgroundGenerationReady?: () => void
  backgroundGenerationDetached?: () => boolean
  /** Set only by a user-facing single-card run, never by CLI/MCP or a graph run. */
  chargeConfirmationNodeId?: string
  handoffStandaloneHuman?: boolean
  canvasLanes?: ReadonlyMap<string, string | undefined>
  plan?: IterationGraphPlan
  iteration?: NodeExecutionContext['iteration']
  ownsNode?: () => boolean
  checkDispatch?: (mayBill: boolean) => boolean
  dispatchWasBlocked?: () => boolean
  contextMaterial?: NodeExecutionContext['contextMaterial']
  expectedAgentResume?: NodeExecutionContext['expectedAgentResume'],
  expectedMethodStart?: NodeExecutionContext['expectedMethodStart']
  workflowInputs?: WorkflowInputOptions
  usedWorkflowInputs?: Set<string>
  controlledRequestId?: string
  command?: NodeCommandRunOptions
  /** 当前工作流所属外部 Run 任务 ID；主进程只把它用于断点台账，不进入普通诊断正文。 */
  externalTaskId?: string
  taskId?: string
  editor: Editor
  projectId: string
  providers: ProviderSummary[]
  token: RunControl
  graph: { nodes: CanvasNode[]; edges: CanvasEdge[] }
  /** 与本轮输入/连线一同固定，不在排队后混入后改的参数。 */
  initialProps: ReadonlyMap<string, NodeCardProps>
  lifetimes: ReadonlyMap<string, () => boolean>
  /** 运行期累积的输出登记：nodeId -> 端口输出数据包。 */
  outputs: Map<string, ContractOutputs>
  skippedNodes: Set<string>
  /**
   * 循环体首次进入时冻结的用户输入。执行器可以把解析后的值写回 props.text，
   * 但每个 item 必须从同一份正文/固定配置重新计算，不能继承上一项的替换结果。
   */
  subflowBaseInputs: Map<string, Pick<NodeCardProps, 'text' | 'config'>>
  runId: string
  /** L01 根 trace：一次用户操作/工作流的关联根（runWorkflow 等入口生成）。 */
  traceId: string
  /** 工作流级 span；节点事件的 parentSpanId 指向它。 */
  workflowSpanId: string
  workflowParentSpanId?: string
  /** 迭代子流程当前批次（runSubflowForIterate 填写），随节点事件携带 batchId/itemId。 */
  batch?: { batchId: string; itemId?: string }
  /** 当前循环项的独立 runId：并发隔离时资源占用/排队键加此维度，避免各项互踩。 */
  itemRunId?: string
  onRemoteSubmission?: () => void
  onKnownOutcome?: (code?: string, imageNodeId?: string, savedPrefix?: number) => void
  externalRootReceipt?: NodeExecutionContext['externalRootReceipt']
  recoveryOnlyImageNode?: string
  /** 影子隔离时的真实编辑器引用：运行历史（按项 runId 去重、追加安全）仍写真实卡供资产回溯。 */
  realEditor?: Editor
  /** 当前循环项的画布泳道（runSubflowForIterate 创建）；产物落点与提示词注入读它。 */
  iterationLane?: {
    loopId: string
    index: number
    laneTextNodeId: TLShapeId
    runId: string
    genCardId: TLShapeId
    prompt?: string
  }
  /** 每次进入循环时创建独立投影：不同循环和尝试不能用同一张下标表。 */
  projection?: IterationProjection
  /** 独立节点任务不写入前台工作流的进度和错误汇总。 */
  isolated?: boolean
  /** W3：所属节点流运行的祖先上下文（递归/深度/预算守卫），顶层画布执行缺省。 */
  compositeRunContext?: import('@shared/engine/composite-run-contract').CompositeRunContext
  /** 画布起源节点流人工等待续跑：复用原运行、已完成步骤与人工提交。 */
  compositeResume?: Pick<
    CompositeRunRequest,
    'resumeRunId' | 'resumeWaitRevision' | 'humanSubmissions' | 'completedSteps' | 'stepOutputs'
  >
  /** 画布起源续跑使用的原公开输入包；优先于当前画布边，固定本次运行输入。 */
  compositeResumeInputs?: ReadonlyArray<{ portId: string; value: NodeValue }>
}

const nodeTests = new Set<string>()
const nodeTestKey = (projectId: string, nodeId: string): string => JSON.stringify([projectId, nodeId])
let activeWorkflow: RunControl | undefined
const queuedControls = new Map<string, RunControl>()
const flowCommandControls = new Map<string, RunControl>()
const cancelledFlowCommandIds = new Map<string, number>()

function flowCommandControlKey({ projectId, commandId, leaseId }: FlowCommandCancellation): string {
  return JSON.stringify(leaseId === undefined ? [projectId, commandId] : [projectId, commandId, leaseId])
}

/** Main Agent stop signal: cancel only the addressed delivery before it can publish output. */
export function cancelFlowCommandExecution(input: FlowCommandCancellation): void {
  const key = flowCommandControlKey(input)
  const control = flowCommandControls.get(key)
  if (control) {
    cancelRunControl(control)
    return
  }
  const expiresAt = Date.now() + 60_000
  cancelledFlowCommandIds.set(key, expiresAt)
  setTimeout(() => {
    if (cancelledFlowCommandIds.get(key) === expiresAt) cancelledFlowCommandIds.delete(key)
  }, 60_000)
}

// L01：renderer 进程唯一的诊断事件生产者。sequence 按生产者递增；
// sessionId/receivedAt/eventId 由 main 入口补齐，这里不伪造会话信息。
const diagnosticsProducer = new DiagnosticsProducer({
  process: 'renderer',
  producerId: newProducerId('renderer')
})

function reportRunError(
  ctx: WorkflowContext,
  label: string,
  reason: string,
  detail: Pick<RunError, 'nodeId' | 'phase' | 'kind' | 'rootCauseIds'>
): void {
  // 循环内单次尝试的失败已进入节点轨迹；只由循环执行器上报重试后的最终结果。
  if (!ctx.isolated && !ctx.batch) useEngineStore.getState().addError(label, reason, detail)
}

/** L01：工作流级结构化事件（开始/唯一终态由调度入口拥有，节点级由执行器拥有）。 */
function emitWorkflowEvent(
  event: string,
  message: string,
  scope: Pick<
    WorkflowContext,
    'traceId' | 'workflowSpanId' | 'workflowParentSpanId' | 'runId' | 'projectId' | 'taskId'
  >,
  options: {
    status?: 'success' | 'failed' | 'cancelled'
    attributes?: Record<string, unknown>
  } = {}
): void {
  emitDiagnosticsEvent(
    diagnosticsProducer.build(
      event,
      undefined,
      message,
      {
        traceId: scope.traceId,
        spanId: scope.workflowSpanId,
        ...(scope.workflowParentSpanId ? { parentSpanId: scope.workflowParentSpanId } : {}),
        runId: scope.runId,
        projectId: scope.projectId
      },
      options
    )
  )
}

function createRunControl(): RunControl {
  const control: RunControl = {
    cancelled: false,
    paused: false,
    resumeWaiters: [],
    cancelListeners: [],
    onCancel(listener) {
      if (control.cancelled) {
        // 已经停止：同步执行，保持「订阅即生效」语义。
        try {
          listener()
        } catch {
          // 与 fireCancelListeners 一致：回调失败不阻断流程。
        }
        return () => undefined
      }
      control.cancelListeners.push(listener)
      return () => {
        const index = control.cancelListeners.indexOf(listener)
        if (index >= 0) control.cancelListeners.splice(index, 1)
      }
    }
  }
  return control
}

function releasePause(control: RunControl): void {
  const waiters = control.resumeWaiters.splice(0)
  for (const resolve of waiters) resolve()
}

/** 触发取消订阅回调（停止入口统一走这里，保证媒体终止请求不遗漏）。 */
function fireCancelListeners(control: RunControl): void {
  if (!control.cancelled) return
  const listeners = control.cancelListeners.splice(0)
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // 取消回调失败不阻断停止流程；媒体作业由主进程超时或完成自然收尾。
    }
  }
}

function waitForResume(control: RunControl): Promise<void> {
  if (!control.paused || control.cancelled) return Promise.resolve()
  return new Promise((resolve) => control.resumeWaiters.push(resolve))
}

/** 只收回这个控制对象持有的排队任务；已入场的任务由订阅者/提交前闸门收尾。 */
function cancelRunControl(control: RunControl, originKey?: string): void {
  if (control.cancelled) return
  control.cancelled = true
  control.paused = false
  releasePause(control)
  fireCancelListeners(control)
  for (const task of useResourceQueue.getState().tasks) {
    if (task.status !== 'running' && task.key !== originKey && queuedControls.get(task.key) === control)
      task.cancel()
  }
  if (activeWorkflow === control) useEngineStore.getState().setStopping()
}

function bindAbort(control: RunControl, signal?: AbortSignal): () => void {
  const stop = (): void => cancelRunControl(control)
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })
  return () => signal?.removeEventListener('abort', stop)
}

/** 预检前同步取得唯一前台所有权；旧闭包不能停止或清理后续运行。 */
function registerRunControls(control: RunControl): void {
  activeWorkflow = control
  useEngineStore.setState({
    phase: 'starting',
    stop: () => {
      if (activeWorkflow === control) cancelRunControl(control)
    },
    pause: () => {
      if (activeWorkflow !== control || control.cancelled || control.paused ||
          useEngineStore.getState().phase !== 'running') return
      control.paused = true
      useEngineStore.getState().setPaused()
    },
    resume: () => {
      if (activeWorkflow !== control || control.cancelled || !control.paused) return
      control.paused = false
      releasePause(control)
      useEngineStore.getState().setRunning()
    }
  })
}

function clearRunControls(control: RunControl): void {
  if (activeWorkflow !== control) return
  activeWorkflow = undefined
  useEngineStore.setState({ stop: null, pause: null, resume: null })
  useEngineStore.getState().endRun()
}

function reportExternalNodeResult(
  ctx: WorkflowContext,
  nodeId: string,
  result: NodeExecutionResult
): void {
  if (!ctx.externalTaskId || typeof window === 'undefined') return
  if (result.waiting || result.agentContinuationReceipt) return
  const status =
    result.status === 'done'
      ? 'succeeded'
      : result.status === 'failed'
        ? 'failed'
        : ctx.token.cancelled
          ? 'aborted-before-dispatch'
          : 'skipped'
  try {
    window.api.reportLocalAgentStep?.({
      taskId: ctx.externalTaskId,
      projectId: ctx.projectId,
      nodeId,
      status,
      ...(status === 'failed' ? { errorCode: 'NODE_FAILED' } : {})
    })
  } catch {
    // Progress reporting must not interrupt node execution.
  }
}

function executionGateway(
  control: RunControl,
  projectId: string,
  onRemoteSubmission?: () => void,
  onKnownOutcome?: (code?: string, imageReceipt?: boolean, savedPrefix?: number) => void,
  ownsNode?: () => boolean,
  checkDispatch?: (mayBill: boolean) => boolean,
  timing?: Omit<GenerationObserver,'active'>,
  compositeRun?: WorkflowContext['compositeRunContext'],
  recoveryOnlyImage = false
): NodeExecutionContext['gateway'] {
  return createExecutionGateway((mayBill) => {
    if (control.cancelled || (ownsNode && !ownsNode())) throw new Error('已取消')
    if (checkDispatch && !checkDispatch(mayBill)) throw new Error(COMPOSITE_DISPATCH_STOPPED)
    if (mayBill) onRemoteSubmission?.()
  }, projectId, onKnownOutcome, {
    ...timing,
    active: () => !control.cancelled && (!ownsNode || ownsNode())
  }, (listener) => {
    const offCancel = control.onCancel(listener)
    const offStop = compositeRun?.dispatchGate?.onStop(listener)
    const remaining = compositeRun?.deadlineAt === undefined
      ? undefined
      : Math.max(0, compositeRun.deadlineAt - performance.now())
    const deadline = remaining === undefined ? undefined : setTimeout(listener, remaining)
    return () => {
      offCancel()
      offStop?.()
      if (deadline !== undefined) clearTimeout(deadline)
    }
  }, recoveryOnlyImage)
}

function snapshotNodeProps(editor: Editor, nodes: readonly CanvasNode[]): Map<string, NodeCardProps> {
  const props = new Map<string, NodeCardProps>()
  for (const node of nodes) {
    const shape = editor.getShape<NodeCardShape>(node.id as TLShapeId)
    if (shape) props.set(node.id, { ...shape.props })
  }
  return props
}

/**
 * 右侧「节点测试」使用的临时输入。它们不会写入画布，也不会伪造一条连线；
 * 仍然会经过与工作流完全相同的输入/输出契约校验和节点执行器。
 */
export type NodeTestInputs = Record<string, readonly NodeValue[]>

export interface NodeTestResult {
  status: NodeExecutionResult['status']
  reason?: string
  outputs: ContractOutputs
}

/**
 * 在隔离的 shape 副本上执行一个节点。
 *
 * 用途是让用户在尚未连线时验证一个节点的输入与输出。生成类执行器仍可能创建真实
 * 媒体资产（测试结果可预览），但测试绝不改写原节点 props、运行记录或画布连线。
 * 迭代节点依赖真实下游子流程，因此明确要求在画布中以工作流方式运行。
 */
export async function runNodeTest(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  nodeId: TLShapeId,
  testInputs: NodeTestInputs
): Promise<NodeTestResult> {
  if (hasNodeTask(projectId, nodeId) || nodeTests.has(nodeTestKey(projectId, nodeId)))
    return { status: 'skipped', reason: '已有任务正在运行', outputs: {} }
  nodeTests.add(nodeTestKey(projectId, nodeId))
  try {
    const graph = deriveGraph(editor)
    const node = graph.nodes.find((item) => item.id === nodeId)
    const shape = editor.getShape<NodeCardShape>(nodeId)
    const spec = node ? getNodeType(node.type) : null
    if (!node || !shape || !spec?.executor) {
      return { status: 'skipped', reason: '节点不存在或未实现执行器', outputs: {} }
    }
    if (node.type === 'iterate') {
      return { status: 'skipped', reason: '循环节点需要真实下游流程，请在画布中运行', outputs: {} }
    }
    if (node.type === 'agent') {
      const preflightError = await preflightAgentDecisionModels([node.params.config])
      if (preflightError) return { status: 'failed', reason: preflightError, outputs: {} }
    }
    if (node.type === 'ai-review') {
      const preflightError = await preflightReviewDecisionModels([node.params.config])
      if (preflightError) return { status: 'failed', reason: preflightError, outputs: {} }
    }

    const runId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const injections: ContractInputInjection[] = Object.entries(testInputs).flatMap(
      ([portId, values]) =>
        values.map((value, index) => ({
          portId,
          packet: {
            type: value.kind,
            value,
            source: { nodeId: '__node_test__', portId: `${portId}.${index + 1}`, runId },
            createdAt: Date.now()
          }
        }))
    )
    const collected = collectContractInputs(node, [], new Map(), { injections })
    if (collected.errors.length > 0) {
      return {
        status: 'failed',
        reason: `输入契约校验失败：${collected.errors.join('；')}`,
        outputs: {}
      }
    }

    let testShape: NodeCardShape = {
      ...shape,
      props: { ...shape.props },
      meta: { ...(shape.meta ?? {}) }
    }
    // Scratch execution owns a fresh result/receipt. Never substitute an earlier
    // version for the test output or mutate the original card's frozen binding.
    for (const key of ['nodeRun','nodeRunHistory','nodeResult','archivedDeliveries',
      'flowAssetRef','pinnedOutput','flowAssetProjectId']) delete testShape.meta[key]
    const token: RunControl = createRunControl()
    const context: NodeExecutionContext = {
      node,
      shape: testShape,
      inputs: collected.value,
      projectId,
      runId,
      providers,
      signal: token,
      gateway: executionGateway(token, projectId),
      runCode: (source, args) => runCodeTransform(source, args),
      outgoing: graph.edges
        .filter((edge) => edge.from.nodeId === node.id)
        .map((edge) => ({
          nodeId: edge.to.nodeId,
          fromPortId: edge.from.portId,
          toPortId: edge.to.portId
        })),
      updateProps: (patch) => {
        testShape = { ...testShape, props: { ...testShape.props, ...patch } }
      },
      updateResult: (result) => {
        testShape = {
          ...testShape,
          meta: mergeShapeMeta(testShape.meta, { nodeResult: result })
        }
      },
      updateMeta: (patch) => {
        testShape = { ...testShape, meta: mergeShapeMeta(testShape.meta, patch) }
      },
      runSubflow: async () => {
        throw new Error('节点测试不执行下游子流程')
      }
    }
    try {
      const pending = acquireNodeResource({
        projectId,
        nodeId,
        label: `${node.title || node.type}（测试）`,
        resource: nodeResource(node, projectId),
        workload: nodeGenerationWorkload(node),
        cancel: () => cancelRunControl(token)
      })
      if (!pending) return { status: 'skipped', reason: '当前节点已在运行或排队', outputs: {} }
      const release = await pending
      if (!release) return { status: 'skipped', reason: '排队测试已取消', outputs: {} }
      let result: NodeExecutionResult
      try {
        if (token.cancelled) return { status: 'skipped', reason: '测试已取消', outputs: {} }
        result = await spec.executor(context)
      } finally {
        release()
      }
      if (token.cancelled) return { status: 'skipped', reason: '测试已取消', outputs: {} }
      if (result.status !== 'done') return { ...result, outputs: {} }
      const outputShape: NodeCardShape = {
        ...testShape,
        meta: mergeShapeMeta(testShape.meta, {
          nodeRun: { runId, status: 'success', startedAt: Date.now(), inputs: inputSources(collected.value) }
        })
      }
      const output = buildOutputPackets(node, projectNodeOutputs(outputShape), runId)
      if (output.errors.length > 0) {
        return {
          status: 'failed',
          reason: `输出契约校验失败：${output.errors.join('；')}`,
          outputs: {}
        }
      }
      return { status: 'done', outputs: output.value }
    } catch (error) {
      if (token.cancelled) return { status: 'skipped', reason: '测试已取消', outputs: {} }
      return {
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        outputs: {}
      }
    }
  } finally {
    nodeTests.delete(nodeTestKey(projectId, nodeId))
  }
}

function parseAgentConfig(
  node: CanvasNode
): ReturnType<typeof AgentNodeConfigSchema.safeParse> | null {
  try {
    return AgentNodeConfigSchema.safeParse(
      JSON.parse(typeof node.params.config === 'string' ? node.params.config : '{}')
    )
  } catch {
    return null
  }
}

/** Nodes whose execution is owned by a graph-mode coordinator. */
export function agentFlowControlledNodeIds(
  graph: Pick<ReturnType<typeof deriveGraph>, 'nodes'>
): Set<string> {
  const controlled = new Set<string>()
  for (const node of graph.nodes) {
    if (node.type !== 'agent') continue
    const parsed = parseAgentConfig(node)
    if (!parsed?.success || parsed.data.executionMode !== 'graph') continue
    for (const id of parsed.data.allowedNodeIds) controlled.add(id)
    for (const relation of parsed.data.relations) {
      if (relation.kind === 'observes' && relation.sourceNodeId === node.id)
        controlled.add(relation.targetNodeId)
    }
  }
  return controlled
}

export function withoutAgentFlowControlledNodes(
  graph: ReturnType<typeof deriveGraph>
): ReturnType<typeof deriveGraph> {
  const controlled = agentFlowControlledNodeIds(graph)
  if (!controlled.size) return graph
  const nodes = graph.nodes.filter((node) => !controlled.has(node.id))
  const ids = new Set(nodes.map((node) => node.id))
  return {
    ...graph,
    nodes,
    edges: graph.edges.filter((edge) => ids.has(edge.from.nodeId) && ids.has(edge.to.nodeId))
  }
}

function executionPlan(ctx: WorkflowContext): IterationGraphPlan {
  return ctx.plan ??= compileIterationGraph(ctx.graph)
}

/** 原有调用方兼容入口；执行器本身复用每轮快照的编译结果。 */
export function iterationBodyNodeIds(graph: WorkflowContext['graph']): Set<string> {
  return compileIterationGraph(graph).bodyIds
}

function setExec(ctx: WorkflowContext, id: TLShapeId, status: ExecStatus): void {
  if (ctx.ownsNode && !ctx.ownsNode()) return
  const { editor } = ctx
  editor.updateShape({ id, type: 'node-card', props: { exec: status } })
}

/**
 * shape.meta 只能是 JSON 值：tldraw 的 schema 校验会把显式的 `undefined` 整个拒掉
 * （`ValidationError: At shape(type = node-card).meta: Expected json serializable
 * value, got undefined`），而这条更新是运行成功那一刻发出的，于是配音 / 语音克隆
 * 这类「本次没有副产物」的执行会把画布直接炸掉——资产已经落库，卡片却永远不显示。
 * 统一在这里收口：补丁里值为 undefined 或 null 的键按「删除该键」处理，正好对上
 * `updateResult(null)` 文档写的清空语义。
 */
export function mergeShapeMeta(
  current: Record<string, unknown> | NodeMetaPatch | undefined,
  patch: Record<string, unknown> | NodeMetaPatch | undefined
): NodeCardShape['meta'] {
  const next: Record<string, unknown> = { ...(current ?? {}) }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined || value === null) delete next[key]
    else next[key] = value
  }
  return next as NodeCardShape['meta']
}

/** 按项影子编辑器：并发循环项复用同一套循环体定义卡，运行态（exec/nodeRun/nodeResult/媒体）
 *  若直接写活卡会互相覆盖（静默窃取/静音对方输出）。此代理把「循环体节点」的读写路由到
 *  本项独立的影子层，定义卡只保留用户静态输入；产物/泳道等非循环体形状仍走真实画布。
 *  顺序执行（无影子）时行为与真实编辑器完全一致，守功能零变更。 */
interface ShadowState {
  props: Partial<NodeCardProps>
  meta: Record<string, unknown>
}
export function createShadowEditor(
  real: Editor,
  shadow: Map<string, ShadowState>,
  bodyIds: Set<string>
): Editor {
  const overlay = (id: TLShapeId): unknown => {
    const base = real.getShape(id)
    const entry = shadow.get(id)
    if (!base || !entry) return base
    const shape = base as NodeCardShape
    return {
      ...shape,
      props: { ...shape.props, ...entry.props },
      meta: { ...shape.meta, ...entry.meta }
    }
  }
  const writeShadow = (patch: {
    id: TLShapeId
    props?: Partial<NodeCardProps>
    meta?: Record<string, unknown>
  }): void => {
    const entry = shadow.get(patch.id) ?? { props: {}, meta: {} }
    if (patch.props) entry.props = { ...entry.props, ...patch.props }
    if (patch.meta) entry.meta = { ...entry.meta, ...patch.meta }
    shadow.set(patch.id, entry)
  }
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'getShape') return (id: TLShapeId) => overlay(id)
      if (prop === 'updateShape')
        return (patch: {
          id: TLShapeId
          props?: Partial<NodeCardProps>
          meta?: Record<string, unknown>
        }) => {
          if (bodyIds.has(patch.id)) writeShadow(patch)
          else target.updateShape(patch as Parameters<Editor['updateShape']>[0])
        }
      if (prop === 'updateShapes')
        return (
          patches: Array<{
            id: TLShapeId
            props?: Partial<NodeCardProps>
            meta?: Record<string, unknown>
          }>
        ) => {
          const realPatches = patches.filter((patch) => {
            if (bodyIds.has(patch.id)) {
              writeShadow(patch)
              return false
            }
            return true
          })
          if (realPatches.length > 0)
            target.updateShapes(realPatches as Parameters<Editor['updateShapes']>[0])
        }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  }) as Editor
}

function writeRunRecord(ctx: WorkflowContext, id: TLShapeId, record: NodeRunRecord): void {
  if (ctx.ownsNode && !ctx.ownsNode()) return
  const { editor } = ctx
  const current = editor.getShape<NodeCardShape>(id)
  editor.updateShape({
    id,
    type: 'node-card',
    // tldraw meta 只接受 JSON 值；序列化同时确保审计记录不会带入不可持久化对象。
    meta: { ...(current?.meta ?? {}), nodeRun: JSON.parse(JSON.stringify(record)) }
  })
}

function nodeDiagnosticRedactions(shape: NodeCardShape | undefined): string[] {
  if (!shape) return []
  let config: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(shape.props.config || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      config = parsed as Record<string, unknown>
    }
  } catch {
    // A malformed config should not prevent the actual run from being diagnosed.
  }
  return [
    shape.props.text,
    ...Object.entries(config)
      .filter(([key, value]) => /text|prompt|voice.?id/i.test(key) && typeof value === 'string')
      .map(([, value]) => value as string)
  ].filter((value): value is string => typeof value === 'string' && value.length >= 3)
}

/** 节点终态的稳定错误分类：契约类失败归 INPUT_INVALID，能力缺失归 CAPABILITY_UNAVAILABLE，其余不猜语义留给网关边界。 */
function nodeTerminalError(
  phase: NodeRunPhase | undefined
):
  | { code: 'INPUT_INVALID'; category: 'input'; retryable: false }
  | { code: 'CAPABILITY_UNAVAILABLE'; category: 'capability'; retryable: false }
  | { code: 'UNKNOWN'; category: 'unknown'; retryable: false } {
  if (phase === 'input' || phase === 'output') {
    return { code: 'INPUT_INVALID', category: 'input', retryable: false }
  }
  if (phase === 'capability') {
    return { code: 'CAPABILITY_UNAVAILABLE', category: 'capability', retryable: false }
  }
  return { code: 'UNKNOWN', category: 'unknown', retryable: false }
}

function finishRunRecord(
  ctx: WorkflowContext,
  node: CanvasNode,
  id: TLShapeId,
  record: NodeRunRecord,
  status: Exclude<NodeRunStatus, 'running'>,
  detail: Pick<NodeRunRecord, 'outputPorts' | 'error'> = {}
): void {
  const current = ctx.editor.getShape<NodeCardShape>(id)
  if (ctx.ownsNode && !ctx.ownsNode()) return
  const privateValues = nodeDiagnosticRedactions(current)
  const finishedAt = Date.now()
  const finalRecord: NodeRunRecord = {
    ...record,
    status,
    finishedAt,
    durationMs: finishedAt - record.startedAt,
    ...detail,
    ...(detail.error
      ? {
          error: {
            ...detail.error,
            reason: redactDiagnosticText(detail.error.reason, 500, privateValues)
          }
        }
      : {})
  }
  if (status === 'success') delete finalRecord.requiresResultCheck
  if (finalRecord.requiresResultCheck && !ctx.isolated && !ctx.batch) {
    const store = useEngineStore.getState()
    const already = store.errors.some((e) => e.nodeId === node.id)
    if (already) {
      useEngineStore.setState({ errors: store.errors.map((e) =>
        e.nodeId === node.id ? { ...e, kind: 'review' as const } : e) })
    }
  }
  ctx.editor.updateShape({
    id,
    type: 'node-card',
    meta: {
      ...(current?.meta ?? {}),
      nodeRun: JSON.parse(JSON.stringify(finalRecord))
    }
  })
  // 运行历史按项 runId 去重、追加安全：并发影子隔离 live 运行态，但审计历史仍写真实卡，
  // 供资产中心按镜头精确回溯（同步读改写，单线程下并发各项不互覆盖）。
  const historyEditor = ctx.realEditor ?? ctx.editor
  const realCurrent = historyEditor.getShape<NodeCardShape>(id)
  historyEditor.updateShape({
    id,
    type: 'node-card',
    meta: mergeShapeMeta(realCurrent?.meta, {
      nodeRunHistory: JSON.parse(
        JSON.stringify(appendNodeRunHistory(realCurrent?.meta?.nodeRunHistory, finalRecord))
      )
    })
  })
  // L01：唯一终态结构化事件由公共执行器拥有；各功能执行器不重复发终态。
  const terminalEvent =
    status === 'success'
      ? 'node.completed'
      : status === 'failed'
        ? 'node.failed'
        : status === 'cancelled'
          ? 'node.cancelled'
          : 'node.skipped'
  emitDiagnosticsEvent(
    diagnosticsProducer.build(
      terminalEvent,
      undefined,
      status === 'success'
        ? '节点执行完成'
        : status === 'failed'
          ? '节点执行失败'
          : status === 'cancelled'
            ? '节点执行已取消'
            : '节点执行已跳过',
      {
        traceId: ctx.traceId,
        spanId: record.nodeExecutionId,
        parentSpanId: ctx.workflowSpanId,
        runId: record.runId,
        nodeExecutionId: record.nodeExecutionId,
        projectId: ctx.projectId,
        nodeId: node.id,
        nodeType: node.type,
        batchId: ctx.batch?.batchId,
        itemId: ctx.batch?.itemId
      },
      {
        status,
        durationMs: finalRecord.durationMs,
        ...(detail.error ? { normalizedError: nodeTerminalError(detail.error.phase) } : {}),
        ...(status === 'skipped' && detail.error?.reason
          ? { attributes: { reason: detail.error.reason } }
          : {}),
        privateValues
      }
    )
  )
  // A successful leaf request has already been measured (video: main receipt).
  // Keep the old node-duration path only for unrelated local operations.
  if (status === 'success' && current && record.estimateFeatures &&
      !isGenerationOperation(current.props.nodeType) && !record.estimateOperation) {
    try {
      const sampleId = timingSampleKey(record, id)
      void window.api.workspace
        .recordGenerationTiming({
          sampleId,
          operation: current.props.nodeType,
          providerKey: record.estimateProviderKey ?? 'default',
          modelKey: record.estimateModelKey ?? current.props.nodeType,
          ...record.estimateFeatures,
          durationMs: finalRecord.durationMs ?? 0,
          recordedAt: finishedAt
        })
        .catch(() => undefined)
    } catch {
      // Timing telemetry cannot affect a completed node run.
    }
  }
}

/** recordRunTrace 附带的结构化生命周期事件（注册表内事件名）。 */
interface TraceLifecycle {
  name: string
  status?: DiagnosticsStatus
  attributes?: Record<string, unknown>
}

/** 节点级诊断上下文：node span 复用 nodeExecutionId，父 span 为工作流级。 */
function nodeTraceContext(
  ctx: WorkflowContext,
  node: CanvasNode,
  record: NodeRunRecord
): {
  traceId?: string
  spanId?: string
  parentSpanId?: string
  runId?: string
  nodeExecutionId?: string
  projectId?: string
  nodeId?: string
  nodeType?: string
  taskId?: string
  batchId?: string
  itemId?: string
} {
  return {
    traceId: ctx.traceId,
    spanId: record.nodeExecutionId,
    parentSpanId: ctx.workflowSpanId,
    runId: record.runId,
    nodeExecutionId: record.nodeExecutionId,
    projectId: ctx.projectId,
    nodeId: node.id,
    nodeType: node.type,
    taskId: ctx.taskId,
    batchId: ctx.batch?.batchId,
    itemId: ctx.batch?.itemId
  }
}

/** Persist every diagnostic event locally and mirror it to electron-log without blocking execution. */
function recordRunTrace(
  ctx: WorkflowContext,
  node: CanvasNode,
  record: NodeRunRecord,
  phase: NodeRunPhase,
  level: 'info' | 'error',
  message: string,
  lifecycle?: TraceLifecycle
): void {
  const safeMessage = redactDiagnosticText(
    message,
    500,
    nodeDiagnosticRedactions(ctx.editor.getShape<NodeCardShape>(node.id as TLShapeId))
  )
  record.trace = appendNodeRunTrace(record, phase, level, safeMessage).trace
  writeRunRecord(ctx, node.id as TLShapeId, record)
  emitDiagnosticsEvent(
    diagnosticsProducer.build(
      lifecycle?.name ?? 'node.stage',
      level,
      safeMessage,
      nodeTraceContext(ctx, node, record),
      {
        ...(lifecycle?.status ? { status: lifecycle.status } : {}),
        ...(lifecycle?.attributes ? { attributes: lifecycle.attributes } : {})
      }
    )
  )
  try {
    const report = typeof window !== 'undefined' ? window.api?.reportNodeRunEvent : undefined
    if (typeof report !== 'function') return
    void report({
      projectId: ctx.projectId,
      nodeId: node.id,
      nodeType: node.type,
      runId: record.runId,
      phase,
      level,
      message: safeMessage
    }).catch(() => undefined)
  } catch {
    // Diagnostics must never interrupt the node execution path.
  }
}

/**
 * 取出节点声明中自注册的执行器并调用。执行器拿到的 NodeExecutionContext 把
 * 写回持久化状态的入口收敛为 updateProps / updateResult，运行器据此读取最新
 * shape 并统一投影输出，避免执行器各自缓存或猜测端口输出。
 */
async function invokeExecutor(
  ctx: WorkflowContext,
  node: CanvasNode,
  shape: NodeCardShape,
  inputs: NodeExecutionContext['inputs'],
  runSubflow: (request: SubflowRequest) => Promise<Record<string, ContractOutputs>>,
  record: NodeRunRecord,
  temporaryText?: string,
  stageBody?: (text:string)=>void
): Promise<NodeExecutionResult> {
  const spec = getNodeType(node.type)
  if (!spec?.executor) return { status: 'failed', reason: `未实现节点类型：${node.type}` }

  const id = shape.id
  const recipeWrites: Array<Promise<boolean>> = []
  let previousChatWrite = shape.props.text
  let chatChanged = false
  let submittedRecipe: { prompt: string; paramsJson: string } | undefined
  const outgoing = (executionPlan(ctx).outgoing.get(node.id) ?? [])
    .map((e) => ({ nodeId: e.to.nodeId, fromPortId: e.from.portId, toPortId: e.to.portId }))
  const persistArtifactRecipe = (artifact: ProducedArtifact): void => {
    if (typeof window.api?.saveArtifactRecipe === 'function') {
      recipeWrites.push(
        window.api
          .saveArtifactRecipe({
            projectId: ctx.projectId,
            mediaId: artifact.mediaId,
            runId: record.runId,
            producerNodeId: node.id,
            nodeType: node.type,
            contractVersion: node.contractVersion,
            fullPrompt:
              submittedRecipe?.prompt ??
              (node.content.kind === 'text' ? node.content.text : shape.props.text),
            paramsJson: submittedRecipe?.paramsJson ?? recipeParams(shape.props.config),
            modelKey: record.target?.modelId,
            providerId: record.target?.providerId,
            // P1-B：生成来源保存/失败的诊断事件用真实 trace 关联，不再标记 correlationMissing。
            ...(record.traceId ? { traceId: record.traceId } : {}),
            inputMediaIds: [
              ...new Set(
                Array.from(inputs.values()).flatMap((packets) =>
                  packets.flatMap((packet) =>
                    'mediaId' in packet.value ? [packet.value.mediaId] : []
                  )
                )
              )
            ],
            createdAt: Date.now()
          })
          .then(
            (saved) => saved.ok,
            () => false
          )
      )
    }
  }
  let gridDelivered = false
  // Bind the extra purchase to the live canvas and to this execution, not a setting supplied by CLI/MCP.
  const confirmExtraChat = node.type === 'ai-process' && !ctx.command && !ctx.itemRunId && !ctx.compositeRunContext &&
    ctx.chargeConfirmationNodeId === node.id && useAppStore.getState().currentProject?.id === ctx.projectId
  const original = confirmExtraChat ? currentNodeFingerprint(ctx.editor, shape) : undefined
  const nodeCtx: NodeExecutionContext = {
    onChatReceipt: code => ctx.onKnownOutcome?.(code),
    ...(confirmExtraChat ? { confirmCompletedChatRegeneration: async ({ attempt, providerId, modelId }) => {
      const current = (): boolean => {
        const latest = ctx.editor.getShape<NodeCardShape>(id)
        // A detached editor is the original snapshot, not a new live canvas even
        // after the user reopens the same project. The old turn cannot authorize
        // another paid request against that shadow.
        return !ctx.token.cancelled && !ctx.backgroundGenerationDetached?.() &&
          (!ctx.ownsNode || ctx.ownsNode()) &&
          useAppStore.getState().currentProject?.id === ctx.projectId && !!latest &&
          latest.props.config === shape.props.config && currentNodeFingerprint(ctx.editor, latest) === original &&
          readNodeRunRecord(latest.meta.nodeRun)?.nodeExecutionId === record.nodeExecutionId
      }
      if (!current()) return false
      const allowed = await useConfirmStore.getState().confirm({
        title: '重新生成这一次？', message: '原请求已完整结束，但结果格式无效。使用 ' + providerId + ' / ' + modelId +
          ' 再发起 1 次，可能再次计费；这是本次运行的第 ' + attempt + ' 次尝试。', confirmText: '允许这一次', cancelText: '停止'
      }, stop => {
        const offCancel = ctx.token.onCancel(stop)
        const offProject = useAppStore.subscribe(state => {
          if (state.currentProject?.id !== ctx.projectId || ctx.backgroundGenerationDetached?.()) stop()
        })
        return () => { offCancel(); offProject() }
      })
      return allowed && current()
    } } : {}),
    handoffStandaloneHuman: ctx.handoffStandaloneHuman,
    executionId: record.nodeExecutionId,
    iteration: ctx.iteration,
    contextMaterial: ctx.contextMaterial,
    expectedAgentResume: ctx.expectedAgentResume,
    expectedMethodStart: ctx.expectedMethodStart,
    externalRootReceipt: ctx.externalRootReceipt,
    missingFrameImages: ids => missingFrameImages(ctx.projectId, ids),
    resolveHumanTaskMedia: async (kind, mediaId) => {
      const response = await window.api.listMedia(ctx.projectId)
      const media = response.ok
        ? response.data.find((asset) => asset.id === mediaId && asset.kind === kind)
        : undefined
      return media ? { kind, mediaId, mediaPath: media.path, mime: media.mime } : null
    },
    node,
    shape,
    inputs,
    projectId: ctx.projectId,
    runId: ctx.runId,
    // 手动/受控发布已有独立请求 ID；整图/选区的 runId 只能用于归组，不能共用作 Agent 主键。
    ...((!ctx.isolated || ctx.itemRunId) && (node.type === 'agent' || node.type === 'ai-review')
      ? { agentRequestId: crypto.randomUUID() } : {}),
    ...(ctx.command
      ? {
          flowCommand: {
            projectId: ctx.projectId,
            commandId: ctx.command.grant.command.commandId,
            leaseId: ctx.command.grant.leaseId
          },
          ...humanTaskContext(ctx.command.grant),
          ...(ctx.command.grant.command.envelope
            ? { executionEnvelope: ctx.command.grant.command.envelope }
            : {})
        }
      : {}),
    providers: ctx.providers,
    signal: ctx.token,
    diagnostics: {
      traceId: ctx.traceId,
      nodeExecutionId: record.nodeExecutionId ?? '',
      taskId: ctx.command?.grant.command.taskId,
      spanId: record.nodeExecutionId ?? '',
      parentSpanId: ctx.workflowSpanId,
      batchId: ctx.batch?.batchId,
      itemId: ctx.batch?.itemId
    },
    trace: (phase, level, message) => recordRunTrace(ctx, node, record, phase, level, message),
    setDiagnosticTarget: (target) => {
      record.target = target
      writeRunRecord(ctx, id, record)
    },
    gateway: recipeGateway(withExternalRunGateway(executionGateway(ctx.token, ctx.projectId, ctx.onRemoteSubmission, (code, imageReceipt, savedPrefix) => {
      if (code === 'GENERATION_QUEUE_CANCELLED' && !ctx.token.cancelled) ctx.checkDispatch?.(true)
      ctx.onKnownOutcome?.(code, imageReceipt && node.type === 'image-gen' ? node.id : undefined, savedPrefix)
    }, ctx.ownsNode, ctx.checkDispatch, {
      providers: ctx.providers,
      nodeExecutionId: record.nodeExecutionId,
      sourceDurationSec: record.estimateFeatures?.sourceDurationSec,
      start: (route, startedAt) => {
        // Sequential image requests share one progress bar, but have distinct samples.
        if (record.estimateStartedAt !== undefined) return
        record.estimateStartedAt = startedAt
        record.estimateOperation = route.operation
        record.estimateProviderKey = route.providerKey
        record.estimateModelKey = route.modelKey
        record.estimateFeatures = route.features
        writeRunRecord(ctx, id, record)
        const key = generationEstimateKey(id, record.nodeExecutionId ?? record.runId, startedAt, route.operation)
        // This lookup is bounded, shared with the overlay and never delays the supplier.
        // Ignore late reads after cancellation, replacement, deletion or a terminal update.
        void dispatchedGenerationEstimate(ctx.editor, key, route, startedAt).then((durationMs) => {
          if (ctx.token.cancelled || (ctx.ownsNode && !ctx.ownsNode())) return
          const current = ctx.editor.getShape<NodeCardShape>(id)
          const running = readNodeRunRecord(current?.meta.nodeRun)
          if (current?.props.exec !== 'running' || running?.status !== 'running' ||
              running.nodeExecutionId !== record.nodeExecutionId ||
              running.estimateStartedAt !== startedAt || running.runId !== record.runId) return
          record.estimateDurationMs = durationMs
          writeRunRecord(ctx, id, { ...running, estimateDurationMs: durationMs })
        }).catch(() => undefined)
      }
    }, ctx.compositeRunContext, ctx.recoveryOnlyImageNode === node.id), ctx.externalTaskId), (request) => {
      submittedRecipe = request
    }),
    runCode: (source, args) => runCodeTransform(source, args),
    waitForResume: () => waitForResume(ctx.token),
    // 宿主已按 itemRunId 影子隔离循环体运行态/输出/资源，声明支持并行循环项；
    // 实际并发数由循环节点 concurrency 配置（1–4）经 shared 迭代器有界池控制。
    parallelItems: true,
    outgoing,
    updateProps: (patch) => {
      if (ctx.token.cancelled || (ctx.ownsNode && !ctx.ownsNode())) return
      if (temporaryText !== undefined && Object.keys(patch).every((key) => key === 'text')) return
      const violation = operationPatchViolation(node.type, patch)
      if (violation) throw new Error(violation)
      if(stageBody && typeof patch.text==='string') {
        stageBody(patch.text)
        const rest={...patch}
        delete rest.text
        if(Object.keys(rest).length) ctx.editor.updateShape({id,type:'node-card',props:rest})
        return
      }
      if (node.type === 'chat' && typeof patch.text === 'string') {
        const current = ctx.editor.getShape<NodeCardShape>(id)
        if (!current || chatChanged) return
        const merged = mergeChatReply(current.props.text, previousChatWrite, patch.text)
        if (merged === null) {
          chatChanged = true
          return
        }
        previousChatWrite = patch.text
        patch = { ...patch, text: merged }
      }
      ctx.editor.updateShape({ id, type: 'node-card', props: patch })
    },
    updateResult: (result) => {
      if (ctx.token.cancelled || (ctx.ownsNode && !ctx.ownsNode())) return
      const current = ctx.editor.getShape<NodeCardShape>(id)
      ctx.editor.updateShape({
        id,
        type: 'node-card',
        meta: mergeShapeMeta(current?.meta, { nodeResult: result })
      })
    },
    updateMeta: (patch) => {
      if (ctx.token.cancelled || (ctx.ownsNode && !ctx.ownsNode())) return
      const current = ctx.editor.getShape<NodeCardShape>(id)
      ctx.editor.updateShape({
        id,
        type: 'node-card',
        meta: mergeShapeMeta(current?.meta, patch)
      })
    },
    emitArtifact: (artifact) => {
      persistArtifactRecipe(artifact)
      if (ctx.token.cancelled || (ctx.ownsNode && !ctx.ownsNode())) return
      const current = ctx.editor.getShape<NodeCardShape>(id) ?? shape
      // Agent commands publish from their committed fixed version. Adding an
      // artifact before receipt commit would change the admitted semantic graph.
      if (ctx.command) return
      // An original-only read may return a paid image already visible on this canvas.
      // Keep its ID, placement and external links. A newly recovered suffix still emits.
      if (ctx.recoveryOnlyImageNode === node.id && ctx.projection?.retainOriginalImage(node.id, artifact)) return
      // 循环项产物落进该项分支：挂在生图快照卡右侧，溯源指向生图快照。
      const lane = ctx.iterationLane
      const genShape = lane ? ctx.editor.getShape<NodeCardShape>(lane.genCardId) : undefined
      if (lane && !ownsLane(genShape, lane.loopId, lane.runId)) return
      if (lane && genShape) {
        const siblings = ctx.editor
          .getCurrentPageShapes()
          .filter(
            (candidate) =>
              candidate.type === 'node-card' &&
              (candidate.meta as Record<string, unknown> | undefined)?.iterationLaneLoopId ===
                lane.loopId &&
              (candidate.meta as Record<string, unknown> | undefined)?.iterationLaneIndex ===
                lane.index &&
              (candidate.meta as Record<string, unknown> | undefined)?.artifactProducerId ===
                lane.genCardId
          ).length
        const position = iterationLaneArtifactPosition(genShape, siblings)
        ctx.editor.run(() =>
          materializeArtifact(ctx.editor, current, artifact, ctx.runId, {
            position,
            producerId: lane.genCardId,
            producerPortId: artifact.portId,
            extraMeta: {
              iterationLaneLoopId: lane.loopId,
              iterationLaneRunId: lane.runId,
              iterationLaneIndex: lane.index,
              artifactOriginNodeId: node.id,
              artifactOriginPortId: artifact.portId
            }
          })
        )
        return
      }
      // 同一次执行中的多个产物需要作为同一个撤销单元落到画布，保持操作可逆。
      ctx.editor.run(() => materializeArtifact(ctx.editor, current, artifact, ctx.runId))
    },
    emitArtifactGrid: (artifacts, columns) => {
      if (gridDelivered || ctx.token.cancelled || (ctx.ownsNode && !ctx.ownsNode())) return
      gridDelivered = true
      // Commands persist receipts before visuals; iterations own lane placement.
      if (ctx.command || ctx.iterationLane) {
        for (const artifact of artifacts) nodeCtx.emitArtifact?.(artifact)
        return
      }
      for (const artifact of artifacts) persistArtifactRecipe(artifact)
      materializeArtifactGrid(ctx.editor, shape, artifacts, columns, ctx.runId)
    },
    runSubflow,
    runComposite: (request) =>
      runCompositeIsolated(ctx.editor, ctx.projectId, ctx.providers, {
        ...request,
        ...ctx.compositeResume,
        ...ctx.command?.grant.compositeResume,
        // A coordinator owns the wait through the admitted command's run ID,
        // not the generic editor execution ID or the coordinator task ID.
        parentCommandRunId: ctx.command?.grant.runId,
        onRemoteSubmission: ctx.onRemoteSubmission,
        onKnownOutcome: ctx.onKnownOutcome,
        signal: ctx.token
      }),
    compositeRunContext: ctx.compositeRunContext,
    resolveCompositeManifest: async (ref) => {
      // A subtree preflight already pinned each exact version against the repository.
      // Do not consult an arbitrary meta cache, or re-fetch each repeated instance.
      const versions = ctx.compositeRunContext?.preflightVersions
      const key = compositeVersionKey(ref.capabilityId, ref.version)
      if (versions?.has(key)) {
        const record = versions.get(key)
        return record && (ref.contentHash === undefined || record.contentHash === ref.contentHash)
          ? record.manifest : null
      }
      const result = await window.api.composite.versionGet({
        capabilityId: ref.capabilityId,
        version: ref.version
      })
      if (!result.ok || !result.data) return null
      if (ref.contentHash !== undefined && result.data.contentHash !== ref.contentHash) return null
      return result.data.manifest
    },
    restoreSubflowInputs: (request) => restoreSubflowStaticInputs(ctx, request)
  }
  let loop: WorkflowContext | undefined
  if (node.type === 'iterate') {
    const plan = executionPlan(ctx)
    const body = plan.bodies.get(node.id)
    if (!plan.order || plan.invalidScope)
      return { status: 'failed', diagnosticPhase: 'input', reason: plan.invalidScope ?? '循环体存在循环依赖' }
    if (body?.external.some(({ from }) => !ctx.outputs.get(from.nodeId)?.[from.portId]))
      return { status: 'failed', diagnosticPhase: 'input', reason: '循环体的外部输入尚未就绪，请先运行上游节点' }
    nodeCtx.frameGeneratorIds = outgoing
      .filter(e => e.fromPortId === 'out-item' && e.toPortId === 'in-prompt' && plan.byId.get(e.nodeId)?.type === 'image-gen')
      .map(e => e.nodeId)
    nodeCtx.bodyFingerprint = iterationBodyFingerprint(plan, node.id, ctx.outputs)
    const invocation: WorkflowContext = {
      ...ctx, plan, projection: undefined, subflowBaseInputs: new Map()
    }
    loop = invocation
    nodeCtx.runSubflow = (request) => runSubflowForIterate(invocation, runSubflow, request)
    nodeCtx.restoreSubflowInputs = (request) => restoreSubflowStaticInputs(invocation, request)
    nodeCtx.prepareIteration = (slots) => {
      // 只在账本校验通过且本次确有待运行项时投影。嵌套子项继续沿用父项的产物落点。
      if (ctx.command || ctx.itemRunId || !body || !slots.some((slot) => slot.runId)) return
      invocation.projection = prepareIterationProjection(
        ctx.editor, shape, slots, body.order.map((id) => plan.byId.get(id)!)
      )
      const updates = body.order.flatMap((bodyId) => {
        const template = ctx.editor.getShape<NodeCardShape>(bodyId as TLShapeId)
        if (!template || isDocumentOutputNode(template.props.nodeType)) return []
        return [{
          id: template.id,
          type: 'node-card' as const,
          props: { mediaId: '', mediaPath: '', mediaMime: '' },
          meta: mergeShapeMeta(template.meta, { nodeRun: undefined, nodeResult: undefined })
        }]
      })
      if (updates.length) ctx.editor.updateShapes(updates)
    }
  }
  let outcome: NodeExecutionResult
  try {
    outcome = await spec.executor(nodeCtx)
  } catch (error) {
    await Promise.all(recipeWrites)
    throw error
  } finally {
    loop?.projection?.finish()
  }
  if ((await Promise.all(recipeWrites)).some((saved) => !saved))
    throw new Error('生成来源保存失败；素材已保留，请勿重复生成')
  if (chatChanged) return { status: 'failed', reason: '原对话已修改或删除，未覆盖新内容' }
  return outcome
}

/**
 * 收集某个节点的输入。非循环体节点只用图上真实连线收集；循环体入口则把
 * iterate.out-item 代表的当前项注入其被连接的具体输入端口。注入也走统一的
 * 契约校验，因此不会再把所有节点强行假定为 in-json。
 */
interface IterationItemInjection {
  item: Record<string, unknown>
  iterationNodeId: string
  targetPortId: string
}

async function collectNodeInputs(
  ctx: WorkflowContext,
  node: CanvasNode,
  injection?: IterationItemInjection
): Promise<ReturnType<typeof collectContractInputs>> {
  if (ctx.command) {
    return collectContractInputs(node, [], new Map(), {
      injections: commandInputInjections(ctx.command.grant, Date.now())
    })
  }
  if (ctx.compositeResumeInputs !== undefined) {
    const injections = ctx.compositeResumeInputs.flatMap((input) => {
      const port = portsOf(node).in.find((candidate) => candidate.id === input.portId)
      if (!port) return []
      return [{
        portId: input.portId,
        packet: {
          type: input.value.kind,
          value: input.value,
          ...(input.value.kind === 'json' ? { schema: { id: 'json.any', version: 1 } } : {}),
          source: { nodeId: 'composite:resume', portId: 'out-any', runId: ctx.runId },
          createdAt: Date.now()
        }
      }]
    })
    return collectContractInputs(node, [], new Map(), {
      injections,
      skippedNodes: ctx.skippedNodes,
      deferRequiredInputs: node.type === 'composite'
    })
  }
  if (!injection) {
    return collectContractInputs(node, executionPlan(ctx).incoming.get(node.id) ?? [], ctx.outputs, {
      sourceNodes: executionPlan(ctx).byId,
      skippedNodes: ctx.skippedNodes,
      deferRequiredInputs: node.type === 'composite'
    })
  }
  const controlEdges = (executionPlan(ctx).incoming.get(node.id) ?? []).filter(
    (edge) =>
      edge.from.nodeId === injection.iterationNodeId &&
      edge.from.portId === 'out-item' &&
      edge.to.nodeId === node.id &&
      edge.to.portId === injection.targetPortId
  )
  const targetType =
    node.ports.find((port) => port.dir === 'in' && port.id === injection.targetPortId)?.type ??
    getNodeType(node.type)?.ports.in.find((port) => port.id === injection.targetPortId)?.type
  if (node.type === 'image-gen' && injection.targetPortId === 'in-prompt' && injection.item.kind === FRAME_ITEM_KIND) {
    const incoming = executionPlan(ctx).incoming.get(node.id) ?? []
    const collected = (injections: ContractInputInjection[]): CollectedContractInputs => collectContractInputs(node, incoming, ctx.outputs, {
      sourceNodes: executionPlan(ctx).byId, skippedNodes: ctx.skippedNodes,
      ignoreEdgeIds: controlEdges.map(edge => edge.id), injections
    })
    try {
      const plan = executionPlan(ctx)
      const boardSource = (plan.incoming.get(injection.iterationNodeId) ?? []).find(edge =>
        edge.to.portId === 'in-list' && edge.from.portId === 'out-items' && plan.byId.get(edge.from.nodeId)?.type === 'storyboard')
      if (!boardSource) throw new Error('镜头参考图需要来自当前分镜板的逐镜首帧端口')
      const board = ctx.editor.getShape<NodeCardShape>(boardSource.from.nodeId as TLShapeId)
      const refsByShot = board?.meta.storyboardFrameRefs as Record<string, unknown> | undefined
      const shotId = String(injection.item.id)
      const approved = refsByShot && Object.hasOwn(refsByShot, shotId) ? refsByShot[shotId] : []
      if (!board || stableInputJson(approved) !== stableInputJson(injection.item.references))
        throw new Error('本镜参考图已变化，请重新运行分镜板')
      const config = JSON.parse(String(node.params.config || '{}')) as { count?: unknown }
      if (config.count !== undefined && Number(config.count) !== 1)
        throw new Error('逐镜首帧每镜只生成一张，请把生图张数设为 1')
      if (incoming.some(edge => edge.to.portId === 'in-images')) throw new Error('逐镜首帧只接收本镜绑定的参考图；请移除额外参考图连线')
      const references = injection.item.references
      const catalog = Array.isArray(references) && references.length > 0 ? await window.api.listMedia(ctx.projectId) : null
      if (catalog && !catalog.ok) throw new Error('无法读取当前项目参考图')
      return collected(firstFrameInjections(injection.item, ctx.projectId, catalog?.ok ? catalog.data : [],
        { nodeId: injection.iterationNodeId, portId: 'out-item', runId: ctx.runId }, Date.now()))
    } catch (error) {
      const invalid = collected([])
      invalid.errors.push(error instanceof Error ? error.message : '镜头参考图无效')
      return invalid
    }
  }
  const { kind, mediaId } = injection.item
  const mediaCandidate = typeof mediaId === 'string' &&
    (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'file') &&
    (targetType === kind || targetType === 'any' || targetType === undefined)
  const media = mediaCandidate ? await window.api.listMedia(ctx.projectId) : undefined
  const value = iterationItemValue(
    injection.item,
    targetType,
    media?.ok ? { projectId: ctx.projectId, assets: media.data } : undefined
  )
  return collectContractInputs(node, executionPlan(ctx).incoming.get(node.id) ?? [], ctx.outputs, {
    sourceNodes: executionPlan(ctx).byId,
    skippedNodes: ctx.skippedNodes,
    deferRequiredInputs: node.type === 'composite',
    ignoreEdgeIds: controlEdges.map((edge) => edge.id),
    injections: [
      {
        portId: injection.targetPortId,
        packet: {
          type: value.kind,
          value,
          ...(value.kind === 'json' ? { schema: { id: 'json.any', version: 1 } } : {}),
          ...(value.kind === 'camera' ? { schema: { id: 'previs.camera', version: 1 } } : {}),
          source: {
            nodeId: injection.iterationNodeId,
            portId: 'out-item',
            runId: ctx.runId
          },
          createdAt: Date.now()
        }
      }
    ]
  })
}

/**
 * 对单个节点执行一次并登记输出。返回执行状态；失败时不抛错，错误写入 store.errors。
 * 供主工作流循环和循环体子流程共用。
 */
const remoteNodeTypes = new Set([
  'image-gen',
  'image-edit',
  'video',
  'chat',
  'ai-process',
  'speech',
  'tts',
  'voice-design',
  'script'
])
function nodeGenerationWorkload(node: CanvasNode): import('./resource-queue').GenerationWorkload | undefined {
  switch (node.type) {
    case 'image-gen': case 'image-edit': return 'image'
    case 'speech': case 'tts': case 'asr-subtitle': case 'voice-design': return 'audio'
    case 'chat': case 'ai-process': case 'script': return 'ai'
    case 'video': return 'video'
    default: return undefined
  }
}
// Only data-producing standalone work can outlive this canvas. Control, human
// decisions and Pi host grants still require the original interactive project.
function transferableGeneration(node: CanvasNode): boolean {
  if (node.type === 'ai-process' || node.type === 'chat') {
    try {
      if (nodeAgentSettings(JSON.parse(String(node.params.config || '{}'))).piCapabilities) return false
    } catch { return false }
  }
  return Boolean(nodeGenerationWorkload(node)) || [
    'image-crop', 'image-split', 'video-frame', 'video-clip', 'video-depth',
    'video-clay', 'timeline', 'sound-adjust', 'silence-trim', 'vocal-separate', 'video-audio'
  ].includes(node.type)
}

function nodeResource(node: CanvasNode, projectId: string): string {
  if (node.type === 'speech') {
    const speech = parseSpeechConfig(String(node.params.config ?? ''))
    if (speech.backend === 'indextts') return speech.localDevice === 'cuda' ? 'gpu' : 'local'
  }
  if (node.type === 'agent') return `agent:${node.id}`
  if (node.type === 'iterate') return `iterate:${node.id}`
  // 编排父只保留身份占用；其子节点独立竞争真实的 local/media/provider 配额。
  if (node.type === 'composite') return `composite:${JSON.stringify([projectId, node.id])}`
  if (node.type === 'asr-subtitle') {
    return parseAsrSubtitleConfig(String(node.params.config ?? '')).backend === 'volc-flash' ? 'provider' : 'local'
  }
  if (node.type === 'video-depth' || node.type === 'video-clay') return 'gpu'
  if (remoteNodeTypes.has(node.type)) {
    return 'provider'
  }
  if (node.type === 'silence-trim' ||
      /image|video|audio|sound|vocal/.test(node.type)) return 'media'
  return 'local'
}

function agentNeedsDecisionModel(editor: Editor, node: CanvasNode): boolean {
  if (node.type !== 'agent' || getAgentModelBindingStatus(node.params.config) !== 'missing')
    return false
  const parsed = parseAgentConfig(node)
  if (parsed?.success && (parsed.data.executionMode === 'graph' || parsed.data.executionMode === 'fixed-order'))
    return false
  const shape = editor.getShape<NodeCardShape>(node.id as TLShapeId)
  try {
    const meta = shape?.meta as Record<string, unknown> | undefined
    const task = JSON.parse(String(meta?.agentTask ?? '{}'))
    return !['running', 'waiting', 'blocked'].includes(String(task.state ?? ''))
  } catch {
    return true
  }
}

type ScheduledNodeResult = NodeExecutionResult & { optionalSourceSkip?: boolean }

function compositeDeadlineExceeded(ctx: WorkflowContext): boolean {
  const deadline = ctx.compositeRunContext?.deadlineAt
  return deadline !== undefined && performance.now() >= deadline
}

function stopUnsentCompositeStep(): ScheduledNodeResult {
  return { status: 'skipped', reason: COMPOSITE_DISPATCH_STOPPED, dispatchStopped: true }
}

async function executeNodeOnce(
  ctx: WorkflowContext,
  node: CanvasNode,
  runSubflow: (request: SubflowRequest) => Promise<Record<string, ContractOutputs>>,
  injection?: IterationItemInjection
): Promise<ScheduledNodeResult> {
  if (ctx.token.cancelled) return { status: 'skipped', reason: '任务已取消', cancelled: true }
  const dispatchGate = ctx.compositeRunContext?.dispatchGate
  if (dispatchGate?.stopped) return stopUnsentCompositeStep()
  if (compositeDeadlineExceeded(ctx)) return { status: 'skipped', reason: '节点流执行超时，未启动该步骤' }
  if (nodeTests.has(nodeTestKey(ctx.projectId, node.id))) return { status: 'skipped', reason: '当前节点正在测试' }
  // 循环项资源键加 itemRunId 维度：各项复用同一套定义卡但彼此隔离，可并发不互判占。
  const ownsNode = ctx.lifetimes.get(node.id) ?? nodeLifetime(ctx.realEditor ?? ctx.editor, node.id)
  if (!ownsNode()) return { status: 'skipped', reason: '节点已删除或画布已切换' }
  // A human pause already owns this instance. Read the durable ledger instead of
  // trusting the old visual "skipped" status, and do not replace its run/outputs.
  // Approved resumes carry an explicit resumeRunId and are claimed by the main process.
  const current = node.type === 'composite'
    ? ctx.editor.getShape<NodeCardShape>(node.id as TLShapeId)
    : undefined
  const existingCompositeRunId = current?.meta?.compositeRunId
  if (
    current &&
    typeof existingCompositeRunId === 'string' && existingCompositeRunId &&
    readStoredNodeRunStatus(current.meta?.nodeRun) === 'skipped' &&
    !ctx.compositeResume?.resumeRunId && !ctx.command?.grant.compositeResume?.resumeRunId
  ) {
    const reply = await window.api.composite?.runGet(existingCompositeRunId).catch(() => null)
    const existing = reply?.ok
      ? reply.data as { run?: { status?: string; projectId?: string; instanceNodeId?: string }; waitingFor?: { state?: string } } | null
      : undefined
    if (ctx.token.cancelled || !ownsNode())
      return { status: 'skipped', reason: '已取消' }
    if (existing?.run?.status === 'waiting-input' && existing.run.projectId === ctx.projectId &&
        existing.run.instanceNodeId === node.id &&
        !['cancelled', 'expired'].includes(existing.waitingFor?.state ?? '')) {
      return { status: 'skipped', waiting: true, reason: '此节点流正在等待人工。请继续原运行，不要重新开始。' }
    }
    if (!reply?.ok && current.meta?.compositeWaiting) {
      // A visual hint without a ledger response is not proof of durable handoff.
      // Fail closed; never run the child a second time to find out.
      if (ctx.handoffStandaloneHuman) throw new Error('HUMAN_WAIT_UNVERIFIED')
      return { status: 'skipped', waiting: true, reason: '暂时无法确认人工等待状态，请稍后查看运行步骤。' }
    }
  }
  const resourceNodeId = ctx.itemRunId ? `${node.id}::${ctx.itemRunId}` : node.id
  const taskKey = `${ctx.projectId}/${resourceNodeId}`
  const resource = nodeResource(node, ctx.projectId)
  // Composite dispatch, iteration items and leased Flow commands own an explicit
  // admission/stop boundary. Do not insert a second phase into their fixed plan.
  const ownedPlan = ctx.compositeRunContext || ctx.itemRunId || ctx.command
  const connectionId = resource !== 'provider' || ownedPlan ? undefined : ctx.canvasLanes?.has(node.id)
    ? ctx.canvasLanes.get(node.id)
    : connectionLaneResolver(ctx.providers, executionGateway(ctx.token, ctx.projectId))(node)
  const pending = acquireNodeResource({
    projectId: ctx.projectId,
    nodeId: resourceNodeId,
    ownerNodeId: node.id,
    label: node.title || node.type,
    resource,
    connectionId,
    workload: nodeGenerationWorkload(node),
    stopsWorkflow: ctx.token === activeWorkflow,
    cancel: () => cancelRunControl(ctx.token, taskKey)
  })
  if (!pending) return { status: 'skipped', reason: '当前节点已在运行或排队' }
  // Each invocation owns its own lifetime; loop projections are invocation-scoped.
  let dispatchWasBlocked = false
  let hasDispatched = false
  // Check again at the real effect boundary. An executor may already hold a slot but
  // still be resolving its model or media configuration. Do not cancel sent work.
  ctx = {
    ...ctx,
    ownsNode,
    checkDispatch: (mayBill) => {
      if ((!dispatchGate?.stopped && !compositeDeadlineExceeded(ctx)) || (hasDispatched && !mayBill)) {
        hasDispatched = true
        return true
      }
      dispatchWasBlocked = true
      return false
    },
    dispatchWasBlocked: () => dispatchWasBlocked
  }
  queuedControls.set(taskKey, ctx.token)
  const stopQueued = dispatchGate?.onStop(() => {
    if (queuedControls.get(taskKey) !== ctx.token) return
    useResourceQueue.getState().tasks.find((task) => task.key === taskKey && task.status !== 'running')?.cancel()
  })
  emitWorkflowEvent('workflow.task_queued', '节点进入资源调度', ctx)
  if (node.type === 'video') {
    // An explicit empty task ID also suppresses the legacy config.taskId fallback.
    const card = ctx.editor.getShape<NodeCardShape>(node.id as TLShapeId)
    if (card) ctx.editor.updateShape({
      id: card.id, type: 'node-card',
      meta: { ...card.meta, videoTaskId: '', videoTaskOwner: null }
    })
  }
  setExec(ctx, node.id as TLShapeId, 'queued')
  const availabilityBridge: Partial<typeof window.api> | undefined = window.api
  const unavailable: IpcEnvelope<null> = { ok: false, error: { code: 'FLOW_AVAILABILITY_UNKNOWN', message: '暂时无法确认节点占用' } }
  const checkAvailability = (phase?: 'reserve' | 'admit' | 'release'): Promise<IpcEnvelope<null>> | undefined => availabilityBridge?.checkFlowNodeAvailability?.({
    ...(phase ? { queuedRun: { phase, runId: ctx.runId } } : {}),
    projectId: ctx.projectId, nodeId: node.id,
    ...(ctx.controlledRequestId ? { controlledRequestId: ctx.controlledRequestId } : {})
  }).catch(() => unavailable)
  // Do not detach a GUI input dialog. Use the same frozen upstream projections
  // as the executor and check actual missing ports, not the mere presence of a wire.
  const queuedAvailability = ctx.backgroundGenerationReady && availabilityBridge?.checkFlowNodeAvailability
    ? collectNodeInputs(ctx, node, injection).then(async (preview) => {
      const supplied = ctx.workflowInputs?.inputs ?? []
      const gaps = missingWorkflowPorts(node, ctx.initialProps.get(node.id)?.text ?? '',
        executionPlan(ctx).incoming.get(node.id) ?? [], preview.value, supplied)
      if (ctx.token.cancelled || preview.errors.length || preview.skippedRequiredPorts.length ||
          gaps.some((port) => !supplied.some((entry) => entry.nodeId === node.id && entry.portId === port.id) &&
            (port.required || !ctx.workflowInputs?.skippedPorts?.some((entry) => entry.nodeId === node.id && entry.portId === port.id))))
        return undefined
      const available = await checkAvailability('reserve')
      if (available?.ok && ownsNode() && !ctx.token.cancelled) ctx.backgroundGenerationReady?.()
      return available
    }).catch(() => unavailable) : undefined
  let consumed = false
  const abandon = (): void => {
    if (!consumed && queuedAvailability)
      void queuedAvailability.then((result) => result?.ok ? checkAvailability('release') : undefined)
  }
  const release = await pending
  stopQueued?.()
  if (queuedControls.get(taskKey) === ctx.token) queuedControls.delete(taskKey)
  if (!release) {
    abandon()
    emitWorkflowEvent(
      'workflow.task_cancelled',
      dispatchGate?.stopped ? '节点流停止派发，撤回排队节点' : '排队节点已取消',
      ctx
    )
    setExec(ctx, node.id as TLShapeId, 'cancelled')
    if (dispatchGate?.stopped) return stopUnsentCompositeStep()
    ctx.compositeRunContext?.onStepFailure?.('排队任务已取消', true)
    return { status: 'skipped', reason: '排队任务已取消', cancelled: true }
  }
  try {
    await waitForResume(ctx.token)
    if (ctx.token.cancelled) {
      setExec(ctx, node.id as TLShapeId, 'cancelled')
      return { status: 'skipped', reason: '任务已取消', cancelled: true }
    }
    emitWorkflowEvent('workflow.task_admitted', '节点取得资源额度', ctx)
    if (
      !ctx.command &&
      !ctx.itemRunId &&
      !ctx.compositeRunContext?.headless
    ) {
      const reserved = await queuedAvailability
      consumed = reserved?.ok === true
      const available = consumed ? await checkAvailability('admit') : reserved ?? await checkAvailability()
      if (ctx.token.cancelled) {
        setExec(ctx, node.id as TLShapeId, 'cancelled')
        return { status: 'skipped', reason: '任务已取消', cancelled: true }
      }
      if (available && !available.ok) {
        ctx.outputs.delete(node.id)
        ctx.skippedNodes.add(node.id)
        setExec(ctx, node.id as TLShapeId, node.exec.status)
        return {
          status: 'skipped',
          reason:
            'error' in available &&
            (available.error.code === 'FLOW_CONTROL_OCCUPIED' ||
              available.error.code === 'FLOW_NODE_OCCUPIED')
              ? '该节点由主 Agent 协调，请先停止对应流程'
              : 'error' in available && available.error.code === 'FLOW_REVIEW_NOT_READY'
                ? '请先完成前置审核节点的审核'
                : '节点有未确认的命令，请先核对运行记录'
        }
      }
    }
    if (dispatchGate?.stopped) return stopUnsentCompositeStep()
    const result = await executeNodeUnscheduled(ctx, node, runSubflow, injection)
    // Notify before release() synchronously drains the provider queue. Notifying
    // the outer Promise.race is too late: its siblings may already have sent.
    if (result.status === 'failed' || result.cancelled)
      ctx.compositeRunContext?.onStepFailure?.(result.reason, result.cancelled)
    return result
  } catch (error) {
    ctx.compositeRunContext?.onStepFailure?.()
    throw error
  } finally {
    abandon()
    release()
  }
}

async function executeNodeUnscheduled(
  ctx: WorkflowContext,
  node: CanvasNode,
  runSubflow: (request: SubflowRequest) => Promise<Record<string, ContractOutputs>>,
  injection?: IterationItemInjection
): Promise<ScheduledNodeResult> {
  const { editor } = ctx
  const shapeId = node.id as TLShapeId
  const current = editor.getShape<NodeCardShape>(shapeId)
  const initial = ctx.initialProps.get(node.id)
  if (!current || !initial || current.props.nodeType !== node.type)
    return { status: 'skipped', reason: '节点已不存在或类型已变化' }
  // 保留当前运行记录/循环影子媒体，只冻结这次执行原先的业务配置与正文。
  const shape: NodeCardShape = {
    ...current,
    props: ctx.itemRunId
      ? { ...current.props, text: initial.text, config: initial.config }
      : { ...initial }
  }
  // L01：每次节点调用生成独立执行实例，与根 trace 一起写入运行记录；
  // 同节点重跑与不同迭代项因此不会混淆。
  const record: NodeRunRecord = {
    runId: ctx.runId,
    ...(ctx.command
      ? {
          commandId: ctx.command.grant.command.commandId,
          commandLeaseId: ctx.command.grant.leaseId,
          fixedInputs: ctx.command.grant.command.inputs,
          ...(ctx.command.grant.command.effectiveInputPlanHash
            ? { effectiveInputPlanHash: ctx.command.grant.command.effectiveInputPlanHash }
            : {})
        }
      : {}),
    status: 'running',
    ...(isGenerationOperation(node.type) ? { estimateOperation: node.type } : {}),
    startedAt: Date.now(),
    inputs: {},
    trace: [],
    traceId: ctx.traceId,
    nodeExecutionId: newNodeExecutionId()
  }
  // Ordinary nodes have no durable provider ledger. Mark possible side effects at
  // the gateway boundary, not by classifying translated timeout/error strings.
  const controlledChat = !!ctx.command && (node.type === 'ai-process' || node.type === 'chat')
  if (controlledChat) record.requiresResultCheck = false
  if ((!ctx.command || controlledChat) && !ctx.compositeRunContext && !ctx.itemRunId &&
      node.type !== 'iterate' && node.type !== 'composite') {
    const owner = ctx
    let unsettled = 0
    ctx = {
      ...owner,
      onRemoteSubmission() {
        unsettled++
        record.requiresResultCheck = true
        writeRunRecord(owner, shapeId, record)
        owner.onRemoteSubmission?.()
      },
      onKnownOutcome(code) {
        if (code === 'TASK_RECOVERABLE') return
        unsettled = Math.max(0, unsettled - 1)
        if (!unsettled) {
          if (controlledChat) record.requiresResultCheck = false
          else delete record.requiresResultCheck
          writeRunRecord(owner, shapeId, record)
        }
        owner.onKnownOutcome?.(code)
      }
    }
  }
  setExec(ctx, shapeId, 'running')
  writeRunRecord(ctx, shapeId, record)
  recordRunTrace(ctx, node, record, 'input', 'info', '开始收集并校验输入端口', {
    name: 'node.started'
  })
  const finishCancelled = (): NodeExecutionResult => {
    if (ctx.ownsNode && !ctx.ownsNode()) return { status: 'skipped', reason: '节点已删除', cancelled: true }
    setExec(ctx, shapeId, 'cancelled')
    recordRunTrace(ctx, node, record, 'execution', 'info', '运行已取消')
    finishRunRecord(ctx, node, shapeId, record, 'cancelled')
    return { status: 'skipped', reason: '已取消', cancelled: true }
  }
  const finishDispatchStopped = (): NodeExecutionResult => {
    const result = stopUnsentCompositeStep()
    setExec(ctx, shapeId, 'idle')
    finishRunRecord(ctx, node, shapeId, record, 'skipped', {
      error: { phase: 'execution', reason: COMPOSITE_DISPATCH_STOPPED }
    })
    return result
  }
  try {
    let collected = await collectNodeInputs(ctx, node, injection)
    let temporaryText: string | undefined
    let temporaryMedia: Partial<NodeCardProps> | undefined
    const workflowInputs = ctx.backgroundGenerationDetached?.() && ctx.workflowInputs
      ? { ...ctx.workflowInputs, requestInput: undefined, requestInputs: undefined }
      : ctx.workflowInputs
    const requestInput = <T>(request: () => Promise<T | null>): Promise<T | null> =>
      withReleasedSlot(
        ctx.projectId, ctx.itemRunId ? `${node.id}::${ctx.itemRunId}` : node.id,
        request, ctx.token.onCancel
      )
    if (workflowInputs && !ctx.command && !injection) {
      let supplied = [...(workflowInputs.inputs ?? [])]
      let missing = missingWorkflowPorts(
        node,
        shape.props.text,
        executionPlan(ctx).incoming.get(node.id) ?? [],
        collected.value,
        supplied,
        workflowInputs.offerCompositeOverrides
      )
      // 仅对尚未供值的缺口弹汇总表单（预检已补或已确认跳过的端口不重复弹）。
      const acknowledged = new Set(
        (workflowInputs.skippedPorts ?? [])
          .filter((item) => item.nodeId === node.id)
          .map((item) => item.portId)
      )
      const unsupplied = missing.filter(
        (port) =>
          !supplied.some((item) => item.nodeId === node.id && item.portId === port.id) &&
          !(acknowledged.has(port.id) && !port.required)
      )
      // 已确认跳过的可选端口不能再走单端口兜底弹窗（否则汇总表单后还会再问一次）。
      missing = missing.filter((port) => !(acknowledged.has(port.id) && !port.required))
      const primaryGaps = unsupplied.map(port => ({ nodeId: node.id, title: node.title || node.type, port }))
      const extraGaps = (unsupplied.length > 0 || workflowInputs.promptOptionalOnly) && workflowInputs.offerCompositeOverrides && workflowInputs.requestInputs
        ? compositeFormExtras(node, executionPlan(ctx).incoming.get(node.id) ?? [], supplied, primaryGaps, workflowInputs.skippedPorts)
        : []
      if (workflowInputs.requestInputs && (unsupplied.length > 0 || (workflowInputs.promptOptionalOnly && extraGaps.some(g => g.source !== 'connected')))) {
        // 汇总表单：一次性补齐当前节点所有缺口（单节点/组合公开输入层均走此处）。
        const gaps = [...primaryGaps, ...extraGaps]
        recordRunTrace(ctx, node, record, 'input', 'info', '等待补充本次运行的输入')
        const values = await requestInput(() => workflowInputs.requestInputs!({
          projectId: ctx.projectId,
          gaps,
          onCancel: ctx.token.onCancel
        }))
        if (!values || ctx.token.cancelled) return finishCancelled()
        supplied = [...supplied, ...values]
        // 可选项允许留空跳过：未填的可选端口不再注入，交由执行器自然跳过。
        missing = missingWorkflowPorts(
          node,
          shape.props.text,
          executionPlan(ctx).incoming.get(node.id) ?? [],
          collected.value,
          supplied,
          workflowInputs.offerCompositeOverrides
        ).filter(
          (port) =>
            port.required ||
            supplied.some((item) => item.nodeId === node.id && item.portId === port.id)
        )
      }
      const injections: ContractInputInjection[] = []
      const resolveInput = async (port: PortDecl): Promise<readonly NodeValue[] | null> => {
        const entry = supplied.find((input) => input.nodeId === node.id && input.portId === port.id)
        let input = entry?.value
        if (!input && workflowInputs.requestInput) {
          recordRunTrace(ctx, node, record, 'input', 'info', '等待补充本次运行的输入')
          input =
            (await requestInput(() => workflowInputs.requestInput!({
              projectId: ctx.projectId,
              title: node.title || node.type,
              port,
              onCancel: ctx.token.onCancel
            }))) ?? undefined
          if (!input) {
            ctx.token.cancelled = true
            return null
          }
        }
        if (ctx.token.cancelled) return null
        if (!input)
          throw new Error(`输入契约：缺少 ${port.name}（${node.id}/${port.id}，${port.type}）`)
        const items = expandFormInput(port, input)
        const assets = items.some(item => item.kind === 'media') ? await window.api.listMedia(ctx.projectId) : undefined
        if (assets && !assets.ok) throw new Error('输入契约：无法读取项目素材')
        const value = items.map(item => workflowInputValue(port, item, assets?.ok ? assets.data : []))
        if (entry) ctx.usedWorkflowInputs?.add(JSON.stringify([entry.nodeId, entry.portId]))
        return value
      }
      for (const port of missing) {
        const values = await resolveInput(port)
        if (!values) return finishCancelled()
        for (const value of values) injections.push({
          portId: port.id,
          packet: {
            type: value.kind,
            value,
            source: { nodeId: node.id, portId: port.id, runId: ctx.runId },
            createdAt: Date.now()
          }
        })
      }
      if (injections.length > 0) {
        collected = collectContractInputs(node, executionPlan(ctx).incoming.get(node.id) ?? [], ctx.outputs, {
          sourceNodes: executionPlan(ctx).byId,
          injections,
          skippedNodes: ctx.skippedNodes,
          deferRequiredInputs: node.type === 'composite'
        })
        recordRunTrace(
          ctx,
          node,
          record,
          'input',
          'info',
          `已补充 ${injections.length} 项本次运行输入`
        )
        if (
          (node.type === 'text' || node.type === 'structured') &&
          injections.some((input) => input.portId === 'in-text')
        ) {
          temporaryText = mergedPrompt(shape.props.text, inputText(collected.value, 'in-text'))
        }
      }
      if (node.type === 'image' && (!shape.props.mediaId || !shape.props.mediaPath)) {
        const port = portsOf(node).out.find((item) => item.id === 'out-image')
        if (port) {
          const values = await resolveInput(port)
          if (!values) return finishCancelled()
          const [value] = values
          if (value.kind !== 'image') throw new Error('输入契约：请选择图片')
          temporaryMedia = {
            mediaId: value.mediaId,
            mediaPath: value.mediaPath,
            mediaMime: value.mime
          }
          recordRunTrace(ctx, node, record, 'input', 'info', '已补充本次运行的图片素材')
        }
      }
    }
    record.inputs = inputSources(collected.value)
    // A V1 human selector is a display boundary, not permission to persist the legacy raw inputs.
    if (!ctx.command?.grant.humanTaskInputManifest)
      record.inputValues = snapshotRunInputs(collected.value)
    record.inputFingerprint = fingerprintNodeInputs(shape, collected.value)
    if (ctx.command && record.effectiveInputPlanHash)
      Object.assign(record, scopedCommandTopology(shape, ctx.command.grant))
    recordRunTrace(
      ctx,
      node,
      record,
      'input',
      'info',
      `已收集 ${Object.keys(record.inputs).length} 个输入端口`,
      {
        name: 'node.input_validated',
        attributes: { portCount: Object.keys(record.inputs).length }
      }
    )
    // 当前尝试接管输出，输入校验失败也不能沿用上一次的输出。
    ctx.outputs.delete(node.id)
    ctx.skippedNodes.delete(node.id)
    if (collected.errors.length > 0) {
      throw new Error(`输入契约校验失败：${collected.errors.join('；')}`)
    }
    if (collected.skippedRequiredPorts.length > 0) {
      const reason = `必需输入的上游已跳过：${collected.skippedRequiredPorts.join('、')}`
      ctx.skippedNodes.add(node.id)
      setExec(ctx, shapeId, 'idle')
      finishRunRecord(ctx, node, shapeId, record, 'skipped', { error: { phase: 'input', reason } })
      return { status: 'skipped', reason, diagnosticPhase: 'input' }
    }
    try {
      const workload = await captureRunWorkload(shape, collected.value, ctx.projectId)
      record.estimateFeatures = workload.features
      record.estimateProviderKey = workload.providerKey
      record.estimateModelKey = workload.modelKey
      writeRunRecord(ctx, shapeId, record)
    } catch {
      // Missing metadata must not stop generation.
    }
    // Preparation may await main or media metadata. Stop must be checked again
    // before admitting any executor effect, even when metadata collection failed.
    if (ctx.token.cancelled) return finishCancelled()
    if (ctx.command) await ctx.command.beforeExecutor()
    if (ctx.token.cancelled) return finishCancelled()
    if (compositeDeadlineExceeded(ctx)) {
      const reason = '节点流执行超时，未启动该步骤'
      setExec(ctx, shapeId, 'idle')
      finishRunRecord(ctx, node, shapeId, record, 'skipped', { error: { phase: 'execution', reason } })
      return { status: 'skipped', reason }
    }
    if (ctx.compositeRunContext?.dispatchGate?.stopped) return finishDispatchStopped()
    recordRunTrace(ctx, node, record, 'execution', 'info', '开始调用节点执行器')
    const runtimeShape = temporaryMedia
      ? { ...shape, props: { ...shape.props, ...temporaryMedia } }
      : shape
    // structured 的正文是 JSON 模板（执行器只读正文，不读 in-text）：
    // 把补入的 in-text 作为本次运行的正文，不写回卡片。
    const executorShape =
      node.type === 'structured' && temporaryText !== undefined
        ? { ...runtimeShape, props: { ...runtimeShape.props, text: temporaryText } }
        : runtimeShape
    ctx.backgroundGenerationReady?.()
    let bodyCandidate:string|undefined
    const stageBody = node.type==='json' || node.type==='storyboard' ? (body:string): void => {bodyCandidate=body}:undefined
    const result = await invokeExecutor(
      ctx,
      node,
      executorShape,
      collected.value,
      runSubflow,
      record,
      temporaryText,
      stageBody
    )
    // A host-acknowledged pause is resumed through the task ledger / gate CAS, not
    // retried as a new provider request. Unacknowledged submissions stay protected.
    if (node.type === 'agent' && result.agentContinuationReceipt) delete record.requiresResultCheck
    const latest = editor.getShape<NodeCardShape>(shapeId)
    if (ctx.token.cancelled) {
      return finishCancelled()
    }
    if (ctx.dispatchWasBlocked?.()) return finishDispatchStopped()
    if (result.status === 'done') {
      if (!latest) throw new Error('节点执行后已不存在')
      // 执行器刚刚把本次产物写入 shape，但 nodeRun 仍处于 running，直到输出契约也
      // 验证完成才会落为 success。输出投影必须读取这次刚完成的产物（特别是结构化
      // 节点的 meta.nodeResult），因此在内存中投影等价的 success 记录；真实记录仍
      // 只会在输出验证成功后写入，失败路径不会泄露任何输出。
      const outputShape = {
        ...latest,
        props: {
          ...latest.props,
          ...temporaryMedia,
          ...(bodyCandidate!==undefined?{text:bodyCandidate}:{}),
          ...(temporaryText === undefined ? {} : { text: temporaryText })
        },
        meta: { ...(latest.meta ?? {}), nodeRun: { ...record, status: 'success' as const } }
      } as unknown as NodeCardShape
      const fixed = hasFixedFlowAssetMarker(latest.meta) ? await verifyFixedVersion(ctx.projectId,latest) : undefined
      if (ctx.token.cancelled) return finishCancelled()
      const owner = editor.getShape<NodeCardShape>(shapeId)
      const fixedMismatch = fixed && (!owner || !sameFixedBinding(owner,fixed))
      const projected = buildOutputPackets(node, fixedMismatch ? {} : projectNodeOutputs(outputShape), ctx.runId)
      if (fixedMismatch) projected.errors.push('固定资产版本缺失或与当前节点不符')
      if (projected.errors.length > 0) {
        setExec(ctx, shapeId, 'failed')
        reportRunError(
          ctx,
          node.title || node.type,
          `输出契约校验失败：${projected.errors.join('；')}`,
          {
            nodeId: node.id,
            phase: 'output'
          }
        )
        const reason = `输出契约校验失败：${projected.errors.join('；')}`
        recordRunTrace(ctx, node, record, 'output', 'error', reason)
        finishRunRecord(ctx, node, shapeId, record, 'failed', {
          error: { phase: 'output', reason }
        })
        return { status: 'failed', reason: '输出契约校验失败' }
      }
      try {
        for (const portId of new Set(result.artifactOutputPorts ?? [])) {
          const packet = projected.value[portId]
          if (!packet) throw new Error('文档产物必须来自本次已校验的输出端口')
          if (node.type === 'agent') {
            const result = JSON.parse(String(latest.meta.nodeResult ?? '{}'))
            if (typeof result.taskId !== 'string' || !Array.isArray(result.refs))
              throw new Error('Agent 固定资产引用缺失')
            if (result.refs.length > 128) throw new Error('Agent 固定资产引用无效')
            const validRefs: AgentFlowAssetRef[] = []
            for (const raw of result.refs as unknown[]) {
              const parsed = AgentFlowAssetRefSchema.safeParse(raw)
              if (!parsed.success) throw new Error('Agent 固定资产引用无效')
              validRefs.push(parsed.data)
            }
            let found = false
            const outputSetValue =
              packet.value.kind === 'json' &&
              typeof packet.value.data === 'object' &&
              packet.value.data !== null &&
              (packet.value.data as { kind?: unknown }).kind === 'flow.agent-output-set'

            if (outputSetValue) {
              const outputSet = AgentOutputSetSchema.safeParse(
                packet.value.kind === 'json' ? packet.value.data : null
              )
              if (
                !outputSet.success ||
                canonicalFlowJson(validRefs) !==
                  canonicalFlowJson(outputSet.data.outputs.map((item) => item.ref))
              )
                throw new Error('Agent 固定资产集合无效')

              const versions: FlowAssetVersion[] = []
              for (const ref of validRefs) {
                const version = await window.api.readFlowAsset({
                  projectId: ctx.projectId,
                  versionId: ref.versionId
                })
                if (
                  !version.ok ||
                  version.data.projectId !== ctx.projectId ||
                  canonicalFlowJson(version.data.ref) !== canonicalFlowJson(ref)
                )
                  throw new Error('Agent 固定资产读取失败')
                versions.push(version.data)
              }
              if (
                !agentOutputSetMatchesAssets(
                  packet.value,
                  validRefs,
                  versions.map((item) => item.value)
                )
              )
                throw new Error('Agent 固定资产集合与固定版本不一致')

              for (const version of versions) {
                const present = editor
                  .getCurrentPageShapes()
                  .some(
                    (shape) =>
                      (shape.meta.agentTaskId === result.taskId ||
                        version.value.kind === 'video') &&
                      shape.meta.agentAssetVersionId === version.ref.versionId
                  )
                if (!present) {
                  if (ctx.token.cancelled || !ctx.ownsNode?.()) return finishCancelled()
                  const placed = placeFlowAsset(editor, version, latest.id)
                  const materialized = editor.getShape(placed)
                  editor.updateShape({
                    id: placed,
                    type: 'node-card',
                    meta: {
                      ...materialized?.meta,
                      agentTaskId: result.taskId,
                      agentAssetVersionId: version.ref.versionId,
                      artifactProducerId: latest.id,
                      artifactProducerPortId: portId,
                      artifactRunId: ctx.runId
                    }
                  })
                }
              }
              found = true
            } else {
              for (const ref of validRefs) {
                const version = await window.api.readFlowAsset({
                  projectId: ctx.projectId,
                  versionId: ref.versionId
                })
                if (
                  !version.ok ||
                  version.data.projectId !== ctx.projectId ||
                  canonicalFlowJson(version.data.ref) !== canonicalFlowJson(ref)
                )
                  throw new Error('Agent 固定资产读取失败')
                const value = agentOutputValue(version.data.value)
                if (canonicalFlowJson(value) === canonicalFlowJson(packet.value)) {
                  const present = editor
                    .getCurrentPageShapes()
                    .some(
                      (shape) =>
                        (shape.meta.agentTaskId === result.taskId ||
                          version.data.value.kind === 'video') &&
                        shape.meta.agentAssetVersionId === ref.versionId
                    )
                  if (!present) {
                    if (ctx.token.cancelled || !ctx.ownsNode?.()) return finishCancelled()
                    const placed = placeFlowAsset(editor, version.data, latest.id)
                    const materialized = editor.getShape(placed)
                    editor.updateShape({
                      id: placed,
                      type: 'node-card',
                      meta: {
                        ...materialized?.meta,
                        agentTaskId: result.taskId,
                        agentAssetVersionId: ref.versionId,
                        artifactProducerId: latest.id,
                        artifactProducerPortId: portId,
                        artifactRunId: ctx.runId
                      }
                    })
                  }
                  found = true
                  break
                }
              }
            }
            if (!found) throw new Error('Agent 固定资产引用缺失')
          } else if (!ctx.command) {
            // C1：Agent 调度执行不物化独立文档产物卡——新节点会改变 admitted
            // 语义图，导致固定修订提交失败（FLOW_REVISION_CONFLICT）。
            // 固定资产由命令台账从输出投影提交；产物卡仅是 GUI 便利。
            materializeDocumentArtifact(editor, latest, portId, packet.value, ctx.runId)
            recordRunTrace(ctx, node, record, 'output', 'info', '已创建独立文档结果节点', {
              name: 'node.document_materialized'
            })
          }
        }
      } catch {
        const reason = '文档结果节点创建失败；已生成的内容可在节点运行记录中查看'
        setExec(ctx, shapeId, 'failed')
        reportRunError(ctx, node.title || node.type, reason, { nodeId: node.id, phase: 'output' })
        recordRunTrace(ctx, node, record, 'output', 'error', reason)
        finishRunRecord(ctx, node, shapeId, record, 'failed', {
          error: { phase: 'output', reason }
        })
        return { status: 'failed', reason }
      }
      if(bodyCandidate!==undefined) {
        const live=editor.getShape<NodeCardShape>(shapeId), receipt=readNodeRunRecord(live?.meta.nodeRun)
        if(ctx.token.cancelled || (ctx.ownsNode && !ctx.ownsNode()) || !live ||
          live.props.nodeType!==shape.props.nodeType || live.props.text!==shape.props.text ||
          live.props.config!==shape.props.config || live.props.title!==shape.props.title || receipt?.runId!==record.runId ||
          receipt.nodeExecutionId!==record.nodeExecutionId || receipt.status!=='running') return finishCancelled()
        editor.updateShape({id:shapeId,type:'node-card',props:{text:bodyCandidate}})
      }
      ctx.outputs.set(node.id, projected.value)
      setExec(ctx, shapeId, 'success')
      recordRunTrace(ctx, node, record, 'output', 'info', '输出契约校验通过', {
        name: 'node.output_validated'
      })
      record.outputValues = snapshotRunOutputs(projected.value)
      finishRunRecord(ctx, node, shapeId, record, 'success', {
        outputPorts: Object.keys(projected.value)
      })
      const recordCommit = ctx.workflowInputs?.onExternalCommit
      if (recordCommit && (Object.values(projected.value).some((packet) => packet?.value && 'mediaId' in packet.value) ||
          (node.type === 'image-split' && projected.value['out-images']))) {
        recordCommit(node.id, record.runId, ctx.itemRunId
          ? { startedAt: record.startedAt, outputValues: record.outputValues }
          : undefined)
      }
      return { status: 'done' }
    }
    if (result.status === 'failed') {
      const diagnosticPhase = result.diagnosticPhase ?? 'execution'
      setExec(ctx, shapeId, 'failed')
      reportRunError(ctx, node.title || node.type, result.reason ?? '执行失败', {
        nodeId: node.id,
        phase: 'execution'
      })
      recordRunTrace(ctx, node, record, diagnosticPhase, 'error', result.reason ?? '执行失败')
      finishRunRecord(ctx, node, shapeId, record, 'failed', {
        error: {
          phase: diagnosticPhase,
          reason: result.reason ?? '执行失败',
          // W4 失败定位：组合内部失败节点/端口随顶层节点运行记录持久化。
          ...(result.failureNodeId ? { failureNodeId: result.failureNodeId } : {}),
          ...(result.failurePortId ? { failurePortId: result.failurePortId } : {}),
          ...(result.failurePublicPortId ? { failurePublicPortId: result.failurePublicPortId } : {})
        }
      })
    } else {
      if (result.waiting) record.waitingForInput = true
      ctx.skippedNodes.add(node.id)
      setExec(ctx, shapeId, 'idle')
      if (result.reason) {
        recordRunTrace(
          ctx,
          node,
          record,
          result.diagnosticPhase ?? 'execution',
          result.diagnosticPhase ? 'error' : 'info',
          result.reason
        )
      }
      finishRunRecord(ctx, node, shapeId, record, 'skipped', {
        error: result.reason
          ? { phase: result.diagnosticPhase ?? 'execution', reason: result.reason }
          : undefined
      })
    }
    // 只有执行器明确跳过的空素材/空模板可作为可选分支。占用、缺模型和上游阻塞不可豁免。
    if (result.status === 'skipped' && !result.waiting && !result.diagnosticPhase &&
        (isDocumentOutputNode(node.type) || (node.type === 'structured' && !shape.props.text.trim())))
      return { ...result, optionalSourceSkip: true }
    return result
  } catch (error) {
    if (ctx.token.cancelled) return finishCancelled()
    if (ctx.dispatchWasBlocked?.()) return finishDispatchStopped()
    const reason = error instanceof Error ? error.message : String(error)
    const phase: 'input' | 'execution' = reason.includes('输入契约') ? 'input' : 'execution'
    setExec(ctx, shapeId, 'failed')
    reportRunError(ctx, node.title || node.type, reason, { nodeId: node.id, phase })
    recordRunTrace(ctx, node, record, phase, 'error', reason)
    finishRunRecord(ctx, node, shapeId, record, 'failed', { error: { phase, reason } })
    return { status: 'failed', reason }
  }
}

/**
 * 每个 item 执行迭代体前重置迭代体节点的「上次运行产物」。
 *
 * 迭代体的下游节点在画布上是单例：生成类节点（生图 / 视频 / 音频）以 mediaPath
 * 作为「已生成则复用」的短路依据；若不清空，item B 会命中 item A 留下的产物
 * 直接 done，不再为本项生成。这里清空媒体引用字段并删除输出登记，强制每项独立
 * 产出。这是迭代语义的内在要求（每项独立处理），不构成节点类型特判：重置与
 * 「复用短路 / 输出登记」相关的通用运行态字段，并恢复循环体首次运行前的正文与
 * 固定配置，对无媒体输出的节点无副作用。
 */
function resetSubflowRunState(ctx: WorkflowContext, nodeIds: string[]): void {
  const updates: Array<{
    id: TLShapeId
    type: 'node-card'
    props?: Partial<NodeCardProps>
    meta?: NodeCardShape['meta']
  }> = []
  for (const nodeId of nodeIds) {
    const shape = ctx.editor.getShape<NodeCardShape>(nodeId as TLShapeId)
    if (!shape) continue
    const baseInputs =
      ctx.subflowBaseInputs.get(nodeId) ??
      ({ text: shape.props.text, config: shape.props.config } satisfies Pick<
        NodeCardProps,
        'text' | 'config'
      >)
    ctx.subflowBaseInputs.set(nodeId, baseInputs)
    // 仅当确实存在上次运行态时才写回，避免无谓的 shape 变更触发保存。
    // meta.nodeResult 同样属于运行态：不清空会让本项失败时仍显示/复用上一项的文本或 JSON。
    const hasMedia = shape.props.mediaId || shape.props.mediaPath || shape.props.mediaMime
    const hasResult = typeof shape.meta?.nodeResult === 'string'
    const restoreInputs =
      shape.props.text !== baseInputs.text || shape.props.config !== baseInputs.config
    if (hasMedia || hasResult || restoreInputs) {
      updates.push({
        id: shape.id,
        type: 'node-card',
        props: {
          ...(restoreInputs ? baseInputs : {}),
          ...(hasMedia ? { mediaId: '', mediaPath: '', mediaMime: '' } : {})
        },
        ...(hasResult ? { meta: mergeShapeMeta(shape.meta, { nodeResult: undefined }) } : {})
      })
    }
    ctx.outputs.delete(nodeId)
    ctx.skippedNodes.delete(nodeId)
  }
  if (updates.length > 0) ctx.editor.updateShapes(updates)
}

/** 循环结束后只恢复用户可编辑的静态输入，不撤销本轮媒体或运行结果。 */
function restoreSubflowStaticInputs(
  ctx: WorkflowContext,
  request: Pick<SubflowRequest, 'nodeIds' | 'iterationNodeId'>
): void {
  const updates: Array<{ id: TLShapeId; type: 'node-card'; props: Partial<NodeCardProps> }> = []
  const body = executionPlan(ctx).bodies.get(request.iterationNodeId ?? '')
  for (const nodeId of body?.order ?? request.nodeIds) {
    const base = ctx.subflowBaseInputs.get(nodeId)
    const shape = ctx.editor.getShape<NodeCardShape>(nodeId as TLShapeId)
    if (!base || !shape) continue
    if (shape.props.text !== base.text || shape.props.config !== base.config) {
      updates.push({ id: shape.id, type: 'node-card', props: base })
    }
  }
  if (updates.length > 0) ctx.editor.updateShapes(updates)
}

/** 只恢复已验明输入及输出契约的步骤，不写回模板、重建资产或再调模型。 */
async function restoreSubflowStep(
  ctx: WorkflowContext,
  node: CanvasNode,
  injection: IterationItemInjection | undefined,
  saved: ContractOutputs
): Promise<ScheduledNodeResult> {
  const current = ctx.editor.getShape<NodeCardShape>(node.id as TLShapeId)
  const initial = ctx.initialProps.get(node.id)
  const collected = await collectNodeInputs(ctx, node, injection)
  if (
    !current || !initial || current.props.nodeType !== node.type ||
    collected.errors.length || collected.skippedRequiredPorts.length
  ) throw new Error('循环项恢复输入或节点已变化，未自动重提')
  const inputs = fingerprintNodeInputs({ ...current, props: initial }, collected.value)
  const outputs = await restoreIterationStep(ctx.projectId, node, ctx.runId, inputs, saved)
  ctx.outputs.set(node.id, outputs)
  ctx.skippedNodes.delete(node.id)
  return { status: 'done' }
}

/**
 * 迭代体子流程执行：从请求里的入口展开循环体真实依赖，并把 item 注入每个入口的
 * 已连接端口。
 * 返回各节点的契约输出。非迭代节点不会调到这里。
 *
 * 与主流程的区别：迭代体是线性链，后续节点依赖前节点；任一节点失败（执行或输出
 * 契约）即中断并抛出错因，由迭代器的 runItem 捕获后按 onFailure 策略处理，避免
 * 错误结构悄悄进入下游、也避免「部分节点成功」被误判为该项成功。
 * 中途取消同样抛错而非返回部分输出：runItem 会把「输出非空」当作该项完成，
 * 残缺产物一旦被标 done，resume 模式会把它当完整结果复用（F08）。
 */
async function runSubflowForIterate(
  ctx: WorkflowContext,
  runSubflow: (request: SubflowRequest) => Promise<Record<string, ContractOutputs>>,
  request: SubflowRequest
): Promise<Record<string, ContractOutputs>> {
  // 每一项切换到独立 runId。循环体卡片虽然复用，但运行记录和媒体结果不能复用
  // 工作流级 runId，否则 nodeRunHistory 会按相同 runId 去重，资产也无法精确定位。
  // L01：批次关联用稳定 batchId + itemId（有则用），不用数组位置冒充身份。
  let unconfirmed = 0
  let completedInvalid = false
  let recoverableImageNode = request.recoverableImageNode
  const itemCtx: WorkflowContext = {
    ...ctx,
    onRemoteSubmission: () => {
      unconfirmed++
      request.onRemoteSubmission?.()
      ctx.onRemoteSubmission?.()
    },
    onKnownOutcome: (code, imageNodeId, savedPrefix = 0) => {
      if (code === 'TASK_RECOVERABLE') {
        // A nested receipt cannot be generalized to a sibling paid operation.
        // Only image-generation in this exact iteration gets a restricted recovery.
        // Each previously acknowledged image in this exact batch is in the main
        // receipt journal. Still block any unrelated or unconfirmed paid request.
        if (imageNodeId && unconfirmed === 1 + savedPrefix &&
            (!recoverableImageNode || recoverableImageNode === imageNodeId)) {
          recoverableImageNode = imageNodeId
          unconfirmed = 0
        }
        return
      }
      unconfirmed = Math.max(0, unconfirmed - 1)
      if (code === 'CHAT_COMPLETED_INVALID') completedInvalid = true
      ctx.onKnownOutcome?.(code)
    },
    ...(request.itemRunId ? {
      runId: request.itemRunId,
      itemRunId: request.itemRunId,
      iteration: {
        loopId: request.iterationNodeId ?? 'iterate',
        // 唯一 ID 随列表重排；重复或缺失 ID 按位置隔离，不能拿走另一项回执。
        itemId: boundedIterationId(JSON.stringify(
          request.itemId && request.itemIdUnique === true
            ? [request.itemId]
            : [request.itemId ?? '', request.index]
        )),
        itemRunId: request.itemRunId
      }
    } : {}),
    batch: {
      batchId: boundedIterationId(`iter-${request.iterationNodeId ?? 'iterate'}-${ctx.runId}`),
      itemId: request.itemId && boundedIterationId(request.itemId)
    }
  }
  const plan = executionPlan(ctx)
  const nodeIds = plan.bodies.get(request.iterationNodeId ?? '')?.order ?? request.nodeIds
  if (recoverableImageNode && (!nodeIds.includes(recoverableImageNode) ||
      plan.byId.get(recoverableImageNode)?.type !== 'image-gen' ||
      request.resumeOutputs?.[recoverableImageNode]))
    throw Object.assign(new Error('无法核验原生图节点，未提交'), { recoverableImageNode, remoteUnknown: true })
  const index = request.index ?? 0
  const cards = ctx.projection?.lanes.get(index)
  if (cards && request.iterationNodeId && cards.runId === itemCtx.runId) {
    itemCtx.iterationLane = {
      loopId: request.iterationNodeId,
      index,
      runId: cards.runId,
      laneTextNodeId: cards.aiCardId,
      genCardId: cards.genCardId
    }
    setIterationLaneStatus(ctx.editor, cards.aiCardId, 'running')
    updateIterationLanePrompt(ctx.editor, cards.aiCardId, JSON.stringify(request.item, null, 2))
  }
  // 并发隔离：循环项复用同一套定义卡，运行态写本项影子层、输出用本项独立 Map，
  // 定义卡只保留用户静态输入（模板 resting 态不被运行内容填充）。顺序执行行为不变。
  if (itemCtx.itemRunId) {
    itemCtx.realEditor = ctx.editor
    itemCtx.editor = createShadowEditor(ctx.editor, new Map(), new Set(nodeIds))
    itemCtx.outputs = new Map(ctx.outputs)
    itemCtx.skippedNodes = new Set(ctx.skippedNodes)
  }
  // 循环项资源按项隔离（itemRunId 维度），不互相判占；手动测试占用仍须避让。
  const occupied = nodeIds.some(
    (id) => nodeTests.has(nodeTestKey(ctx.projectId, id)) || (!itemCtx.itemRunId && hasNodeTask(ctx.projectId, id))
  )
  if (occupied) {
    throw new Error('循环体节点已在运行或排队，不能重置其结果')
  }
  // 每个 item 执行迭代体前重置迭代体节点的上次运行产物，强制每项独立产出
  resetSubflowRunState(itemCtx, nodeIds)

  const results: Record<string, ContractOutputs> = {}
  const byId = plan.byId
  let tailStarted = false
  let tailSkipped = false
  const partialOutputs: Record<string, ContractOutputs> = { ...request.resumeOutputs }
  const pendingRestores = new Set(Object.keys(partialOutputs))
  const incomplete = (reason: string): Error =>
    Object.assign(new Error(reason), {
      ...(Object.keys(partialOutputs).length ? { partialOutputs } : {}),
      ...(unconfirmed > 0 ? { remoteUnknown: true } : {}),
      recoverableImageNode: recoverableImageNode ?? null,
      ...(completedInvalid ? { completedInvalid: true } : {})
    })
  let failureReason: string | null = null
  for (const nodeId of nodeIds) {
    if (itemCtx.token.cancelled) break
    const node = byId.get(nodeId)
    if (!node) continue
    if (cards && cards.tailNodeId === nodeId) {
      tailStarted = true
      setIterationLaneStatus(itemCtx.editor, cards.aiCardId, 'done')
      setIterationLaneStatus(itemCtx.editor, cards.genCardId, 'running')
    }
    const target = request.itemTargets?.find((candidate) => candidate.nodeId === nodeId)
    const injection = target
      ? {
          item: request.item,
          iterationNodeId: request.iterationNodeId ?? 'iterate',
          targetPortId: target.portId
        }
      : undefined
    const restoring = pendingRestores.delete(nodeId)
    let result: ScheduledNodeResult
    try {
      // 拒绝残缺前缀：不能在尚有后续已完成步骤时擅自重放一个丢失的付费步骤。
      if (!restoring && (pendingRestores.size || (request.recoverableImageNode && recoverableImageNode &&
          nodeId !== recoverableImageNode)) && !isDocumentOutputNode(node.type) && node.type !== 'structured')
        throw new Error('循环项缺少已完成步骤，未自动重提')
      itemCtx.recoveryOnlyImageNode = request.recoverableImageNode === nodeId ? nodeId : undefined
      result = restoring
        ? await restoreSubflowStep(itemCtx, node, injection, partialOutputs[nodeId])
        : await executeNodeOnce(itemCtx, node, runSubflow, injection)
    } catch (error) {
      failureReason = error instanceof Error ? error.message : '循环步骤恢复失败'
      break
    }
    if (itemCtx.token.cancelled) break
    if (result.status === 'failed' || (result.status === 'skipped' && !result.optionalSourceSkip)) {
      failureReason = result.reason ?? '迭代体必需节点未完成'
      break
    }
    if (result.status === 'skipped' && cards?.tailNodeId === nodeId) tailSkipped = true
    if (result.status === 'done') {
      // executeNodeOnce / restoreSubflowStep 均只在完成输出契约校验后填充本项缓存。
      const outputs = itemCtx.outputs.get(nodeId)
      if (!outputs || (unconfirmed && !Object.keys(outputs).length)) {
        failureReason = '循环项缺少已确认的输出，未自动重提'
        break
      }
      if (!restoring && Object.keys(outputs).length) {
        const latest = itemCtx.editor.getShape<NodeCardShape>(node.id as TLShapeId)
        const record = readNodeRunRecord(latest?.meta.nodeRun)
        if (record?.status !== 'success' || record.runId !== itemCtx.runId || !record.inputFingerprint) {
          failureReason = '循环项缺少本次成功记录，未自动重提'
          break
        }
        partialOutputs[nodeId] = checkpointIterationStep(nodeId, record.inputFingerprint, outputs)
        if (recoverableImageNode === nodeId) recoverableImageNode = undefined
        unconfirmed = 0
      }
      results[node.id] = outputs
      // 循环体第一个文本输出即该项提示词：替换泳道头卡正文，并供产物卡注入。
      const lane = itemCtx.iterationLane
      if (cards && lane && !lane.prompt) {
        const textPacket = Object.values(outputs).find(
          (packet) => packet?.value.kind === 'text' || packet?.value.kind === 'markdown'
        )
        const textValue = textPacket?.value
        if (textValue && (textValue.kind === 'text' || textValue.kind === 'markdown')) {
          lane.prompt = textValue.text
          updateIterationLanePrompt(itemCtx.editor, lane.laneTextNodeId, textValue.text)
          // 生图快照卡：该轮提交摘要（模型/画幅/分辨率/数量）+ 提示词正文。
          const genNode = cards.tailNodeId ? byId.get(cards.tailNodeId) : undefined
          const genShape = genNode?.type === 'image-gen'
            ? itemCtx.editor.getShape<NodeCardShape>(genNode.id as TLShapeId)
            : undefined
          let summary = ''
          if (genShape) {
            try {
              const cfg = JSON.parse(genShape.props.config) as Record<string, unknown>
              const parts = [
                typeof cfg.modelKey === 'string' ? cfg.modelKey.split('::').pop() : '',
                typeof cfg.aspectRatio === 'string' ? cfg.aspectRatio : '',
                typeof cfg.resolution === 'string' ? cfg.resolution : '',
                typeof cfg.count === 'number' ? `${cfg.count} 张` : ''
              ].filter(Boolean)
              summary = parts.join(' · ')
            } catch {
              summary = ''
            }
          }
          updateIterationLaneGen(itemCtx.editor, lane.genCardId, textValue.text, summary)
        }
      }
    }
  }
  // 取消优先于失败判定：该项不能计完成，只有已校验的步骤可进入恢复记录，
  // 绝不能把部分输出当成功结果交回（F08）。
  const markLane = (status: 'done' | 'failed' | 'skipped'): void => {
    if (!cards || !request.iterationNodeId) return
    const owns = (id: TLShapeId): boolean => ownsLane(
      itemCtx.editor.getShape<NodeCardShape>(id), request.iterationNodeId!, itemCtx.runId
    )
    if (owns(cards.aiCardId) && !tailStarted)
      setIterationLaneStatus(itemCtx.editor, cards.aiCardId, status)
    if (owns(cards.genCardId)) {
      const skipped = tailSkipped || (cards.tailNodeId && !tailStarted && status !== 'done')
      if (skipped || !itemCtx.iterationLane?.prompt || status !== 'done') {
        const label = skipped ? '此步骤未执行' : status === 'done'
          ? `已汇总 ${Object.keys(results).length} 个节点的输出`
          : status === 'failed' ? '处理失败，请查看循环记录' : '处理已取消'
        updateIterationLaneGen(itemCtx.editor, cards.genCardId, label, '')
      }
      setIterationLaneStatus(itemCtx.editor, cards.genCardId, skipped ? 'skipped' : status)
    }
  }
  if (itemCtx.token.cancelled) {
    markLane('skipped')
    throw incomplete('迭代体执行已取消')
  }
  if (failureReason) {
    markLane('failed')
    throw incomplete(failureReason)
  }
  markLane('done')
  return results
}

/**
 * 正文/资产类节点（outputSource: 'document'）的统一判定：输出即卡片当前内容，
 * 与运行状态无关，重跑也不会产生费用。用于子图运行的上游重跑确认；
 * 具体输出可见性由 nodeValues.projectNodeOutputs 统一决定。
 */
export function isDocumentOutputNode(nodeType: string): boolean {
  return getNodeType(nodeType)?.outputSource === 'document'
}

/**
 * 纯本地确定性处理节点（零模型调用、零联网计费）：
 * 子图重跑这些上游不会产生任何供应商费用，不应触发付费重跑确认门（GUI 与外部 node.execute 同源）。
 */
const FREE_LOCAL_EXECUTION_TYPES = new Set([
  'code',
  'processor',
  'image-crop',
  'image-split',
  'video-frame',
  'video-clip',
  'sound-adjust',
  'silence-trim'
])

export function isFreeLocalExecutionNode(nodeType: string): boolean {
  return FREE_LOCAL_EXECUTION_TYPES.has(nodeType)
}

/**
 * 以当前卡片的已持久化内容预填输出缓存，供单节点执行读取其真实上游输入。
 * 这不会运行上游节点，也不会猜测节点类型；只使用统一输出投影与端口契约校验。
 */
function seedPersistedOutputs(
  ctx: WorkflowContext,
  sources: readonly CanvasNode[] = ctx.graph.nodes
): Promise<void>|undefined {
  const {scope,wait}=prepareTaskRead(ctx.editor,ctx.projectId,sources.map(node=>node.id))
  const seed=():void=>{
    for (const node of sources) {
      const shape = ctx.editor.getShape<NodeCardShape>(node.id as TLShapeId)
      if (!shape) continue
      const visible=canvasVisibility(ctx.editor,shape,scope)
      const status=readStoredNodeRunStatus(shape.meta?.nodeRun)
      const skipped=status==='skipped' && !(shape.meta?.nodeRun as {waitingForInput?:boolean})?.waitingForInput
      if(visible.kind==='blocked' && !skipped)continue
      const projected=buildOutputPackets(node,visible.outputs,ctx.runId)
      if(!projected.errors.length && (Object.keys(projected.value).length || status==='success')){
        if(visible.kind==='pinned' && hasFixedFlowAssetMarker(shape.meta)){
          // A blocked/malformed binding cannot reach this branch.
          const ref=AgentFlowAssetRefSchema.parse(JSON.parse(String(shape.meta.flowAssetRef)))
          for (const packet of Object.values(projected.value)) if(packet)
            Object.assign(packet.source,{assetId:ref.assetId,versionId:ref.versionId})
        }
        ctx.outputs.set(node.id,projected.value)
      }else if(skipped)ctx.skippedNodes.add(node.id)
    }
  }
  if(wait)return wait.then(seed)
  seed()
  return undefined
}

/**
 * 安全续跑前置核对：已成功步骤必须能在当前画布找到可投影的持久输出，
 * 且不能位于循环体内（循环体整体重算，无法只跳过其中一步）。只读，不写画布。
 */
export function assertResumeInputsAvailable(
  editor: Editor,
  graph: ReturnType<typeof deriveGraph>,
  completedIds: readonly string[]
): void {
  if (completedIds.length === 0) return
  const compiled = compileIterationGraph(graph)
  const bodyIds = compiled.bodyIds
  const runId = 'resume-check'
  for (const id of new Set(completedIds)) {
    if (bodyIds.has(id)) throw new Error('RECOVERY_INPUT_UNAVAILABLE')
    const node = graph.nodes.find((candidate) => candidate.id === id)
    const shape = node ? editor.getShape<NodeCardShape>(id as TLShapeId) : undefined
    if (!node || !shape) throw new Error('RECOVERY_INPUT_UNAVAILABLE')
    const projected = buildOutputPackets(node, projectNodeOutputs(shape), runId)
    const status = readStoredNodeRunStatus(shape.meta?.nodeRun)
    if (projected.errors.length > 0 || (Object.keys(projected.value).length === 0 && status !== 'success'))
      throw new Error('RECOVERY_INPUT_UNAVAILABLE')
  }
}

function seedResumeOutputs(ctx: WorkflowContext, completedIds: readonly string[]): Set<string> {
  const completed = new Set(completedIds)
  if (completed.size === 0) return completed
  for (const id of completed)
    if (ctx.plan?.bodyIds.has(id)) throw new Error('RECOVERY_INPUT_UNAVAILABLE')
  const nodes = ctx.graph.nodes.filter((node) => completed.has(node.id))
  if (nodes.length !== completed.size) throw new Error('RECOVERY_INPUT_UNAVAILABLE')
  seedPersistedOutputs(ctx, nodes)
  if (nodes.some((node) => !ctx.outputs.has(node.id))) throw new Error('RECOVERY_INPUT_UNAVAILABLE')
  return completed
}

/**
 * 执行单个节点的统一入口。
 *
 * 卡片内“生成”必须经由本函数，而非直接调用网关：它会以当前画布中的真实连线
 * 收集上游端口值，执行同一个节点执行器，并通过同一个输出投影、状态和错误通道收尾。
 */
export async function runNodeManually(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  nodeId: TLShapeId,
  command?: NodeCommandRunOptions,
  publication?: import('@shared/agent-flow/coordination').AgentPublication | import('@shared/agent-flow/external-root-projection').ExternalRootProjection,
  compositeRunContext?: import('@shared/engine/composite-run-contract').CompositeRunContext,
  inputOptions?: WorkflowInputOptions,
  contextMaterial?: NodeExecutionContext['contextMaterial'],
  compositeResume?: WorkflowContext['compositeResume'],
  compositeResumeInputs?: WorkflowContext['compositeResumeInputs'],
  expectedAgentResume?: NodeExecutionContext['expectedAgentResume'],
  expectedMethodStart?: NodeExecutionContext['expectedMethodStart']
): Promise<NodeExecutionResult> {
  if (inputOptions?.abortSignal?.aborted || compositeRunContext?.signal?.cancelled)
    return { status: 'skipped', reason: '任务已取消', cancelled: true }
  if (compositeRunContext?.dispatchGate?.stopped) return stopUnsentCompositeStep()
  if (hasBackgroundGeneration(projectId, nodeId) || hasNodeTask(projectId, nodeId) || nodeTests.has(nodeTestKey(projectId, nodeId)))
    return { status: 'skipped', reason: '当前节点已在运行或排队' }

  const prepared = !command && !publication
    ? prepareIsolatedCompositeStep(editor, projectId, compositeRunContext?.compositeRunId, nodeId)
    : undefined
  const fullGraph = prepared?.graph ?? deriveGraph(editor)
  const node = prepared?.target ?? fullGraph.nodes.find((item) => item.id === nodeId)
  if (!node) return { status: 'skipped', reason: '节点不存在或尚未保存到画布' }
  if (!command && !publication && !compositeRunContext && agentFlowControlledNodeIds(fullGraph).has(nodeId))
    return { status: 'skipped', reason: '该节点由主 Agent 协调，请运行对应流程' }
  let graph = node.type === 'iterate' ? workflowScope(fullGraph, [nodeId]).graph : fullGraph
  const rootReadback = publication?.kind === 'external-root-receipt'
  if (rootReadback && (node.type !== 'agent' || publication.nodeId !== nodeId ||
      publication.projectId !== projectId || publication.receipt.task.taskId !== publication.taskId ||
      publication.receipt.historicalReplay || publication.receipt.task.state !== 'completed'))
    return {status:'failed', reason:'FLOW_PUBLICATION_ROUTE_MISMATCH'}
  if (publication?.kind !== 'external-root-receipt' && publication?.inputEdges !== undefined) {
    if (publication.kind === 'review' || publication.projectId !== projectId || publication.nodeId !== nodeId ||
        node.type !== 'agent' || !matchPublicationInputs(fullGraph.edges, nodeId, publication.inputEdges))
      return {status:'failed', reason:'FLOW_PUBLICATION_ROUTE_MISMATCH'}
    const selected = new Set(publication.inputEdges.map(e => e.id))
    // Only the replay's receiver is narrowed. Ordinary manual runs and other nodes retain their graph.
    graph = { ...fullGraph, edges:fullGraph.edges.filter(e => e.to.nodeId !== nodeId || selected.has(e.id)) }
  }
  const initialProps = snapshotNodeProps(editor, prepared ? [node] : graph.nodes)
  const lifetimes = new Map(Array.from(initialProps.keys(), (id) => [id, nodeLifetime(editor, id)]))
  if (!rootReadback && agentNeedsDecisionModel(editor, node)) {
    const reason = '请在节点设置中选择决策模型。'
    toast(reason)
    return { status: 'failed', reason }
  }
  if (node.type === 'agent') {
    const preflightError = await preflightAgentDecisionModels(
      [node.params.config], rootReadback ? 'completed-root-readback' : 'execute'
    )
    if (preflightError) {
      toast(preflightError)
      return { status: 'failed', reason: preflightError }
    }
  }
  if (node.type === 'ai-review') {
    const preflightError = await preflightReviewDecisionModels([node.params.config])
    if (preflightError) {
      toast(preflightError)
      return { status: 'failed', reason: preflightError }
    }
  }

  const previous = readNodeRunRecord(editor.getShape<NodeCardShape>(nodeId)?.meta?.nodeRun)
  const guardedChat = node.type === 'ai-process' || node.type === 'chat'
  if (!command && !publication && !compositeRunContext && previous?.requiresResultCheck &&
      (guardedChat || !inputOptions?.confirmPaidRerun)) {
    const oldShape = editor.getShape<NodeCardShape>(nodeId)
    const originalIntent = oldShape && currentNodeFingerprint(editor, oldShape)
    const reason = '原任务可能已经提交或计费。请先核对供应商记录及本地素材，再决定是否重新生成。'
    // This confirmation belongs to the original live editor instance. Reopening
    // the same project must not let a retained editor authorize a new request.
    const sameMountedChat = (): boolean => !guardedChat || (
      useAppStore.getState().currentProject?.id === projectId &&
      useEditorStore.getState().editor === editor
    )
    if (!inputOptions?.requestInputs || !sameMountedChat() || !await useConfirmStore.getState().confirm({
      title: '核对原任务后再运行', message: reason, confirmText: '已核对，重新发起', cancelText: '暂不重跑'
    }, guardedChat ? stop => {
      const check = (): void => { if (!sameMountedChat()) stop() }
      const offProject = useAppStore.subscribe(check)
      const offEditor = useEditorStore.subscribe(check)
      return () => { offProject(); offEditor() }
    } : undefined)) return { status: 'skipped', reason }
    if (!sameMountedChat()) return { status: 'skipped', reason: '画布已切换，请重新核对' }
    const latest = editor.getShape<NodeCardShape>(nodeId)
    if (hasBackgroundGeneration(projectId, nodeId) || hasNodeTask(projectId, nodeId) || inputOptions.abortSignal?.aborted ||
        (guardedChat && (!sameMountedChat() || !latest ||
          !originalIntent || oldShape?.props.config !== latest.props.config ||
          currentNodeFingerprint(editor, latest) !== originalIntent)) ||
        readNodeRunRecord(editor.getShape<NodeCardShape>(nodeId)?.meta?.nodeRun)?.nodeExecutionId !== previous.nodeExecutionId)
      return { status: 'skipped', reason: '节点状态已变化，请重新核对' }
  }
  if (node.type === 'iterate' && !command && !inputOptions?.confirmPaidRerun) {
    const paid = workflowPaidReruns(fullGraph, [nodeId], 'single')
    if (paid.length) {
      const proceed = await useConfirmStore.getState().confirm({
        title: '运行循环',
        message: formatRunPlan({ willRun: [], willGenerate: paid }),
        confirmText: '开始运行'
      })
      if (!proceed) return { status: 'skipped', reason: '已取消' }
    }
  }
  const token = createRunControl()
  const commandKey = command
    ? flowCommandControlKey({
        projectId: command.grant.command.projectId,
        commandId: command.grant.command.commandId,
        ...(command.grant.leaseId.startsWith(SCOPED_LEASE_PREFIX)
          ? { leaseId: command.grant.leaseId }
          : {})
      })
    : undefined
  if (commandKey) {
    const expiresAt = cancelledFlowCommandIds.get(commandKey)
    if (expiresAt && expiresAt > Date.now()) {
      cancelledFlowCommandIds.delete(commandKey)
      token.cancelled = true
    } else {
      cancelledFlowCommandIds.delete(commandKey)
      flowCommandControls.set(commandKey, token)
    }
  }
  const runId = command?.grant.runId ?? publication?.taskId ?? crypto.randomUUID()
  const traceId = command?.grant.command.traceId ?? publication?.traceId ?? newTraceId()
  const backgroundRun = transferableGeneration(node) && !command && !publication && !compositeRunContext &&
    editor === useEditorStore.getState().editor
    ? trackBackgroundGenerationRun(editor, projectId, nodeId, { traceId, runId, signal: inputOptions?.abortSignal })
    : undefined
  if (backgroundRun) lifetimes.set(nodeId, backgroundRun.ownsNode)
  const ctx: WorkflowContext = {
    editor: backgroundRun?.editor ?? editor,
    ...(inputOptions?.requestInputs && !command && !publication && !compositeRunContext && node.type === 'ai-process'
      ? { chargeConfirmationNodeId: String(nodeId) } : {}),
    backgroundGenerationReady: backgroundRun?.ready,
    backgroundGenerationDetached: backgroundRun?.isDetached,
    projectId,
    providers,
    token,
    graph,
    ...(prepared ? { plan: prepared.plan } : {}),
    initialProps,
    lifetimes,
    onRemoteSubmission: compositeRunContext?.onRemoteSubmission,
    onKnownOutcome: compositeRunContext?.onKnownOutcome,
    outputs: new Map<string, ContractOutputs>(),
    skippedNodes: new Set<string>(),
    subflowBaseInputs: new Map(),
    runId,
    traceId,
    workflowSpanId: newSpanId(),
    workflowParentSpanId: command?.grant.command.spanId ?? publication?.spanId,
    command,
    externalRootReceipt: publication?.kind === 'external-root-receipt' ? publication.receipt : undefined,
    controlledRequestId: publication?.kind === 'review' ? publication.taskId : undefined,
    taskId: command?.grant.command.taskId,
    isolated: true,
    compositeRunContext,
    compositeResume,
    compositeResumeInputs,
    contextMaterial,
    expectedAgentResume,
    expectedMethodStart,
    workflowInputs: inputOptions,
    externalTaskId: inputOptions?.externalTaskId
  }
  emitWorkflowEvent('workflow.started', '手动运行单个节点', ctx)
  const runSubflow = (request: SubflowRequest): Promise<Record<string, ContractOutputs>> =>
    runSubflowForIterate(ctx, runSubflow, request)

  let result: NodeExecutionResult
  let backgroundProjectName: string | undefined
  const unbindAbort = bindAbort(token, inputOptions?.abortSignal)
  const parentSignal = compositeRunContext?.signal
  const unsubscribe = parentSignal?.onCancel?.(() => cancelRunControl(token))
  try {
    if (parentSignal?.cancelled) cancelRunControl(token)
    // Scoped commands consume only their frozen projection, never the live canvas outputs.
    if (!command?.grant.command.effectiveInputPlanHash) {
      const direct=prepared?.directSources ?? (()=> {
        const upstream=new Set(graph.edges.filter(e=>e.to.nodeId===node.id).map(e=>e.from.nodeId))
        return graph.nodes.filter(n=>upstream.has(n.id))
      })()
      const verification=seedPersistedOutputs(ctx,direct)
      if(verification)await verification
    }
    result = await executeNodeOnce(ctx, node, runSubflow)
  } finally {
    unsubscribe?.()
    unbindAbort()
    if (commandKey && flowCommandControls.get(commandKey) === token)
      flowCommandControls.delete(commandKey)
    try {
      markUndoPoint(ctx.editor, 'node-manual-run')
    } finally {
      if (backgroundRun) {
        try {
          backgroundProjectName = await backgroundRun.finish()
          if (backgroundProjectName !== undefined)
            (inputOptions?.onBackgroundGenerationCommitted ?? inputOptions?.onBackgroundImageCommitted)?.()
        } catch {
          result = { status: 'failed', reason: '生成结果未能写回原画布，请回原项目核对，不要重复提交' }
        }
      }
    }
  }

  reportExternalNodeResult(ctx, nodeId, result)
  const label = `${backgroundProjectName ? `「${backgroundProjectName}」` : ''}${node.title || node.type}`
  if (result.status === 'done') {
    const partial = node.type === 'composite' &&
      Boolean(editor.getShape<NodeCardShape>(nodeId)?.meta.compositePartial)
    toast(`${label} ${partial ? '部分完成，请查看运行步骤' : '已完成'}`)
  } else if (result.status === 'failed') {
    const detail = result.reason?.trim() ?? ''
    toast(`${label} 执行失败${detail ? `：${detail}` : ''}`)
  } else if (result.reason) toast(result.reason)
  emitWorkflowEvent(
    token.cancelled
      ? 'workflow.cancelled'
      : result.status === 'failed'
        ? 'workflow.failed'
        : result.status === 'done'
          ? 'workflow.completed'
          : result.waiting
            ? 'workflow.waiting'
            : 'workflow.cancelled',
    result.waiting && !token.cancelled ? '单节点暂停，等待确认或核对'
      : result.reason ? `单节点运行结束：${result.status}` : '单节点运行结束',
    ctx,
    {
      status: token.cancelled
        ? 'cancelled'
        : result.status === 'failed'
          ? 'failed'
          : result.status === 'done'
            ? 'success'
            : result.waiting
              ? undefined
              : 'cancelled'
    }
  )
  return result
}

function workflowScope(
  fullGraph: ReturnType<typeof deriveGraph>,
  targets: readonly string[]
): { graph: WorkflowContext['graph']; required: Set<string> } {
  const compiled = compileIterationGraph(fullGraph)
  const required = new Set<string>()
  const pending = [...targets]
  while (pending.length > 0) {
    const id = pending.pop()!
    if (required.has(id)) continue
    required.add(id)
    for (const edge of compiled.incoming.get(id) ?? []) pending.push(edge.from.nodeId)
    for (const member of compiled.bodies.get(id)?.members ?? []) pending.push(member)
  }
  const graph = {
    nodes: fullGraph.nodes.filter((node) => required.has(node.id)),
    edges: fullGraph.edges.filter(
      (edge) => required.has(edge.from.nodeId) && required.has(edge.to.nodeId)
    )
  }
  return { graph, required }
}

/**
 * GUI 与 CLI/MCP 共用的确认边界。单节点模式不重跑上游，但运行循环仍会驱动整个循环体。
 */
export function workflowPaidReruns(
  graph: ReturnType<typeof deriveGraph>,
  targets: readonly string[],
  mode: 'single' | 'subgraph'
): RunPlanEntry[] {
  if (mode === 'single' && !graph.nodes.some((node) => node.type === 'iterate' && targets.includes(node.id)))
    return []
  const scoped = workflowScope(graph, targets).graph
  const compiled = compileIterationGraph(scoped)
  const selected = new Set(targets)
  const required = new Set(selected)
  if (mode === 'single') {
    for (const id of selected)
      for (const member of compiled.bodies.get(id)?.members ?? []) required.add(member)
  }
  return paidReruns(deriveRunPlan(
    scoped.nodes, mode === 'single' ? required : undefined, compiled
  ), selected)
}

export function previewWorkflowInputs(
  editor: Editor,
  nodeIds: readonly string[]
): {
  nodeCount: number
  missing: Array<{ nodeId: string; title: string; portId: string; label: string; type: string }>
} {
  const fullGraph = deriveGraph(editor)
  if (nodeIds.some((id) => !fullGraph.nodes.some((node) => node.id === id)))
    throw new Error('NODE_NOT_FOUND')
  const { graph } = workflowScope(fullGraph, nodeIds)
  const compiled = compileIterationGraph(graph)
  const order = compiled.order
  if (compiled.invalidScope) throw new Error(compiled.invalidScope)
  if (!order) throw new Error('WORKFLOW_CYCLE')
  const bodies = compiled.bodyIds
  const executable = order.filter((node) => !bodies.has(node.id))
  return {
    nodeCount: executable.length,
    missing: collectWorkflowInputGaps(
      executable,
      compiled.preflightIncoming,
      [],
      (id) => editor.getShape<NodeCardShape>(id as TLShapeId)?.props
    ).map(({ nodeId, title, port }) => ({
      nodeId,
      title,
      portId: port.id,
      label: port.name,
      type: port.type
    }))
  }
}

async function prepareWorkflowInputs(
  ctx: WorkflowContext,
  order: readonly CanvasNode[]
): Promise<boolean> {
  const options = ctx.workflowInputs
  if (!options?.requestInput && !options?.requestInputs) return true
  let supplied = [...(options.inputs ?? [])]
  let skipped: Array<{ nodeId: string; portId: string }> = [...(options.skippedPorts ?? [])]
  const gaps = collectWorkflowInputGaps(
    order,
    executionPlan(ctx).preflightIncoming,
    supplied,
    (id) => ctx.initialProps?.get(id) ?? ctx.editor.getShape<NodeCardShape>(id as TLShapeId)?.props
  )
  if (options.offerCompositeOverrides && options.requestInputs && (gaps.length || options.promptOptionalOnly)) {
    const needingInput = new Set(gaps.map(gap => gap.nodeId))
    const extra = order.filter(node => options.promptOptionalOnly || needingInput.has(node.id)).flatMap(node =>
      compositeFormExtras(node, executionPlan(ctx).preflightIncoming.get(node.id) ?? [], supplied, gaps, skipped)
    )
    if (gaps.length || extra.some(g => g.source !== 'connected')) gaps.push(...extra)
  }
  if (gaps.length > 0) {
    if (options.requestInputs) {
      // 汇总表单：一次性列出所有缺口，用户填完返回输入集合。
      const values = await options.requestInputs({
        projectId: ctx.projectId,
        gaps,
        onCancel: ctx.token.onCancel
      })
      if (!values || ctx.token.cancelled) return false
      supplied = [...supplied, ...values]
      // 用户留空的可选端口记成「已确认跳过」：节点级预检不再重复弹同一端口（D-15）。
      const filled = new Set(values.map((value) => `${value.nodeId}|${value.portId}`))
      skipped = [
        ...skipped,
        ...gaps
          .filter((gap) => !gap.port.required && !filled.has(`${gap.nodeId}|${gap.port.id}`))
          .map((gap) => ({ nodeId: gap.nodeId, portId: gap.port.id }))
      ]
    } else {
      for (const { nodeId, title, port } of gaps) {
        const value = await options.requestInput!({
          projectId: ctx.projectId,
          title,
          port,
          onCancel: ctx.token.onCancel
        })
        if (!value || ctx.token.cancelled) return false
        supplied.push({ nodeId, portId: port.id, value })
      }
    }
  }
  ctx.workflowInputs = { ...options, inputs: supplied, skippedPorts: skipped }
  return true
}

/** 跳过不是完成：仅空白可选来源可以豁免，占用/缺模型/必需依赖均要上报。 */
function recordRequiredSkip(
  ctx: WorkflowContext,
  node: CanvasNode,
  result: ScheduledNodeResult,
  targeted: boolean
): void {
  if (ctx.token.cancelled || result.waiting || result.status !== 'skipped') return
  ctx.outputs.delete(node.id)
  ctx.skippedNodes.add(node.id)
  if (!targeted && result.optionalSourceSkip) return
  reportRunError(ctx, node.title || node.type, result.reason ?? '节点未执行', {
    nodeId: node.id,
    phase: result.diagnosticPhase === 'input' ? 'input' : 'execution', kind: 'skipped'
  })
}

// Only ordinary generation steps are safe to run beside one another. Agent,
// composite, iteration and other interactive/control nodes remain stable-order
// barriers. Do not infer parallel safety from the resource type or a UI label.
const canvasParallelTypes: ReadonlySet<string> = new Set([
  'image-gen', 'image-edit', 'video', 'speech', 'tts', 'voice-design', 'ai-process'
])

async function runCanvasSchedule(
  ctx: WorkflowContext, order: CanvasNode[], targeted: (id: string) => boolean
): Promise<NodeExecutionResult | null> {
  const store = useEngineStore.getState()
  const plan = executionPlan(ctx)
  const roots = new Map<string, string[]>()
  const runSubflow = (request: SubflowRequest): Promise<Record<string, ContractOutputs>> =>
    runSubflowForIterate(ctx, runSubflow, request)
  const runOne = async (node: CanvasNode): Promise<NodeExecutionResult | null> => {
    await waitForResume(ctx.token)
    if (ctx.token.cancelled) return null
    if (ctx.workflowInputs?.resumeCompletedNodeIds?.includes(node.id)) {
      if (!ctx.outputs.has(node.id)) {
        roots.set(node.id, [node.id])
        store.addError(node.title || node.type, '已完成步骤的输出不可用，未重新执行', {
          nodeId: node.id, phase: 'input', kind: 'review', rootCauseIds: [node.id]
        })
        return null
      }
      // 台账已确认成功且输出已复用：只推进进度，不再发起任何模型/供应商调用。
      store.nodeDone()
      return null
    }
    store.setCurrent(node.title || node.type, node.id)
    const ancestors = [...new Set([
      ...(plan.incoming.get(node.id) ?? []),
      ...(plan.bodies.get(node.id)?.external ?? [])
    ].flatMap((edge) => roots.get(edge.from.nodeId) ?? []))]
    if (ancestors.length) {
      roots.set(node.id, ancestors)
      ctx.outputs.delete(node.id)
      const titles = ancestors.map((id) => plan.byId.get(id)?.title || id).join('、')
      const reason = `上游「${titles}」未成功，本节点未执行`
      store.addError(node.title || node.type, reason, {
        nodeId: node.id, phase: 'input', kind: 'blocked', rootCauseIds: ancestors
      })
      const id = node.id as TLShapeId
      // Never overwrite another task's live record or its unresolved paid receipt.
      const current = ctx.editor.getShape<NodeCardShape>(id)
      if (current && ctx.lifetimes.get(node.id)?.() && !hasNodeTask(ctx.projectId, node.id) &&
          !nodeTests.has(nodeTestKey(ctx.projectId, node.id)) && !current.meta?.compositeWaiting &&
          !readNodeRunRecord(current.meta?.nodeRun)?.requiresResultCheck) {
        setExec(ctx, id, 'idle')
        finishRunRecord(ctx, node, id, {
          runId: ctx.runId, traceId: ctx.traceId, nodeExecutionId: newNodeExecutionId(),
          status: 'skipped', startedAt: Date.now(), inputs: {}, rootCauseIds: ancestors
        }, 'skipped', { error: { phase: 'input', reason } })
      }
      if (ctx.externalTaskId && typeof window !== 'undefined') {
        try {
          window.api.reportLocalAgentStep?.({
            taskId: ctx.externalTaskId,
            projectId: ctx.projectId,
            nodeId: node.id,
            status: 'skipped'
          })
        } catch {
          // Best-effort progress only.
        }
      }
      return null
    }
    const previous = readNodeRunRecord(ctx.editor.getShape<NodeCardShape>(node.id as TLShapeId)?.meta?.nodeRun)
    if (previous?.requiresResultCheck && ((node.type === 'ai-process' || node.type === 'chat') || !ctx.workflowInputs?.confirmPaidRerun)) {
      roots.set(node.id, [node.id])
      store.addError(node.title || node.type, '原任务结果待核对，未再次提交。先核对供应商任务，再单独运行此节点。', {
        nodeId: node.id, phase: 'execution', kind: 'review'
      })
      return null
    }
    const result = await executeNodeOnce(ctx, node, runSubflow)
    reportExternalNodeResult(ctx, node.id, result)
    if (result.waiting) {
      useEngineStore.setState({ lastWait: { nodeId: node.id, label: node.title || node.type } })
      return result
    }
    if (ctx.token.cancelled) return null
    recordRequiredSkip(ctx, node, result, targeted(node.id))
    if (result.status === 'failed') roots.set(node.id, [node.id])
    if (result.status === 'done') store.nodeDone()
    return null
  }

  // Preflight normally satisfies every requested port. If this particular node
  // might still need a GUI form, do not run it beside another interactive node.
  const canOverlap = (node: CanvasNode): boolean => {
    if (!canvasParallelTypes.has(node.type)) return false
    const options = ctx.workflowInputs
    if (!options?.requestInputs && !options?.requestInput) return true
    const supplied = options.inputs ?? []
    return missingWorkflowPorts(node, ctx.initialProps.get(node.id)?.text ?? '',
      plan.incoming.get(node.id) ?? [], new Map(), supplied, options.offerCompositeOverrides)
      .every((port) => supplied.some((input) => input.nodeId === node.id && input.portId === port.id) ||
        (!port.required && options.skippedPorts?.some((input) => input.nodeId === node.id && input.portId === port.id)))
  }
  const lanes = new Map<string, string | undefined>()
  ctx = { ...ctx, canvasLanes: lanes }
  return runReadyCanvasSegments(order, canOverlap,
    (node) => (plan.incoming.get(node.id) ?? []).map((edge) => edge.from.nodeId),
    runOne, () => ctx.token.cancelled, async (nodes) => {
      const resolveLane = connectionLaneResolver(ctx.providers, executionGateway(ctx.token, ctx.projectId))
      // Bound discovery as well as execution. No work past an interactive barrier
      // is looked up; cancellation cannot start provider work as a side effect.
      for (let cursor = 0; cursor < nodes.length && !ctx.token.cancelled; cursor += 8)
        await Promise.all(nodes.slice(cursor, cursor + 8).map(async n => { lanes.set(n.id, await resolveLane(n)) }))
      return lanes
    })
}

export async function runWorkflow(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  inputOptions?: WorkflowInputOptions,
  admitted?: { graph: ReturnType<typeof deriveGraph>; assertCurrent: () => void }
): Promise<'completed' | 'failed' | 'cancelled' | 'waiting' | void> {
  const store = useEngineStore.getState()
  if (store.phase !== 'idle' || activeWorkflow) {
    if (admitted) throw new Error('ENGINE_BUSY')
    return
  }
  admitted?.assertCurrent()
  const graph = admitted?.graph ?? withoutAgentFlowControlledNodes(deriveGraph(editor))
  if (graph.nodes.length === 0) return toast('画布上没有可执行节点')
  const compiled = compileIterationGraph(graph)
  const order = compiled.order
  if (compiled.invalidScope) return toast(compiled.invalidScope)
  if (!order) return toast('工作流存在循环连线，无法执行')
  const resumeIds = inputOptions?.resumeCompletedNodeIds
  const resumeMode = resumeIds !== undefined
  const resumeFilter = new Set(resumeIds ?? [])
  const preflightGraph = resumeFilter.size > 0
    ? { ...graph, nodes: graph.nodes.filter((node) => !resumeFilter.has(node.id)) }
    : graph
  if (preflightGraph.nodes.some((node) => agentNeedsDecisionModel(editor, node)))
    return toast('请在节点设置中选择决策模型。')
  const token = createRunControl()
  registerRunControls(token)
  const unbindAbort = bindAbort(token, inputOptions?.abortSignal)
  try {
    if (token.cancelled) return 'cancelled'
    const imagePreflight = preflightWorkflowImageModels(
      preflightGraph, providers, executionGateway(token, projectId), inputOptions?.inputs
    )
    const invalidImageModels = imagePreflight ? await imagePreflight : []
    if (token.cancelled) return 'cancelled'
    if (invalidImageModels.length) {
      const message = `AI 处理节点「${invalidImageModels.join('、')}」需要通过图片输入验证的模型。`
      if (admitted) throw new Error(message)
      return toast(message)
    }
    const initialProps = snapshotNodeProps(editor, graph.nodes)
    const lifetimes = new Map(Array.from(initialProps.keys(), (id) => [id, nodeLifetime(editor, id)]))
    const agentConfigs = preflightGraph.nodes
      .filter((node) => node.type === 'agent')
      .map((node) => node.params.config)
    if (agentConfigs.length > 0) {
      const modelPreflightError = await preflightAgentDecisionModels(agentConfigs)
      if (token.cancelled) return 'cancelled'
      if (modelPreflightError) return toast(modelPreflightError)
    }
    const reviewConfigs = preflightGraph.nodes
      .filter((node) => node.type === 'ai-review')
      .map((node) => node.params.config)
    if (reviewConfigs.length > 0) {
      const reviewPreflightError = await preflightReviewDecisionModels(reviewConfigs)
      if (token.cancelled) return 'cancelled'
      if (reviewPreflightError) return toast(reviewPreflightError)
    }
    // T07（F07）：全图运行前明确范围与规模。确认弹窗仅在涉及生成模型时出现——
    // 费用提示是弹窗存在的意义；纯本地转换的画布直接运行，也避免测试环境挂起。
    const plan = deriveRunPlan(graph.nodes, undefined, compiled)
    if (!resumeMode && plan.willGenerate.length > 0) {
      const proceed = await useConfirmStore.getState().confirm({
        title: '运行整个画布',
        message: formatRunPlan(plan),
        confirmText: '开始运行'
      }, token.onCancel)
      if (token.cancelled) return 'cancelled'
      if (!proceed) return 'cancelled'
    }

    const iterationBodies = compiled.bodyIds
    const executableOrder = order.filter((node) => !iterationBodies.has(node.id))
    const ctx: WorkflowContext = {
      handoffStandaloneHuman: Boolean(admitted),
      editor,
      workflowInputs: inputOptions,
      externalTaskId: inputOptions?.externalTaskId,
      projectId,
      providers,
      token,
      graph,
      initialProps,
      plan: compiled,
      lifetimes,
      outputs: new Map<string, ContractOutputs>(),
      skippedNodes: new Set<string>(),
      subflowBaseInputs: new Map(),
      runId: crypto.randomUUID(),
      traceId: newTraceId(),
      workflowSpanId: newSpanId()
    }
    const resumeSet = resumeMode ? seedResumeOutputs(ctx, resumeIds!) : undefined
    const pendingOrder = resumeSet ? executableOrder.filter((node) => !resumeSet.has(node.id)) : executableOrder
    if (!(await prepareWorkflowInputs(ctx, pendingOrder)) || token.cancelled) return 'cancelled'
    // User edits while a model preflight, charge dialog or input form is pending
    // invalidate the external grant before any node executes. Once started the
    // scheduler retains this frozen topology, parameter snapshot and lifetimes.
    admitted?.assertCurrent()
    store.beginRun(executableOrder.length)
    emitWorkflowEvent('workflow.started', '工作流开始执行', ctx, {
      attributes: { itemCount: executableOrder.length }
    })

    const waiting = await runCanvasSchedule(ctx, executableOrder, () => executableOrder.length === 1)

    const after = useEngineStore.getState()
    if (waiting) {
      const reason = waiting.reason ?? '节点流等待人工输入'
      toast(reason)
      emitWorkflowEvent('workflow.waiting', '工作流暂停，等待确认或核对', ctx)
      markUndoPoint(editor, 'workflow-run-waiting')
      return 'waiting'
    }
    if (token.cancelled) {
      toast('工作流已停止')
      emitWorkflowEvent('workflow.cancelled', '工作流已停止', ctx, { status: 'cancelled' })
      markUndoPoint(editor, 'workflow-run')
      return 'cancelled'
    } else if (after.errors.length > 0) {
      toast(`工作流结束：${issueSummary(after.errors)}`)
      emitWorkflowEvent('workflow.failed', '工作流完成，部分节点失败', ctx, {
        status: 'failed',
        attributes: {
          failedCount: after.errors.filter((e) => !e.kind && e.nodeId).length,
          blockedCount: after.errors.filter((e) => e.kind === 'blocked').length,
          reviewCount: after.errors.filter((e) => e.kind === 'review').length
        }
      })
      markUndoPoint(editor, 'workflow-run')
      return 'failed'
    } else {
      toast('工作流执行完成')
      emitWorkflowEvent('workflow.completed', '工作流执行完成', ctx, { status: 'success' })
      markUndoPoint(editor, 'workflow-run')
      return 'completed'
    }
  } finally {
    unbindAbort()
    clearRunControls(token)
  }
}

/**
 * 运行指定目标节点及其全部上游依赖。它通过真实图边求闭包，不会猜测步骤、
 * 不会碰画布中未选中的并行分支；用于框选一段流程后的局部运行。
 */
export async function runWorkflowForNodes(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  targetNodeIds: TLShapeId[],
  inputOptions?: WorkflowInputOptions
): Promise<'completed' | 'failed' | 'cancelled' | 'waiting' | void> {
  const store = useEngineStore.getState()
  if (store.phase !== 'idle' || activeWorkflow) return
  const token = createRunControl()
  registerRunControls(token)
  const unbindAbort = bindAbort(token, inputOptions?.abortSignal)
  try {
    if (token.cancelled) return 'cancelled'
    const fullGraph = deriveGraph(editor)
    const targets = [...new Set(targetNodeIds)].filter((id) =>
      fullGraph.nodes.some((node) => node.id === id)
    )
    if (targets.length === 0) return toast('所选节点不存在或尚未保存到画布')

    const controlled = agentFlowControlledNodeIds(fullGraph)
    if (targets.some((id) => controlled.has(id)))
      return toast('该节点由主 Agent 协调，请运行对应流程')
    const { graph, required } = workflowScope(fullGraph, targets)
    if ([...required].some((id) => controlled.has(id)))
      return toast('所选流程包含由主 Agent 协调的节点，请运行对应流程')
    for (const input of inputOptions?.inputs ?? []) {
      const target = graph.nodes.find((candidate) => candidate.id === input.nodeId)
      const acceptsImageSource = target?.type === 'image' && input.portId === 'out-image'
      if (
        !target ||
        (!acceptsImageSource && !portsOf(target).in.some((port) => port.id === input.portId))
      ) {
        throw new Error('临时输入必须指向本次流程内的有效端口')
      }
      if (
        graph.edges.some(
          (edge) => edge.to.nodeId === input.nodeId && edge.to.portId === input.portId
        )
      ) {
        throw new Error('已连线的输入由上游提供，不能用临时值覆盖')
      }
    }
    const compiled = compileIterationGraph(graph)
    const order = compiled.order
    if (compiled.invalidScope) return toast(compiled.invalidScope)
    if (!order) return toast('所选子图存在循环连线，无法执行')
    const resumeIds = inputOptions?.resumeCompletedNodeIds
    const resumeMode = resumeIds !== undefined
    const resumeFilter = new Set(resumeIds ?? [])
    const preflightGraph = resumeFilter.size > 0
      ? { ...graph, nodes: graph.nodes.filter((node) => !resumeFilter.has(node.id)) }
      : graph
    if (preflightGraph.nodes.some((node) => agentNeedsDecisionModel(editor, node)))
      return toast('请在节点设置中选择决策模型。')
    const imagePreflight = preflightWorkflowImageModels(
      preflightGraph, providers, executionGateway(token, projectId), inputOptions?.inputs
    )
    const invalidImageModels = imagePreflight ? await imagePreflight : []
    if (token.cancelled) return 'cancelled'
    if (invalidImageModels.length) {
      const message = `AI 处理节点「${invalidImageModels.join('、')}」需要通过图片输入验证的模型。`
      return toast(message)
    }
    const initialProps = snapshotNodeProps(editor, graph.nodes)
    const lifetimes = new Map(Array.from(initialProps.keys(), (id) => [id, nodeLifetime(editor, id)]))
    const agentConfigs = preflightGraph.nodes
      .filter((node) => node.type === 'agent')
      .map((node) => node.params.config)
    if (agentConfigs.length > 0) {
      const modelPreflightError = await preflightAgentDecisionModels(agentConfigs)
      if (token.cancelled) return 'cancelled'
      if (modelPreflightError) return toast(modelPreflightError)
    }
    const reviewConfigs = preflightGraph.nodes
      .filter((node) => node.type === 'ai-review')
      .map((node) => node.params.config)
    if (reviewConfigs.length > 0) {
      const reviewPreflightError = await preflightReviewDecisionModels(reviewConfigs)
      if (token.cancelled) return 'cancelled'
      if (reviewPreflightError) return toast(reviewPreflightError)
    }
    const iterationBodies = compiled.bodyIds
    const targetIds = new Set<string>(targets)
    const runPlan = deriveRunPlan(graph.nodes, undefined, compiled)
    const rerunPaidUpstream = paidReruns(runPlan, targetIds)
    if (!resumeMode && rerunPaidUpstream.length > 0 && !inputOptions?.confirmPaidRerun) {
      const proceed = await useConfirmStore.getState().confirm({
        title: '将重新执行上游节点',
        message: formatRunPlan({ ...runPlan, willGenerate: rerunPaidUpstream }),
        confirmText: '继续运行'
      })
      if (token.cancelled) return 'cancelled'
      if (!proceed) return
    }

    const executableOrder = order.filter((node) => !iterationBodies.has(node.id))
    const ctx: WorkflowContext = {
      editor,
      workflowInputs: inputOptions,
      usedWorkflowInputs: new Set(),
      externalTaskId: inputOptions?.externalTaskId,
      projectId,
      providers,
      token,
      graph,
      initialProps,
      plan: compiled,
      lifetimes,
      outputs: new Map<string, ContractOutputs>(),
      skippedNodes: new Set<string>(),
      subflowBaseInputs: new Map(),
      runId: crypto.randomUUID(),
      traceId: newTraceId(),
      workflowSpanId: newSpanId()
    }
    const resumeSet = resumeMode ? seedResumeOutputs(ctx, resumeIds!) : undefined
    const pendingOrder = resumeSet ? executableOrder.filter((node) => !resumeSet.has(node.id)) : executableOrder
    if (!(await prepareWorkflowInputs(ctx, pendingOrder)) || token.cancelled) {
      toast('子图运行已停止')
      return 'cancelled'
    }
    store.beginRun(executableOrder.length)
    emitWorkflowEvent('workflow.started', '子图开始执行', ctx, {
      attributes: { itemCount: executableOrder.length }
    })
    const waiting = await runCanvasSchedule(ctx, executableOrder, (id) => targetIds.has(id))

    if (
      !waiting &&
      !token.cancelled &&
      ctx.workflowInputs?.inputs?.some((entry) =>
        !ctx.usedWorkflowInputs?.has(JSON.stringify([entry.nodeId, entry.portId])) &&
        !useEngineStore.getState().errors.some((e) => e.nodeId === entry.nodeId &&
          (e.kind === 'blocked' || e.kind === 'review')))
    ) {
      reportRunError(ctx, '临时输入', '存在未使用的临时输入', { phase: 'input' })
    }
    const after = useEngineStore.getState()
    if (waiting) {
      const reason = waiting.reason ?? '节点流等待人工输入'
      toast(reason)
      emitWorkflowEvent('workflow.waiting', '子图暂停，等待确认或核对', ctx)
      markUndoPoint(editor, 'workflow-run-subgraph-waiting')
      return 'waiting'
    }
    if (token.cancelled) {
      toast('子图运行已停止')
      emitWorkflowEvent('workflow.cancelled', '子图运行已停止', ctx, { status: 'cancelled' })
    } else if (after.errors.length > 0) {
      toast(`子图结束：${issueSummary(after.errors)}`)
      emitWorkflowEvent('workflow.failed', '子图完成，部分节点失败', ctx, {
        status: 'failed',
        attributes: {
          failedCount: after.errors.filter((e) => !e.kind && e.nodeId).length,
          blockedCount: after.errors.filter((e) => e.kind === 'blocked').length,
          reviewCount: after.errors.filter((e) => e.kind === 'review').length
        }
      })
    } else {
      toast(`已运行所选流程（${executableOrder.length} 个节点）`)
      emitWorkflowEvent('workflow.completed', '子图执行完成', ctx, {
        status: 'success',
        attributes: { itemCount: executableOrder.length }
      })
    }
    markUndoPoint(editor, 'workflow-run-subgraph')
    return token.cancelled ? 'cancelled' : after.errors.length > 0 ? 'failed' : 'completed'
  } finally {
    unbindAbort()
    clearRunControls(token)
  }
}

/** 向后兼容右侧详情面板的“运行至此节点”动作。 */
export async function runWorkflowToNode(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  targetNodeId: TLShapeId,
  inputOptions?: WorkflowInputOptions
): Promise<void> {
  await runWorkflowForNodes(editor, projectId, providers, [targetNodeId], inputOptions)
}
