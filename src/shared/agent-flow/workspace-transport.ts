import { z } from 'zod'
import { RefreshPreviewInputSchema,RefreshReferenceSchema,RefreshPreviewResultSchema,RefreshResultSchema,RefreshInspectResultSchema,RefreshDiscoverInputSchema,RefreshDiscoverResultSchema,RefreshResumeInputSchema } from './selective-refresh-transport'
import {
  StageRevisionCloneInputSchema,
  StageRevisionHistoryListInputSchema,
  StageRevisionHistoryListOutputSchema,
  StageRevisionInspectInputSchema,
  StageRevisionInspectOutputSchema,
  StageRevisionIntentSchema,
  StageRevisionPreviewInputSchema,
  StageRevisionPreviewOutputSchema,
  StageRevisionReceiptSchema
} from './stage-revision'
import { WorkspaceInputs, WorkspaceOutputs, WorkspacePatchSchema } from './stage-workspace'
import {
  WorkspaceContextRequestSchema,
  WorkspaceDiscussRequestSchema,
  WorkspaceDiscussionPreviewSchema,
  WorkspaceDiscussReplySchema,
  DiscussionScopeRequestSchema,
  DiscussionGrantScopeSchema,
  AuthorizeDiscussionSchema,
  RevokeDiscussionSchema,
  RevokeDiscussionResultSchema
} from './workspace-discussion'
const versioned = WorkspaceInputs.get.extend({
  expectedRevision: z.number().int().nonnegative().safe(),
  operationId: z.string().min(1).max(128)
})
export const StageInputs = {
  ...WorkspaceInputs,
  refreshPreview:RefreshPreviewInputSchema,
  refreshApply:RefreshReferenceSchema,refreshInspect:RefreshReferenceSchema,refreshRecover:RefreshReferenceSchema,
  refreshDiscover:RefreshDiscoverInputSchema,refreshResume:RefreshResumeInputSchema,
  listRevisionHistory: StageRevisionHistoryListInputSchema,
  cloneRevisionHistory: StageRevisionCloneInputSchema,
  previewAdoption: StageRevisionPreviewInputSchema,
  applyAdoption: StageRevisionIntentSchema,
  inspectAdoption: StageRevisionInspectInputSchema,
  recoverAdoption: StageRevisionIntentSchema,
  cancelAdoption: StageRevisionIntentSchema,
  context: WorkspaceContextRequestSchema,
  discuss: WorkspaceDiscussRequestSchema,
  discussionScope: DiscussionScopeRequestSchema,
  authorizeDiscussion: AuthorizeDiscussionSchema,
  revokeDiscussion: RevokeDiscussionSchema,
  requestAccess: versioned.extend({ access: z.enum(['read', 'edit']) }),
  revokeAccess: versioned,
  feature: z.object({ projectId: z.string().min(1).max(256) }).strict()
} as const
export const StageOutputs = {
  ...WorkspaceOutputs,
  refreshPreview:RefreshPreviewResultSchema,
  refreshApply:RefreshResultSchema,refreshInspect:RefreshInspectResultSchema,refreshRecover:RefreshResultSchema,
  refreshDiscover:RefreshDiscoverResultSchema,refreshResume:RefreshResultSchema,
  listRevisionHistory: StageRevisionHistoryListOutputSchema,
  cloneRevisionHistory: WorkspaceOutputs.fork,
  previewAdoption: StageRevisionPreviewOutputSchema,
  applyAdoption: StageRevisionReceiptSchema,
  inspectAdoption: StageRevisionInspectOutputSchema,
  recoverAdoption: StageRevisionReceiptSchema,
  cancelAdoption: StageRevisionReceiptSchema,
  context: WorkspaceDiscussionPreviewSchema,
  discuss: WorkspaceDiscussReplySchema,
  discussionScope: DiscussionGrantScopeSchema,
  authorizeDiscussion: DiscussionGrantScopeSchema,
  revokeDiscussion: RevokeDiscussionResultSchema,
  requestAccess: z
    .object({ access: z.enum(['read', 'edit']), expiresAt: z.number().int().nonnegative() })
    .strict(),
  revokeAccess: z.object({ revoked: z.boolean() }).strict(),
  feature: z.object({ enabled: z.boolean() }).strict()
} as const
export type StageAction = keyof typeof StageInputs
export type StageInput<A extends StageAction> = z.input<(typeof StageInputs)[A]>
export type StageResult<A extends StageAction> = z.output<(typeof StageOutputs)[A]>
export const WorkspaceExternalInputs = {
  ...StageInputs,
  cloneRevisionHistory: StageInputs.cloneRevisionHistory.omit({ operationId: true }),
  previewAdoption: StageInputs.previewAdoption
    .omit({ operationId: true })
    .extend({ includeBody: z.literal(true).optional() }),
  get: StageInputs.get.extend({ includeBody: z.literal(true).optional() }),
  open: StageInputs.open.extend({ includeBody: z.literal(true).optional() }),
  // Workspace edit authorizes shared draft fields, never the owner's unsent composer or private notes.
  save: StageInputs.save.omit({ operationId: true }).extend({
    patch: z
      .object({
        name: WorkspacePatchSchema.shape.name,
        draft: WorkspacePatchSchema.shape.draft,
        mode: WorkspacePatchSchema.shape.mode
      })
      .strict()
      .refine((p) => Object.values(p).some((v) => v !== undefined), 'EMPTY_PATCH')
  }),
  archive: StageInputs.archive.omit({ operationId: true }),
  fork: StageInputs.fork.omit({ operationId: true }),
  authorizeDiscussion: StageInputs.authorizeDiscussion.omit({ operationId: true }),
  revokeDiscussion: StageInputs.revokeDiscussion.omit({ operationId: true }),
  discuss: StageInputs.discuss.omit({ operationId: true }).extend({ confirmCost: z.literal(true) }),
  requestAccess: StageInputs.requestAccess.omit({ operationId: true }),
  revokeAccess: StageInputs.revokeAccess.omit({ operationId: true })
} as const
export type RevisionAction =
  | 'listRevisionHistory'
  | 'cloneRevisionHistory'
  | 'previewAdoption'
  | 'applyAdoption'
  | 'inspectAdoption'
  | 'recoverAdoption'
  | 'cancelAdoption'
