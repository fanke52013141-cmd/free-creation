import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { AgentFlowAssetRefSchema } from '../../shared/agent-flow/asset-ref'
import { FLOW_MCP_RESULT_PORT } from '../../shared/agent-flow/flow-mcp-tool'
import { ProfessionalHashSchema, ProfessionalIdSchema } from '../../shared/agent-flow/professional-contract'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { FlowMcpIntentIdentitySchema, rejectFlowMcp, type FlowMcpIntentIdentity } from './flow-mcp-intent'

export type FlowMcpIntentState = 'reserved' | 'cancelled-unstarted' | 'possibly-sent' | 'unknown' | 'confirmed'
const FlowMcpEvidenceSchema = z.object({
  responseDigest: ProfessionalHashSchema,
  output: AgentFlowAssetRefSchema.refine(({ sourcePortId }) => sourcePortId === FLOW_MCP_RESULT_PORT)
}).strict()
export type FlowMcpEvidence = z.infer<typeof FlowMcpEvidenceSchema>
export interface FlowMcpLedgerView {
  businessActionId: string
  state: FlowMcpIntentState
  evidence?: FlowMcpEvidence
}
const actionKey = z.object({ projectId: ProfessionalIdSchema, businessActionId: z.uuid() }).strict()
const dispatchTicket = actionKey.extend({ dispatchToken: z.uuid() }).strict()
/** Never send this ticket to renderer, CLI, model, or the MCP server. */
export type FlowMcpDispatchTicket = z.infer<typeof dispatchTicket>
export type FlowMcpDispatchAdmission =
  | { started: false; current: FlowMcpLedgerView }
  | { started: true; ticket: FlowMcpDispatchTicket }

interface IntentRow {
  project_id: string
  business_action_id: string
  occurrence_key: string
  effect_key: string
  request_digest: string
  state: FlowMcpIntentState
  dispatch_token: string | null
  evidence_json: string | null
}

function view(row: IntentRow): FlowMcpLedgerView {
  const base = { businessActionId: row.business_action_id, state: row.state }
  if (row.state !== 'confirmed') return base
  try { return { ...base, evidence: FlowMcpEvidenceSchema.parse(JSON.parse(row.evidence_json ?? 'null')) } }
  catch { return rejectFlowMcp('FLOW_MCP_EVIDENCE_UNAVAILABLE') }
}
function parseIdentity(raw: FlowMcpIntentIdentity): FlowMcpIntentIdentity {
  const result = FlowMcpIntentIdentitySchema.safeParse(raw)
  if (!result.success) return rejectFlowMcp('FLOW_MCP_INTENT_INVALID')
  return result.data
}
function assertSame(row: IntentRow, identity: FlowMcpIntentIdentity): void {
  if (row.project_id !== identity.projectId || row.occurrence_key !== identity.occurrenceKey ||
      row.effect_key !== identity.effectKey || row.request_digest !== identity.requestDigest)
    rejectFlowMcp('FLOW_MCP_OCCURRENCE_CONFLICT')
}

/** Native SQLite authority, not a transport. Execution requires the independent
 * live native consent and reviewed adapter host, which are not wired here. */
export class FlowMcpLedger {
  constructor(private readonly db: Database.Database) {}

  private row(projectId: string, id: string): IntentRow | undefined {
    return this.db.prepare('SELECT * FROM flow_mcp_intents WHERE project_id=? AND business_action_id=?')
      .get(projectId, id) as IntentRow | undefined
  }
  private requireRow(projectId: string, id: string): IntentRow {
    const parsed = actionKey.safeParse({ projectId, businessActionId: id })
    const row = parsed.success ? this.row(projectId, id) : undefined
    if (!row) return rejectFlowMcp('FLOW_MCP_INTENT_MISSING')
    return row
  }
  private requireTicket(raw: FlowMcpDispatchTicket): IntentRow {
    const ticket = dispatchTicket.safeParse(raw)
    if (!ticket.success) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
    const row = this.requireRow(ticket.data.projectId, ticket.data.businessActionId)
    if (row.dispatch_token !== ticket.data.dispatchToken) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
    return row
  }
  private assertEffectFree(effectKey: string): void {
    if (this.db.prepare("SELECT 1 FROM flow_mcp_intents WHERE effect_key=? AND state IN ('reserved','possibly-sent','unknown')").get(effectKey))
      rejectFlowMcp('FLOW_MCP_EFFECT_UNRESOLVED')
  }
  private requireAutocommit(): void {
    // A nested SQL savepoint is not durable permission to perform external I/O.
    if (this.db.inTransaction) rejectFlowMcp('FLOW_MCP_DURABILITY_REQUIRED')
  }

