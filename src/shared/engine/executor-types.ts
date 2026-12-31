// 节点执行器统一接口（从 renderer/executor-types.ts 移入共享层）
//
// 依赖方向（单向 DAG，无循环）：
//   executors ← executor-types ← gateway-client ← shared/types
//
// 关键变化：NodeExecutionContext 新增 gateway 字段，执行器通过依赖注入
// 获得 GatewayClient，不再直接访问 window.api。
import type { CanvasNode, ProviderSummary } from '../types'
import type { GatewayClient } from './gateway-client'
import type { ContractInputMap, ContractOutputs } from './inputs'

/**
 * 共享层节点形状接口。renderer 的 NodeCardShape（tldraw TLBaseShape）满足此接口；
 * headless 执行路径构造一个等价的纯数据对象即可。
 */
export interface NodeShape {
  props: {
    nodeType: string
    title: string
    config: string
    text: string
    mediaId: string
    mediaPath: string
    mediaMime: string
    exec: string
    w: number
    h: number
  }
  meta?: {
    storyboardFrameRefs?: unknown
    storyboardFrameTakes?: unknown
    nodeRun?: unknown
    archivedDeliveries?: string
    compositeResultStale?: boolean
    nodeResult?: string
    iterationCheckpoint?: unknown
    /**
     * 一次运行产生的「非媒体」结构化端口值，按端口 ID 存放（JSON 字符串）。
     * 例如配音节点的 out-subtitle 字幕、音色设计节点的 out-json 音色档案。
     * 用独立字段而不是塞进 nodeResult，避免破坏媒体结果集合的同一种输出语义。
     */
    nodeExtra?: string
    /**
     * 状态机节点的权威实例（JSON 字符串）。只有 stateMachineExecutor 推进它；
     * UI 只写 stateMachinePending 提交人工事件。
     */
    stateMachine?: string
    /** 状态机节点待应用的人工提交事件（JSON 字符串），运行时由执行器校验并消费。 */
    stateMachinePending?: string
  }
}

/**
 * 执行器允许写入的额外 meta 字段白名单。
 * 运行器据此更新 shape.meta，执行器不直接改 shape.meta（保持单一写入入口）。
 */
export interface NodeMetaPatch {
  /** Per-item copy-on-write pages. Empty string retires a checkpoint after compaction. */
  iterationCheckpoint?: import('./executors/iterate').IterationCheckpoint | ''
  agentTask?: string
  nodeExtra?: string
  /** C1：文本节点被 Agent 调度执行时，合并结果写 nodeResult（不写回正文，
   *  保持固定语义修订）；输出投影按 nodeRun.runId 匹配读取。 */
  nodeResult?: string
  /** 视频供应商任务号：仅供退出/重进后接回后台任务，不属于节点配置意图。 */
  videoTaskId?: string
  /** Serialized submission identity and source summary; immutable until the next run. */
  videoTaskOwner?: string
  /** 状态机节点权威实例（仅 stateMachineExecutor 写入）。 */
  stateMachine?: string
  /** 状态机节点待应用人工事件；执行器消费后写空串清除（tldraw meta 浅合并，删键不生效）。 */
  stateMachinePending?: string
  /** C4：人工任务节点权威实例（仅 humanTaskExecutor 写入）。 */
  humanTask?: string
  /** C4：人工任务待应用结果提交；执行器消费后写空串清除（tldraw meta 浅合并，删键不生效）。 */
  humanTaskPending?: string
  humanTaskDraft?: string
  humanTaskView?: string
  /** 节点流实例的真实子运行 ID，供运行步骤台账查询。 */
  compositeRunId?: string
  /** 本次节点流部分完成的安全诊断，只存代码和定位。 */
  compositePartial?: string
  /** Outer node execution epoch whose details are displayed by this instance. */
  compositeCanvasRunId?: string
  /** Waiting presentation tracks the persisted composite ledger, not a generic skip. */
  compositeWaiting?: { runId: string; stepKey: string } | false
  compositeResultStale?: boolean
}

/** 运行控制信号。暂停在当前原子任务结束后生效；停止会解除暂停等待。 */
export interface CancelSignal {
  readonly cancelled: boolean
  readonly paused?: boolean
  /**
   * 订阅本次运行的取消（停止），返回退订函数。用于本地媒体等
   * 不值得等待的进行中调用：停止一旦发生立即回调，执行器可以通知
   * 主进程终止子进程，而不是等 IPC 自然返回后再丢弃结果。
   * 渲染器运行控制已实现；纯执行器单测的最小 mock 可以不注入。
   */
  onCancel?(listener: () => void): () => void
}

/**
 * 子流程执行请求（循环控制节点用）。循环节点为列表里每一项构造该请求，
 * 运行器据此执行「循环体」节点链：对当前项执行一次，返回各节点输出。
 */
