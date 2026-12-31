import { describe, expect, it } from 'vitest'
import {
  assertRefreshAdmission,
  fingerprintRefreshAdmission,
  verifyRefreshPreviewTicket,
  type RefreshAdmissionFacts
} from '../src/main/agent-flow/selective-refresh-admission'

const now = 100000
const admission = (): RefreshAdmissionFacts => ({
  projectId: 'synthetic-project',
  coordinatorId: 'root',
  runId: 'synthetic-run',
  runRevision: 47,
  waitRevision: 6,
  scopeRevision: 'abc',
  inputVersionDigest: 'sha256:versions-v2',
  authorizationDigest: 'sha256:grant',
  principalId: 'test-native-owner',
  operationId: 'new-refresh',
  projected: true,
  pendingRevision: false,
  parentState: 'blocked',
  active: false,
  scopeOwned: true,
  unresolvedCommand: false,
  affectedChildActive: false,
  activeReview: false,
  refreshInProgress: false,
  manualRounds: 1,
  maxManualRounds: 10,
  requiredStepClaims: 1,
  availableStepClaims: 3,
  remainingMs: 9000,
  plan: {
    selected: ['board'],
    required: [],
    approvedCandidate: ['board'],
    retainedStale: [],
    ready: ['board'],
    skipped: [],
    reasons: [],
    blockers: []
  },
  quote: {
    kind: 'bounded',
    quoteId: 'local-fixture-zero',
    currency: 'CNY',
    maxMinorUnits: 0,
    expiresAt: now + 2000
  }
})
describe('D5 pure admission preflight, no persisted grant', () => {
  it('accepts only an exact unexpired scope, source and trusted quote', () => {
    const f = admission()
    expect(() =>
      verifyRefreshPreviewTicket(
        { fingerprint: fingerprintRefreshAdmission(f), expiresAt: now + 500 },
        f,
        now
      )
    ).not.toThrow()
  })
  it.each([
    ['revision pending', { pendingRevision: true }, 'FLOW_STAGE_REVISION_RECOVERY_REQUIRED'],
    ['not projected', { projected: false }, 'FLOW_STAGE_REVISION_RECOVERY_REQUIRED'],
    ['not blocked', { parentState: 'running' }, 'FLOW_STAGE_REVISION_RECOVERY_REQUIRED'],
    ['owned by another run', { scopeOwned: false }, 'FLOW_CONTROL_OCCUPIED'],
    ['active parent', { active: true }, 'AGENT_TASK_BUSY'],
    ['same refresh busy', { refreshInProgress: true }, 'AGENT_TASK_BUSY'],
    ['pending/unknown command', { unresolvedCommand: true }, 'FLOW_COMMAND_OUTCOME_UNKNOWN'],
    ['active review', { activeReview: true }, 'FLOW_COMMAND_OUTCOME_UNKNOWN'],
    ['active affected child', { affectedChildActive: true }, 'FLOW_STAGE_REWORK_ACTIVE_CHILD'],
    ['manual count exhausted', { manualRounds: 10 }, 'FLOW_REWORK_BUDGET_EXHAUSTED'],
    ['compute budget exhausted', { availableStepClaims: 0 }, 'AGENT_BUDGET_EXHAUSTED'],
    ['time elapsed', { remainingMs: 0 }, 'AGENT_BUDGET_EXHAUSTED'],
    ['cost unknown', { quote: { kind: 'unknown' } }, 'FLOW_REFRESH_COST_UNVERIFIED'],
    [
      'quote expired',
      {
        quote: {
          kind: 'bounded',
          quoteId: 'expired',
          currency: 'CNY',
          maxMinorUnits: 0,
          expiresAt: now
        }
      },
      'FLOW_REFRESH_COST_UNVERIFIED'
    ]
  ] as Array<[string, Partial<RefreshAdmissionFacts>, string]>)(
    'rejects %s before any effect',
    (_name, patch, code) => {
      expect(() => assertRefreshAdmission({ ...admission(), ...patch }, now)).toThrow(code)
    }
  )
  it('rejects expired preview and altered scope/materials/fee/identity; waiting never creates a grant', () => {
    const f = admission()
    const ticket = { fingerprint: fingerprintRefreshAdmission(f), expiresAt: now + 500 }
    expect(() => verifyRefreshPreviewTicket(ticket, f, now + 500)).toThrow(
      'FLOW_REFRESH_PREVIEW_EXPIRED'
    )
    for (const patch of [
      { principalId: 'other' },
      { runRevision: 48 },
      { waitRevision: 7 },
      { scopeRevision: 'different' },
      { inputVersionDigest: 'sha256:different' },
      { authorizationDigest: 'sha256:revoked' },
      { operationId: 'another-operation' },
      { quote: { ...f.quote, kind: 'bounded', maxMinorUnits: 2 } }
    ] as Partial<RefreshAdmissionFacts>[])
      expect(() => verifyRefreshPreviewTicket(ticket, { ...f, ...patch }, now)).toThrow(
        'FLOW_REFRESH_PREVIEW_CHANGED'
      )
  })
})
