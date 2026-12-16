import { z } from 'zod'
import { AgentFlowAssetRefSchema, type AgentFlowAssetRef } from './asset-ref'
import { MAX_REWORKS, SavedReviewReworkLimitSchema } from './rework-limit'
import { VideoReviewEvidenceSchema } from './video-review'
import { FlowStagesSchema, HandoffNoteSchema } from './stage-contracts'
import { FlowGraphSchema } from './flow-graph'
import {
  AudioReviewEvidenceSchema,
  AudioVideoTimelineEvidenceSchema,
  ImageReviewEvidenceSchema
} from './media-review'

// C1 protocol foundation for configuration-only NodeTypeSpecs; not a production scheduler.
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const revision = z.number().int().nonnegative()
export const AgentFlowRelationSchema = z
  .object({
    relationId: id,
    kind: z.enum(['controls', 'observes', 'review-gate', 'rework']),
    sourceNodeId: id,
    targetNodeId: id
  })
  .strict()
  .refine((value) => value.sourceNodeId !== value.targetNodeId, 'Self relations are not allowed')
const versionedBinding = z.object({ id, version: id }).strict()
export const AgentNodeConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    role: z.enum(['builder', 'coordinator', 'specialist']),
    interactionMode: z.enum(['collaborative', 'autonomous']),
    humanRole: id.optional(),
    modelDefinitionId: id.optional(),
    skills: z.array(versionedBinding).max(32),
    tools: z.array(versionedBinding).max(32),
    allowedNodeIds: z.array(id).max(128),
    maxSteps: z.number().int().min(1).max(64),
    maxParallelTasks: z.number().int().min(1).max(4).optional(),
    /**
     * AF-01：显式任务型执行模式。缺省（undefined）= 旧模型协调语义，存量不迁移。
     * fixed-order = 按声明阶段顺序确定性推进，主控不调用模型补写目标。
     * graph（O4-P3）= 按声明式 FlowGraph 图路由推进（条件/汇合），只认交付事实。
     */
    executionMode: z.enum(['model', 'fixed-order', 'graph']).optional(),
    /** fixed-order 模式的阶段声明；顺序即执行顺序。 */
    stages: FlowStagesSchema.optional(),
    /** graph 模式的流程图声明（O4-P3）；节点承载专业子节点，路由只认交付事实。 */
    graph: FlowGraphSchema.optional(),
    relations: z.array(AgentFlowRelationSchema).max(256)
  })
  .strict()
  .superRefine((config, context) => {
    const fixedOrder = config.executionMode === 'fixed-order'
    const graphMode = config.executionMode === 'graph'
    if (fixedOrder && !config.stages)
      context.addIssue({ code: 'custom', message: 'fixed-order requires stages' })
    if (!fixedOrder && config.stages)
      context.addIssue({ code: 'custom', message: 'stages require fixed-order executionMode' })
    if (graphMode && !config.graph)
      context.addIssue({ code: 'custom', message: 'graph requires a graph declaration' })
    if (!graphMode && config.graph)
      context.addIssue({ code: 'custom', message: 'graph requires graph executionMode' })
    if (fixedOrder && config.stages) {
      if ((config.maxParallelTasks ?? 1) !== 1)
        context.addIssue({ code: 'custom', message: 'fixed-order runs stages sequentially' })
      const allowed = new Set(config.allowedNodeIds)
      for (const stage of config.stages)
        if (!allowed.has(stage.nodeId))
          context.addIssue({
            code: 'custom',
            message: 'Stage carrier must be an allowed child node'
          })
    }
    if (graphMode && config.graph) {
      const limit = config.graph.budgets.maxParallelTasks
      if (limit !== undefined && config.maxParallelTasks !== limit)
        context.addIssue({ code: 'custom', message: 'Coordinator parallelism must match the declared graph budget' })
      const allowed = new Set(config.allowedNodeIds)
      for (const node of config.graph.nodes)
        if (!allowed.has(node.nodeId))
          context.addIssue({
            code: 'custom',
            message: 'Graph node carrier must be an allowed child node'
          })
    }
  })
