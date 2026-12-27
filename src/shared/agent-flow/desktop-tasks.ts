import { z } from 'zod'
import { HandoffNoteSchema } from './stage-contracts'
import { EffectiveInputFieldPathSchema } from './effective-input-contract'
import type { FlowAssetValue } from './assets'
import { SkillBindingSchema } from './runtime-contracts'
import {
  HumanDecisionActionSchema,
  HumanEditedOutputSchema,
  HumanGateIdSchema,
  type HumanGateView,
  type HumanDecisionPending
} from './human-gate'
import { AgentFlowAssetRefSchema as importedAssetRef } from './node-contracts'
import { ScopedDiscussionSelectionSchema, type ScopedDiscussionContext } from './scoped-discussion'
import type { FlowAgentWorkbench } from './workbench'

export interface FlowPhaseProjection {
  taskId: string
  phase: string
  revision: number
}
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const FlowAgentQuerySchema = z.object({ projectId: id, nodeId: id }).strict()
// Only the trusted desktop transport exposes execution-scoped cancellation.
export const FlowAgentStopSchema = FlowAgentQuerySchema.extend({
  expectedRequestId: id.optional()
})
export type FlowAgentStop = z.infer<typeof FlowAgentStopSchema>
// The renderer must identify the precise coordinator round it observed. A dispatch hold
// is not a human decision: setting or clearing it cannot approve any pending submission.
export const FlowDispatchControlSchema = FlowAgentQuerySchema.extend({
  action: z.enum(['pause', 'unpause']),
  expectedTaskId: id,
  expectedWaitRevision: z.number().int().nonnegative(),
  expectedState: z.enum(['ready', 'running', 'waiting'])
})
export type FlowDispatchControl = z.infer<typeof FlowDispatchControlSchema>
export const FlowAgentRunSchema = FlowAgentQuerySchema.extend({
  requestId: id,
  traceId: id,
  spanId: id,
  action: z.enum(['start', 'continue', 'reconcile', 'restore']),
  eventId: id.optional(),
  expectedTaskId: id.optional(),
  expectedWaitRevision: z.number().int().nonnegative().optional(),
  /**
   * P0-2/P0-3：人工继续的来源证据。只有可信入口能填：
   * - 'gui'：渲染器里人亲自点了继续；
   * - 'desktop-confirm'：外部调用已在 main 经 desktop.ask 由人确认。
   * 缺省表示没有人工确认证据——人工等待的继续必须被拒，不能默认当作"人已采用"。
   */
  humanConfirmed: z.enum(['gui', 'desktop-confirm']).optional(),
  adoptionDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  receiptActorScope: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  // A resume from a dispatch-only pause is not a human adoption or a general reconcile.
  dispatchResume: z.literal(true).optional(),
  contextMaterial: HandoffNoteSchema.optional(),
  /** O4-P3/AF-02: router-selected canvas inbound edges for this assignment. */
  routedInputEdgeIds: z.array(id).max(256).optional(),
  runOrigin: z.literal('external').optional(),
  externalClientId: z.string().regex(/^(?:cli|mcp(?:-[a-f0-9]{16})?)$/).optional()
})
  .strict()
  .superRefine((input, context) => {
    if (input.adoptionDigest && (input.action !== 'continue' || !input.humanConfirmed || input.contextMaterial || input.dispatchResume))
      context.addIssue({ code: 'custom', message: 'Adoption requires a separate reviewed continuation' })
    if (input.receiptActorScope && input.runOrigin !== 'external')
      context.addIssue({code: 'custom', message: 'External trusted receipt scope required'})
    if (input.dispatchResume && (input.action !== 'continue' ||
        input.humanConfirmed || input.contextMaterial || input.runOrigin))
      context.addIssue({ code: 'custom', message: 'Dispatch resume cannot carry a human confirmation or material' })
    if (input.contextMaterial && (input.action !== 'continue' || !input.humanConfirmed))
      context.addIssue({
        code: 'custom', path: ['contextMaterial'], message: 'Context material requires a confirmed continuation'
      })
    if (input.externalClientId && input.runOrigin !== 'external')
      context.addIssue({ code: 'custom', path: ['externalClientId'], message: 'External origin required' })
    if (
      ['continue', 'reconcile', 'restore'].includes(input.action) &&
      (!input.expectedTaskId ||
        input.expectedWaitRevision === undefined ||
        !input.eventId ||
        (input.action === 'continue' && input.expectedWaitRevision < 1))
    )
      context.addIssue({
        code: 'custom',
        message: 'Continue requires the observed task and wait revision'
      })
  })
