import type Database from 'better-sqlite3'
import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { z } from 'zod'
import type { ProjectFile } from '../../shared/types'
import { ProfessionalHashSchema, ProfessionalIdSchema, ProfessionalSchemaRefSchema } from '../../shared/agent-flow/professional-contract'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { validateNodeSchema } from '../../shared/node-schemas'
import type { FlowMcpTool } from '../../shared/agent-flow/flow-mcp-tool'
import { isLoopbackFlowMcpAdapter } from './flow-mcp-loopback-sdk'
import { FlowAssetStore } from './asset-store'
import { flowMcpDigest, prepareFlowMcpIntent, projectFlowMcpArguments, rejectFlowMcp, type FlowMcpArguments,
  type FlowMcpIntentIdentity } from './flow-mcp-intent'
import { FlowMcpLedger, type FlowMcpDispatchTicket, type FlowMcpEvidence, type FlowMcpLedgerView } from './flow-mcp-ledger'
import { flowMcpRecipientFingerprint, readFlowMcpToolMetadata, type FlowMcpToolMetadata } from './flow-mcp-recipient'
import { FlowMcpTaskScopeSchema, readFlowMcpArguments, readLiveFlowMcpTask,
  type FlowMcpTaskScope, type FlowMcpScopePhase, type LiveFlowMcpTask } from './flow-mcp-scope'

const MAX_RESULT_BYTES = 65_536
const MAX_CONFIRMATION_CHARS = 6_000
const TIMEOUT_MS = 30_000
const identitySchema = z.object({ audience: ProfessionalHashSchema, accountLabel: z.string().trim().min(1).max(120) }).strict()
const businessSubjectSchema = z.object({
  subject: ProfessionalHashSchema, family: ProfessionalIdSchema, effect: z.record(z.string(), z.unknown())
}).strict()
const evidenceSchema = z.object({
  businessActionId: z.uuid(),
  requestDigest: ProfessionalHashSchema,
  recipientFingerprint: ProfessionalHashSchema,
  receiptId: ProfessionalIdSchema,
  result: z.json()
}).strict()
type VerifiedReply = z.infer<typeof evidenceSchema>

export interface FlowMcpReconcileRequest {
  readonly businessActionId: string
  readonly requestDigest: string
  readonly recipientFingerprint: string
  readonly endpoint: string
  readonly toolName: string
}
export interface FlowMcpApprovedRequest extends FlowMcpReconcileRequest {
  readonly arguments: Readonly<FlowMcpArguments>
}

/** Code-owned instances only. This batch registers no production transport,
 * does not connect to MCP, and accepts no adapter or route from IPC or graph. */
export type FlowMcpWireAdmission = () => void
export interface FlowMcpReviewedAdapter {
  readonly id: string
  readonly version: string
  readonly contractHash: string
  readonly transport: 'memory-only' | 'loopback-sdk-v1'
  readonly inputSchemaHash: string
  readonly resultSchema: z.infer<typeof ProfessionalSchemaRefSchema>
  identify(metadata: FlowMcpToolMetadata): { audience: string; accountLabel: string }
  describe(args: Readonly<FlowMcpArguments>): { subject: string; family: string; effect: FlowMcpArguments }
  /** Read-only preflight receives no project/task/argument content. */
  preflight?(metadata: FlowMcpToolMetadata, signal: AbortSignal): Promise<void>
  call(request: FlowMcpApprovedRequest, signal: AbortSignal, admitAtWire?: FlowMcpWireAdmission): Promise<unknown>
  reconcile(request: FlowMcpReconcileRequest, signal: AbortSignal): Promise<unknown>
}

export interface FlowMcpHostDependencies {
  open(projectId: string): ProjectFile | null
  isActive(projectId: string): boolean
  window(): BrowserWindow | null
  /** Native application dependency; tests can suspend/dismiss the dialog. Never an IPC argument. */
  approval?(window: BrowserWindow, options: MessageBoxOptions): Promise<{ response: number }>
  adapters?: readonly FlowMcpReviewedAdapter[]
}

interface Prepared {
  live: LiveFlowMcpTask
  metadata: FlowMcpToolMetadata
  adapter: FlowMcpReviewedAdapter
  identity: FlowMcpIntentIdentity
  arguments: Readonly<FlowMcpArguments>
  accountLabel: string
  recipientFingerprint: string
  approvalBasis: string
  window: BrowserWindow
}

