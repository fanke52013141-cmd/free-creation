import type { CompositeManifest } from '../composite/manifest'
import type { ContractInputMap } from '../engine/inputs'
import type { NodeValue } from '../engine/values'
import type { CancelSignal } from './executor-types'

export interface CompositeRunChainEntry {
  capabilityId: string
  version: string
}

/**
 * 嵌套运行的祖先上下文（W3）：chain 含调用方节点流自身，expandedNodes 为
 * 祖先链累计展开的内部节点数。顶层调用缺省；递归/深度/预算在运行期与发布期同口径拒绝。
 */
export interface CompositeRunContext {
  chain: CompositeRunChainEntry[]
  expandedNodes: number
  /** 仅隔离执行器内传递；不写入台账或跨 IPC 序列化。 */
  signal?: CancelSignal
  onRemoteSubmission?: () => void
  /** headless 执行（脱离项目/画布）：跳过 Agent-Flow 占用门禁等画布特有检查。 */
  headless?: boolean
}

export interface CompositeRunRequest {
  manifest: CompositeManifest
  inputs: ContractInputMap
  /** 外层运行 ID（父运行）；节点流自身每次调用拥有独立 runId。 */
  runId?: string
  /** 调用方指定的本次运行 ID（headless 外部入口预先分配，供台账轮询）；缺省内部生成。 */
  ownRunId?: string
  /** 仅同一进程内使用：领取执行代后、开始任何内部步骤前发送受理回执。 */
  onAdmitted?: () => void
  /** 画布上的节点流实例 ID；用于运行记录关联到具体实例。 */
  instanceNodeId?: string
  signal?: CancelSignal
  onRemoteSubmission?: () => void
  /** 调用方节点流的祖先上下文；顶层调用缺省。 */
  parentContext?: CompositeRunContext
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

export interface CompositeRunFailure {
  /** 稳定错误码：INPUT_REQUIRED / REQUIRED_OUTPUT_MISSING / NODE_FAILED / ... */
  code: string
  /** input / step / output / runtime */
  phase: 'input' | 'step' | 'output' | 'runtime'
  /** 可定位的内部节点与端口（没有则为空）。 */
  nodeId?: string
  portId?: string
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
}

/** 将画布/headless 共用的输入包 Map 序列化为运行台账记录；多值端口保留顺序。 */
export function serializeCompositeInputValues(
  inputs: ContractInputMap
): Record<string, unknown> {
  return serializeCompositeInputEntries(
    [...inputs.entries()].flatMap(([portId, packets]) =>
      packets.map(({ value }) => ({ portId, value }))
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
