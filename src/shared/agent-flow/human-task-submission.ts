import { canonicalFlowJson } from './semantic-revision'
import { readStoredNodeRunStatus } from '../engine/run-status'
import {
  HumanTaskInstanceSchema,
  HumanTaskNodeConfigSchema,
  HumanTaskPendingSchema,
  type HumanTaskBinding,
  type HumanTaskInstance,
  type HumanTaskPending
} from './node-contracts'

type Assignment = Omit<HumanTaskBinding, 'waitRevision'>
type InputBinding = Pick<
  import('./commands').NodeExecuteCommand,
  'targetNodeId' | 'inputs' | 'routedInputEdgeIds'
> &
  Pick<HumanTaskBinding, 'runId' | 'taskId'> & { manifestHash?: string }

/** V1 only. V2 supplies its host-verified effective plan hash, never this fallback. */
export function humanTaskInputBindingPayload(input: InputBinding): string {
  return canonicalFlowJson({
    schemaVersion: 1,
    runId: input.runId,
    taskId: input.taskId,
    targetNodeId: input.targetNodeId,
    inputs: input.inputs,
    manifestHash: input.manifestHash,
    routedInputEdgeIds: input.routedInputEdgeIds
  })
}

export async function humanTaskInputBindingHash(input: InputBinding): Promise<string> {
  const bytes = new TextEncoder().encode(humanTaskInputBindingPayload(input))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return (
    'sha256:' +
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  )
}

export function sameHumanAssignment(a: Assignment, b: Assignment): boolean {
  return a.runId === b.runId && a.taskId === b.taskId && a.inputPlanHash === b.inputPlanHash
}

/** A decision binds to what was shown, not whatever is current when a picker/dialog returns. */
export function matchesHumanWait(
  instance: HumanTaskInstance | undefined,
  pending: HumanTaskPending
): boolean {
  const assigned = instance?.binding
  if (!assigned) return !pending.binding
  return (
    instance.status === 'pending' &&
    instance.scope === assigned.taskId &&
    instance.revision === assigned.waitRevision &&
    pending.expectedRevision === assigned.waitRevision &&
    pending.binding?.waitRevision === assigned.waitRevision &&
    sameHumanAssignment(assigned, pending.binding)
  )
}

/** Only a formally admitted value for the current wait may trigger resume. Drafts are inert. */
export function hasBoundHumanSubmission(
  meta: Record<string, unknown> | undefined,
  expected: Assignment
): boolean {
  const instance = HumanTaskInstanceSchema.safeParse(parse(meta?.humanTask))
  const pending = HumanTaskPendingSchema.safeParse(parse(meta?.humanTaskPending))
  return (
    instance.success &&
    !!instance.data.binding &&
    pending.success &&
    sameHumanAssignment(instance.data.binding, expected) &&
    matchesHumanWait(instance.data, pending.data)
  )
}

type SubmissionAdmission =
  | { ok: true; pending: HumanTaskPending; replay: boolean }
  | {
      ok: false
      code: 'INVALID_INPUT' | 'HUMAN_TASK_REVISION_CONFLICT' | 'HUMAN_TASK_SUBMISSION_CONFLICT'
    }

function parse(raw: unknown): unknown {
  try {
    return typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** Synchronous read/validate step for the authoritative renderer, immediately before writing. */
export function admitHumanTaskSubmission(
  shape: {
    id?: string
    props: { nodeType: string; config: string }
    meta?: Record<string, unknown>
  },
  input: HumanTaskPending
): SubmissionAdmission {
  const submission = HumanTaskPendingSchema.safeParse(input)
  const config = HumanTaskNodeConfigSchema.safeParse(parse(shape.props.config || '{}'))
  if (
    shape.props.nodeType !== 'human-task' ||
    !submission.success ||
    !config.success ||
    config.data.outputType !== submission.data.value.kind
  )
    return { ok: false, code: 'INVALID_INPUT' }
  const instance = HumanTaskInstanceSchema.safeParse(parse(shape.meta?.humanTask))
  if (
    (instance.success && shape.id && instance.data.nodeId !== shape.id) ||
    !matchesHumanWait(instance.success ? instance.data : undefined, submission.data)
  )
    return { ok: false, code: 'HUMAN_TASK_REVISION_CONFLICT' }
  const revision = instance.success ? instance.data.revision : 1
  if (submission.data.expectedRevision !== revision)
    return { ok: false, code: 'HUMAN_TASK_REVISION_CONFLICT' }
  if (instance.success && instance.data.lastSubmissionId === submission.data.submissionId)
    return { ok: false, code: 'HUMAN_TASK_SUBMISSION_CONFLICT' }

  const current = HumanTaskPendingSchema.safeParse(parse(shape.meta?.humanTaskPending))
  if (
    current.success &&
    current.data.expectedRevision === revision &&
    matchesHumanWait(instance.success ? instance.data : undefined, current.data)
  ) {
    if (
      canonicalFlowJson(current.data.value) === canonicalFlowJson(submission.data.value) &&
      current.data.handoffNote === submission.data.handoffNote
    )
      return { ok: true, pending: current.data, replay: true }
    // A failed attempt is a settled fact and may be replaced. Running/unknown
    // outcomes remain write-locked so a late retry cannot hide a possible effect.
    if (readStoredNodeRunStatus(shape.meta?.nodeRun) === 'failed')
      return { ok: true, pending: submission.data, replay: false }
    return { ok: false, code: 'HUMAN_TASK_SUBMISSION_CONFLICT' }
  }
  return { ok: true, pending: submission.data, replay: false }
}