function cleanDisplay(value: string): string {
  return value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
}
function abortable<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => { reject(new AgentRuntimeError('FLOW_MCP_CANCELLED', 'native-flow-mcp')) }
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    try {
      // Call synchronously after the admission latch; no queued await first.
      void work().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    } catch (error) {
      signal.removeEventListener('abort', abort)
      reject(error)
    }
  })
}
function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) rejectFlowMcp('FLOW_MCP_CANCELLED')
}

/** Main-only authority for the native confirmation boundary. No renderer/CLI/MCP
 * endpoint grants or invokes it. Currently only configured in isolated fixtures. */
export class FlowMcpControlledHost {
  private readonly ledger: FlowMcpLedger
  private readonly assets: FlowAssetStore
  private readonly adapters: readonly FlowMcpReviewedAdapter[]
  private readonly pending = new Map<string, Promise<FlowMcpLedgerView>>()

  constructor(private readonly db: Database.Database, private readonly deps: FlowMcpHostDependencies) {
    this.ledger = new FlowMcpLedger(db)
    this.assets = new FlowAssetStore(db, (id) => deps.open(id))
    this.adapters = Object.freeze([...(deps.adapters ?? [])])
  }

  /** Application startup only: never use this to clear an active admission. */
  recoverInterrupted(): number {
    if (this.pending.size) return rejectFlowMcp('FLOW_MCP_SCOPE_CHANGED')
    return this.ledger.recoverInterrupted()
  }

  /** Used by the private task binder, not by generic FlowGraph compilation or IPC. */
  assertConfigured(projectId: string, tool: FlowMcpTool): void {
    if (!this.deps.isActive(projectId)) return rejectFlowMcp('FLOW_MCP_PROJECT_INACTIVE')
    this.checkedRecipient(projectId, tool)
  }

  private checkedRecipient(projectId: string, tool: FlowMcpTool): {
    adapter: FlowMcpReviewedAdapter; metadata: FlowMcpToolMetadata;
    account: z.infer<typeof identitySchema>; recipientFingerprint: string
  } {
    const pin = tool.adapter
    const candidates = this.adapters.filter((adapter) => adapter.id === pin.id && adapter.version === pin.version)
    const adapter = candidates[0]
    if (candidates.length !== 1 || !adapter || adapter.contractHash !== pin.contractHash ||
        (adapter.transport !== 'memory-only' && !isLoopbackFlowMcpAdapter(adapter)) ||
        canonicalFlowJson(adapter.resultSchema) !== canonicalFlowJson(tool.resultSchema))
      return rejectFlowMcp('FLOW_MCP_HOST_UNAVAILABLE')
    const metadata = readFlowMcpToolMetadata(this.db, projectId, tool)
    const account = identitySchema.safeParse(adapter.identify(metadata))
    if (!account.success || adapter.inputSchemaHash !== metadata.schemaHash)
      return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE')
    const recipientFingerprint = flowMcpRecipientFingerprint(metadata, account.data.audience)
    if (recipientFingerprint !== tool.recipient.recipientFingerprint)
      return rejectFlowMcp('FLOW_MCP_RECEIVER_CHANGED')
    return { adapter, metadata, account: account.data, recipientFingerprint }
  }

  private prepare(scope: FlowMcpTaskScope, phase: FlowMcpScopePhase): Prepared {
    const ids = FlowMcpTaskScopeSchema.safeParse(scope)
    if (!ids.success) return rejectFlowMcp('FLOW_MCP_SCOPE_CHANGED')
    const win = this.deps.window()
    const project = this.deps.isActive(scope.projectId) ? this.deps.open(scope.projectId) : null
    if (!win || win.isDestroyed() || !project) return rejectFlowMcp('FLOW_MCP_PROJECT_INACTIVE')
    const live = readLiveFlowMcpTask(this.db, project, ids.data, phase)
    const { adapter, metadata, account, recipientFingerprint } = this.checkedRecipient(scope.projectId, live.tool)
    const projections = readFlowMcpArguments(live, this.assets)
    const argumentsOnly = Object.freeze(projectFlowMcpArguments(live.tool, projections))
    const semantic = businessSubjectSchema.safeParse(adapter.describe(argumentsOnly))
    if (!semantic.success) return rejectFlowMcp('FLOW_MCP_INTENT_INVALID')
    const { subject, family, effect } = semantic.data
    const prepared = prepareFlowMcpIntent({
      projectId: scope.projectId, tool: live.tool, projections,
      occurrence: { anchor: flowMcpDigest(['flow-mcp-business-subject-v1', account.audience, subject]), slot: family },
      semantics: { audience: account.audience, family, effect: effect as FlowMcpArguments }
    })
    const approvalBasis = flowMcpDigest(['native-flow-mcp-consent-v1', live.scope,
      live.task.semanticRevision, live.task.effectiveInputPlan!.hash, prepared.identity, recipientFingerprint])
    return {
      live, metadata, adapter, identity: prepared.identity, arguments: Object.freeze(prepared.arguments),
      accountLabel: account.accountLabel, recipientFingerprint, approvalBasis, window: win
    }
  }