export function getAgentModelBindingStatus(
  rawConfig: unknown
): 'invalid' | 'missing' | 'configured' {
  let value = rawConfig
  if (typeof rawConfig === 'string') {
    try {
      value = JSON.parse(rawConfig)
    } catch {
      return 'invalid'
    }
  }
  const parsed = AgentNodeConfigSchema.safeParse(value)
  if (!parsed.success) return 'invalid'
  return parsed.data.modelDefinitionId?.trim() ? 'configured' : 'missing'
}
export const ReviewNodeConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    rulesVersion: id,
    reviewMode: z.enum(['text-json', 'sampled-video', 'image', 'audio', 'audio-video']).optional(),
    modelDefinitionId: id.optional(),
    rejectPolicy: z.enum(['rework', 'stop']),
    maxReworks: SavedReviewReworkLimitSchema,
    responsibleNodeId: id.optional(),
    subjectSources: z.array(z.object({ nodeId: id, portId: id }).strict()).max(128),
    gatedNodeIds: z.array(id).max(128),
    relations: z.array(AgentFlowRelationSchema).max(256)
  })
  .strict()
export const StateMachineNodeConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    initialState: id,
    states: z.array(id).min(1).max(64),
    transitions: z.array(z.object({ from: id, event: id, to: id }).strict()).max(256),
    relations: z.array(AgentFlowRelationSchema).max(256)
  })
  .strict()
  .superRefine((config, context) => {
    const states = new Set(config.states)
    if (states.size !== config.states.length || !states.has(config.initialState)) {
      context.addIssue({
        code: 'custom',
        message: 'States must be unique and include initialState'
      })
    }
    const transitions = new Set<string>()
    for (const item of config.transitions) {
      const key = JSON.stringify([item.from, item.event])
      if (!states.has(item.from) || !states.has(item.to) || transitions.has(key)) {
        context.addIssue({
          code: 'custom',
          message: 'Transitions must reference states and be deterministic'
        })
      }
      transitions.add(key)
    }
  })
export const HumanTaskNodeConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** 人工交付的结果类型：text 走 out-text，json 走 out-json（json.any@1）。 */
    outputType: z.enum(['text', 'json', 'image', 'video']).default('text'),
    humanRole: id.optional(),
    instructions: z.string().max(4096).optional()
  })
  .strict()
export type HumanTaskNodeConfig = z.infer<typeof HumanTaskNodeConfigSchema>

/** 人工任务结果值：仅文本或结构化 JSON，与公开端口类型一致。 */
export const HumanTaskValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().max(1048576) }).strict(),
  z.object({ kind: z.literal('json'), data: z.unknown() }).strict(),
  z.object({ kind: z.literal('image'), mediaId: id }).strict(),
  z.object({ kind: z.literal('video'), mediaId: id }).strict()
])
export type HumanTaskValue = z.infer<typeof HumanTaskValueSchema>

/** 权威实例（持久化于 meta.humanTask）：执行器是唯一推进权威。 */
export const HumanActorSchema = z.object({ kind: z.literal('user'), roleId: id }).strict()
export type HumanActor = z.infer<typeof HumanActorSchema>

// An admitted human wait is identified by the hosting run, child, local revision and frozen inputs.
export const HumanTaskBindingSchema = z
  .object({
    runId: id,
    taskId: id,
    waitRevision: z.number().int().positive(),
    inputPlanHash: z.string().regex(/^sha256:[a-f0-9]{64}$/)
  })
  .strict()
export type HumanTaskBinding = z.infer<typeof HumanTaskBindingSchema>

export const HumanTaskInstanceSchema = z
  .object({
    schemaVersion: z.literal(1),
    nodeId: id,
    revision: z.number().int().positive(),
    status: z.enum(['pending', 'completed']),
    scope: id.optional(),
    binding: HumanTaskBindingSchema.optional(),
    result: HumanTaskValueSchema.optional(),
    lastSubmissionId: id.optional(),
    submittedAt: z.number().optional(),
    actor: HumanActorSchema.optional(),
    handoffNote: HandoffNoteSchema.optional()
  })
  .strict()
export type HumanTaskInstance = z.infer<typeof HumanTaskInstanceSchema>

/** 待应用的人工提交（UI/外部 op 只写 meta.humanTaskPending，执行器校验后消费）。 */
export const HumanTaskPendingSchema = z
  .object({
    submissionId: id,
    binding: HumanTaskBindingSchema.optional(),
    expectedRevision: z.number().int().positive(),
    handoffNote: HandoffNoteSchema.optional(),
    value: HumanTaskValueSchema
  })
  .strict()
export type HumanTaskPending = z.infer<typeof HumanTaskPendingSchema>

