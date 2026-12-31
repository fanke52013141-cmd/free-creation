import { z } from 'zod'
import { HumanEditedOutputSchema } from './human-gate'
import { WorkspaceTargetSchema } from './stage-workspace'

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const revision = z.number().int().nonnegative().safe()
const target = WorkspaceTargetSchema.extend({ branchId: id }).strict()
export const StageRevisionPreviewInputSchema = target
  .extend({
    expectedRevision: revision,
    baseVersionId: id,
    operationId: id
  })
  .strict()
export const StageRevisionIntentSchema = z.object({ projectId: id, revisionId: id }).strict()
export const StageRevisionInspectInputSchema = z.union([
  StageRevisionIntentSchema,
  WorkspaceTargetSchema.extend({ branchId: id.optional() }).strict()
])
export const StageRevisionReceiptSchema = z
  .object({
    revisionId: id,
    stageKey: id,
    route: z.enum(['current_gate', 'revision']),
    state: z.enum([
      'previewed',
      'decision_saved',
      'published',
      'projected',
      'cancelled',
      'withdrawn'
    ]),
    affected: z.array(id).max(128),
    retained: z.array(id).max(128),
    expiresAt: revision,
    cost: z.literal('none'),
    versionId: id.optional()
  })
  .strict()
export const StageRevisionPreviewOutputSchema = z.union([
  z.object({ state: z.literal('unchanged') }).strict(),
  StageRevisionReceiptSchema,
  StageRevisionReceiptSchema.extend({
    state: z.literal('previewed'),
    before: HumanEditedOutputSchema,
    after: HumanEditedOutputSchema
  }).strict()
])
export const StageRevisionInspectOutputSchema = StageRevisionReceiptSchema.nullable()
export const StageRevisionHistoryListInputSchema = target
export const StageRevisionHistoryListOutputSchema = z
  .object({
    versions: z
      .array(
        z
          .object({
            versionId: id,
            taskId: id,
            acceptedAt: revision,
            kind: z.enum(['text', 'json'])
          })
          .strict()
      )
      .max(128)
  })
  .strict()
export const StageRevisionCloneInputSchema = target
  .extend({
    expectedRevision: revision,
    historyVersionId: id,
    operationId: id
  })
  .strict()
export type StageRevisionPreviewInput = z.infer<typeof StageRevisionPreviewInputSchema>
export type StageRevisionPreviewOutput = z.infer<typeof StageRevisionPreviewOutputSchema>
export type StageRevisionReceipt = z.infer<typeof StageRevisionReceiptSchema>
export type StageRevisionIntent = z.infer<typeof StageRevisionIntentSchema>
export type StageRevisionCloneInput = z.infer<typeof StageRevisionCloneInputSchema>
export type StageRevisionHistoryListInput = z.infer<typeof StageRevisionHistoryListInputSchema>
export type StageRevisionHistoryListOutput = z.infer<typeof StageRevisionHistoryListOutputSchema>
export type StageRevisionValue = z.infer<typeof HumanEditedOutputSchema>
