import { workspaceAudit } from './workspace-audit'
import type { StageWorkspacePrincipal, StageWorkspaceHost } from './stage-workspace-host'
import type { WorkspaceBinding } from './stage-workspace-store'
import {
  WorkspaceContextRequestSchema,
  WorkspaceDiscussRequestSchema,
  WorkspaceDiscussReplySchema,
  type WorkspaceDiscussReply,
  type WorkspaceDiscussionPreview,
  type WorkspaceDiscussionIntent
} from '../../shared/agent-flow/workspace-discussion'
import type { WorkspaceTarget } from '../../shared/agent-flow/stage-workspace'
import type { WorkspaceModelPort } from './workspace-discussion-model'
import {
  collectWorkspaceContext,
  prepareWorkspaceContext,
  workspaceHash,
  type WorkspaceContextSource
} from './workspace-context'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
type Authority = Omit<WorkspaceContextSource, 'binding' | 'branch'>
export type DiscussionResolver = {
  /** Originating principal plus currently bound task, recipient, consent & immutable material.
   * Implementations must consult live authority on each call, even while the model is queued. */
  current: (
    binding: WorkspaceBinding,
    principal: StageWorkspacePrincipal,
    branchId: string
  ) => Authority
  model: (
    binding: WorkspaceBinding,
    current: Authority,
    signal: AbortSignal
  ) => Promise<WorkspaceModelPort>
}
function fail(code: string): never {
  throw new AgentRuntimeError(code, 'workspace-discussion')
}
type Current = ReturnType<StageWorkspaceHost['resolve']> & { source: WorkspaceContextSource }
type Envelope = WorkspaceTarget & WorkspaceDiscussionIntent
function request(raw: Envelope): { target: WorkspaceTarget; intent: WorkspaceDiscussionIntent } {
  const {
    projectId,
    coordinatorId,
    nodeId,
    stageKey,
    identity,
    branchId,
    expectedRevision,
    message,
    selection
  } = raw
  return {
    target: { projectId, coordinatorId, nodeId, stageKey, identity },
    intent: { branchId, expectedRevision, message, selection }
  }
}
function sourceStamp(s: WorkspaceContextSource, intent: WorkspaceDiscussionIntent): string {
  const c = collectWorkspaceContext(s, intent)
  return workspaceHash([
    c.scopeDigest,
    c.base,
    c.selected.map(({ id, ask, reply }) => [id, ask.body, reply.body]),
    c.omitted,
    s.branch.mode,
    s.requestBudgetBytes
  ])
}
/** One canonical service for IPC, CLI and MCP. Invocation has no code path to a formal gate,
 * canvas, tool or media provider. No startup/polling method ever dispatches a model request. */