  private recheck(prior: Prepared, phase: FlowMcpScopePhase, signal: AbortSignal): Prepared {
    checkAbort(signal)
    if (prior.window.isDestroyed() || this.deps.window() !== prior.window) return rejectFlowMcp('FLOW_MCP_SCOPE_CHANGED')
    const live = this.prepare(prior.live.scope, phase)
    if (live.window !== prior.window || live.approvalBasis !== prior.approvalBasis || live.adapter !== prior.adapter)
      return rejectFlowMcp('FLOW_MCP_SCOPE_CHANGED')
    return live
  }

  private request(p: Prepared, businessActionId: string): FlowMcpReconcileRequest {
    return Object.freeze({
      businessActionId, requestDigest: p.identity.requestDigest, recipientFingerprint: p.recipientFingerprint,
      endpoint: p.metadata.endpoint, toolName: p.metadata.toolName
    })
  }

  private reply(prior: Prepared, request: FlowMcpReconcileRequest, raw: unknown): VerifiedReply {
    try {
      const reply = evidenceSchema.safeParse(raw)
      if (!reply.success || reply.data.businessActionId !== request.businessActionId ||
          reply.data.requestDigest !== request.requestDigest || reply.data.recipientFingerprint !== request.recipientFingerprint ||
          Buffer.byteLength(canonicalFlowJson(reply.data.result), 'utf8') > MAX_RESULT_BYTES ||
          !validateNodeSchema(prior.live.tool.resultSchema, reply.data.result).ok)
        return rejectFlowMcp('FLOW_MCP_EVIDENCE_INVALID')
      return reply.data
    } catch { return rejectFlowMcp('FLOW_MCP_EVIDENCE_INVALID') }
  }

  private evidence(p: Prepared, reply: VerifiedReply): FlowMcpEvidence {
    const asset = this.assets.submitControlledMcpResult({
      projectId: p.live.scope.projectId, carrierNodeId: p.live.scope.carrierNodeId,
      businessActionId: reply.businessActionId, data: reply.result
    })
    return { responseDigest: flowMcpDigest(reply), output: asset.ref }
  }

  async execute(
    scope: FlowMcpTaskScope, signal: AbortSignal = new AbortController().signal,
    bindReceipt?: (entry: FlowMcpLedgerView) => void
  ): Promise<FlowMcpLedgerView> {
    checkAbort(signal)
    const p = this.prepare(scope, 'execute')
    const entry = this.ledger.reserve(p.identity, 'never-repeat-effect')
    // The native runtime's command association is durable before approval.
    // This callback is neither a substitute for approval nor exposed to IPC.
    try { bindReceipt?.(entry) }
    catch (error) {
      if (entry.state === 'reserved' && !this.pending.has(p.live.scope.projectId + ':' + entry.businessActionId))
        this.ledger.cancelUnsent(p.live.scope.projectId, entry.businessActionId)
      throw error
    }
    if (entry.state !== 'reserved') return entry
    const key = p.live.scope.projectId + ':' + entry.businessActionId
    const previous = this.pending.get(key)
    if (previous) return previous
    const work = Promise.resolve().then(() => this.approveAndDispatch(p, entry.businessActionId, signal))
      .catch((error: unknown) => {
        // A dismissed stale prompt or preflight abort is proved unstarted. CAS
        // never releases a possibly-sent/unknown fence owned by a racing path.
        this.ledger.cancelUnsent(p.live.scope.projectId, entry.businessActionId)
        throw error
      })
    this.pending.set(key, work)
    try { return await work }
    finally { if (this.pending.get(key) === work) this.pending.delete(key) }
  }

