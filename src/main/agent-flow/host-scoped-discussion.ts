import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import {
  ScopedAgentDiscussionInputSchema,
  type ScopedAgentDiscussionInput,
  type ScopedDiscussionContext,
  type ScopedDiscussionSelection
} from '../../shared/agent-flow/scoped-discussion'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import type { FlowAssetVersion } from '../../shared/agent-flow/assets'
import type { FlowCommandReceipt } from '../../shared/agent-flow/commands'
import type { FlowAgentCollaboration } from '../../shared/agent-flow/desktop-tasks'
import { readHostedInputProjections } from './host-effective-input-plan'
import type { AgentTaskRecord } from './task-store'
import type { CollaborationEvent } from './collaboration-store'

type Resolve = (ref: AgentFlowAssetRef) => FlowAssetVersion
type Draft = NonNullable<ScopedAgentDiscussionInput['selectedDraft']>
type Events = NonNullable<ScopedAgentDiscussionInput['selectedEvents']>
type Ready = Extract<ScopedDiscussionContext, { state: 'ready' }>
type HostedPlan = NonNullable<AgentTaskRecord['snapshot']['effectiveInputPlan']>

function fail(code: string): never {
  throw new AgentRuntimeError(code, 'discussion-context')
}

export function unavailableDiscussion(code: string): ScopedDiscussionContext {
  return { state: 'unavailable', protocol: 'scoped-v2', code }
}