export class StageWorkspaceDiscussionHost {
  constructor(
    private readonly host: StageWorkspaceHost,
    private readonly resolve: DiscussionResolver
  ) {}
  private current(
    target: WorkspaceTarget,
    intent: WorkspaceDiscussionIntent,
    p: StageWorkspacePrincipal,
    action: 'context' | 'discuss'
  ): Current {
    const { binding, access } = this.host.resolve(target, p, action, intent.branchId)
    if (!access.readBody || (action === 'discuss' && !access.write)) fail('WORKSPACE_FORBIDDEN')
    const branch = this.host.store.open(binding, access, intent.branchId)
    const auth = this.resolve.current(binding, p, branch.branchId)
    return { binding, access, source: { ...auth, binding, branch } }
  }
  context(
    raw: unknown,
    p: StageWorkspacePrincipal,
    signal = AbortSignal.timeout(30000)
  ): Promise<WorkspaceDiscussionPreview> {
    return workspaceAudit('context', () => this.previewContext(raw, p, signal))
  }
  private async previewContext(
    raw: unknown,
    p: StageWorkspacePrincipal,
    signal: AbortSignal
  ): Promise<WorkspaceDiscussionPreview> {
    const { target, intent } = request(WorkspaceContextRequestSchema.parse(raw))
    const first = this.current(target, intent, p, 'context')
    // Fail before creating a credentialed model if material, revision or grant is invalid.
    const stamp = sourceStamp(first.source, intent)
    const model = await this.resolve.model(first.binding, first.source, signal)
    const prepared = await prepareWorkspaceContext(first.source, intent, (v) =>
      model.measure(v, signal)
    )
    if (stamp !== sourceStamp(this.current(target, intent, p, 'context').source, intent))
      fail('FLOW_DISCUSSION_SELECTION_STALE')
    return prepared.preview
  }
  discuss(
    raw: unknown,
    p: StageWorkspacePrincipal,
    signal = AbortSignal.timeout(30000)
  ): Promise<WorkspaceDiscussReply> {
    return workspaceAudit('discuss', () => this.discussOnce(raw, p, signal))
  }
  private async discussOnce(
    raw: unknown,
    p: StageWorkspacePrincipal,
    signal: AbortSignal
  ): Promise<WorkspaceDiscussReply> {
    const envelope = WorkspaceDiscussRequestSchema.parse(raw),
      { target, intent } = request(envelope)
    const { branchId, expectedRevision } = intent,
      { previewId, operationId } = envelope
    const prior = this.host.resolve(target, p, 'discuss', branchId)
    if (!prior.access.readBody || !prior.access.write) fail('WORKSPACE_FORBIDDEN')
    const intentDigest = workspaceHash([
      target,
      intent,
      previewId,
      prior.access.authorizationRevision ?? null
    ])
    const receipt = this.host.store.inspectTurn(prior.binding, prior.access, {
      branchId,
      requestId: operationId,
      expectedRevision,
      intentDigest
    })
    if (receipt)
      return WorkspaceDiscussReplySchema.parse({
        state: receipt.state,
        branchId,
        requestId: operationId,
        revision: this.host.store.get(prior.binding, prior.access, branchId).revision
      })
    const first = this.current(target, intent, p, 'discuss'),
      stamp = sourceStamp(first.source, intent)
    const model = await this.resolve.model(first.binding, first.source, signal)
    const prepared = await prepareWorkspaceContext(first.source, intent, (v) =>
      model.measure(v, signal)
    )
    if (prepared.preview.previewId !== previewId) fail('FLOW_DISCUSSION_SELECTION_STALE')
    const fresh = this.current(target, intent, p, 'discuss')
    if (sourceStamp(fresh.source, intent) !== stamp) fail('FLOW_DISCUSSION_SELECTION_STALE')
    signal.throwIfAborted()
    const reservation = this.host.store.beginTurn(fresh.binding, fresh.access, {
      branchId,
      expectedRevision,
      operationId,
      intentDigest,
      message: intent.message,
      scopeDigest: prepared.scopeDigest,
      historyPairIds: prepared.preview.pairIds
    })
    const result = (state: typeof reservation.state, revision: number): WorkspaceDiscussReply =>
      WorkspaceDiscussReplySchema.parse({
        state,
        revision,
        requestId: reservation.requestId,
        branchId
      })
    if (!reservation.dispatch) return result(reservation.state, reservation.revision)
    // The reservation itself increments the branch revision. Recompare the actually selected
    // material, ignoring ONLY revision for a private local editor update; the reply is appended
    // to A, never overwrites A's draft/input and never follows the currently visible tab B.
    const validate = (dispatch: boolean): Current => {
      signal.throwIfAborted()
      const cur = this.current(target, intent, p, 'discuss'),
        now = cur.source.branch
      const pending = now.turns.find(
        (t) =>
          t.requestId === operationId &&
          t.originBranchId === branchId &&
          t.role === 'user' &&
          t.sourceRevision === expectedRevision
      )
      if (
        !pending ||
        pending.state !== 'pending' ||
        (dispatch && now.revision !== reservation.revision) ||
        sourceStamp(cur.source, { ...intent, expectedRevision: now.revision }) !== stamp
      )
        return fail('FLOW_DISCUSSION_SELECTION_STALE')
      return cur
    }
    try {
      const reply = await model.send(
        prepared.input,
        {
          limit: prepared.preview.requestBudgetBytes,
          wireDigest: prepared.wire.digest,
          authorize: () => {
            validate(true)
          }
        },
        signal
      )
      const cur = validate(false),
        state = this.host.store.finishTurn(cur.binding, cur.access, {
          branchId,
          requestId: operationId,
          scopeDigest: prepared.scopeDigest,
          reply
        })
      return result(state, this.host.store.get(cur.binding, cur.access, branchId).revision)
    } catch (e) {
      this.host.store.interrupt(first.binding.projectId, branchId, operationId)
      throw e
    }
  }
}
