import {
  StageInputs,
  StageOutputs,
  type RevisionAction
} from '../../shared/agent-flow/workspace-transport'
import {
  StageRevisionReceiptSchema,
  StageRevisionPreviewOutputSchema
} from '../../shared/agent-flow/stage-revision'
import type { StageRevisionHost } from './stage-revision-host'
import type { StageWorkspaceHost, StageWorkspacePrincipal } from './stage-workspace-host'
import type { StageTransportPort } from '../agent-access/stage-workspace-bridge'
type Flags = Parameters<StageTransportPort>[3]
type RevisionPort = Pick<
  StageRevisionHost,
  'preview' | 'inspect' | 'apply' | 'recover' | 'cancel' | 'history' | 'cloneHistory'
>
type PreviewResult = ReturnType<typeof StageRevisionPreviewOutputSchema.parse>
export function revisionPreviewMetadata(raw: unknown): PreviewResult {
  const v = StageRevisionPreviewOutputSchema.parse(raw)
  if (!('before' in v)) return v
  return StageRevisionReceiptSchema.parse(
    Object.fromEntries(
      Object.entries(v).filter(([key]) => Object.hasOwn(StageRevisionReceiptSchema.shape, key))
    )
  )
}
/** D4 writes are authorized again by the domain host; its private ticket binds principal, exact
 * branch, original permission generation and revision. A replay never reopens a native decision,
 * redoes a projection or serves a cached draft. Committed state, not the old response, is read. */
export async function stageRevisionTransport(
  action: RevisionAction,
  raw: unknown,
  p: StageWorkspacePrincipal,
  flags: Flags,
  workspace: StageWorkspaceHost,
  revision: RevisionPort
): Promise<unknown> {
  if (action === 'listRevisionHistory')
    return StageOutputs.listRevisionHistory.parse(
      revision.history(StageInputs.listRevisionHistory.parse(raw), p)
    )
  if (action === 'cloneRevisionHistory') {
    const t = StageInputs.cloneRevisionHistory.parse(raw)
    const { projectId, nodeId, coordinatorId, stageKey, identity, branchId } = t
    if (p.source !== 'desktop') {
      const a = workspace.resolve(
        { projectId, nodeId, coordinatorId, stageKey, identity },
        p,
        'save',
        branchId,
        true
      ).access
      if (
        !a.write ||
        !a.readBody ||
        !a.authorizationRevision ||
        (flags?.replay && flags.receiptEpoch !== a.authorizationRevision)
      )
        throw Error('WORKSPACE_FORBIDDEN')
      flags?.bindEpoch?.(a.authorizationRevision)
      if (flags?.replay) {
        const receipt = StageOutputs.cloneRevisionHistory.parse(flags.receipt)
        // Re-check the source's present scope/history. Do not open its private new branch or
        // invoke a mutator, even if the child was later archived or its access was revoked.
        const sources = revision.history(
          { projectId, nodeId, coordinatorId, stageKey, identity, branchId },
          p
        )
        if (!sources.versions.some((v) => v.versionId === t.historyVersionId))
          throw Error('WORKSPACE_HISTORY_UNVERIFIED')
        return receipt
      }
    }
    return StageOutputs.cloneRevisionHistory.parse(await revision.cloneHistory(t, p))
  }
  if (action === 'previewAdoption') {
    const t = StageInputs.previewAdoption.parse(raw)
    const { projectId, nodeId, coordinatorId, stageKey, identity, branchId, operationId } = t
    if (p.source !== 'desktop') {
      // A terminal revision may no longer be the current formal binding. Only its own
      // durable ticket may authenticate the original caller and grant epoch after that
      // switch. Never return a diff or re-create a ticket from cached data.
      let live: ReturnType<typeof StageRevisionReceiptSchema.parse> | undefined
      if (flags?.replay) {
        const stored = revisionPreviewMetadata(flags.receipt)
        if (typeof flags.receiptEpoch !== 'string') throw Error('WORKSPACE_FORBIDDEN')
        if (stored.state !== 'unchanged') {
          live = StageRevisionReceiptSchema.parse(
            revision.inspect({ projectId, revisionId: operationId }, p)
          )
          if (live.state !== 'previewed') return live
        }
      }
      const access = workspace.resolve(
        { projectId, nodeId, coordinatorId, stageKey, identity },
        p,
        'save',
        branchId,
        true
      ).access
      if (!access.write || !access.readBody || !access.authorizationRevision)
        throw Error('WORKSPACE_FORBIDDEN')
      if (flags?.replay && flags.receiptEpoch !== access.authorizationRevision)
        throw Error('WORKSPACE_FORBIDDEN')
      flags?.bindEpoch?.(access.authorizationRevision)
      if (live && !flags?.includeBody) return live
      // A previous unchanged receipt is re-checked by the exact domain idempotency
      // path below; it cannot turn into a new proposal.

    }
    const preview = StageOutputs.previewAdoption.parse(revision.preview(t, p))
    return p.source === 'desktop' || flags?.includeBody ? preview : revisionPreviewMetadata(preview)
  }
  if (action === 'inspectAdoption')
    return StageOutputs.inspectAdoption.parse(
      revision.inspect(StageInputs.inspectAdoption.parse(raw), p)
    )
  const t = StageInputs.applyAdoption.parse(raw)
  if (flags?.replay) return StageRevisionReceiptSchema.parse(revision.inspect(t, p))
  const value =
    action === 'applyAdoption'
      ? await revision.apply(t, p)
      : action === 'cancelAdoption'
        ? revision.cancel(t, p)
        : await revision.recover(t, p)
  return StageRevisionReceiptSchema.parse(value)
}