export interface SubflowRequest {
  nodeIds: string[]
  item: Record<string, unknown>
  index: number
  /** 本轮循环的总项数：呈现层据此把 N 条分支以循环为中心上下对称均分。 */
  itemCount?: number
  itemId?: string
  /** Only a non-empty string unique within the current batch can survive reordering. */
  itemIdUnique?: boolean
  itemRunId?: string
  /** Incomplete attempts may provide verified prior steps; hosts must revalidate them. */
  resumeOutputs?: Record<string, ContractOutputs>
  /** Exact interrupted image node. Recovery is read-only and cannot replay a missing paid prefix. */
  recoverableImageNode?: string
  /** 一旦子流程发起可能计费的请求，禁止整项自动重放。 */
  onRemoteSubmission?: () => void
  iterationNodeId?: string
  itemTargets?: Array<{ nodeId: string; portId: string }>
}

export type SubflowOutput = Record<string, ContractOutputs>

export type NodeExecutionPhase =
  'input' | 'capability' | 'execution' | 'request' | 'result' | 'output'

export interface NodeExecutionTarget {
  operation: string
  featureKey?: string
  providerId?: string
  providerName?: string
  modelId?: string
  modelName?: string
}

/**
 * 诊断上下文（日志规范 L01）：由运行器统一注入，执行器只读。
 * 节点 span 复用 nodeExecutionId 作为 spanId，parentSpanId 指向工作流级 span；
 * 迭代项执行时附带 batchId/itemId（稳定子项身份，不用数组位置）。
 * 不携带任何请求正文或密钥；gateway 侧透传见 contracts 的 GatewayDiagnosticsContext。
 */
export interface NodeDiagnosticsContext {
  traceId: string
  taskId?: string
  nodeExecutionId: string
  spanId: string
  parentSpanId?: string
  batchId?: string
  itemId?: string
}

/**
 * 执行器拿到的上下文：运行器为每个节点组装一次，包含执行所需的全部只读输入与受控写入入口。
 *
 * gateway 字段是 P3 新增：执行器通过此接口调用模型网关（聊天/生图/视频/音频），
 * 而不是直接访问 window.api。renderer 运行器注入 IPC 包装，headless 运行器注入
 * 直接调用 main/gateway 模块的实现。
 */
