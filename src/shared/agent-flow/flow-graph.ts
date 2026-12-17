import { z } from 'zod'
import { ReworkLimitSchema } from './rework-limit'
import { StageConditionSchema, StageInputsSchema, type StageCondition } from './stage-contracts'
import { canonicalFlowJson } from './semantic-revision'
import {
  buildCapabilityCatalog,
  findCapability,
  participationRank,
  parseLegacyCapability,
  type CapabilityDescriptor,
  type CapabilityRef
} from './capability-catalog'
import { GENERATED_NODE_CONTRACTS } from '../agent-access/generated/node-contracts.generated'
import { portPairCompatible } from '../port-compatibility'
import { validateNodeParams } from './node-params'
import type { AiProcessPolicyCode } from '../engine/ai-process-policy'
import { isFlowLocalMediaNode, localMediaGraphInputIssue } from './local-media-contract'
import { flowBusinessGraph, scopedGraphIssues, ScopedParallelismSchema, ScopedStageInputsSchema } from './scoped-graph-contract'
import { ProfessionalStageContractSchema, ProfessionalSchemaRefSchema, isProfessionalStoryboardSchema, professionalSchemaRegistered } from './professional-contract'
import { FlowPiSkillMethodSchema } from './flow-pi-skill'
import {
  FLOW_MCP_RESULT_PORT, FlowMcpToolSchema, flowMcpCarrierIssue, flowMcpGraphIssues,
  flowMcpInputPort, isReservedFlowMcpNode
} from './flow-mcp-tool'
import { reviewBindingIssue } from './review-binding-policy'


/** 节点契约快照（生成文件只依赖类型，避免 flow-graph ↔ node-contracts 运行时环）。 */
const CONTRACT_BY_TYPE = new Map(GENERATED_NODE_CONTRACTS.map((record) => [record.typeId, record]))

/**
 * O4-P1 FlowGraph：可序列化流程解释器 IR（纯共享协议，main 不导入 React）。
 *
 * 设计原则：最大化复用 AF-01/02 既有契约——
 * - 最小必要输入复用 StageInputsSchema（ContextSelector，AF-02）；
 * - 条件复用 StageConditionSchema（声明式，evaluateStageEntry 解释，不执行脚本）；
 * - 节点目标/完成条件语义沿用 FlowStage（固定目标，不由模型补写）。
 *
 * 本文件只做 schema + 静态校验（纯函数），不接执行。编译（P2）与图路由执行（P3+）后续。
 * 三形态统一声明 participation；循环必须有界（loop.maxIterations），无界环静态拒绝。
 */
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)

export const FlowParticipationSchema = z.enum(['autonomous', 'collaborative', 'human'])
export type FlowParticipation = z.infer<typeof FlowParticipationSchema>

export const FlowNodeKindSchema = z.enum([
  'agent',
  'human-task',
  'capability',
  'review',
  'state-machine'
])
export type FlowNodeKind = z.infer<typeof FlowNodeKindSchema>

/**
 * BL-21 / AF-9.3：执行者 × 决策者两维（替代一维 participation 的语义来源）。
 * - 旧图只有 participation 时按 `resolveFlowNodeDimensions` 自动映射，行为不变；
 * - capability 可显式声明 `decider: 'human'`（AI 产出、人采用），无需再包一层 Agent。
 */
export const FlowExecutorSchema = z.enum(['ai', 'human', 'mixed'])
export type FlowExecutor = z.infer<typeof FlowExecutorSchema>
export const FlowDeciderSchema = z.enum(['none', 'human', 'ai-review'])
export type FlowDecider = z.infer<typeof FlowDeciderSchema>

/**
 * BL-05 / AF-6.2「校验即准入」：图模式**可分派**的节点种类唯一来源。
 * validateFlowGraph（GUI/CLI/MCP 校验与预览）、compileFlowGraph、coordinator-host 运行准入
 * 共用这份常量——校验通过的图，运行准入不会再因种类被拒。
 * state-machine 不是可分派图节点：状态机由编译器为整张图派生。
 * BL-10：能力目录改由 `capability-catalog` 从节点注册表与已发布节点流生成，本文件不再持有能力白名单。
 */
export const FLOW_GRAPH_DISPATCHABLE_KINDS = ['agent', 'capability', 'human-task', 'review'] as const
export type FlowGraphDispatchableKind = (typeof FLOW_GRAPH_DISPATCHABLE_KINDS)[number]
/** Shared upper bound for a whole graph run and every delegated child task. */
export const AGENT_FLOW_MAX_ACTIVE_MS = 3_600_000
export function isDispatchableFlowNodeKind(kind: FlowNodeKind): kind is FlowGraphDispatchableKind {
  return (FLOW_GRAPH_DISPATCHABLE_KINDS as readonly string[]).includes(kind)
}

export const FlowDecisionSchema = z
  .object({
    allowed: z.array(z.enum(['approve', 'edit', 'reject', 'respond'])).min(1).max(4),
    when: z.array(StageConditionSchema).max(16).optional()
  })
  .strict()

