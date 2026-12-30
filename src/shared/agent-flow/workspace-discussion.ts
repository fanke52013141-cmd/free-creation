import { z } from 'zod'
import { WorkspaceTargetSchema } from './stage-workspace'
import {
  EffectiveInputFieldPathSchema,
  EffectiveInputScopeSchema
} from './effective-input-contract'

const id = EffectiveInputScopeSchema.shape.taskId
const digest = EffectiveInputScopeSchema.shape.definitionRevision
const index = z.number().int().min(0).max(127)
const list = <T extends z.ZodType>(element: T, max: number): z.ZodArray<T> =>
  z
    .array(element)
    .max(max)
    .refine((values) => new Set(values).size === values.length)
export const WorkspaceDiscussionSelectionSchema = z
  .object({
    materialIndexes: list(index, 128).optional(),
    pairIds: list(id, 4).optional(),
    excludePairIds: list(id, 64).optional(),
    includeCurrentDraft: z.literal(true).optional()
  })
  .strict()
/** Addressing/authorization comes from the workspace host, never these selection fields. */
export const WorkspaceDiscussionIntentSchema = z
  .object({
    branchId: id,
    expectedRevision: z.number().int().nonnegative(),
    message: z.string().trim().min(1).max(4096),
    selection: WorkspaceDiscussionSelectionSchema.optional()
  })
  .strict()
export const WorkspaceContextRequestSchema = WorkspaceTargetSchema.extend(
  WorkspaceDiscussionIntentSchema.shape
)
export const WorkspaceDiscussRequestSchema = WorkspaceContextRequestSchema.extend({
  previewId: digest,
  operationId: id
})
export const WorkspaceDiscussReplySchema = z
  .object({
    requestId: id,
    branchId: id,
    state: z.enum(['complete', 'interrupted', 'pending']),
    revision: z.number().int().nonnegative()
  })
  .strict()
export type WorkspaceDiscussReply = z.infer<typeof WorkspaceDiscussReplySchema>
export type WorkspaceDiscussionIntent = z.infer<typeof WorkspaceDiscussionIntentSchema>
export const WorkspaceDiscussionPreviewSchema = z
  .object({
    state: z.literal('ready'),
    protocol: z.literal('workspace-v1'),
    previewId: digest,
    mode: z.enum(['selection', 'continuous']),
    modelLabel: z.string().min(1).max(256),
    requestBytes: z.number().int().positive(),
    requestBudgetBytes: z.number().int().positive().max(262144),
    materialIndexes: list(index, 128),
    pairIds: list(id, 4),
    omittedPairIds: list(id, 64),
    draftIncluded: z.boolean()
  })
  .strict()
export type WorkspaceDiscussionPreview = z.infer<typeof WorkspaceDiscussionPreviewSchema>
const material = z
  .object({
    sourceStageKey: id,
    sourcePortId: id,
    path: EffectiveInputFieldPathSchema,
    value: z.discriminatedUnion('kind', [
      z.object({ kind: z.enum(['text', 'markdown']), text: z.string() }).strict(),
      z.object({ kind: z.literal('json'), data: z.json() }).strict(),
      z.object({ kind: z.enum(['image', 'audio', 'video']), mime: z.string() }).strict()
    ])
  })
  .strict()
/** Main-only: no notes, file paths, credentials, raw project, tools, execution or decision fields. */
export const WorkspaceModelInputSchema = z
  .object({
    protocol: z.literal('workspace-v1'),
    projectId: id,
    taskId: id,
    goal: z.string().min(1).max(32768),
    message: z.string().min(1).max(4096),
    inputs: z.array(material).max(128),
    workingDraft: z.string().max(131072).optional(),
    history: z
      .array(
        z
          .object({ question: z.string().min(1).max(4096), reply: z.string().min(1).max(4096) })
          .strict()
      )
      .max(4)
  })
  .strict()
export type WorkspaceModelInput = z.infer<typeof WorkspaceModelInputSchema>
export const DiscussionScopeRequestSchema = WorkspaceTargetSchema.extend({ branchId: id })
export const DiscussionGrantChoiceSchema = z
  .object({
    materialIndexes: list(index, 128),
    allowDraft: z.boolean(),
    allowHistory: z.boolean()
  })
  .strict()
export type DiscussionGrantChoice = z.infer<typeof DiscussionGrantChoiceSchema>
export const DiscussionGrantScopeSchema = z
  .object({
    purpose: z.literal('workspace-discussion'),
    modelLabel: z.string().max(256),
    recipientHost: z.string().max(256),
    materialFields: z
      .array(z.object({ index, label: z.string().max(1024), required: z.boolean() }).strict())
      .max(128),
    grant: DiscussionGrantChoiceSchema.nullable()
  })
  .strict()
export type DiscussionGrantScope = z.infer<typeof DiscussionGrantScopeSchema>
export const AuthorizeDiscussionSchema = DiscussionScopeRequestSchema.extend({
  expectedRevision: z.number().int().nonnegative(),
  operationId: id,
  ...DiscussionGrantChoiceSchema.shape
})
export const RevokeDiscussionSchema = DiscussionScopeRequestSchema.extend({
  expectedRevision: z.number().int().nonnegative(),
  operationId: id
})
export const RevokeDiscussionResultSchema = z.object({ revoked: z.boolean() }).strict()
