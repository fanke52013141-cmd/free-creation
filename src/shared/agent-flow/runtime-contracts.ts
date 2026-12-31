import { FlowPiSkillTaskPinSchema } from './flow-pi-skill'
import { z } from 'zod'
import { AgentFlowAssetRefSchema, AgentNodeConfigSchema } from './node-contracts'
import { ContextManifestSchema } from './stage-contracts'
import { AGENT_FLOW_MAX_ACTIVE_MS } from './flow-graph'
import { ExecutionEnvelopeSchema } from './execution-envelope'
import { FixedNodeInputSchema } from './commands'
import { HumanGatePolicySchema, HumanGateDecisionSchema } from './human-gate'
import { HostedEffectiveInputPlanReceiptSchema } from './host-effective-input-contract'
import { ScopedObservationSelectorSchema } from './scoped-graph-contract'

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const SkillBindingSchema = z.object({ id, version: id }).strict()
export const SkillPackageSchema = z
  .object({
    schemaVersion: z.literal(1),
    id,
    version: id,
    name: z.string().min(1).max(120),
    description: z.string().min(1).max(1000),
    instructions: z.string().min(1).max(32768),
    requiredTools: z.array(SkillBindingSchema).max(32),
    resources: z.record(z.string().regex(/^[a-zA-Z0-9_-]+\.md$/), z.string().max(32768))
  })
  .strict()
  .superRefine((value, context) => {
    if (
      Object.keys(value.resources).length > 16 ||
      JSON.stringify(value).length > 131072 ||
      new Set(value.requiredTools.map((item) => item.id)).size !== value.requiredTools.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Skill package exceeds limits or duplicates tools'
      })
    }
  })
export type SkillPackage = z.infer<typeof SkillPackageSchema>
export interface FixedSkill extends SkillPackage {
  contentHash: string
}

export const AgentTaskSnapshotSchema = z
  .object({
    runtimeVersion: z.literal(1),
    projectId: id,
    agentNodeId: id,
    taskId: id,
    semanticRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    config: AgentNodeConfigSchema,
    goal: z.string().min(1).max(32768),
    scopeRevision: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    parentTaskId: id.optional(),
    coordinatorTaskId: id.optional(),
    humanGatePolicy: HumanGatePolicySchema.optional(),
    effectiveInputPlan: HostedEffectiveInputPlanReceiptSchema.optional(),
    scopedRequestBudgetBytes: z.number().int().min(1).max(1048576).optional(),
    scopedObservations: z.array(ScopedObservationSelectorSchema).max(128).optional(),
    humanFeedback: z.string().max(4096).optional(),
    revisionOf: z.object({revisionId:id,oldTaskId:id,round:z.number().int().min(2).max(128),
      baseRef:AgentFlowAssetRefSchema,baseDigest:z.string().min(1).max(128)}).strict().optional(),
    rework: z
      .object({
        originalTaskId: id,
        reviewId: id,
        reviewNodeId: id,
        rulesVersion: id,
        rejectedOutputs: z.array(AgentFlowAssetRefSchema).min(1).max(128),
        criteria: z.string().min(1).max(32768),
        feedback: z.string().min(1).max(16384),
        round: z.number().int().min(1).max(10),
        videoTargetNodeId: id.optional()
      })
      .strict()
      .optional(),
    directInputs: z.array(AgentFlowAssetRefSchema).max(128).default([]),
    /** AF-02：固定顺序阶段编制的输入清单；存在时专业决策只读取清单内容（缺省=旧语义）。 */
    contextManifest: ContextManifestSchema.optional(),
    /** AF-03：执行信封（阶段目标/方法/人工意见/返工反馈）；随命令传到公共内容执行器。 */
    executionEnvelope: ExecutionEnvelopeSchema.optional(),
    /** Main-validated professional assignment, absent from legacy and standalone executions. */
    professionalContractHash: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
    piSkillTaskPin: FlowPiSkillTaskPinSchema.optional(),
    /** AF-02: router-selected canvas inbound edges for every delegated command. */
    routedInputEdgeIds: z.array(id).max(256).optional(),
    routedInputEdgeIdsByTarget: z.record(id, z.array(id).max(256)).optional(),
    targets: z
      .array(
        z
          .object({
            nodeId: id,
            contractVersion: z.union([
              z.literal(1),
              z.literal(2),
              z.literal(3),
              z.literal(4),
              z.literal(7)
            ]),
            inputs: z.array(FixedNodeInputSchema).max(128)
          })
          .strict()
      )
      .min(1)
      .max(128),
    maxDecisions: z.number().int().min(1).max(64).default(12),
    maxTools: z.number().int().min(1).max(64).default(20),
    maxActiveMs: z.number().int().min(1).max(AGENT_FLOW_MAX_ACTIVE_MS).default(600000),
    traceId: id,
    spanId: id
  })
  .strict()
  .superRefine((value, context) => {
    const hosted = value.effectiveInputPlan
    if (hosted ? (
      value.scopedRequestBudgetBytes === undefined ||
      hosted.receipt.blocking ||
      hosted.receipt.scope.projectId !== value.projectId ||
      hosted.receipt.scope.runId !== (value.coordinatorTaskId ?? value.taskId) ||
      hosted.receipt.scope.taskId !== value.taskId ||
      hosted.receipt.scope.definitionRevision !== value.semanticRevision ||
      value.scopedObservations?.some((item) => !hosted.targetNodeIds.includes(item.toolNodeId)) ||
      new Set((value.scopedObservations ?? []).map((item) =>
        JSON.stringify([item.toolNodeId, item.sourcePortId, item.path]))).size !==
        (value.scopedObservations?.length ?? 0) ||
      hosted.targetNodeIds.length !== value.targets.length ||
      hosted.targetNodeIds.some((nodeId) => !value.targets.some((target) => target.nodeId === nodeId))
    ) : value.scopedRequestBudgetBytes !== undefined || value.scopedObservations !== undefined)
      context.addIssue({ code: 'custom', message: 'Scoped input plan does not match the fixed task scope' })
    const references =
      value.directInputs.length +
      value.targets.reduce(
        (total, target) =>
          total + target.inputs.reduce((count, port) => count + port.assets.length, 0),
        0
      )
    if (
      references > 128 ||
      new Set(value.targets.map((item) => item.nodeId)).size !== value.targets.length ||
      value.targets.some(
        (item) =>
          !value.config.allowedNodeIds.includes(item.nodeId) || item.nodeId === value.agentNodeId
      ) ||
      new Set(value.config.skills.map((item) => item.id)).size !== value.config.skills.length ||
      new Set(value.config.tools.map((item) => item.id)).size !== value.config.tools.length
    ) {
      context.addIssue({ code: 'custom', message: 'Task scope or bindings invalid' })
    }
  })
