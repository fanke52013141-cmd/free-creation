import { createHash } from 'node:crypto'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { RefreshScopePlan } from '../../shared/agent-flow/selective-refresh-scope'

/**
 * Main-only preflight contract; these facts must be built from the exact saved
 * coordination, scope ownership, command ledger and quote authority. This object
 * is not an IPC schema, is never supplied by renderer, CLI or MCP, and must not
 * be serialized as a grant. A future host must re-read all facts in the same
 * BEGIN IMMEDIATE transaction that writes the admission/child bindings.
 */
export interface RefreshAdmissionFacts {
  projectId: string
  coordinatorId: string
  runId: string
  runRevision: number
  waitRevision: number
  scopeRevision: string
  inputVersionDigest: string
  authorizationDigest: string
  /** Principal/intent bound by host, never a public boolean or claimed identity. */
  principalId: string
  operationId: string
  projected: boolean
  pendingRevision: boolean
  parentState: string
  active: boolean
  scopeOwned: boolean
  unresolvedCommand: boolean
  affectedChildActive: boolean
  activeReview: boolean
  refreshInProgress: boolean
  /** Independent counters; never reset review limits by approving a refresh. */
  manualRounds: number
  maxManualRounds: number
  requiredStepClaims: number
  availableStepClaims: number
  remainingMs: number
  plan: RefreshScopePlan
  quote:
    | { kind: 'unknown' }
    | {
        kind: 'bounded'
        quoteId: string
        currency: string
        maxMinorUnits: number
        expiresAt: number
      }
}

export interface RefreshPreviewTicket {
  fingerprint: string
  expiresAt: number
}

function deny(code: string): never {
  throw new AgentRuntimeError(code, 'selective-refresh')
}

function finiteInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

/** Pure blocker test. Zero effect on rejected, unknown, expired or malformed admission. */
export function assertRefreshAdmission(facts: RefreshAdmissionFacts, now: number): void {
  if (!facts.projected || facts.pendingRevision || facts.parentState !== 'blocked')
    deny('FLOW_STAGE_REVISION_RECOVERY_REQUIRED')
  if (facts.refreshInProgress || facts.active) deny('AGENT_TASK_BUSY')
  if (!facts.scopeOwned) deny('FLOW_CONTROL_OCCUPIED')
  if (facts.unresolvedCommand || facts.activeReview) deny('FLOW_COMMAND_OUTCOME_UNKNOWN')
  if (facts.affectedChildActive) deny('FLOW_STAGE_REWORK_ACTIVE_CHILD')
  if (
    !finiteInteger(facts.manualRounds) ||
    !finiteInteger(facts.maxManualRounds) ||
    facts.manualRounds >= facts.maxManualRounds
  )
    deny('FLOW_REWORK_BUDGET_EXHAUSTED')
  if (
    !finiteInteger(facts.requiredStepClaims) ||
    !finiteInteger(facts.availableStepClaims) ||
    facts.requiredStepClaims > facts.availableStepClaims ||
    facts.requiredStepClaims < facts.plan.approvedCandidate.length - facts.plan.skipped.length ||
    !Number.isFinite(facts.remainingMs) ||
    facts.remainingMs <= 0
  )
    deny('AGENT_BUDGET_EXHAUSTED')
  if (!facts.plan.approvedCandidate.length || !facts.plan.selected.length)
    deny('FLOW_REFRESH_SCOPE_INVALID')
  if (facts.plan.blockers.length) deny(facts.plan.blockers[0].code)
  const quote = facts.quote
  if (
    quote.kind !== 'bounded' ||
    !quote.quoteId ||
    !/^[A-Z]{3}$/.test(quote.currency) ||
    !finiteInteger(quote.maxMinorUnits) ||
    !Number.isFinite(quote.expiresAt) ||
    quote.expiresAt <= now
  )
    deny('FLOW_REFRESH_COST_UNVERIFIED')
}

/** Fingerprint includes authorization and immutable inputs, not user draft text. */
export function fingerprintRefreshAdmission(facts: RefreshAdmissionFacts): string {
  return createHash('sha256')
    .update(
      canonicalFlowJson({
        projectId: facts.projectId,
        coordinatorId: facts.coordinatorId,
        runId: facts.runId,
        runRevision: facts.runRevision,
        waitRevision: facts.waitRevision,
        authorizationDigest: facts.authorizationDigest,
        scopeRevision: facts.scopeRevision,
        inputVersionDigest: facts.inputVersionDigest,
        operationId: facts.operationId,
        principalId: facts.principalId,
        selected: facts.plan.selected,
        approved: facts.plan.approvedCandidate,
        retainedStale: facts.plan.retainedStale,
        skipped: facts.plan.skipped,
        requiredStepClaims: facts.requiredStepClaims,
        manualRounds: facts.manualRounds,
        maxManualRounds: facts.maxManualRounds,
        quote: facts.quote
      })
    )
    .digest('hex')
}

/** Call only after authentic confirmation returned from main's native UI. */
export function verifyRefreshPreviewTicket(
  ticket: RefreshPreviewTicket,
  current: RefreshAdmissionFacts,
  now: number
): void {
  if (!Number.isFinite(ticket.expiresAt) || ticket.expiresAt <= now)
    deny('FLOW_REFRESH_PREVIEW_EXPIRED')
  assertRefreshAdmission(current, now)
  if (fingerprintRefreshAdmission(current) !== ticket.fingerprint)
    deny('FLOW_REFRESH_PREVIEW_CHANGED')
}
