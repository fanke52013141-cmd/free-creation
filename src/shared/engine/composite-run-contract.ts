import type { CompositeManifest } from '../composite/manifest'
import type { CompositeExpansionVersion } from '../composite/expansion'
import type { ContractInputMap } from '../engine/inputs'
import type { NodeValue } from '../engine/values'
import type { CancelSignal } from './executor-types'

export interface CompositeRunChainEntry {
  capabilityId: string
  version: string
}

/**
 * 嵌套运行的上下文：chain 含调用方节点流自身；根运行准入已核验整棵实际调用树。
 */
/** Local admission gate shared by all descendants of a fail-fast composite. */
export interface CompositeDispatchGate {
  readonly stopped: boolean
  onStop(listener: () => void): () => void
}

export const OPTIONAL_BRANCH_WAIT = 'OPTIONAL_BRANCH_WAIT'
export const OPTIONAL_BRANCH_WAIT_MESSAGE = '可选分支失败，不会自动重跑；请继续提交独立的人工任务。'
export interface CompositeResumeWithWarnings {
  claimed: true
  runId: string
  attemptId: string
  contentHash: string
  revision: number
  stepKey: string
  failedSteps: string[]
}
export const PARTIAL_BRANCH_FAILURE = 'PARTIAL_BRANCH_FAILURE'

export interface CompositeRunContext {
  /** 仅真实的节点流运行 ID；普通节点 executionId 不是台账父运行。 */
  compositeRunId?: string
  dispatchGate?: CompositeDispatchGate
  /** 在释放失败步骤资源额度前关闭该节点流的未发任务闸门。 */
  onStepFailure?: (reason?: string, cancelled?: boolean) => void
  chain: CompositeRunChainEntry[]
  /** 仅当前调用链共享的固定版本快照；不得写入台账或跨 IPC 传输。 */
  preflightVersions?: ReadonlyMap<string, CompositeExpansionVersion | null>
  /** 仅隔离执行器内传递；不写入台账或跨 IPC 序列化。 */
  signal?: CancelSignal
  /** Monotonic renderer clock; prevents new executor side effects after the segment deadline. */
  deadlineAt?: number
  onRemoteSubmission?: () => void
  /** Matching, explicit rejection from the gateway; never infer it from error text. */
  onKnownOutcome?: (code?: string) => void
  /** headless 执行（脱离项目/画布）：跳过 Agent-Flow 占用门禁等画布特有检查。 */
  headless?: boolean
}

export interface CompositeRunRequest {
  manifest: CompositeManifest
  inputs: ContractInputMap
  /** 调用方指定的本次运行 ID（headless 外部入口预先分配，供台账轮询）；缺省内部生成。 */
  ownRunId?: string
  /** 仅同一进程内使用：领取执行代后、开始任何内部步骤前发送受理回执。 */
  onAdmitted?: () => void
  /** 画布上的节点流实例 ID；用于运行记录关联到具体实例。 */
  instanceNodeId?: string
  signal?: CancelSignal
  onRemoteSubmission?: () => void
  onKnownOutcome?: (code?: string) => void
  /** 调用方节点流的祖先上下文；顶层调用缺省。 */
  parentContext?: CompositeRunContext
  /** 已准入的 Agent Flow 命令运行号；普通画布运行无此字段。 */
  parentCommandRunId?: string
  /** headless 执行标志（脱离项目/画布）；嵌套运行经 parentContext 继承。 */
  headless?: boolean
  /** 公开输入值（创建运行时原子落盘，供人工等待续跑与受控重试恢复原输入）。 */
  inputValues?: Record<string, unknown>
  /** W4 受控重试：重试链根运行 ID（受控上限按根计数）。 */
  retryOf?: string
  /** AF-07：续跑同一运行（人工等待满足后）；复用既有 runId，跳过已完成步骤。 */
  resumeRunId?: string
  resumeWaitRevision?: number
  /** AF-07：已满足的人工等待提交值（按内部节点 ID），续跑时消费为人工任务输出。 */
  humanSubmissions?: Record<
    string,
    import('../agent-flow/node-contracts').HumanTaskValue
  >
  /** AF-07：续跑时已完成的内部节点 ID（跳过重跑，保护已付费任务）。 */
  completedSteps?: string[]
  /** AF-07：已完成节点的运行结果回放（nodeId → {nodeResult,nodeRun}），续跑时写入隔离 editor 供下游消费。 */
  stepOutputs?: Record<string, { nodeResult: string | null; nodeExtra?: string; humanTask?: string; nodeRun: unknown }>
}

