import { createHash } from 'node:crypto'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { FlowAssetVersion } from '../../shared/agent-flow/assets'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import type { WorkspaceTurn, WorkspaceView } from '../../shared/agent-flow/stage-workspace'
import {
  WorkspaceDiscussionIntentSchema,
  WorkspaceDiscussionPreviewSchema,
  WorkspaceModelInputSchema,
  type WorkspaceDiscussionIntent,
  type WorkspaceDiscussionPreview,
  type WorkspaceModelInput
} from '../../shared/agent-flow/workspace-discussion'
import type { WorkspaceBinding } from './stage-workspace-store'
import {
  readHostedInputProjections,
  type HostedEffectiveInputPlanReceipt
} from './host-effective-input-plan'
import type { WireMeasurement } from './workspace-wire'

const fail = (code: string): never => {
  throw new AgentRuntimeError(code, 'workspace-context')
}
export const workspaceHash = (v: unknown): string =>
  'sha256:' + createHash('sha256').update(canonicalFlowJson(v)).digest('hex')
export type WorkspaceSendGrant = {
  projectId: string
  branchId: string
  taskId: string
  planId: string
  recipientId: string
  modelLabel: string
  purpose: 'workspace-discussion'
  grantRevision: string
  materialIndexes: readonly number[]
  allowDraft: boolean
  allowHistory: boolean
}
/** Only the host constructs this source. A historical task snapshot ALONE is not a send grant. */
export interface WorkspaceContextSource {
  binding: WorkspaceBinding
  branch: WorkspaceView
  plan: HostedEffectiveInputPlanReceipt | null
  grant: WorkspaceSendGrant | null
  taskDefinitionRevision: string
  modelId: string
  requestBudgetBytes: number
  goal: string
  resolve: (ref: AgentFlowAssetRef) => FlowAssetVersion
}
type Pair = { id: string; ask: WorkspaceTurn; reply: WorkspaceTurn }
/** Read intact ordered pairs and provenance. Looking up a request ID alone never grants a read. */
function eligiblePairs(s: WorkspaceContextSource, stamp: string): Pair[] {
  const byId = new Map<string, WorkspaceTurn[]>()
  for (const t of s.branch.turns) {
    if (
      t.originBranchId !== s.branch.branchId ||
      t.scopeDigest !== stamp ||
      t.state !== 'complete' ||
      t.role === 'note'
    )
      continue
    const group = byId.get(t.requestId) ?? []
    group.push(t)
    byId.set(t.requestId, group)
  }
  const pairs: Pair[] = []
  for (const [id, group] of byId) {
    if (group.length !== 2) continue
    const [ask, reply] = group.toSorted((a, b) => a.seq - b.seq)
    if (
      ask.role !== 'user' ||
      reply.role !== 'assistant' ||
      ask.seq >= reply.seq ||
      ask.sourceRevision !== reply.sourceRevision ||
      !ask.body.trim() ||
      !reply.body.trim() ||
      ask.body.length > 4096 ||
      reply.body.length > 4096 ||
      canonicalFlowJson(ask.historyPairIds) !== canonicalFlowJson(reply.historyPairIds)
    )
      continue
    pairs.push({ id, ask, reply })
  }
  return pairs.sort((a, b) => a.reply.seq - b.reply.seq)
}
function mentionsOrdinal(message: string): boolean {
  return /第[一二三四五六七八九十\d]+[个個款条條項项种種版]|(?:second|third) (?:one|option)/iu.test(
    message
  )
}
function hasReferent(message: string, content: string): boolean {
  const match = /第([一二三四五六七八九十\d]+)[个個款条條項项种種版]/u.exec(message)
  const ordinal = match?.[1] ?? (/second/i.test(message) ? '2' : '3')
  const n =
    typeof ordinal === 'string' && /^\d+$/.test(ordinal)
      ? Number(ordinal)
      : '一二三四五六七八九十'.indexOf(ordinal) + 1
  if (!n || n > 10) return false
  const zh = '一二三四五六七八九十'[n - 1]
  return new RegExp(
    '(?:第(?:' + n + '|' + zh + ')|(?:^|[\\s；;。，,])(?:' + n + '|' + zh + ')[.、)）:：\\s])',
    'u'
  ).test(content)
}
type Material = WorkspaceModelInput['inputs'][number]
function projected(
  s: WorkspaceContextSource,
  principal: WorkspaceSendGrant,
  required: Set<number>,
  optional: readonly number[]
): { index: number; material: Material }[] {
  const { plan, binding } = s
  if (!plan || binding.identity.kind !== 'run') return fail('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
  const scope = plan.receipt.scope,
    ident = binding.identity
  if (
    scope.stageKey !== binding.stageKey ||
    scope.round !== ident.round ||
    ident.planId !== plan.hash
  )
    fail('FLOW_DISCUSSION_SELECTION_STALE')
  const indexes = new Set([...required, ...optional])
  for (const i of indexes) {
    if (
      !principal.materialIndexes.includes(i) ||
      plan.receipt.entries[i]?.consumer.kind !== 'model'
    )
      fail('FLOW_DISCUSSION_SELECTION_STALE')
  }
  const items = readHostedInputProjections(
    plan,
    {
      projectId: binding.projectId,
      runId: ident.runId,
      taskId: ident.taskId,
      definitionRevision: s.taskDefinitionRevision
    },
    (ref) => {
      const version = s.resolve(ref)
      if (
        version.projectId !== binding.projectId ||
        canonicalFlowJson(version.ref) !== canonicalFlowJson(ref)
      )
        return fail('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH')
      return version.value
    },
    (entry) => entry.consumer.kind === 'model' && indexes.has(plan.receipt.entries.indexOf(entry))
  )
  return items.map(({ entry, index }) => {
    const { sourceStageKey, sourcePortId, path, value } = entry
    const material: Material = WorkspaceModelInputSchema.shape.inputs.element.parse({
      sourceStageKey,
      sourcePortId,
      path,
      value:
        value.kind === 'json'
          ? { kind: value.kind, data: value.data }
          : 'text' in value
            ? { kind: value.kind, text: value.text }
            : { kind: value.kind, mime: value.mime }
    })
    return { index, material }
  })
}
type ContextCollection = {
  intent: WorkspaceDiscussionIntent
  scopeDigest: string
  base: Omit<WorkspaceModelInput, 'history'>
  selected: Pair[]
  explicit: Set<string>
  materialIndexes: number[]
  omitted: string[]
}
export function collectWorkspaceContext(
  s: WorkspaceContextSource,
  raw: WorkspaceDiscussionIntent
): ContextCollection {
  const intent = WorkspaceDiscussionIntentSchema.parse(raw),
    b = s.branch,
    g = s.grant,
    p = s.plan,
    identity = s.binding.identity
  if (
    identity.kind !== 'run' ||
    !p ||
    !g ||
    g.purpose !== 'workspace-discussion' ||
    !g.grantRevision ||
    !s.modelId ||
    g.recipientId !== s.modelId ||
    g.projectId !== s.binding.projectId ||
    g.branchId !== b.branchId ||
    g.taskId !== identity.taskId ||
    g.planId !== p.hash
  )
    return fail('FLOW_WORKSPACE_SEND_NOT_AUTHORIZED')
  if (b.archived || b.branchId !== intent.branchId || b.revision !== intent.expectedRevision)
    fail('FLOW_DISCUSSION_SELECTION_STALE')
  if (
    !Number.isSafeInteger(s.requestBudgetBytes) ||
    s.requestBudgetBytes < 1 ||
    s.requestBudgetBytes > 262144
  )
    fail('AGENT_MODEL_REQUEST_BUDGET_INVALID')
  const selection = intent.selection ?? {},
    draftIncluded = selection.includeCurrentDraft === true
  if (draftIncluded && !g.allowDraft) fail('FLOW_WORKSPACE_SEND_NOT_AUTHORIZED')
  const required = new Set(
    p.receipt.entries.flatMap((e, i) =>
      e.consumer.kind === 'model' && (e.required || e.requiredBySlot) ? [i] : []
    )
  )
  const materials = projected(s, g, required, selection.materialIndexes ?? [])
  const indexes = materials.map((e) => e.index)
  const scopeDigest = workspaceHash([
    'workspace-send:1',
    s.binding,
    b.branchId,
    s.modelId,
    g,
    p.hash,
    s.goal,
    indexes,
    draftIncluded ? workspaceHash(b.draft) : null
  ])
  const pairs = eligiblePairs(s, scopeDigest),
    excluded = new Set(selection.excludePairIds ?? [])
  const available = new Map<string, Pair>()
  // Only intact approved earlier parents are valid. A removed or revoked ancestor invalidates
  // its descendants; therefore a later answer cannot reintroduce excluded material by quotation.
  for (const pair of pairs) {
    if (
      !g.allowHistory ||
      excluded.has(pair.id) ||
      pair.ask.historyPairIds.some((id) => {
        const parent = available.get(id)
        return !parent || parent.reply.seq >= pair.ask.seq
      })
    )
      continue
    available.set(pair.id, pair)
  }
  const explicit = new Set(selection.pairIds ?? [])
  for (const id of explicit) if (!available.has(id)) fail('FLOW_DISCUSSION_SELECTION_STALE')
  // Advance the active context frontier, not the entire transcript. After removing older
  // history, the next turn cannot silently re-add it just because it now fits the byte budget.
  const lastCompleted = b.turns
    .filter(
      (t) => t.originBranchId === b.branchId && t.role === 'assistant' && t.state === 'complete'
    )
    .sort((a, b) => b.seq - a.seq)[0]
  const latest = lastCompleted ? available.get(lastCompleted.requestId) : undefined
  const frontier = new Set(latest ? [...latest.ask.historyPairIds, latest.id] : [])
  const automatic =
    b.mode === 'continuous'
      ? [...available.keys()].filter((id) => frontier.has(id) && !explicit.has(id))
      : []
  const room = 4 - explicit.size
  const auto = room > 0 ? automatic.slice(-room) : []
  const selected = pairs.filter(
    (pair) => available.has(pair.id) && (explicit.has(pair.id) || auto.includes(pair.id))
  )
  const base = {
    protocol: 'workspace-v1' as const,
    projectId: s.binding.projectId,
    taskId: identity.taskId,
    goal: s.goal,
    inputs: materials.map((e) => e.material),
    message: intent.message,
    ...(draftIncluded ? { workingDraft: b.draft } : {})
  }
  return {
    intent,
    scopeDigest,
    base,
    selected,
    explicit,
    materialIndexes: indexes,
    omitted: automatic.filter((id) => !auto.includes(id))
  }
}
export type WorkspacePrepared = {
  input: WorkspaceModelInput
  scopeDigest: string
  wire: WireMeasurement
  preview: WorkspaceDiscussionPreview
}
export async function prepareWorkspaceContext(
  s: WorkspaceContextSource,
  intent: WorkspaceDiscussionIntent,
  measure: (v: WorkspaceModelInput) => Promise<WireMeasurement>
): Promise<WorkspacePrepared> {
  const c = collectWorkspaceContext(s, intent)
  const selected = [...c.selected],
    omitted = [...c.omitted]
  for (;;) {
    const input = WorkspaceModelInputSchema.parse({
      ...c.base,
      history: selected.map((p) => ({ question: p.ask.body, reply: p.reply.body }))
    })
    if (
      mentionsOrdinal(c.intent.message) &&
      !hasReferent(
        c.intent.message,
        [
          input.workingDraft,
          ...input.history.map((h) => h.reply),
          ...input.inputs.map((i) => JSON.stringify(i.value))
        ]
          .filter(Boolean)
          .join('\n')
      )
    )
      fail('FLOW_WORKSPACE_REFERENCE_REQUIRED')
    const wire = await measure(input)
    if (wire.bytes <= s.requestBudgetBytes) {
      const values = {
        mode: s.branch.mode,
        modelLabel: s.grant!.modelLabel,
        requestBytes: wire.bytes,
        requestBudgetBytes: s.requestBudgetBytes,
        materialIndexes: c.materialIndexes,
        pairIds: selected.map((p) => p.id),
        omittedPairIds: omitted,
        draftIncluded: input.workingDraft !== undefined
      }
      const previewId = workspaceHash([1, c.intent, c.scopeDigest, values, wire.digest])
      return {
        input,
        scopeDigest: c.scopeDigest,
        wire,
        preview: WorkspaceDiscussionPreviewSchema.parse({
          state: 'ready',
          protocol: 'workspace-v1',
          previewId,
          ...values
        })
      }
    }
    const drop = selected.findIndex((pair) => !c.explicit.has(pair.id))
    if (drop < 0) fail('AGENT_CONTEXT_TOO_LARGE')
    omitted.push(selected.splice(drop, 1)[0].id)
  }
}
