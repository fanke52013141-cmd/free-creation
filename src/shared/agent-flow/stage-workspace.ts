import { z } from 'zod'

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const body = z.string().max(262144)
const integer = z.number().int().nonnegative().safe()
export const StageWorkspaceModeSchema = z.enum(['selection', 'continuous'])
export const WorkspaceTargetSchema = z
  .object({
    projectId: id,
    coordinatorId: id,
    nodeId: id,
    stageKey: id,
    identity: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('run'), runId: id }).strict(),
      z.object({ kind: z.literal('preparation'), preparationId: id }).strict()
    ])
  })
  .strict()
export const WorkspacePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(96).optional(),
    draft: body.optional(),
    input: body.optional(),
    mode: StageWorkspaceModeSchema.optional(),
    note: z.string().min(1).max(16384).optional()
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'EMPTY_PATCH')
const token = { branchId: id, expectedRevision: integer, operationId: id }
export const WorkspaceInputs = {
  list: WorkspaceTargetSchema.extend({
    limit: z.number().int().min(1).max(100).optional(),
    after: id.optional()
  }),
  get: WorkspaceTargetSchema.extend({ branchId: id }),
  open: WorkspaceTargetSchema.extend({ branchId: id.optional() }),
  save: WorkspaceTargetSchema.extend({ ...token, patch: WorkspacePatchSchema }),
  fork: WorkspaceTargetSchema.extend({
    ...token,
    forkSeq: integer,
    name: z.string().trim().min(1).max(96).optional()
  }),
  archive: WorkspaceTargetSchema.extend(token)
}
export type WorkspaceTarget = z.infer<typeof WorkspaceTargetSchema>
export type WorkspacePatch = z.infer<typeof WorkspacePatchSchema>
export type WorkspaceMode = z.infer<typeof StageWorkspaceModeSchema>
export interface WorkspaceTurn {
  seq: number
  requestId: string
  role: 'user' | 'assistant' | 'note'
  body: string
  state: 'pending' | 'complete' | 'interrupted'
  scopeDigest: string | null
  sourceRevision: number
  originBranchId: string
  historyPairIds: string[]
}
export interface WorkspaceSummary {
  branchId: string
  revision: number
  name: string
  archived: boolean
  mode: WorkspaceMode
  savedAt: number | null
  parentBranchId: string | null
  forkSeq: number | null
}
export interface WorkspaceView extends WorkspaceSummary {
  draft: string
  input: string
  turns: WorkspaceTurn[]
}
export interface WorkspaceReceipt {
  branchId: string
  revision: number
  savedAt: number | null
}

export const WorkspaceSummarySchema = z
  .object({
    branchId: id,
    revision: integer,
    name: z.string().max(96),
    archived: z.boolean(),
    mode: StageWorkspaceModeSchema,
    savedAt: integer.nullable(),
    parentBranchId: id.nullable(),
    forkSeq: integer.nullable()
  })
  .strict()
export const WorkspaceTurnSchema = z
  .object({
    seq: integer.positive(),
    requestId: id,
    role: z.enum(['user', 'assistant', 'note']),
    body,
    state: z.enum(['pending', 'complete', 'interrupted']),
    scopeDigest: id.nullable(),
    sourceRevision: integer,
    originBranchId: id,
    historyPairIds: z.array(id).max(64)
  })
  .strict()
export const WorkspaceViewSchema = WorkspaceSummarySchema.extend({
  draft: body,
  input: body,
  turns: z.array(WorkspaceTurnSchema)
})
export const WorkspaceReceiptSchema = z
  .object({ branchId: id, revision: integer, savedAt: integer.nullable() })
  .strict()
export const WorkspaceOutputs = {
  list: z
    .object({ branches: z.array(WorkspaceSummarySchema).max(100), after: id.optional() })
    .strict(),
  get: WorkspaceViewSchema,
  open: WorkspaceViewSchema,
  save: WorkspaceReceiptSchema,
  fork: WorkspaceReceiptSchema,
  archive: WorkspaceReceiptSchema
}