export const ReviewDecisionSchema = z
  .object({
    schemaVersion: z.literal(1),
    reviewId: id,
    cycleId: id,
    reviewNodeId: id,
    reviewRevision: revision,
    rulesVersion: id,
    subjects: z.array(AgentFlowAssetRefSchema).min(1).max(128),
    passed: z.boolean(),
    feedback: z.string().min(1).max(16384),
    evidenceScope: z.enum([
      'complete-text-json',
      'complete-image',
      'complete-audio',
      'sampled',
      'audio-video-timeline',
      'partial'
    ]),
    videoEvidence: VideoReviewEvidenceSchema.optional(),
    imageEvidence: ImageReviewEvidenceSchema.optional(),
    audioEvidence: AudioReviewEvidenceSchema.optional(),
    audioVideoEvidence: AudioVideoTimelineEvidenceSchema.optional(),
    issues: z
      .array(
        z.object({ assetId: id, versionId: id, feedback: z.string().min(1).max(4096) }).strict()
      )
      .max(128)
  })
  .strict()
  .superRefine((report, context) => {
    const refs = new Set(
      report.subjects.map((item) => JSON.stringify([item.assetId, item.versionId]))
    )
    if (
      (report.videoEvidence &&
        (report.evidenceScope !== 'sampled' || report.subjects.length !== 1)) ||
      (report.imageEvidence &&
        (report.evidenceScope !== 'complete-image' || report.subjects.length !== 1)) ||
      (report.audioEvidence &&
        (report.evidenceScope !== 'complete-audio' || report.subjects.length !== 1)) ||
      (report.audioVideoEvidence &&
        (report.evidenceScope !== 'audio-video-timeline' || report.subjects.length !== 1)) ||
      [
        report.videoEvidence,
        report.imageEvidence,
        report.audioEvidence,
        report.audioVideoEvidence
      ].filter(Boolean).length > 1 ||
      refs.size !== report.subjects.length ||
      report.issues.some((issue) => !refs.has(JSON.stringify([issue.assetId, issue.versionId])))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Review evidence must address unique submitted versions'
      })
    }
  })
export const FlowStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: id,
    stateNodeId: id,
    revision,
    state: id,
    lastEventId: id.optional()
  })
  .strict()

export type FlowState = z.infer<typeof FlowStateSchema>

export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>
export { AgentFlowAssetRefSchema, type AgentFlowAssetRef } from './asset-ref'

/** An approval is valid only for the identical submitted version set and rules revision. */
export function matchesReviewApproval(
  report: unknown,
  expected: {
    reviewNodeId: string
    reviewRevision: number
    rulesVersion: string
    subjects: AgentFlowAssetRef[]
  }
): boolean {
  const parsed = ReviewDecisionSchema.safeParse(report)
  if (!parsed.success || !parsed.data.passed || parsed.data.evidenceScope !== 'complete-text-json')
    return false
  const decision = parsed.data
  if (
    decision.reviewNodeId !== expected.reviewNodeId ||
    decision.reviewRevision !== expected.reviewRevision ||
    decision.rulesVersion !== expected.rulesVersion
  )
    return false
  const keys = (values: AgentFlowAssetRef[]): string[] =>
    values
      .map((item) =>
        JSON.stringify([item.assetId, item.versionId, item.sourceNodeId, item.sourcePortId])
      )
      .sort()
  return JSON.stringify(keys(decision.subjects)) === JSON.stringify(keys(expected.subjects))
}

export const DEFAULT_AGENT_NODE_CONFIG = AgentNodeConfigSchema.parse({
  schemaVersion: 1,
  role: 'specialist',
  interactionMode: 'collaborative',
  skills: [],
  tools: [],
  allowedNodeIds: [],
  maxSteps: 12,
  relations: []
})
export const DEFAULT_REVIEW_NODE_CONFIG = ReviewNodeConfigSchema.parse({
  schemaVersion: 1,
  rulesVersion: 'rules-1',
  rejectPolicy: 'rework',
  maxReworks: MAX_REWORKS,
  subjectSources: [],
  gatedNodeIds: [],
  relations: []
})
export const DEFAULT_STATE_NODE_CONFIG = StateMachineNodeConfigSchema.parse({
  schemaVersion: 1,
  initialState: 'draft',
  states: ['draft', 'working', 'reviewing', 'completed', 'stopped'],
  transitions: [],
  relations: []
})