export const FlowNodeSchema = z
  .object({
    nodeId: id,
    title: z.string().trim().min(1).max(120),
    participation: FlowParticipationSchema,
    /** BL-21：执行者与决策者可显式声明；缺省按参与方式自动映射（旧图行为不变）。 */
    executor: FlowExecutorSchema.optional(),
    decider: FlowDeciderSchema.optional(),
    humanRole: id.optional(),
    kind: FlowNodeKindSchema,
    humanOutputType: z.enum(['text', 'json', 'image', 'video']).optional(),
    /** 固定阶段目标：分派逐字使用，不由模型补写（沿用 AF-01）。 */
    goal: z.string().min(1).max(8192),
    /** 固定完成条件说明：验收以交付事实为准。 */
    completion: z.string().min(1).max(4096),
    /** AF-02 最小必要输入编制；缺省=沿用固定上游输入。 */
    inputs: StageInputsSchema.optional(),
    scopedInputs: ScopedStageInputsSchema.optional(),
    /** Professional method and delivery contract. No effect for graphs that never opt in. */
    professional: ProfessionalStageContractSchema.optional(),
    /** This independent opt-in never rewrites legacy professional method bindings. */
    piSkillMethod: FlowPiSkillMethodSchema.optional(),
    /** Separately pinned private MCP carrier. Declaring it is never permission to run. */
    flowMcpTool: FlowMcpToolSchema.optional(),
    /** scoped-v2 only: internal carrier owned and invoked by one professional Agent. */
    toolOf: id.optional(),
    /** 人机协作决策集（collaborative 必填；autonomous 禁止）。 */
    decisions: FlowDecisionSchema.optional(),
    /** capability 节点专用（兼容旧 JSON：`id@version`，kind 缺省为 node）。新图用 capabilityRef。 */
    capability: z.string().min(1).max(80).optional(),
    /** BL-10 / NF-13.1：能力引用——节点能力或已发布节点流（固定版本）。 */
    capabilityRef: z
      .object({
        kind: z.enum(['node', 'composite']),
        id: z.string().min(1).max(80),
        version: z.string().min(1).max(40)
      })
      .strict()
      .optional(),
    /** review 节点专用。 */
    review: z
      .object({
        criteria: z.string().min(1).max(4096),
        rejectPolicy: z.enum(['rework', 'stop']).default('rework'),
        maxReworks: ReworkLimitSchema
      })
      .strict()
      .optional(),
    /** BL-11：目标节点的公开配置子集（模型/比例/张数等）。按载体类型的 config
     * 公开字段校验，编译时合并进固定配置；不接收正文或密钥。
     */
    params: z.record(z.string().max(60), z.unknown()).optional(),
    /** AF-01：Agent/审核节点的固定模型绑定；无法从图结构安全代选。 */
    modelDefinitionId: id.optional(),
    /** AF-01：Agent 工具白名单；缺省安全推导为 node.execute@1。 */
    tools: z.array(z.object({ id, version: id }).strict()).max(32).optional(),
    /** AF-01：Agent 可执行载体；缺省从直接下游 capability/human-task 推导。 */
    allowedNodeIds: z.array(id).max(128).optional(),
    /** AF-01：审核负责节点；缺省从单一上游来源推导。 */
    responsibleNodeId: id.optional(),
    /** AF-01：审核对象来源；缺省从负责节点入边推导。 */
    subjectSources: z.array(z.object({ nodeId: id, portId: id }).strict()).max(128).optional(),
    /** AF-01：审核门禁节点；缺省从直接下游推导。 */
    gatedNodeIds: z.array(id).max(128).optional(),
    /** 循环载体：有界循环声明。任何环必须包含一个声明 loop 的载体节点。 */
    loop: z
      .object({
        /** BL-11 / G3：v2 子图循环体（节点 ID）；缺省 = v1 单节点循环。 */
        body: z.array(id).min(1).max(32).optional(),
        maxIterations: z.number().int().min(1).max(64),
        exitCondition: z.array(StageConditionSchema).min(1).max(16)
      })
      .strict()
      .optional(),
    /** 汇合策略：多入边节点等待所有/任一入边交付（缺省 all）。条件分支汇合常用 any。 */
    joinPolicy: z.enum(['all', 'any']).optional(),
    /** 编译后承载的真实画布节点（编译器填，外部生成时缺省）。 */
    carrierNodeId: id.optional()
  })
  .strict()
  .superRefine((node, context) => {
    const mcpIssue = flowMcpCarrierIssue(node)
    if (mcpIssue) context.addIssue({ code: 'custom', path: ['flowMcpTool'], message: mcpIssue })
    if (node.piSkillMethod && (node.kind !== 'agent' || !node.professional || node.toolOf))
      context.addIssue({ code: 'custom', path: ['piSkillMethod'], message: 'Pi fixed content requires a professional Agent business stage' })
    if (node.humanOutputType && node.kind !== 'human-task')
      context.addIssue({ code: 'custom', message: 'only human-task nodes may declare humanOutputType' })
    if (node.participation === 'human' && node.kind !== 'human-task')
      context.addIssue({ code: 'custom', message: 'human participation requires a human-task node' })
    if (node.kind === 'human-task' && node.participation !== 'human')
      context.addIssue({ code: 'custom', message: 'human-task node must use human participation' })
    if (node.participation === 'collaborative' && node.kind === 'agent' && !node.decisions)
      context.addIssue({
        code: 'custom',
        message: 'collaborative agent node must declare decisions'
      })
    if (node.participation === 'autonomous' && node.decisions)
      context.addIssue({ code: 'custom', message: 'autonomous node must not declare decisions' })
    if (node.kind === 'capability' && !node.capability && !node.capabilityRef)
      context.addIssue({
        code: 'custom',
        message: 'capability node requires capabilityRef (or legacy capability id)'
      })
    if (node.kind === 'capability' && node.capability && node.capabilityRef)
      context.addIssue({
        code: 'custom',
        message: 'capability node must not declare both capability and capabilityRef'
      })
    if (node.kind !== 'capability' && node.capabilityRef)
      context.addIssue({ code: 'custom', message: 'only capability nodes may declare capabilityRef' })
    if (node.kind !== 'capability' && node.params)
      context.addIssue({ code: 'custom', message: 'only capability nodes may declare params' })
    if (node.kind !== 'agent' && (node.tools || node.allowedNodeIds))
      context.addIssue({ code: 'custom', message: 'only agent nodes may declare tools/allowedNodeIds' })
    if (node.kind !== 'review' && (node.responsibleNodeId || node.subjectSources || node.gatedNodeIds))
      context.addIssue({ code: 'custom', message: 'only review nodes may declare review bindings' })
    if (node.modelDefinitionId && node.kind !== 'agent' && node.kind !== 'review')
      context.addIssue({ code: 'custom', message: 'only agent/review nodes may declare modelDefinitionId' })
    if (node.kind === 'review' && !node.review)
      context.addIssue({ code: 'custom', message: 'review node requires review config' })
    // BL-21：显式 executor/decider 必须与该节点的法律组合一致；缺省按参与方式映射。
    const dimensions = resolveFlowNodeDimensions(node)
    if (node.kind === 'capability') {
      if (dimensions.executor !== 'ai')
        context.addIssue({ code: 'custom', message: 'capability node executor must be ai' })
      if (dimensions.decider === 'ai-review')
        context.addIssue({ code: 'custom', message: 'capability node cannot decide by ai-review' })
    } else if (node.kind === 'review') {
      if (dimensions.executor !== 'ai' || dimensions.decider !== 'ai-review')
        context.addIssue({ code: 'custom', message: 'review node must be ai executor with ai-review decider' })
    } else if (node.kind === 'human-task') {
      if (dimensions.executor !== 'human' || dimensions.decider !== 'none')
        context.addIssue({ code: 'custom', message: 'human-task node must be human executor without decider' })
    } else if (node.kind === 'agent') {
      const expectedExecutor = node.participation === 'collaborative' ? 'mixed' : 'ai'
      const expectedDecider = node.participation === 'collaborative' ? 'human' : 'none'
      if (dimensions.executor !== expectedExecutor || dimensions.decider !== expectedDecider)
        context.addIssue({
          code: 'custom',
          message: 'agent node executor/decider must match its participation'
        })
    }
  })
export type FlowNode = z.infer<typeof FlowNodeSchema>

/**
 * BL-21：解析执行者/决策者。旧图没有显式字段时按 participation 映射，
 * 保证历史 FlowGraph 的运行行为不变；capability 的显式 `decider: human`
 * 表示「AI 产出、人采用」，由协调器在交付前等待人工采用。
 */
export function resolveFlowNodeDimensions(
  node: Pick<FlowNode, 'participation' | 'kind' | 'executor' | 'decider'>
): { executor: FlowExecutor; decider: FlowDecider } {
  const fallback: { executor: FlowExecutor; decider: FlowDecider } =
    node.kind === 'review'
      ? { executor: 'ai', decider: 'ai-review' }
      : node.kind === 'human-task' || node.participation === 'human'
        ? { executor: 'human', decider: 'none' }
        : node.kind === 'capability'
          ? { executor: 'ai', decider: 'none' }
          : node.participation === 'collaborative'
            ? { executor: 'mixed', decider: 'human' }
            : { executor: 'ai', decider: 'none' }
  return {
    executor: node.executor ?? fallback.executor,
    decider: node.decider ?? fallback.decider
  }
}

/** 统一读取能力引用：新字段优先，旧 `capability: id@version` 视为 node 能力。 */
export function flowNodeCapabilityRef(node: FlowNode): CapabilityRef | null {
  if (node.capabilityRef) return node.capabilityRef
  return node.capability ? parseLegacyCapability(node.capability) : null
}