export function isRevisionAction(action: StageAction): action is RevisionAction {
  return (
    action === 'listRevisionHistory' ||
    action === 'cloneRevisionHistory' ||
    action === 'previewAdoption' ||
    action === 'applyAdoption' ||
    action === 'inspectAdoption' ||
    action === 'recoverAdoption' ||
    action === 'cancelAdoption'
  )
}
export function stageActionFor(id: string): StageAction | undefined {
  if(id==='flowStage.refresh.preview')return 'refreshPreview'
  if(id==='flowStage.refresh.apply')return 'refreshApply'
  if(id==='flowStage.refresh.inspect')return 'refreshInspect'
  if(id==='flowStage.refresh.recover')return 'refreshRecover'
  if(id==='flowStage.refresh.discover')return 'refreshDiscover'
  if(id==='flowStage.refresh.resume')return 'refreshResume'
  if(['flowStage.refreshPreview','flowStage.refreshApply','flowStage.refreshInspect','flowStage.refreshRecover','flowStage.refreshDiscover','flowStage.refreshResume'].includes(id))return
  if (id === 'flowStage.revisionHistory.list') return 'listRevisionHistory'
  if (id === 'flowStage.revisionHistory.clone') return 'cloneRevisionHistory'
  if (id === 'flowStage.listRevisionHistory' || id === 'flowStage.cloneRevisionHistory') return
  if (!id.startsWith('flowStage.')) return
  const name = id.slice('flowStage.'.length)
  return Object.hasOwn(StageInputs, name) ? (name as StageAction) : undefined
}