export interface CompositeRunReceiptQuery {
  runId: string
  attemptId: string
  stepKey?: string
}

export interface CompositeRunReceiptRead {
  run: { id: string; status: string; outputValues: unknown; errorCode: string | null }
  step: { status: string; nodeType: string; confirmedFailure?: boolean } | null
  checkpoint: NonNullable<CompositeRunRequest['stepOutputs']>[string] | null
  wait: { stepKey: string | null; revision: number; state: string } | null
}

export interface CompositeRunFailure {
  /** 稳定错误码：INPUT_REQUIRED / REQUIRED_OUTPUT_MISSING / NODE_FAILED / ... */
  code: string
  /** input / step / output / runtime */
  phase: 'input' | 'step' | 'output' | 'runtime'
  /** 可定位的内部节点与端口（没有则为空）。 */
  nodeId?: string
  portId?: string
  /** 公开输入/交付端口 ID（不含 in-/out- 前缀）。 */
  publicPortId?: string
}

export interface CompositeRunOutcome {
  /** 本次节点流子运行 ID；与外层工作流/Agent 运行 ID 区分。 */
  runId: string
  status: 'done' | 'failed' | 'waiting'
  reason?: string
  /** AF-07：等待人工的内部节点 ID（status=waiting 时）；提交后经续跑消费。 */
  waitingStepKey?: string
  /** 本次运行按公开输出 ID 收集的正式结果；不含未映射的内部结果。 */
  outputs?: Record<string, NodeValue>
  /** 兼容旧执行器的单一业务媒体产物。 */
  media?: { mediaId: string; mediaPath: string; mime: string }
  /** 内部运行摘要，供诊断/未来持久化使用，不进入公开端口。 */
  stepCount?: number
  failure?: CompositeRunFailure
  /** 必填输出完整且有可用产物，明确说明有分支未完成。 */
  partial?: CompositeRunFailure
  /** 失败时仅供台账查询，不能连接到下游。 */
  partialOutputs?: Record<string, NodeValue>
  /** Parent fail-fast stopped this subflow before it could dispatch remaining work. */
  dispatchStopped?: true
}

/** 将画布/headless 共用的输入包 Map 序列化为运行台账记录；多值端口保留顺序。 */
export function serializeCompositeInputValues(
  inputs: ContractInputMap
): Record<string, unknown> {
  return serializeCompositeInputEntries(
    [...inputs.entries()].flatMap(([portId, packets]) =>
      packets.map(({ value }) => ({ portId, value: 'mediaId' in value
        ? {kind:'media', mediaId:value.mediaId}
        : value }))
    )
  )
}

/** headless 与画布统一：单值兼容旧记录，同一端口的多值保持原序（包括重复值）。 */
export function serializeCompositeInputEntries(
  entries: ReadonlyArray<{ portId: string; value: unknown }>
): Record<string, unknown> {
  const grouped = new Map<string, unknown[]>()
  for (const { portId, value } of entries) {
    const group = grouped.get(portId)
    if (group) group.push(value)
    else grouped.set(portId, [value])
  }
  return Object.fromEntries(
    [...grouped].map(([portId, values]) => [portId, values.length === 1 ? values[0] : values])
  )
}