function planFor(record: AgentTaskRecord): {
  plan: HostedPlan
  scope: HostedPlan['receipt']['scope']
  requestBudgetBytes: number
} {
  const { snapshot } = record
  const { effectiveInputPlan: plan, scopedRequestBudgetBytes: requestBudgetBytes } = snapshot
  if (!plan || !requestBudgetBytes || requestBudgetBytes > 262144)
    fail('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
  return { plan, scope: plan.receipt.scope, requestBudgetBytes }
}

function sameRef(a: AgentFlowAssetRef, b: AgentFlowAssetRef): boolean {
  return (
    a.assetId === b.assetId &&
    a.versionId === b.versionId &&
    a.sourceNodeId === b.sourceNodeId &&
    a.sourcePortId === b.sourcePortId
  )
}

/** Only the currently presented, receipt-backed textual working draft, never a live or prior asset. */
export function scopedDiscussionDraft(
  record: AgentTaskRecord,
  receipts: readonly FlowCommandReceipt[],
  resolve: Resolve
): Draft | undefined {
  const { plan } = planFor(record)
  const { projectId, taskId } = record.snapshot
  const own = receipts.filter((receipt) =>
    receipt.projectId === projectId &&
    receipt.taskId === taskId &&
    receipt.effectiveInputPlanHash === plan.hash &&
    plan.targetNodeIds.includes(receipt.targetNodeId)
  )
  if (own.some((receipt) => receipt.state === 'pending' || receipt.state === 'unknown'))
    return undefined
  const committed = own.filter((receipt) => receipt.state === 'committed')
  const gate = record.humanGate
  if (gate && (gate.taskId !== taskId || gate.waitRevision !== record.waitRevision))
    return undefined
  const ref = gate ? gate.candidates.at(-1) : committed.flatMap((receipt) => receipt.outputRefs).at(-1)
  if (!ref) return undefined
  // An older gate cannot silently select a replaced output on the same source port.
  const latest = committed.findLast((receipt) => receipt.targetNodeId === ref.sourceNodeId)
  if (!latest?.outputRefs.some((candidate) => sameRef(ref, candidate))) return undefined
  const version = resolve(ref)
  if (version.projectId !== projectId || !sameRef(version.ref, ref) || !/^[a-f0-9]{64}$/.test(version.digest))
    return undefined
  const value = version.value
  const text =
    value.kind === 'text' || value.kind === 'markdown'
      ? value.text
      : value.kind === 'json' ? JSON.stringify(value.data) : undefined
  return text === undefined ? undefined : { ref, digest: 'sha256:' + version.digest, text }
}

function scopedDiscussionEvents(record: AgentTaskRecord, events: readonly CollaborationEvent[]): Events {
  return events.flatMap((event) => {
    if (
      (event.action !== 'note' && event.action !== 'discuss') ||
      event.projectId !== record.snapshot.projectId ||
      event.nodeId !== record.snapshot.agentNodeId ||
      event.taskId !== record.snapshot.taskId ||
      event.waitRevision !== record.waitRevision ||
      typeof event.text !== 'string' ||
      (event.reply !== undefined && typeof event.reply !== 'string')
    ) return []
    return [{
      eventId: event.eventId,
      kind: event.action,
      text: event.text,
      ...(typeof event.reply === 'string' ? { reply: event.reply } : {})
    }]
  })
}

export function describeScopedDiscussion(
  record: AgentTaskRecord,
  draft: Draft | undefined,
  events: readonly CollaborationEvent[]
): Ready {
  const { plan, scope, requestBudgetBytes } = planFor(record)
  return {
    state: 'ready',
    protocol: 'scoped-v2',
    planHash: plan.hash,
    definitionRevision: scope.definitionRevision,
    round: scope.round,
    requestBudgetBytes,
    ...(draft ? { draft: {
      ref: draft.ref, digest: draft.digest,
      length: draft.text.length, bytes: Buffer.byteLength(draft.text)
    } } : {}),
    events: scopedDiscussionEvents(record, events).map(({ eventId, text, reply }) => ({
      eventId,
      bytes: Buffer.byteLength(text) + (reply === undefined ? 0 : Buffer.byteLength(reply))
    }))
  }
}

function selectDraft(
  current: Draft | undefined,
  choice: NonNullable<ScopedDiscussionSelection['draft']>
): Draft {
  if (!current || !sameRef(choice.ref, current.ref) || choice.digest !== current.digest)
    fail('FLOW_DISCUSSION_SELECTION_STALE')
  if (!choice.slice) return current
  const { start, end } = choice.slice
  const text = current.text
  const splitsSurrogate = (offset: number): boolean => {
    if (offset <= 0 || offset >= text.length) return false
    const left = text.charCodeAt(offset - 1)
    const right = text.charCodeAt(offset)
    return left >= 0xD800 && left <= 0xDBFF && right >= 0xDC00 && right <= 0xDFFF
  }
  if (start >= end || end > text.length || splitsSurrogate(start) || splitsSurrogate(end))
    fail('FLOW_DISCUSSION_SLICE_INVALID')
  return { ...current, text: text.slice(start, end) }
}

/** Build the only object passed to the scoped model port. No draft/history read unless requested. */
export function projectScopedDiscussion(
  record: AgentTaskRecord,
  input: FlowAgentCollaboration,
  deps: {
    resolve: Resolve
    currentDraft: () => Draft | undefined
    events: () => readonly CollaborationEvent[]
  }
): ScopedAgentDiscussionInput {
  const { snapshot } = record
  const { plan, scope, requestBudgetBytes } = planFor(record)
  const selected = input.discussionSelection
  if (selected && (
    selected.definitionRevision !== scope.definitionRevision ||
    selected.planHash !== plan.hash ||
    selected.round !== scope.round
  )) fail('FLOW_DISCUSSION_SELECTION_STALE')
  let selectedDraft: Draft | undefined
  if (selected?.draft) {
    let current: Draft | undefined
    try { current = deps.currentDraft() } catch { fail('FLOW_DISCUSSION_SELECTION_STALE') }
    selectedDraft = selectDraft(current, selected.draft)
  }
  let selectedEvents: Events | undefined
  if (selected?.eventIds?.length) {
    const ids = new Set(selected.eventIds)
    selectedEvents = scopedDiscussionEvents(record, deps.events()).filter((event) => ids.has(event.eventId))
    if (selectedEvents.length !== ids.size) fail('FLOW_DISCUSSION_SELECTION_STALE')
  }

  try {
    const inputs = readHostedInputProjections(
      plan,
      {
        projectId: snapshot.projectId,
        runId: snapshot.coordinatorTaskId ?? snapshot.taskId,
        taskId: snapshot.taskId,
        definitionRevision: snapshot.semanticRevision
      },
      (ref) => deps.resolve(ref).value,
      (entry) => entry.consumer.kind === 'model'
    ).map(({ entry }) => {
      const raw = entry.value
      const value =
        raw.kind === 'json' ? { kind: 'json', data: raw.data } :
        'mediaId' in raw ? {
          kind: raw.kind, mediaId: raw.mediaId, mime: raw.mime,
          ...(raw.contentSha256 !== undefined ? { contentSha256: raw.contentSha256 } : {})
        } : { kind: raw.kind, text: raw.text }
      return {
        sourceStageKey: entry.sourceStageKey,
        sourcePortId: entry.sourcePortId,
        path: entry.path,
        value
      }
    })
    return ScopedAgentDiscussionInputSchema.parse({
      ...scope,
      protocol: 'scoped-v2',
      inputPlanHash: plan.hash,
      requestBudgetBytes,
      goal: snapshot.goal,
      message: input.text,
      inputs,
      ...(selectedDraft ? { selectedDraft } : {}),
      ...(selectedEvents ? { selectedEvents } : {})
    })
  } catch {
    fail('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
  }
}

/** Used only for post-preflight stability checks, not as request body or an authorization token. */
export function sameScopedDiscussion(a: ScopedAgentDiscussionInput, b: ScopedAgentDiscussionInput): boolean {
  return canonicalFlowJson(a) === canonicalFlowJson(b)
}