export type FlowAgentRun = z.infer<typeof FlowAgentRunSchema>
export interface FlowAgentView {
  taskId: string
  state: 'ready' | 'running' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'cancelled'
  waitKind: 'human' | 'reconcile' | null
  /**
   * A3：等待的真实原因。只有 'human' 代表确实在等人处理；
   * 其余（在途子任务、待审核、受阻、已暂停）都不是人工待办，不得计入收件箱。
   */
  waitReason?: 'human' | 'active-child' | 'pending-review' | 'blocked' | 'paused'
  waitRevision: number
  paused?: boolean
  humanGate?: HumanGateView
  humanDecisionPending?: HumanDecisionPending
  decisions: number
  tools: number
  code?: string
  recovery?: { reasons: string[]; canRestore: boolean }
  prepared?: boolean
  phase?: string
  children?: Array<{ nodeId: string; taskId: string; state: string }>
  reviewFeedback?: {
    reviewNodeId: string
    reviewId: string
    feedback: string
    round: number
    state: string
    subjects: import('zod').infer<typeof importedAssetRef>[]
  }
}
export const FlowAgentCollaborationSchema = FlowAgentQuerySchema.extend({
  taskId: id,
  waitRevision: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  eventId: id,
  action: z.enum(['note', 'discuss', 'submit', 'revise']),
  text: z.string().max(4096),
  accepted: z.boolean().optional(),
  decision: HumanDecisionActionSchema.optional(),
  gateId: HumanGateIdSchema.optional(),
  editedOutput: HumanEditedOutputSchema.optional(),
  handoffNote: HandoffNoteSchema.optional(),
  selectedOutputs: z.array(importedAssetRef).max(128).optional(),
  selectedInputs: z.array(importedAssetRef).max(128).optional(),
  discussionSelection: ScopedDiscussionSelectionSchema.optional()
})
  .strict()
  .superRefine((input, context) => {
    const adopts = input.decision ? ['approve', 'edit'].includes(input.decision) : input.accepted === true
    if (
      (input.decision && (input.action !== 'submit' || !input.gateId)) ||
      (input.gateId && input.action !== 'submit') ||
      (input.decision && input.accepted !== undefined && input.accepted !== adopts) ||
      (input.decision === 'edit' && (!input.editedOutput || input.selectedOutputs?.length !== 1)) ||
      (input.editedOutput && input.decision !== 'edit') ||
      (input.decision === 'respond' && !input.text.trim())
    )
      context.addIssue({ code: 'custom', message: 'Invalid human decision or edit selection' })
    if (input.discussionSelection && (
      input.action !== 'discuss' ||
      input.accepted !== undefined ||
      input.selectedOutputs !== undefined ||
      input.selectedInputs !== undefined
    ))
      context.addIssue({ code: 'custom', path: ['discussionSelection'], message: 'Selection requires a discussion without a decision' })
    if (input.handoffNote && (input.action !== 'submit' || !adopts))
      context.addIssue({ code: 'custom', path: ['handoffNote'], message: 'Handoff requires an accepted submission' })
    const refs = input.selectedOutputs ?? []
    if (new Set(refs.map((ref) => JSON.stringify(ref))).size !== refs.length)
      context.addIssue({ code: 'custom', message: 'Selected outputs must be unique references' })
  })
