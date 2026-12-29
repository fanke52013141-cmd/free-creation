import { createHash } from 'node:crypto'
import type { FlowAgentRun } from '../../shared/agent-flow/desktop-tasks'
import type { AgentTaskSnapshot } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { CoordinationRun } from './coordination-store'
import { sampleCoordinationClock, type CoordinationTiming } from './coordination-clock'

const digest = (value: unknown): string =>
  createHash('sha256').update(canonicalFlowJson(value)).digest('hex')

/** Bind request parameters, not mutable current canvas data or transport correlation IDs. */
export function coordinationStartDigest(input: FlowAgentRun): string {
  return digest({
    ...input,
    traceId: undefined,
    spanId: undefined,
    eventId: input.eventId ?? `${input.requestId}:start`
  })
}

// The same event can be retried under a new transport ID. Preserve its actor, data and scope.
export function coordinationResumeDigest(input: FlowAgentRun): string {
  return digest({ ...input, requestId: undefined, traceId: undefined, spanId: undefined, humanConfirmed: undefined, adoptionDigest: undefined,
    externalClientId: input.receiptActorScope && input.externalClientId?.startsWith('mcp') ? 'mcp' : input.externalClientId })
}

type StartRecord = Pick<CoordinationRun, 'projectId' | 'nodeId' | 'taskId'> & {
  startDigest?: string
}

/** Look up by (projectId, requestId) BEFORE any new bind. History is read-only, never published. */
export function classifyCoordinationStart(
  input: FlowAgentRun,
  byTask: StartRecord | null,
  latestTaskId?: string
): 'new' | 'current' | 'historical' | 'conflict' {
  if (input.action !== 'start') return 'conflict'
  if (!byTask) return 'new'
  if (
    byTask.projectId !== input.projectId ||
    byTask.nodeId !== input.nodeId ||
    byTask.taskId !== input.requestId
  )
    return 'conflict'
  // Old rows did not persist optional start fields. Replay plain starts, not unverifiable variants.
  const expected =
    byTask.startDigest ??
    coordinationStartDigest({
      projectId: byTask.projectId,
      nodeId: byTask.nodeId,
      requestId: byTask.taskId,
      action: 'start',
      traceId: input.traceId,
      spanId: input.spanId
    })
  if (expected !== coordinationStartDigest(input)) return 'conflict'
  return byTask.taskId === latestTaskId ? 'current' : 'historical'
}

/** Read-only projection: a new run or a rewound stage must not inherit the last expert thread. */
export function isCurrentAssignment(
  run: {
    projectId: string
    taskId: string
    children: ReadonlyArray<{ nodeId: string; taskId: string }>
  },
  snapshot: Pick<
    AgentTaskSnapshot,
    'projectId' | 'agentNodeId' | 'taskId' | 'parentTaskId' | 'coordinatorTaskId'
  >
): boolean {
  if (snapshot.projectId !== run.projectId || snapshot.coordinatorTaskId !== run.taskId)
    return false
  const child = run.children.findLast((row) => row.nodeId === snapshot.agentNodeId)
  // An explicit human revision can create a successor before the coordinator consumes it.
  return !!child && (child.taskId === snapshot.taskId || child.taskId === snapshot.parentTaskId)
}

interface StepBudget {
  decisions: number
  controlSteps?: number
  config: { maxSteps: number }
}

export function fitsStepBudget(run: StepBudget, claims = 1): boolean {
  return run.decisions + (run.controlSteps ?? 0) + claims <= run.config.maxSteps
}

/** Keep a task's logical step separate from its command attempts. Use only the matching child ID. */
export function planHumanDispatch(
  run: StepBudget & {
    waitRevision: number
    children: ReadonlyArray<{ taskId: string; state: string }>
  },
  taskId: string,
  hasPendingSubmission: boolean
):
  | { kind: 'wait' }
  | { kind: 'blocked'; code: 'AGENT_BUDGET_EXHAUSTED' | 'RESUME_CONFLICT' }
  | { kind: 'dispatch'; charge: 0 | 1; commandId: string } {
  const child = run.children.find((row) => row.taskId === taskId)
  if (child && child.state !== 'waiting') return { kind: 'blocked', code: 'RESUME_CONFLICT' }
  if (child && !hasPendingSubmission) return { kind: 'wait' }
  const charge = child ? 0 : 1
  if (!fitsStepBudget(run, charge)) return { kind: 'blocked', code: 'AGENT_BUDGET_EXHAUSTED' }
  return {
    kind: 'dispatch',
    charge,
    commandId: `graph:${digest([taskId, 'human-v2', child ? run.waitRevision : 'open'])}`
  }
}

/** Use on preview and again at commit, before clearing outputs or changing scope ownership. */
export function reworkBudgetBlock(
  run: CoordinationTiming &
    StepBudget & {
      config: { executionMode?: string; graph?: { budgets: { maxActiveMs: number } } }
    },
  affectedCount: number,
  now: number
): 'AGENT_BUDGET_EXHAUSTED' | undefined {
  const { remainingMs } = sampleCoordinationClock(run, run.config.graph?.budgets.maxActiveMs, now)
  // Graph rework starts a fresh bounded step round, fixed order keeps its existing counters.
  const fits =
    run.config.executionMode === 'graph'
      ? affectedCount <= run.config.maxSteps
      : fitsStepBudget(run, affectedCount)
  return remainingMs > 0 && fits ? undefined : 'AGENT_BUDGET_EXHAUSTED'
}
