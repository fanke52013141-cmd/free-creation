import { z } from 'zod'
import { AgentFlowAssetRefSchema } from './asset-ref'
import { EffectiveInputFieldPathSchema, EffectiveInputScopeSchema } from './effective-input-contract'

const id = EffectiveInputScopeSchema.shape.taskId
const digest = EffectiveInputScopeSchema.shape.definitionRevision
const round = EffectiveInputScopeSchema.shape.round
const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const stamp = {
  protocol: z.literal('scoped-v2'),
  planHash: digest,
  definitionRevision: digest,
  round
}
const draftRef = { ref: AgentFlowAssetRefSchema, digest }

/** Offsets are exclusive-end UTF-16 code units in the verified original, not UI-normalized text. */
const SliceSchema = z.object({
  start: bytes,
  end: bytes
}).strict()
export const SCOPED_DISCUSSION_EVENT_LIMIT = 8
export const SCOPED_DISCUSSION_REPLY_MAX_CHARS = 4096
export const ScopedDiscussionSelectionSchema = z.object({
  ...stamp,
  draft: z.object({ ...draftRef, slice: SliceSchema.optional() }).strict().optional(),
  eventIds: z.array(id).max(SCOPED_DISCUSSION_EVENT_LIMIT).optional()
}).strict().superRefine(({ eventIds }, context) => {
  if (eventIds && new Set(eventIds).size !== eventIds.length)
    context.addIssue({ code: 'custom', path: ['eventIds'], message: 'Discussion events must be unique' })
})
export type ScopedDiscussionSelection = z.infer<typeof ScopedDiscussionSelectionSchema>

/** Read-only selector inventory. Does not add anything to a model request. */
export const ScopedDiscussionContextSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('ready'),
    ...stamp,
    requestBudgetBytes: z.number().int().min(1).max(262144),
    draft: z.object({ ...draftRef, length: bytes, bytes }).strict().optional(),
    events: z.array(z.object({ eventId: id, bytes }).strict()).max(40)
  }).strict(),
  z.object({ state: z.literal('unavailable'), protocol: stamp.protocol, code: id }).strict()
])
export type ScopedDiscussionContext = z.infer<typeof ScopedDiscussionContextSchema>

const SelectedEventSchema = z.object({
  eventId: id,
  kind: z.enum(['note', 'discuss']),
  text: z.string().max(4096),
  reply: z.string().max(8192).optional()
}).strict()

const InputValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['text', 'markdown']), text: z.string() }).strict(),
  z.object({ kind: z.literal('json'), data: z.json() }).strict(),
  z.object({
    kind: z.enum(['image', 'audio', 'video']),
    mediaId: id,
    mime: z.string(),
    contentSha256: z.string().optional()
  }).strict()
])

/** Host-only model-port DTO. This does not accept raw caller scope, grants, or history. */
export const ScopedAgentDiscussionInputSchema = EffectiveInputScopeSchema.extend({
  protocol: stamp.protocol,
  inputPlanHash: digest,
  requestBudgetBytes: z.number().int().min(1).max(262144),
  goal: z.string().min(1).max(32768),
  message: z.string().min(1).max(4096),
  inputs: z.array(z.object({
    sourceStageKey: id,
    sourcePortId: id,
    path: EffectiveInputFieldPathSchema,
    value: InputValueSchema
  }).strict()).max(128),
  selectedDraft: z.object({ ...draftRef, text: z.string() }).strict().optional(),
  selectedEvents: z.array(SelectedEventSchema).max(SCOPED_DISCUSSION_EVENT_LIMIT).optional()
}).strict()
export type ScopedAgentDiscussionInput = z.infer<typeof ScopedAgentDiscussionInputSchema>