  read(projectId: string, businessActionId: string): FlowMcpLedgerView | undefined {
    const parsed = actionKey.safeParse({ projectId, businessActionId })
    const row = parsed.success ? this.row(projectId, businessActionId) : undefined
    return row ? view(row) : undefined
  }

  lookup(raw: FlowMcpIntentIdentity): FlowMcpLedgerView | undefined {
    const identity = parseIdentity(raw)
    const row = this.db.prepare('SELECT * FROM flow_mcp_intents WHERE project_id=? AND occurrence_key=?')
      .get(identity.projectId, identity.occurrenceKey) as IntentRow | undefined
    if (!row) return undefined
    assertSame(row, identity)
    return view(row)
  }

  reserve(raw: FlowMcpIntentIdentity, policy: 'new-approved-occurrence' | 'never-repeat-effect' = 'new-approved-occurrence'): FlowMcpLedgerView {
    const identity = parseIdentity(raw)
    return this.db.transaction(() => {
      const same = this.db.prepare('SELECT * FROM flow_mcp_intents WHERE project_id=? AND occurrence_key=?')
        .get(identity.projectId, identity.occurrenceKey) as IntentRow | undefined
      if (same) { assertSame(same, identity); return view(same) }
      this.assertEffectFree(identity.effectKey)
      if (policy === 'never-repeat-effect' &&
          this.db.prepare("SELECT 1 FROM flow_mcp_intents WHERE effect_key=? AND state='confirmed'").get(identity.effectKey))
        return rejectFlowMcp('FLOW_MCP_EFFECT_PREVIOUSLY_COMPLETED')
      const id = randomUUID()
      const now = Date.now()
      this.db.prepare("INSERT INTO flow_mcp_intents (project_id,business_action_id,occurrence_key,effect_key,request_digest,state,created_at,updated_at) VALUES(?,?,?,?,?,'reserved',?,?)")
        .run(identity.projectId, id, identity.occurrenceKey, identity.effectKey, identity.requestDigest, now, now)
      return { businessActionId: id, state: 'reserved' as const }
    }).immediate()
  }

  /** Only a proved-never-admitted reservation can release its effect fence. */
  cancelUnsent(projectId: string, businessActionId: string): FlowMcpLedgerView {
    return this.db.transaction(() => {
      const row = this.requireRow(projectId, businessActionId)
      if (row.state !== 'reserved') return view(row)
      this.db.prepare("UPDATE flow_mcp_intents SET state='cancelled-unstarted',updated_at=? WHERE project_id=? AND business_action_id=? AND state='reserved'")
        .run(Date.now(), projectId, businessActionId)
      return { businessActionId, state: 'cancelled-unstarted' as const }
    }).immediate()
  }

  /** An explicit new approval attempt for the same, proved-unstarted business action. */
  reopenUnsent(raw: FlowMcpIntentIdentity, businessActionId: string): FlowMcpLedgerView {
    const identity = parseIdentity(raw)
    return this.db.transaction(() => {
      const row = this.requireRow(identity.projectId, businessActionId)
      assertSame(row, identity)
      if (row.state !== 'cancelled-unstarted') return view(row)
      this.assertEffectFree(identity.effectKey)
      this.db.prepare("UPDATE flow_mcp_intents SET state='reserved',updated_at=? WHERE project_id=? AND business_action_id=? AND state='cancelled-unstarted'")
        .run(Date.now(), identity.projectId, businessActionId)
      return { businessActionId, state: 'reserved' as const }
    }).immediate()
  }