  private async approveAndDispatch(p: Prepared, id: string, signal: AbortSignal): Promise<FlowMcpLedgerView> {
    this.recheck(p, 'execute', signal)
    // Escape invisible control/bidi characters instead of concealing them;
    // the user must see the full approved values, including distinctions.
    const argumentText = JSON.stringify(p.arguments).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
      (value) => '\\u' + value.charCodeAt(0).toString(16).padStart(4, '0'))
    if (argumentText.length > MAX_CONFIRMATION_CHARS) return rejectFlowMcp('FLOW_MCP_CONFIRMATION_TOO_LARGE')
    const opts: MessageBoxOptions = {
      type: 'warning', title: '批准一次外部工具操作',
      message: '允许本阶段向这个接收方执行一次外部操作吗？',
      detail: [
        '流程：' + cleanDisplay(p.live.labels.flow) + ' · ' + cleanDisplay(p.live.labels.stage),
        '接收方：' + cleanDisplay(p.metadata.endpoint) + ' · ' + cleanDisplay(p.accountLabel),
        '工具：' + p.metadata.toolName,
        '将发送完整的这些字段：' + argumentText,
        '取消不会发送。若结果无法确认，系统不会自动重发。'
      ].join('\n\n'),
      buttons: ['取消', '仅批准本次操作'], defaultId: 0, cancelId: 0, noLink: true
    }
    const confirm = this.deps.approval ?? ((win, settings) => dialog.showMessageBox(win, settings))
    const approved = await abortable(signal, () => confirm(p.window, opts))
    if (approved.response !== 1) return this.ledger.cancelUnsent(p.live.scope.projectId, id)
    const first = this.recheck(p, 'execute', signal)
    if (first.adapter.preflight) {
      const preflightSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
      await abortable(preflightSignal, () => first.adapter.preflight!(first.metadata, preflightSignal))
    }
    const admitted = this.recheck(first, 'execute', signal)
    const request = Object.freeze({ ...this.request(admitted, id), arguments: admitted.arguments })
    const wireSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    let ticket: FlowMcpDispatchTicket | undefined
    let already: FlowMcpLedgerView | undefined
    const admitAtWire = (): void => {
      if (ticket) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
      const exact = this.recheck(admitted, 'execute', wireSignal)
      const settled = this.ledger.startDispatch(exact.identity, id, exact.approvalBasis)
      if (!settled.started) {
        already = settled.current
        return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
      }
      ticket = settled.ticket
    }
    try {
      const delivered = await abortable(wireSignal, () => {
        // The legacy in-memory fixture has no SDK hop. The branded loopback
        // adapter instead invokes admission after its discovery/serialization.
        if (admitted.adapter.transport === 'memory-only') admitAtWire()
        return admitted.adapter.call(request, wireSignal, admitAtWire)
      })
      if (!ticket) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
      this.recheck(admitted, 'execute', signal)
      const reply = this.reply(admitted, request, delivered)
      return this.ledger.confirm(ticket, () => this.evidence(admitted, reply))
    } catch (error) {
      if (ticket) return this.ledger.markUnknown(ticket)
      if (already) return already
      throw error
    }
  }

  /** An exact positive read-only receipt may settle an unknown action. No proof, no
   * state change; this path never calls the effectful transport or reuses old consent. */
  async reconcile(scope: FlowMcpTaskScope, signal: AbortSignal = new AbortController().signal): Promise<FlowMcpLedgerView> {
    checkAbort(signal)
    const p = this.prepare(scope, 'reconcile')
    const current = this.ledger.lookup(p.identity)
    if (!current) return rejectFlowMcp('FLOW_MCP_INTENT_MISSING')
    if (current.state !== 'unknown') return current
    const request = this.request(p, current.businessActionId)
    const reconcileSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    let reply: VerifiedReply
    try {
      const raw = await abortable(reconcileSignal, () => p.adapter.reconcile(request, reconcileSignal))
      if (raw === null) return current
      this.recheck(p, 'reconcile', signal)
      reply = this.reply(p, request, raw)
    } catch { return current }
    return this.ledger.confirmReconciled(p.identity, current.businessActionId, () => this.evidence(p, reply))
  }
}