export type FlowAgentCollaboration = z.infer<typeof FlowAgentCollaborationSchema>

const externalClientId = z.string().regex(/^(?:cli|mcp(?:-[a-f0-9]{16})?)$/)
/** Trusted bridge envelope; origin is deliberately outside the strict business input. */
export const FlowAgentCollaborationEnvelopeSchema = z.object({
  input: FlowAgentCollaborationSchema,
  origin: z.object({ kind: z.literal('external'), clientId: externalClientId }).strict()
}).strict()
export const CollaborationActorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), roleId: id }).strict(),
  z.object({ kind: z.literal('external'), clientId: externalClientId }).strict()
])
export type CollaborationActor = z.infer<typeof CollaborationActorSchema>
const effectiveInputDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const effectiveInputBytes = z.number().int().nonnegative()
const VisibleEffectiveInputValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['text', 'markdown']), text: z.string() }).strict(),
  z.object({ kind: z.literal('json'), data: z.unknown() }).strict(),
  z.object({
    kind: z.enum(['image', 'audio', 'video']),
    mediaId: id,
    mime: z.string(),
    contentSha256: z.string().optional()
  }).strict()
])
export type VisibleEffectiveInputValue = z.infer<typeof VisibleEffectiveInputValueSchema>

/** Read-only workbench/CLI DTO. Never includes tool-only values or local media paths. */
export const EffectiveCollaborationInputsSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('ready'),
    taskId: id,
    waitRevision: z.number().int().nonnegative(),
    planHash: effectiveInputDigest,
    budget: z.object({
      limitBytes: effectiveInputBytes,
      usedBytes: effectiveInputBytes,
      visibleBytes: effectiveInputBytes
    }).strict(),
    entries: z.array(z.object({
      consumer: z.object({ kind: z.literal('model') }).strict(),
      sourceStageKey: id,
      sourceNodeId: id,
      sourcePortId: id,
      path: EffectiveInputFieldPathSchema,
      purpose: z.string().max(256).optional(),
      required: z.boolean(),
      ref: importedAssetRef,
      bytes: effectiveInputBytes,
      contentHash: effectiveInputDigest,
      value: VisibleEffectiveInputValueSchema
    }).strict()).max(128)
  }).strict(),
  z.object({ state: z.literal('unavailable'), code: id }).strict(),
  z.object({ state: z.literal('unrecorded') }).strict()
])
export type FlowAgentEffectiveInputsView = z.infer<typeof EffectiveCollaborationInputsSchema>

export interface FlowAgentCollaborationView {
  task: FlowAgentView
  goal: string
  revision: number
  messages: Array<{ eventId: string; kind: string; text: string; reply?: string; handoffNote?: string; actor?: CollaborationActor }>
  inputs: Array<{ sourceNodeId: string; sourcePortId: string; versionId: string }>
  candidates: import('zod').infer<typeof importedAssetRef>[]
  /** Current task's frozen, authorized model-slot projections; never live canvas inputs. */
  effectiveInputs?: FlowAgentEffectiveInputsView
  /** AF-04：当前工作稿（最近一次已提交候选成果正文）；无候选时为 undefined。 */
  workingDraft?: string
  discussionContext?: ScopedDiscussionContext
  /** Trusted desktop read projection. Optional for older desktop hosts; not an action input. */
  workbench?: FlowAgentWorkbench
}
export interface FlowAgentReply {
  /** A receipt from a superseded run is read-only and must never repaint the current card. */
  historicalReplay?: true
  refs: import('zod').infer<typeof import('./node-contracts').AgentFlowAssetRefSchema>[]
  task: FlowAgentView
  outputs: Partial<Record<'out-text' | 'out-json', FlowAssetValue>>
}
export interface FlowAgentCatalog {
  skills: Array<z.infer<typeof SkillBindingSchema> & { name: string; description: string }>
  models: Array<{ id: string; name: string; imageInput?: boolean; audioInput?: boolean }>
  tools: Array<{ id: string; version: string; name: string }>
}