/** 既有语义 ID → 画布 ID 映射保持不变；映射后的冲突必须显式拒绝。 */
export function canvasNodeId(id: string): string {
  return `shape:${id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
}

/** BL-11 子图循环体：载体、body 集合与 body 出口（有出边离开 body 或本身是图出口）。 */
export interface LoopBodyInfo {
  carrierId: string
  body: ReadonlySet<string>
  exits: ReadonlySet<string>
}

export function loopBodyInfo(graph: Pick<FlowGraph, 'nodes' | 'edges' | 'exits'>): Map<string, LoopBodyInfo> {
  const result = new Map<string, LoopBodyInfo>()
  for (const node of graph.nodes) {
    const bodyIds = node.loop?.body
    if (!bodyIds?.length) continue
    const body = new Set(bodyIds)
    const exits = new Set(
      bodyIds.filter(
        (nodeId) =>
          graph.exits.includes(nodeId) ||
          graph.edges.some((edge) => edge.from.nodeId === nodeId && !body.has(edge.to.nodeId))
      )
    )
    result.set(node.nodeId, { carrierId: node.nodeId, body, exits })
  }
  return result
}

/** 节点所属的子图循环体（v2）；v1 单节点循环返回 undefined。 */
export function loopBodyCarrierOf(
  graph: FlowGraph,
  nodeId: string
): LoopBodyInfo | undefined {
  for (const info of loopBodyInfo(graph).values())
    if (info.body.has(nodeId)) return info
  return undefined
}

export const FlowEdgeSchema = z
  .object({
    from: z.object({ nodeId: id, portId: id }).strict(),
    to: z.object({ nodeId: id, portId: id }).strict(),
    /**
     * BL-05 / AF-4.3a（2026-11-22）：FlowGraph 只有数据边。字段保留可选以兼容旧 JSON，
     * 只接受 'data'；旧 'control' 边显式拒绝（不静默丢弃）。控制关系（controls/observes/
     * review-gate/rework）不是 FlowGraph 边，由编译器写入节点 config.relations。
     */
    kind: z
      .literal(
        'data',
        'FLOW_EDGE_KIND_REMOVED: control edges were removed from FlowGraph; express ordering with a data edge and re-publish the graph'
      )
      .default('data'),
    /** 条件边：全部满足才流转（复用 evaluateStageEntry 口径）。同源条件出边必须两两互斥（BL-04）。 */
    condition: z.array(StageConditionSchema).max(16).optional(),
    /**
     * BL-04 否则分支：同源所有条件出边都已可判定且均不成立时流转；任一成立时不流转。
     * 不能与 condition 同用；每个源节点最多一条；必须至少有一条同源条件出边。
     */
    otherwise: z.literal(true).optional()
  })
  .strict()
export type FlowEdge = z.infer<typeof FlowEdgeSchema>

export const FlowGraphSchema = z
  .object({
    schemaVersion: z.literal(1),
    inputProtocol: z.literal('scoped-v2').optional(),
    graphId: id,
    name: z.string().min(1).max(120),
    /** 总目标：复述注入主 Agent（对抗 lost-in-the-middle）。 */
    goal: z.string().min(1).max(32768),
    roles: z.array(z.object({
      roleId: id,
      name: z.string().min(1).max(120),
      description: z.string().max(4096).optional()
    }).strict()).max(16).optional(),
    nodes: z.array(FlowNodeSchema).min(1).max(64),
    edges: z.array(FlowEdgeSchema).max(256),
    entry: id,
    exits: z.array(id).min(1).max(16),
    budgets: z
      .object({
        maxSteps: z.number().int().min(1).max(64).default(12),
        maxActiveMs: z.number().int().min(1000).max(AGENT_FLOW_MAX_ACTIVE_MS).default(600000),
        // Opt-in only: injecting this into an existing definition would change its content hash.
        maxParallelTasks: ScopedParallelismSchema.optional(),
        timePolicy: z.literal('active-only-v1').optional(),
        maxWallMs: z.number().int().min(1).max(365 * 24 * 60 * 60 * 1000).optional(),
        maxLoopIterations: z.number().int().min(1).max(64).default(8)
      })
      .strict()
      .default({ maxSteps: 12, maxActiveMs: 600000, maxLoopIterations: 8 })
  })
  .strict()
  .superRefine((graph, context) => {
    for (const issue of scopedGraphIssues(graph, { readSnapshot: true })) context.addIssue({ code: 'custom', message: issue.nodeId ? issue.nodeId + ': ' + issue.message : issue.message })
    for (const issue of flowMcpGraphIssues(graph)) context.addIssue({ code: 'custom', path: ['nodes'], message: issue.nodeId + ': ' + issue.message })
    if (graph.budgets.maxWallMs !== undefined && !graph.budgets.timePolicy)
      context.addIssue({
        code: 'custom', path: ['budgets', 'maxWallMs'],
        message: 'maxWallMs requires timePolicy: active-only-v1'
      })
    if (graph.inputProtocol !== 'scoped-v2' && graph.nodes.some((node) => node.piSkillMethod))
      context.addIssue({ code: 'custom', path: ['inputProtocol'], message: 'Pi fixed content requires scoped-v2' })
    const nodeIds = new Set(graph.nodes.map((node) => node.nodeId))
    if (nodeIds.size !== graph.nodes.length)
      context.addIssue({ code: 'custom', message: 'Node ids must be unique' })
    if (!nodeIds.has(graph.entry))
      context.addIssue({ code: 'custom', message: 'Entry must reference a declared node' })
    for (const exit of graph.exits)
      if (!nodeIds.has(exit))
        context.addIssue({ code: 'custom', message: 'Exit must reference a declared node' })
    graph.edges.forEach((edge, index) => {
      if (!nodeIds.has(edge.from.nodeId))
        context.addIssue({ code: 'custom', path: ['edges', index], message: 'Edge from must reference a declared node' })
      if (!nodeIds.has(edge.to.nodeId))
        context.addIssue({ code: 'custom', path: ['edges', index], message: 'Edge to must reference a declared node' })
      for (const condition of edge.condition ?? [])
        checkConditionRefs(condition, nodeIds, context, ['edges', index])
      if (edge.otherwise && (edge.condition?.length ?? 0) > 0)
        context.addIssue({ code: 'custom', path: ['edges', index], message: 'An otherwise edge must not declare a condition' })
    })
    for (const node of graph.nodes) {
      const summary = node.inputs?.summarySelector
      if (summary && !graph.nodes.some(
        (source) => source.nodeId === summary.sourceStageKey && source.kind === 'capability'
      ))
        context.addIssue({
          code: 'custom', message: `Summary selector on ${node.nodeId} must reference a capability node`
        })
      for (const selector of node.inputs?.selectors ?? [])
        if (!nodeIds.has(selector.sourceStageKey))
          context.addIssue({
            code: 'custom',
            message: `Selector on ${node.nodeId} must reference a declared node`
          })
      for (const condition of node.loop?.exitCondition ?? [])
        checkConditionRefs(condition, nodeIds, context, [])
      for (const condition of node.decisions?.when ?? [])
        checkConditionRefs(condition, nodeIds, context, [])
    }
  })
export type FlowGraph = z.infer<typeof FlowGraphSchema>

function checkConditionRefs(
  condition: z.infer<typeof StageConditionSchema>,
  nodeIds: Set<string>,
  context: z.RefinementCtx,
  path: (string | number)[]
): void {
  if (condition.kind === 'review-passed') {
    if (!nodeIds.has(condition.reviewNodeId))
      context.addIssue({ code: 'custom', path, message: 'Condition reviewNodeId must reference a declared node' })
    return
  }
  if (!nodeIds.has(condition.stageKey))
    context.addIssue({ code: 'custom', path, message: 'Condition stageKey must reference a declared node' })
}

// ── 静态校验（图算法层，纯函数；schema 层之外的拓扑/参与/预算检查）──

export type FlowGraphErrorCode =
  | 'HUMAN_ROLE_DUPLICATE'
  | 'HUMAN_ROLE_UNKNOWN'
  | 'HUMAN_ROLE_UNEXPECTED'
  | 'HUMAN_ROLE_REQUIRED'
  | 'CYCLE_WITHOUT_LOOP'
  | 'UNREACHABLE_NODE'
  | 'EXIT_UNREACHABLE'
  | 'LOOP_BUDGET_EXCEEDED'
  | 'STEP_BUDGET_INSUFFICIENT'
  | 'REQUIRED_SELECTOR_UNREACHABLE'
  | 'FLOW_SCOPED_INPUT_INVALID'
  | 'PROFESSIONAL_CONTRACT_INVALID'
  | 'PROFESSIONAL_SCHEMA_UNKNOWN'
  | 'PROFESSIONAL_OUTPUT_PORT_INVALID'
  | 'PROFESSIONAL_APPROVAL_UNSUPPORTED'
  | 'ENTRY_IS_EXIT'
  | 'LOOP_BODY_UNSUPPORTED'
  | 'LOOP_BODY_INVALID'
  | 'LOOP_BODY_NO_EXIT'
  | 'NODE_KIND_UNSUPPORTED'
  | 'CAPABILITY_UNKNOWN'
  | 'FLOW_MCP_SCOPE_INVALID'
  | 'FLOW_MCP_HOST_UNAVAILABLE'
  | 'CAPABILITY_NOT_SCHEDULABLE'
  | 'CAPABILITY_PARTICIPATION_BELOW_FLOOR'
  | 'CAPABILITY_PARAMS_UNSUPPORTED'
  | 'CAPABILITY_PARAMS_INVALID'
  | 'NODE_ID_COLLISION'
  | 'EDGE_DUPLICATE'
  | 'PORT_CARDINALITY'
  | 'PORT_NOT_FOUND'
  | 'PORT_TYPE_MISMATCH'
  | 'CONDITION_NOT_EXCLUSIVE'
  | 'OTHERWISE_INVALID'
  | 'FLOW_AGENT_MODEL_REQUIRED'
  | 'FLOW_AGENT_TOOL_REQUIRED'
  | 'FLOW_AGENT_SCOPE_REQUIRED'
  | 'FLOW_REVIEW_MODEL_REQUIRED'
  | 'FLOW_REVIEW_BINDING_REQUIRED'
  | 'FLOW_REVIEW_LOOP_UNSUPPORTED'
export interface FlowGraphError {
  code: FlowGraphErrorCode
  reasonCode?: AiProcessPolicyCode
  nodeId?: string
  message: string
}
// Public validation transports preserve the error code and locator even for large graphs.
export const FLOW_GRAPH_ERROR_MESSAGE_LIMIT = 512
export const FLOW_GRAPH_ERROR_LIMIT = 64
export function projectFlowGraphErrors(errors: readonly FlowGraphError[]): FlowGraphError[] {
  return errors.slice(0, FLOW_GRAPH_ERROR_LIMIT).map((error) => ({
    ...error,
    message: error.message.length > FLOW_GRAPH_ERROR_MESSAGE_LIMIT
      ? error.message.slice(0, FLOW_GRAPH_ERROR_MESSAGE_LIMIT - 1) + '…'
      : error.message
  }))
}
export type FlowGraphValidation = { ok: true } | { ok: false; errors: FlowGraphError[] }

/** 邻接表（data + control 边都构成依赖）。 */
function adjacency(graph: FlowGraph): Map<string, string[]> {
  const adj = new Map<string, string[]>()
  for (const node of graph.nodes) adj.set(node.nodeId, [])
  for (const edge of graph.edges) adj.get(edge.from.nodeId)!.push(edge.to.nodeId)
  return adj
}

/** Tarjan 强连通分量：用于环检测（任何环必须含一个有界循环载体）。 */
function stronglyConnectedComponents(adj: Map<string, string[]>): string[][] {
  let index = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const components: string[][] = []
  const strongconnect = (v: string): void => {
    indices.set(v, index)
    lowlink.set(v, index)
    index++
    stack.push(v)
    onStack.add(v)
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = []
      let w: string
      do {
        w = stack.pop()!
        onStack.delete(w)
        component.push(w)
      } while (w !== v)
      components.push(component)
    }
  }
  for (const v of adj.keys()) if (!indices.has(v)) strongconnect(v)
  return components
}

function reachable(adj: Map<string, string[]>, start: string, excluded?: string): Set<string> {
  if (start === excluded) return new Set()
  const seen = new Set<string>([start])
  const queue = [start]
  while (queue.length) {
    const v = queue.shift()!
    for (const w of adj.get(v) ?? [])
      if (w !== excluded && !seen.has(w)) {
        seen.add(w)
        queue.push(w)
      }
  }
  return seen
}

interface FlowPort {
  portId: string
  type: string
  cardinality: 'one' | 'many'
  schemaRef?: { id: string; version: number }
}

function parsePortSchema(raw: string | undefined): { id: string; version: number } | undefined {
  if (!raw) return undefined
  const at = raw.lastIndexOf('@')
  if (at <= 0) return undefined
  const version = Number(raw.slice(at + 1))
  if (!Number.isInteger(version) || version < 1) return undefined
  return { id: raw.slice(0, at), version }
}

/**
 * BL-11 / G8：节点真实端口（能力节点取目录描述符，其余取节点契约快照）。
 * 端口不存在时返回 null（未知能力已另行报错）。
 */
function flowNodePorts(
  node: FlowNode,
  catalog: readonly CapabilityDescriptor[]
): { inputs: FlowPort[]; outputs: FlowPort[] } | null {
  if (node.kind === 'capability') {
    if (isReservedFlowMcpNode(node)) {
      if (flowMcpCarrierIssue(node) || !node.flowMcpTool) return null
      return {
        // This port receives a JSON envelope to select a field from, not an
        // unconstrained MCP argument. The required field and primitive are checked independently.
        inputs: node.flowMcpTool.inputs.map(({ key }) =>
          ({ portId: flowMcpInputPort(key), type: 'json', cardinality: 'one', schemaRef: { id: 'json.any', version: 1 } })),
        outputs: [{ portId: FLOW_MCP_RESULT_PORT, type: 'json', cardinality: 'one',
          schemaRef: node.flowMcpTool.resultSchema }]
      }
    }
    const descriptor = findCapability(catalog, flowNodeCapabilityRef(node))
    if (!descriptor) return null
    const map = (port: CapabilityDescriptor['inputs'][number]): FlowPort => ({
      portId: port.portId,
      type: port.type,
      cardinality: port.cardinality,
      ...(port.schemaRef ? { schemaRef: port.schemaRef } : {})
    })
    const dynamicSchema = descriptor.schemaParameter
      ? ProfessionalSchemaRefSchema.safeParse(node.params?.[descriptor.schemaParameter])
      : undefined
    return {
      inputs: descriptor.inputs.map(map),
      outputs: descriptor.outputs.map((port) =>
        dynamicSchema?.success && port.portId === descriptor.carrier?.outputPort
          ? { ...map(port), schemaRef: dynamicSchema.data }
          : map(port)
      )
    }
  }
  const typeId = node.kind === 'agent' ? 'agent' : node.kind === 'human-task' ? 'human-task' : 'ai-review'
  const record = CONTRACT_BY_TYPE.get(typeId)
  if (!record) return null
  const map = (port: (typeof record.ports.in)[number]): FlowPort => ({
    portId: port.id,
    type: port.type,
    cardinality: port.cardinality,
    ...(parsePortSchema(port.schema) ? { schemaRef: parsePortSchema(port.schema) } : {})
  })
  const outputs = node.kind === 'human-task'
    ? record.ports.out.filter((port) => port.id === `out-${node.humanOutputType ?? 'text'}`)
    : record.ports.out
  return { inputs: record.ports.in.map(map), outputs: outputs.map(map) }
}

/** Check professional declarations before any artifact or provider dispatch. */
function professionalGraphIssues(
  graph: FlowGraph,
  catalog: readonly CapabilityDescriptor[]
): FlowGraphError[] {
  const issues: FlowGraphError[] = []
  const reviews = graph.nodes.filter((node) => node.kind === 'review')
    .map((node) => deriveFlowReviewBindings(graph, node))
  for (const node of graph.nodes) {
    const contract = node.professional
    if (!contract) continue
    const add = (code: FlowGraphErrorCode, message: string): void => {
      issues.push({ code, nodeId: node.nodeId, message })
    }
    if (node.toolOf || node.kind === 'review' || node.kind === 'state-machine')
      add('PROFESSIONAL_CONTRACT_INVALID', 'Only business stages can have a professional delivery contract')
    if (contract.method && node.kind !== 'agent')
      add('PROFESSIONAL_CONTRACT_INVALID', 'Only a specialist Agent can run a professional method in this version')
    const ports = flowNodePorts(node, catalog)?.outputs ?? []
    for (const output of contract.outputs) {
      const port = ports.find((candidate) => candidate.portId === output.portId)
      if (!port || (port.type !== 'any' && port.type !== output.kind) ||
          (port.cardinality === 'one' && output.maxCount > 1) ||
          (port.schemaRef && port.schemaRef.id !== 'json.any' &&
            (port.schemaRef.id !== output.schemaRef?.id || port.schemaRef.version !== output.schemaRef.version)))
        add('PROFESSIONAL_OUTPUT_PORT_INVALID', `Contract does not match actual output ${output.portId}`)
      if (output.schemaRef && !professionalSchemaRegistered(output.schemaRef))
        add('PROFESSIONAL_SCHEMA_UNKNOWN', `No registered schema for output ${output.portId}`)
    }
    if (contract.outputs.some((output) => output.schemaRef && isProfessionalStoryboardSchema(output.schemaRef))) {
      const facts = node.scopedInputs?.selectors.filter((selector) => selector.path === 'storyboardFacts') ?? []
      const expected = node.kind === 'agent' ? 'model' : node.kind === 'capability' ? 'tool' : undefined
      const primary = facts.filter((selector) => selector.consumer.kind === expected)
      // An Agent's private JSON producer may need the same facts. Never permit a
      // second authoritative brief or a source/port/type mismatch between readers.
      if (graph.inputProtocol !== 'scoped-v2' || primary.length !== 1 ||
          facts.some((selector) => !selector.required || selector.as !== 'json' ||
            selector.sourceStageKey !== primary[0]?.sourceStageKey ||
            selector.sourcePortId !== primary[0]?.sourcePortId ||
            (selector !== primary[0] && (node.kind !== 'agent' || selector.consumer.kind !== 'tool'))))
        add('PROFESSIONAL_CONTRACT_INVALID', 'storyboard.shots@2 requires one explicit required JSON storyboardFacts input')
    }
    if (contract.approval === 'human' && (
        node.kind !== 'agent' || resolveFlowNodeDimensions(node).decider !== 'human' ||
        !node.decisions?.allowed.some((action) => action === 'approve' || action === 'edit')))
      add('PROFESSIONAL_APPROVAL_UNSUPPORTED', 'Professional human adoption needs a specialist Agent with an explicit approve/edit gate')
    if (contract.approval === 'ai-review') {
      const bound = reviews.filter((review) => review.responsibleNodeId === node.nodeId)
      const subjectIds = new Set(bound[0]?.subjectSources.map(({ portId }) => portId))
      if (node.kind !== 'agent' || bound.length !== 1 ||
          (graph.inputProtocol === 'scoped-v2' && (contract.outputs.length !== 1 ||
            contract.outputs[0]?.minCount !== 1 || contract.outputs[0]?.maxCount !== 1)) ||
          subjectIds.size !== contract.outputs.length ||
          contract.outputs.some((output) => !subjectIds.has(output.portId)))
        add('PROFESSIONAL_APPROVAL_UNSUPPORTED', 'Professional AI review needs one supported review bound to the exact declared output ports')
    }
  }
  return issues
}

/** AF-01: only direct executable carriers are safe to infer as an Agent's scope. */
export function deriveFlowAgentAllowedNodeIds(graph: FlowGraph, nodeId: string): string[] {
  const node = graph.nodes.find((item) => item.nodeId === nodeId)
  if (node?.allowedNodeIds) return [...node.allowedNodeIds]
  if (graph.inputProtocol === 'scoped-v2') return []
  return [
    ...new Set(
      graph.edges
        .filter((edge) => {
          if (edge.from.nodeId !== nodeId) return false
          const target = graph.nodes.find((item) => item.nodeId === edge.to.nodeId)
          return target?.kind === 'capability' || target?.kind === 'human-task'
        })
        .map((edge) => edge.to.nodeId)
    )
  ]
}

/** AF-01: review ownership/subjects are inferred only when the inbound source is unambiguous. */
export function deriveFlowReviewBindings(
  graph: FlowGraph,
  node: FlowNode
): {
  responsibleNodeId?: string
  subjectSources: Array<{ nodeId: string; portId: string }>
  gatedNodeIds: string[]
} {
  const incoming = graph.edges.filter((edge) => edge.to.nodeId === node.nodeId)
  const sourceIds = [...new Set(incoming.map((edge) => edge.from.nodeId))]
  const responsibleNodeId = node.responsibleNodeId ??
    (sourceIds.length === 1 ? sourceIds[0] : undefined)
  const subjectSources = node.subjectSources ??
    (responsibleNodeId
      ? incoming
          .filter((edge) => edge.from.nodeId === responsibleNodeId)
          .map((edge) => ({ nodeId: edge.from.nodeId, portId: edge.from.portId }))
      : [])
  const gatedNodeIds = node.gatedNodeIds ?? [
    ...new Set(
      graph.edges
        .filter((edge) => edge.from.nodeId === node.nodeId)
        .map((edge) => edge.to.nodeId)
    )
  ]
  return { responsibleNodeId, subjectSources, gatedNodeIds }
}

/** AF-01: validate the fields required by the real coordinator/specialist bind path. */
export function validateFlowGraphRuntime(graph: FlowGraph): FlowGraphError[] {
  const errors: FlowGraphError[] = []
  const byId = new Map(graph.nodes.map((node) => [node.nodeId, node]))
  const loopBodies = loopBodyInfo(graph)
  const reviewOwners = new Set<string>()
  for (const node of graph.nodes) {
    // Pending native consent and trusted host transport. Publishing an inert
    // preview as runnable would bypass the normal capability readiness contract.
    if (isReservedFlowMcpNode(node)) errors.push({
      code: 'FLOW_MCP_HOST_UNAVAILABLE',
      nodeId: node.nodeId,
      message: 'Private MCP carrier may be previewed, but its trusted execution host is not available'
    })
    if (node.kind === 'review' && [...loopBodies.values()].some((info) => info.body.has(node.nodeId)))
      errors.push({
        code: 'FLOW_REVIEW_LOOP_UNSUPPORTED',
        nodeId: node.nodeId,
        message: `Review ${node.nodeId} cannot be placed inside loop.body`
      })
    if (node.kind === 'agent') {
      if (!node.modelDefinitionId?.trim())
        errors.push({
          code: 'FLOW_AGENT_MODEL_REQUIRED',
          nodeId: node.nodeId,
          message: `Agent ${node.nodeId} requires modelDefinitionId`
        })
      const tools = node.tools ?? [{ id: 'node.execute', version: '1' }]
      if (
        !tools.some((tool) => tool.id === 'node.execute' && tool.version === '1') ||
        tools.some((tool) => !['node.execute', 'web.search'].includes(tool.id) || tool.version !== '1') ||
        new Set(tools.map((tool) => tool.id)).size !== tools.length
      )
        errors.push({
          code: 'FLOW_AGENT_TOOL_REQUIRED',
          nodeId: node.nodeId,
          message: `Agent ${node.nodeId} requires a valid node.execute@1 tool whitelist`
        })
      const allowed = deriveFlowAgentAllowedNodeIds(graph, node.nodeId)
      if (
        !allowed.length ||
        new Set(allowed).size !== allowed.length ||
        allowed.some((id) => {
          const target = byId.get(id)
          return !target || id === node.nodeId || (graph.inputProtocol === 'scoped-v2' ? target.toolOf !== node.nodeId : !['capability', 'human-task'].includes(target.kind))
        })
      )
        errors.push({
          code: 'FLOW_AGENT_SCOPE_REQUIRED',
          nodeId: node.nodeId,
          message: `Agent ${node.nodeId} requires allowedNodeIds targeting capability/human-task carriers`
        })
      continue
    }
    if (node.kind !== 'review') continue
    if (!node.modelDefinitionId?.trim())
      errors.push({
        code: 'FLOW_REVIEW_MODEL_REQUIRED',
        nodeId: node.nodeId,
        message: `Review ${node.nodeId} requires modelDefinitionId`
      })
    const binding = deriveFlowReviewBindings(graph, node)
    const owner = binding.responsibleNodeId
    const issue = reviewBindingIssue({
      reviewNodeId: node.nodeId,
      owner,
      subjectSources: binding.subjectSources,
      gatedNodeIds: binding.gatedNodeIds,
      priorOwners: reviewOwners,
      controls: byId,
      subjectConnected: (source) => graph.edges.some((edge) =>
        edge.from.nodeId === source.nodeId && edge.from.portId === source.portId && edge.to.nodeId === node.nodeId)
    })
    if (issue || !owner || byId.get(owner)?.kind !== 'agent')
      errors.push({
        code: 'FLOW_REVIEW_BINDING_REQUIRED',
        nodeId: node.nodeId,
        message: `Review ${node.nodeId} requires one distinct responsible Agent, exact subject sources and valid gates`
      })
    else reviewOwners.add(owner)
  }
  return errors
}

/**
 * 静态校验入口（纯函数，GUI/CLI/MCP 与宿主共用口径）。
 * schema 层（FlowGraphSchema）已保证引用/参与/结构合法；本层补拓扑/预算：
 * 1) 循环只能用单节点 `loop` 声明、不画回边（BL-07）：含环的强连通分量（多节点环或自回边）
 *    若含 loop 载体 → LOOP_BODY_UNSUPPORTED（多节点循环体待 FlowGraph v2）；否则 CYCLE_WITHOUT_LOOP；
 * 2) 入口可达所有节点、出口可达（无孤岛）；
 * 3) 循环 maxIterations 不超过全局预算；
 * 4) 入口不能同时是出口（空流程）；
 * 5) 节点种类在图模式可分派白名单内、capability 在可编译能力目录内（BL-05，与运行准入同源）；
 * 6) 同源条件出边两两互斥、otherwise 用法合法（BL-04，见 conditionsExclusive）。
 */
export function validateFlowGraph(
  graph: FlowGraph,
  options: { catalog?: readonly CapabilityDescriptor[]; requireRuntime?: boolean } = {}
): FlowGraphValidation {
  const errors: FlowGraphError[] = scopedGraphIssues(graph).map((issue) => ({ code: 'FLOW_SCOPED_INPUT_INVALID', ...issue }))
  const catalog = options.catalog ?? buildCapabilityCatalog()
  errors.push(...flowMcpGraphIssues(graph).map((issue) => ({ code: 'FLOW_MCP_SCOPE_INVALID' as const, ...issue })))
  errors.push(...professionalGraphIssues(graph, catalog))
  // 原始 ID 唯一不代表有损 canvas 映射后仍唯一。保留既有映射以兼容已保存图，
  // 但节点之间及节点与派生协调器/状态机之间的冲突必须在编译前结构化拒绝。
  const canvasOwners = new Map<string, string>()
  const registerCanvasId = (canvasId: string, semanticId: string): void => {
    const prior = canvasOwners.get(canvasId)
    if (prior !== undefined && prior !== semanticId)
      errors.push({
        code: 'NODE_ID_COLLISION',
        nodeId: semanticId,
        message: `Canvas id ${canvasId} is shared by ${prior} and ${semanticId}; rename the semantic graph/node ids`
      })
    else canvasOwners.set(canvasId, semanticId)
  }
  for (const node of graph.nodes) registerCanvasId(canvasNodeId(node.nodeId), node.nodeId)
  const graphIdSlug = graph.graphId.replace(/[^a-zA-Z0-9_-]/g, '-')
  registerCanvasId(`shape:coordinator-${graphIdSlug}`, `${graph.graphId}:coordinator`)
  registerCanvasId(`shape:state-${graphIdSlug}`, `${graph.graphId}:state`)
  const roleIds = new Set(graph.roles?.map((role) => role.roleId) ?? ['owner'])
  if (graph.roles && roleIds.size !== graph.roles.length)
    errors.push({ code: 'HUMAN_ROLE_DUPLICATE', message: 'Role ids must be unique' })
  for (const node of graph.nodes) {
    const dimensions = resolveFlowNodeDimensions(node)
    const involvesHuman = dimensions.executor === 'human' || dimensions.decider === 'human'
    if (node.humanRole && !roleIds.has(node.humanRole))
      errors.push({
        code: 'HUMAN_ROLE_UNKNOWN', nodeId: node.nodeId,
        message: `Unknown human role ${node.humanRole}`
      })
    if (!involvesHuman && node.humanRole)
      errors.push({
        code: 'HUMAN_ROLE_UNEXPECTED', nodeId: node.nodeId,
        message: 'Autonomous nodes without human decision cannot declare a human role'
      })
    if (graph.roles && involvesHuman && !node.humanRole)
      errors.push({
        code: 'HUMAN_ROLE_REQUIRED', nodeId: node.nodeId,
        message: 'Human, collaborative, and human-decided nodes must declare a human role'
      })
  }
  const topology = flowBusinessGraph(graph)
  const adj = adjacency(topology)
  const nodeById = new Map(graph.nodes.map((node) => [node.nodeId, node]))

  if (graph.exits.includes(graph.entry))
    errors.push({ code: 'ENTRY_IS_EXIT', nodeId: graph.entry, message: 'Entry must not also be an exit' })

  // BL-05 / BL-10：校验即准入——节点种类白名单与能力目录与 compile / 运行准入同一来源。
  for (const node of graph.nodes) {
    if (!isDispatchableFlowNodeKind(node.kind))
      errors.push({
        code: 'NODE_KIND_UNSUPPORTED',
        nodeId: node.nodeId,
        message: `Node kind ${node.kind} cannot be dispatched in graph mode (allowed: ${FLOW_GRAPH_DISPATCHABLE_KINDS.join(', ')})`
      })
    if (node.kind !== 'capability' || isReservedFlowMcpNode(node)) continue
    const ref = flowNodeCapabilityRef(node)
    const descriptor = findCapability(catalog, ref)
    if (!ref || !descriptor) {
      errors.push({
        code: 'CAPABILITY_UNKNOWN',
        nodeId: node.nodeId,
        message: `Unknown capability ${ref ? `${ref.id}@${ref.version}` : '(missing)'}. Check the capability catalog for available versions.`
      })
      continue
    }
    if (
      descriptor.carrier &&
      ref.kind === 'node' &&
      String(descriptor.carrier.contractVersion) !== ref.version
    ) {
      errors.push({
        code: 'CAPABILITY_NOT_SCHEDULABLE',
        nodeId: node.nodeId,
        message: `Capability ${ref.id}@${ref.version} carrier contract ${descriptor.carrier.contractVersion} does not match the fixed reference`
      })
      continue
    }
    if (!descriptor.agentSchedulable) {
      errors.push({
        code: 'CAPABILITY_NOT_SCHEDULABLE',
        nodeId: node.nodeId,
        message: `Capability ${descriptor.capabilityRef.id}@${descriptor.capabilityRef.version} is not schedulable from a FlowGraph: ${descriptor.reason ?? 'no compile carrier'}`
      })
      continue
    }
    if (ref.kind === 'node' && isFlowLocalMediaNode(ref.id)) {
      const issue = localMediaGraphInputIssue(graph, node, ref.id)
      if (issue) errors.push({ code: 'PORT_CARDINALITY', nodeId: node.nodeId, message: issue })
      if (node.professional && descriptor.outputs.some((port) => port.required &&
          !node.professional?.outputs.some((output) => output.portId === port.portId &&
            output.minCount === 1 && output.maxCount === 1)))
        errors.push({ code: 'PROFESSIONAL_OUTPUT_PORT_INVALID', nodeId: node.nodeId,
          message: 'Local media must accept all atomic output ports exactly once' })
    }
    // NF-13.2：目录里的参与形态是下限，FlowGraph 只能更高。
    if (participationRank(node.participation) < participationRank(descriptor.participation))
      errors.push({
        code: 'CAPABILITY_PARTICIPATION_BELOW_FLOOR',
        nodeId: node.nodeId,
        message: `Capability ${descriptor.capabilityRef.id}@${descriptor.capabilityRef.version} requires at least ${descriptor.participation} participation (node declares ${node.participation})`
      })
    // BL-11 / G7：params 按载体类型的公开配置子集校验；节点流 params 暂不支持（不静默忽略）。
    if (node.params || descriptor.requiresParams) {
      if (descriptor.capabilityRef.kind === 'composite') {
        errors.push({
          code: 'CAPABILITY_PARAMS_UNSUPPORTED',
          nodeId: node.nodeId,
          message: `Composite capability ${descriptor.capabilityRef.id}@${descriptor.capabilityRef.version} does not accept params yet (use public inputs)`
        })
      } else {
        const carrierType = descriptor.carrier?.type ?? descriptor.capabilityRef.id
        const params = validateNodeParams(carrierType, node.params ?? {}, descriptor.carrier?.config)
        if (!params.ok)
          errors.push({
            code: params.code,
            ...(params.reasonCode ? { reasonCode: params.reasonCode } : {}),
            nodeId: node.nodeId,
            message: `Capability ${descriptor.capabilityRef.id}@${descriptor.capabilityRef.version} params rejected: ${params.message}`
          })
      }
    }
  }

  if (graph.inputProtocol === 'scoped-v2') {
    for (const node of graph.nodes) {
      for (const observation of node.scopedInputs?.observations ?? []) {
        const tool = nodeById.get(observation.toolNodeId)
        if (!tool || !flowNodePorts(tool, catalog)?.outputs.some((port) => port.portId === observation.sourcePortId))
          errors.push({ code: 'PORT_NOT_FOUND', nodeId: node.nodeId,
            message: `Observation tool ${observation.toolNodeId} has no fixed output port ${observation.sourcePortId}` })
      }
    }
  }

  // BL-11 / G8：数据边必须接在两端节点的真实端口上，且类型兼容（画布同一判定）。
  // 与画布一致，重复端点与单值输入多连都在编译前拒绝，避免预览可过、commit 才失败。
  const seenEdges = new Set<string>()
  const inputEdgeCounts = new Map<string, number>()
  for (const edge of graph.edges) {
    const edgeKey = JSON.stringify([edge.from.nodeId, edge.from.portId, edge.to.nodeId, edge.to.portId])
    if (seenEdges.has(edgeKey)) {
      errors.push({
        code: 'EDGE_DUPLICATE',
        nodeId: edge.to.nodeId,
        message: `Duplicate edge ${edge.from.nodeId}.${edge.from.portId}→${edge.to.nodeId}.${edge.to.portId}`
      })
      continue
    }
    seenEdges.add(edgeKey)
    const source = nodeById.get(edge.from.nodeId)
    const target = nodeById.get(edge.to.nodeId)
    if (!source || !target) continue
    const sourcePorts = flowNodePorts(source, catalog)
    const targetPorts = flowNodePorts(target, catalog)
    if (!sourcePorts || !targetPorts) continue
    const out = sourcePorts.outputs.find((port) => port.portId === edge.from.portId)
    const input = targetPorts.inputs.find((port) => port.portId === edge.to.portId)
    const deliverable = source.professional?.outputs.find((output) => output.portId === edge.from.portId)
    if (source.professional && !deliverable) {
      errors.push({
        code: 'PROFESSIONAL_OUTPUT_PORT_INVALID',
        nodeId: source.nodeId,
        message: `An edge cannot consume an undeclared professional output ${edge.from.portId}`
      })
      continue
    }
    if (!out) {
      errors.push({
        code: 'PORT_NOT_FOUND',
        nodeId: source.nodeId,
        message: `Edge ${edge.from.nodeId}→${edge.to.nodeId} uses unknown output port ${edge.from.portId} (available: ${sourcePorts.outputs.map((port) => port.portId).join(', ')})`
      })
      continue
    }
    if (!input) {
      errors.push({
        code: 'PORT_NOT_FOUND',
        nodeId: target.nodeId,
        message: `Edge ${edge.from.nodeId}→${edge.to.nodeId} uses unknown input port ${edge.to.portId} (available: ${targetPorts.inputs.map((port) => port.portId).join(', ')})`
      })
      continue
    }
    const inputKey = `${edge.to.nodeId}.${edge.to.portId}`
    const inputCount = (inputEdgeCounts.get(inputKey) ?? 0) + 1
    inputEdgeCounts.set(inputKey, inputCount)
    if (input.cardinality === 'one' && inputCount > 1)
      errors.push({
        code: 'PORT_CARDINALITY',
        nodeId: target.nodeId,
        message: `Input ${edge.to.nodeId}.${edge.to.portId} is single-value but receives ${inputCount} edges`
      })
    if (
      !portPairCompatible(
        { type: (deliverable?.kind ?? out.type) as never, schema: (deliverable?.schemaRef ?? out.schemaRef) as never },
        { type: input.type as never, schema: input.schemaRef as never }
      )
    )
      errors.push({
        code: 'PORT_TYPE_MISMATCH',
        nodeId: source.nodeId,
        message: `Edge ${edge.from.nodeId}.${edge.from.portId} (${out.type}) cannot feed ${edge.to.nodeId}.${edge.to.portId} (${input.type})`
      })
  }

  // BL-04：同源条件出边必须两两互斥；otherwise 至多一条且须有条件兄弟边。
  for (const node of topology.nodes) {
    const outgoing = topology.edges.filter((edge) => edge.from.nodeId === node.nodeId)
    const conditional = outgoing.filter((edge) => (edge.condition?.length ?? 0) > 0)
    const otherwise = outgoing.filter((edge) => edge.otherwise)
    if (otherwise.length > 1)
      errors.push({ code: 'OTHERWISE_INVALID', nodeId: node.nodeId, message: `Node ${node.nodeId} declares more than one otherwise edge` })
    if (otherwise.length > 0 && conditional.length === 0)
      errors.push({ code: 'OTHERWISE_INVALID', nodeId: node.nodeId, message: `Otherwise edge from ${node.nodeId} needs at least one conditional sibling edge` })
    for (let i = 0; i < conditional.length; i++)
      for (let j = i + 1; j < conditional.length; j++) {
        const a = conditional[i]
        const b = conditional[j]
        if (a.to.nodeId === b.to.nodeId) continue
        if (!conditionsExclusive(a.condition!, b.condition!))
          errors.push({
            code: 'CONDITION_NOT_EXCLUSIVE',
            nodeId: node.nodeId,
            message: `Conditional edges ${node.nodeId}→${a.to.nodeId} and ${node.nodeId}→${b.to.nodeId} may both hold; make them mutually exclusive (e.g. exists/missing, equals different values, count ranges) or use an otherwise edge`
          })
      }
  }

  // 循环：v2 子图循环体（loop.body）以轮次作用域执行；v1 单节点循环不画回边。
  const bodies = loopBodyInfo(topology)
  const v2Graph = bodies.size > 0
  for (const [carrierId, info] of bodies) {
    const carrier = nodeById.get(carrierId)
    const raw = carrier?.loop?.body ?? []
    if (!carrier || !info.body.has(carrierId))
      errors.push({
        code: 'LOOP_BODY_INVALID',
        nodeId: carrierId,
        message: `Loop body must include its carrier ${carrierId}`
      })
    if (new Set(raw).size !== raw.length)
      errors.push({
        code: 'LOOP_BODY_INVALID',
        nodeId: carrierId,
        message: `Loop body of ${carrierId} declares duplicate nodes`
      })
    if (info.exits.size === 0)
      errors.push({
        code: 'LOOP_BODY_NO_EXIT',
        nodeId: carrierId,
        message: `Loop body of ${carrierId} has no exit (a body node must lead outside the body or be a graph exit)`
      })
    for (const bodyId of info.body) {
      const bodyNode = nodeById.get(bodyId)
      if (!bodyNode) {
        errors.push({
          code: 'LOOP_BODY_INVALID',
          nodeId: carrierId,
          message: `Loop body of ${carrierId} references unknown node ${bodyId}`
        })
        continue
      }
      if (bodyId !== carrierId && bodyNode.loop?.body?.length)
        errors.push({
          code: 'LOOP_BODY_INVALID',
          nodeId: carrierId,
          message: `Nested loop ${bodyId} is not supported (body nodes must not declare their own loop body)`
        })
    }
  }
  const bodyOwners = new Map<string, string>()
  for (const [carrierId, info] of bodies)
    for (const bodyId of info.body) {
      const owner = bodyOwners.get(bodyId)
      if (owner && owner !== carrierId)
        errors.push({
          code: 'LOOP_BODY_INVALID',
          nodeId: bodyId,
          message: `Node ${bodyId} belongs to multiple loop bodies (${owner}, ${carrierId})`
        })
      bodyOwners.set(bodyId, carrierId)
    }

  for (const component of stronglyConnectedComponents(adj)) {
    const hasCycle =
      component.length > 1 ||
      (adj.get(component[0]) ?? []).includes(component[0])
    if (!hasCycle) continue
    const carriers = [...bodies.values()].filter((info) =>
      component.every((nodeId) => info.body.has(nodeId))
    )
    if (carriers.length === 1) continue
    if (!v2Graph) {
      const carrier = component.find((nodeId) => nodeById.get(nodeId)?.loop)
      if (!carrier) {
        errors.push({
          code: 'CYCLE_WITHOUT_LOOP',
          nodeId: component[0],
          message: `Cycle [${component.join(', ')}] must contain a node declaring a bounded loop`
        })
        continue
      }
      // v1 语义（无 body）：单节点自重复才可执行；多节点环/自回边显式拒绝。
      errors.push({
        code: 'LOOP_BODY_UNSUPPORTED',
        nodeId: carrier,
        message: `Cycle [${component.join(', ')}] is not executable in v1: declare loop.body to opt into subgraph loops`
      })
      continue
    }
    errors.push({
      code: 'LOOP_BODY_INVALID',
      nodeId: component[0],
      message: `Cycle [${component.join(', ')}] must be covered by exactly one loop.body (found ${carriers.length})`
    })
  }

  // 可达性：入口可达所有节点；每个出口可达。
  const fromEntry = reachable(adj, graph.entry)
  for (const node of topology.nodes)
    if (!fromEntry.has(node.nodeId))
      errors.push({ code: 'UNREACHABLE_NODE', nodeId: node.nodeId, message: `Node ${node.nodeId} is not reachable from entry` })
  for (const exit of graph.exits)
    if (!fromEntry.has(exit))
      errors.push({ code: 'EXIT_UNREACHABLE', nodeId: exit, message: `Exit ${exit} is not reachable from entry` })

  // V11: path dominance is sufficient but not necessary at an explicit AND join.
  // Prove prerequisites only inside the unconditional acyclic business subgraph.
  // An all-join waits for *every* incoming edge to settle; a conditional/skippable
  // route or loop cannot supply this proof. Keep legacy/any behavior unchanged.
  const unconditionalPredecessors = new Map<string, Set<string>>()
  if (graph.inputProtocol === 'scoped-v2' && !nodeById.get(graph.entry)?.loop &&
      !bodyOwners.has(graph.entry) && !topology.edges.some((edge) => edge.to.nodeId === graph.entry)) {
    unconditionalPredecessors.set(graph.entry, new Set())
    for (let pass = 0; pass < topology.nodes.length; pass++) {
      let changed = false
      for (const node of topology.nodes) {
        if (unconditionalPredecessors.has(node.nodeId) || node.loop || bodyOwners.has(node.nodeId)) continue
        const incoming = topology.edges.filter((edge) => edge.to.nodeId === node.nodeId)
        if (!incoming.length || (node.joinPolicy === 'any' && incoming.length > 1) ||
            incoming.some((edge) => edge.otherwise || edge.condition?.length ||
              !unconditionalPredecessors.has(edge.from.nodeId))) continue
        const predecessors = new Set<string>()
        for (const edge of incoming) {
          predecessors.add(edge.from.nodeId)
          for (const upstream of unconditionalPredecessors.get(edge.from.nodeId)!) predecessors.add(upstream)
        }
        unconditionalPredecessors.set(node.nodeId, predecessors)
        changed = true
      }
      if (!changed) break
    }
  }
  // The runtime still checks every required frozen value/version before execution.
  const reachableWithoutSource = new Map<string, Set<string>>()
  for (const node of topology.nodes) {
    if (!fromEntry.has(node.nodeId)) continue
    for (const selector of node.scopedInputs?.selectors ?? []) {
      if (!reachable(adj, selector.sourceStageKey).has(node.nodeId))
        errors.push({
          code: 'REQUIRED_SELECTOR_UNREACHABLE', nodeId: node.nodeId,
          message: `Scoped source ${selector.sourceStageKey} must be upstream of its owning stage, even for optional input`
        })
    }
    for (const selector of [
      ...(node.scopedInputs?.selectors ?? []),
      ...(node.inputs?.selectors ?? []),
      ...(node.inputs?.summarySelector ? [node.inputs.summarySelector] : [])
    ]) {
      if (!selector.required) continue
      const source = selector.sourceStageKey
      let bypass = reachableWithoutSource.get(source)
      if (!bypass) {
        bypass = reachable(adj, graph.entry, source)
        reachableWithoutSource.set(source, bypass)
      }
      const guaranteedByAll = node.joinPolicy === 'all' &&
        unconditionalPredecessors.get(node.nodeId)?.has(source)
      if (source === node.nodeId || (bypass.has(node.nodeId) && !guaranteedByAll))
        errors.push({
          code: 'REQUIRED_SELECTOR_UNREACHABLE',
          nodeId: node.nodeId,
          message: `Required selector source ${source} is not delivered before ${node.nodeId} on every path`
        })
    }
  }

  // V10：为基础执行以及所有声明的循环轮次预留步数。
  const baseSteps = topology.nodes.filter((node) => isDispatchableFlowNodeKind(node.kind)).length
  let loopSteps = 0
  for (const node of graph.nodes)
    if (node.loop)
      loopSteps += (node.loop.maxIterations - 1) * (bodies.get(node.nodeId)?.body.size ?? 1)
  const requiredSteps = baseSteps + loopSteps
  if (graph.budgets.maxSteps < requiredSteps)
    errors.push({
      code: 'STEP_BUDGET_INSUFFICIENT',
      message: `maxSteps ${graph.budgets.maxSteps} must be at least ${requiredSteps}`
    })

  // 循环预算。
  for (const node of graph.nodes)
    if (node.loop && node.loop.maxIterations > graph.budgets.maxLoopIterations)
      errors.push({
        code: 'LOOP_BUDGET_EXCEEDED',
        nodeId: node.nodeId,
        message: `Loop maxIterations ${node.loop.maxIterations} exceeds budget ${graph.budgets.maxLoopIterations}`
      })

  if (!errors.length && options.requireRuntime !== false)
    errors.push(...validateFlowGraphRuntime(graph))

  return errors.length ? { ok: false, errors } : { ok: true }
}

// ── BL-04 条件互斥（声明式可判定子集，纯函数）──

function valueTypeOf(value: unknown): string {
  return Array.isArray(value) ? 'array' : typeof value
}

/**
 * 两个原子条件不可能同时成立。判定按「单值交付」：同一节点、同一路径的 equals 不同值 /
 * type 不同类型视为互斥；多值交付同时命中多个分支由路由器运行期报 ambiguous 兜底。
 * exists/equals/type 与 missing 互斥；output-count 的 gte/lte 区间不相交时互斥。
 * human-decision 与 review-passed 没有否定形式，无法互斥——需要二选一时用 otherwise 边。
 */
export function conditionAtomsContradict(a: StageCondition, b: StageCondition): boolean {
  if (a.kind === 'output-field' && b.kind === 'output-field') {
    if (a.stageKey !== b.stageKey || a.path !== b.path) return false
    const positive = (op: string): boolean => op === 'exists' || op === 'equals' || op === 'type'
    if ((a.op === 'missing' && positive(b.op)) || (b.op === 'missing' && positive(a.op))) return true
    if (a.op === 'equals' && b.op === 'equals')
      return canonicalFlowJson(a.value) !== canonicalFlowJson(b.value)
    if (a.op === 'type' && b.op === 'type') return a.valueType !== b.valueType
    if (a.op === 'equals' && b.op === 'type') return valueTypeOf(a.value) !== b.valueType
    if (a.op === 'type' && b.op === 'equals') return valueTypeOf(b.value) !== a.valueType
    return false
  }
  if (a.kind === 'output-count' && b.kind === 'output-count') {
    if (a.stageKey !== b.stageKey || a.op === b.op) return false
    const gte = a.op === 'gte' ? a.count : b.count
    const lte = a.op === 'lte' ? a.count : b.count
    return lte < gte
  }
  return false
}

/** 两条条件边（各自为合取）互斥 ⇔ 存在一对互相矛盾的原子条件。 */
export function conditionsExclusive(a: StageCondition[], b: StageCondition[]): boolean {
  return a.some((left) => b.some((right) => conditionAtomsContradict(left, right)))
}