export type AgentTaskSnapshot = z.infer<typeof AgentTaskSnapshotSchema>
export const AgentDecisionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('execute'),
      targetNodeId: id,
      prompt: z.string().trim().min(1).max(4096).optional()
    })
    .strict(),
  z
    .object({
      kind: z.literal('load-skill'),
      skillId: id,
      resource: z.string().max(128).optional()
    })
    .strict(),
  z
    .object({
      kind: z.literal('search'),
      /** 受控联网搜索词（豆包搜索 Query 上限 100 字符）。 */
      query: z.string().trim().min(1).max(100),
      count: z.number().int().min(1).max(20).optional()
    })
    .strict(),
  z.object({ kind: z.literal('wait') }).strict(),
  z
    .object({
      kind: z.literal('finish'),
      outputs: z.array(AgentFlowAssetRefSchema).min(1).max(128)
    })
    .strict()
    .superRefine((decision, context) => {
      if (
        new Set(decision.outputs.map((ref) => JSON.stringify(ref))).size !== decision.outputs.length
      )
        context.addIssue({
          code: 'custom',
          message: 'Task outputs must be unique fixed references'
        })
    })
])
export type AgentDecision = z.infer<typeof AgentDecisionSchema>
export const AgentResumeSchema = z
  .object({
    taskId: id,
    semanticRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    waitRevision: z.number().int().positive(),
    eventId: id,
    kind: z.enum(['human', 'reconcile']),
    accepted: z.boolean().optional(),
    feedback: z.string().max(4096).optional(),
    humanDecision: HumanGateDecisionSchema.optional(),
    selectedOutputs: z.array(AgentFlowAssetRefSchema).max(128).optional()
  })
  .strict()
  .superRefine((input, context) => {
    const refs = input.selectedOutputs ?? []
    if (new Set(refs.map((ref) => JSON.stringify(ref))).size !== refs.length)
      context.addIssue({ code: 'custom', message: 'Selected outputs must be unique references' })
  })
export type AgentResume = z.infer<typeof AgentResumeSchema>
export class AgentRuntimeError extends Error {
  constructor(
    public readonly code: string,
    public readonly phase: string
  ) {
    super(code)
  }
}