export interface NodeExecutionContext {
  /** Internal receipt from the admitted host; no model dispatch on output projection. */
  externalRootReceipt?: import('../agent-flow/desktop-tasks').FlowAgentReply
  /** Only the external whole-canvas parent transfers control to an unbound human assignment. */
  handoffStandaloneHuman?: boolean
  executionId?: string
  iteration?: import('../contracts').IterationIdentity
  /** Desktop form submission scoped to the observed coordinator wait. */
  contextMaterial?: { taskId: string; waitRevision: number; text: string }
  /** Explicit resume from a verified pending human decision; never fall back to a new start. */
  expectedMethodStart?: import('../agent-flow/method-contracts').MethodSelection
  expectedAgentResume?: { taskId: string; waitRevision: number; dispatchOnly?: true; adoptionDigest?:string; adoptionEventId?:string }
  node: CanvasNode
  shape: NodeShape
  inputs: ContractInputMap
  projectId: string
  runId?: string
  /** 同一父工作流内的各 Agent 分别拥有一次业务提交身份；重发同一调用时保持不变。 */
  agentRequestId?: string
  /** Admitted command identity; media submissions bind to this persisted lease. */
  flowCommand?: import('../agent-flow/commands').CommandLease
  humanTaskScope?: string
  /** Present only for an admitted controlled command, never from a caller preference. */
  humanTaskCommand?: import('../agent-flow/commands').NodeExecuteCommand & { effectiveInputPlanHash?: string }
  humanTaskInputManifest?: import('../agent-flow/stage-contracts').ContextManifest
  /** AF-03：执行信封（阶段目标/方法/人工意见/返工反馈）；内容执行器显式消费，不入日志。 */
  executionEnvelope?: import('../agent-flow/execution-envelope').ExecutionEnvelope
  providers: ProviderSummary[]
  signal: CancelSignal
  /** Best-effort, redacted stage logging persisted with this run and relayed to main.log. */
  trace?: (phase: NodeExecutionPhase, level: 'info' | 'error', message: string) => void
  /** Created by the interactive host only; permission is for one *additional* model call. */
  confirmCompletedChatRegeneration?: (input: { attempt: number; providerId: string; modelId: string }) => Promise<boolean>
  /** Receipt facts are observed, never inferred from translated provider error strings. */
  onChatReceipt?: (code: 'CHAT_NOT_DISPATCHED' | 'CHAT_COMPLETED' | 'CHAT_COMPLETED_INVALID') => void
  /** Provider/model identifiers only; secrets and request bodies must never be included. */
  setDiagnosticTarget?: (target: NodeExecutionTarget) => void
  /** 结构化诊断上下文（L01）；最小 mock 可不注入。 */
  diagnostics?: NodeDiagnosticsContext
  /** 模型网关客户端（P3）：替代执行器中对 window.api.gateway 的直接调用。 */
  gateway: GatewayClient
  /**
   * 代码执行入口（P3）：renderer 注入 Web Worker 实现，headless 可注入 Node.js vm 实现。
   * 代码节点执行器通过此函数执行用户代码，不直接导入 renderer 的 codeRuntime 模块。
   */
  runCode?: (
    source: string,
    args: Record<string, unknown>
  ) => Promise<
    | { kind: 'text'; text: string; logs?: string[] }
    | { kind: 'json'; data: unknown; logs?: string[] }
  >
  /** Direct out-item → image-gen/in-prompt targets, not unrelated text-only loop bodies. */
  frameGeneratorIds?: string[]
  /** Read-only, current-project file checks for reusable storyboard output IDs. */
  missingFrameImages?: (ids: string[]) => Promise<ReadonlySet<string>>
  resolveHumanTaskMedia?: (
    kind: 'image' | 'video', mediaId: string
  ) => Promise<import('./values').MediaNodeValue<'image' | 'video'> | null>
  waitForResume?: () => Promise<void>
  updateProps: (patch: Partial<NodeShape['props']>) => void
  updateResult: (result: string | null) => void
  /**
   * 写入非 nodeResult 的运行产物（当前只有语音字幕与音色档案使用）。
   * 可选：纯执行器单测的最小 mock 可以不注入。
   */
  updateMeta?: (patch: NodeMetaPatch) => void
  /**
   * 将一次运行产生的不可变媒体落为独立资产节点。操作节点不得把运行产物
   * 回写到自身 props；这样“再次生成”仍然使用同一个操作节点，而每个结果
   * 都有可追溯、可选择、可继续处理的独立承载节点。
   * headless 路径可以不注入该回调，它仍会保留 nodeResult 供输出契约使用。
   */
  emitArtifact?: (artifact: ProducedArtifact) => void
  /** A single frozen row-major grid; headless/older hosts may consume individual artifacts instead. */
  emitArtifactGrid?: (artifacts: ProducedArtifact[], columns: number) => void
  outgoing?: Array<{ nodeId: string; fromPortId: string; toPortId: string }>
  runSubflow?: (request: SubflowRequest) => Promise<SubflowOutput>
  /** 组合节点执行入口：由 renderer 注入隔离执行服务（不把内部节点写进用户当前画布）。 */
  runComposite?: (
    request: import('./composite-run-contract').CompositeRunRequest
  ) => Promise<import('./composite-run-contract').CompositeRunOutcome>
  /**
   * 当前执行所属节点流运行的祖先上下文（W3）：含当前节点流自身与累计展开节点数。
   * 顶层画布执行缺省；嵌套 composite 执行器据此向子运行传递递归/深度/预算守卫。
   */
  compositeRunContext?: import('./composite-run-contract').CompositeRunContext
  /**
   * 固定版本引用解析（W3）：实例 config 只存 {capabilityId, version, contentHash} 时，
   * 由宿主从发布仓库解析 manifest 并核对摘要；找不到或摘要不符必须明确失败。
   */
  resolveCompositeManifest?: (ref: {
    capabilityId: string
    version: string
    contentHash?: string
  }) => Promise<import('../composite/manifest').CompositeManifest | null>
  restoreSubflowInputs?: (request: Pick<SubflowRequest, 'nodeIds' | 'iterationNodeId'>) => void
  /**
   * 宿主声明按项隔离后可并行；未声明的宿主自动降级为 1。
   */
  parallelItems?: boolean
  /** Stable execution semantics, including external inputs, computed by the graph host. */
  bodyFingerprint?: string
  /** Called after preflight only. A null slot preserves the previous projection. */
  prepareIteration?: (slots: readonly import('./executors/iterate').IterationSlot[]) => void
}

export interface ProducedArtifact {
  kind: 'image' | 'video' | 'audio'
  mediaId: string
  mediaPath: string
  mime: string
  /** 产物在同一次运行中的端口归属；用于溯源展示，不参与数据拓扑。 */
  portId: string
  title?: string
  /** 同一批媒体资产在画布上的栅格列数；仅是画布排版提示，不参与节点数据流。 */
  layoutColumns?: number
  /** Exact source interval for a locally trimmed video. */
  videoClipSource?: { mediaId: string; startMs: number; endMs: number }
}

export interface NodeExecutionResult {
  status: 'done' | 'skipped' | 'failed'
  reason?: string
  /** 用户取消不是一般缺席；节点流不能把该步骤记成可供下游执行的跳过。 */
  cancelled?: true
  /** fail-fast 已关闭提交闸门，此步骤未执行。 */
  dispatchStopped?: true
  /** 节点流内部停在人工等待：不是完成，也不是普通 skipped。 */
  waiting?: boolean
  diagnosticPhase?: NodeExecutionPhase
  /** Current host request returned a durable Agent wait or blocked task; not permission to dispatch. */
  agentContinuationReceipt?: true
  /** W4 失败定位：组合等嵌套执行失败时，可定位的内部节点/端口 ID（只存 ID）。 */
  failureNodeId?: string
  failurePortId?: string
  failurePublicPortId?: string
  /** Materialize these validated document outputs as independent canvas result nodes. */
  artifactOutputPorts?: readonly string[]
}

export type NodeExecutor = (
  ctx: NodeExecutionContext
) => Promise<NodeExecutionResult> | NodeExecutionResult