  /** Linearization point. A ticket is returned only after the possibly-sent
   * latch commits; the exact same invocation never receives it a second time.
   * approvalDigest is an audit pin from future native consent, not a grant. */
  startDispatch(raw: FlowMcpIntentIdentity, businessActionId: string, approvalDigest: string): FlowMcpDispatchAdmission {
    this.requireAutocommit()
    const identity = parseIdentity(raw)
    if (!ProfessionalHashSchema.safeParse(approvalDigest).success)
      return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
    return this.db.transaction(() => {
      const row = this.requireRow(identity.projectId, businessActionId)
      assertSame(row, identity)
      if (row.state !== 'reserved') return { started: false as const, current: view(row) }
      const dispatchToken = randomUUID()
      const updated = this.db.prepare("UPDATE flow_mcp_intents SET state='possibly-sent',dispatch_token=?,approval_digest=?,updated_at=? WHERE project_id=? AND business_action_id=? AND state='reserved'")
        .run(dispatchToken, approvalDigest, Date.now(), identity.projectId, businessActionId)
      if (updated.changes !== 1) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
      return { started: true as const, ticket: { projectId: identity.projectId, businessActionId, dispatchToken } }
    }).immediate()
  }

  markUnknown(ticket: FlowMcpDispatchTicket): FlowMcpLedgerView {
    return this.db.transaction(() => {
      const row = this.requireTicket(ticket)
      if (row.state !== 'possibly-sent') return view(row)
      this.db.prepare("UPDATE flow_mcp_intents SET state='unknown',updated_at=? WHERE project_id=? AND business_action_id=? AND state='possibly-sent' AND dispatch_token=?")
        .run(Date.now(), row.project_id, row.business_action_id, row.dispatch_token)
      return { businessActionId: row.business_action_id, state: 'unknown' as const }
    }).immediate()
  }

  /** The publisher must write validated immutable results synchronously in this
   * SQLite database. Invalid or failed publication rolls back both writes and
   * cannot return the action to a state that permits another network request. */
  confirm(ticket: FlowMcpDispatchTicket, publish: () => FlowMcpEvidence): FlowMcpLedgerView {
    this.requireAutocommit()
    return this.db.transaction(() => {
      const row = this.requireTicket(ticket)
      if (row.state !== 'possibly-sent') return view(row)
      return this.materialize(row, publish)
    }).immediate()
  }

  /** Private only: positive, exact read-only provider evidence already verified by native host.
   * Never releases a fence on a missing/negative reply and never creates a dispatch ticket. */
  confirmReconciled(raw: FlowMcpIntentIdentity, businessActionId: string, publish: () => FlowMcpEvidence): FlowMcpLedgerView {
    this.requireAutocommit()
    const identity = parseIdentity(raw)
    return this.db.transaction(() => {
      const row = this.requireRow(identity.projectId, businessActionId)
      assertSame(row, identity)
      if (row.state !== 'unknown') return view(row)
      return this.materialize(row, publish)
    }).immediate()
  }

  private materialize(row: IntentRow, publish: () => FlowMcpEvidence): FlowMcpLedgerView {
    const evidence = FlowMcpEvidenceSchema.safeParse(publish())
    if (!evidence.success) return rejectFlowMcp('FLOW_MCP_EVIDENCE_INVALID')
    const updated = this.db.prepare("UPDATE flow_mcp_intents SET state='confirmed',evidence_json=?,updated_at=? WHERE project_id=? AND business_action_id=? AND state=? AND dispatch_token=?")
      .run(canonicalFlowJson(evidence.data), Date.now(), row.project_id, row.business_action_id, row.state, row.dispatch_token)
    if (updated.changes !== 1) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
    return { businessActionId: row.business_action_id, state: 'confirmed', evidence: evidence.data }
  }

  /** Call only during exclusive native startup, not merely on a second handle. */
  recoverInterrupted(): number {
    this.requireAutocommit()
    return this.db.prepare("UPDATE flow_mcp_intents SET state='unknown',updated_at=? WHERE state='possibly-sent'")
      .run(Date.now()).changes
  }
}
