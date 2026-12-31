import { z } from 'zod'
import type { RefreshScopePlan } from '../../shared/agent-flow/selective-refresh-scope'
import type { RefreshAdmissionFacts } from './selective-refresh-admission'
import type { StageWorkspacePrincipal } from './stage-workspace-host'
import type { ProjectFile } from '../../shared/types'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import type { HistoricalRefreshInputRefs } from './selective-refresh-history'

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const RefreshInputSchema = z
  .object({
    projectId: id,
    coordinatorId: id,
    runId: id,
    operationId: id,
    selectedNodeIds: z.array(id).min(1).max(64)
  })
  .strict()
export const RefreshOperationSchema = RefreshInputSchema.pick({
  projectId: true,
  coordinatorId: true,
  runId: true,
  operationId: true
}).strict()
export const RefreshResumeHumanSchema = RefreshOperationSchema.extend({
  nodeId:id,
  taskId:id,
  waitRevision:z.number().int().positive()
}).strict()
export type RefreshInput = z.infer<typeof RefreshInputSchema>
export type RefreshOperation = z.infer<typeof RefreshOperationSchema>
export type RefreshQuote = RefreshAdmissionFacts['quote']
/** Trusted main adapter; never an IPC field. The first implementation doesn't register public transport. */
export type RefreshAuthorityAction = 'preview' | 'apply' | 'wave' | 'inspect' | 'recover'
export interface RefreshAuthorization {
  /** Stable authenticated owner identity; never the transient connection id or client-supplied actor. */
  stablePrincipalScope: string
  /** Current grant revision must bind exact approved node IDs, not just the selected targets. */
  authorizationRevision: string
}
export interface RefreshAuthority {
  /** Trusted current primary; never a user payload, recovery backup or uncommitted snapshot. */
  readSavedProject: (projectId: string) => ProjectFile | null
  authorize: (
    principal: StageWorkspacePrincipal,
    input: RefreshOperation,
    exactApprovedNodeIds: readonly string[],
    action: RefreshAuthorityAction
  ) => RefreshAuthorization | null
  quote: (input: RefreshOperation, plan: RefreshScopePlan) => RefreshQuote
  confirm: (input: {
    request: RefreshInput
    scope: RefreshScopePlan
    quote: RefreshQuote
  }) => Promise<boolean>
}
export interface ActiveSelectiveRefresh {
  operationId: string
  actorDigest: string
  intentDigest: string
  admissionDigest: string
  authorizationDigest: string
  scopeRevision: string
  selectedNodeIds: string[]
  approvedNodeIds: string[]
  taskIds: Record<string, string>
  completed: Array<{ nodeId: string; taskId: string; outputRefs: AgentFlowAssetRef[] }>
  /** Private main-process lineage: rejected reviewer request to freshly bounded producer task. */
  initialReviewRound?: number
  reviewReworks?: Array<{reviewRequestId:string;taskId:string}>
  reviewStopReason?: 'FLOW_REVIEW_BUDGET_EXHAUSTED'|'FLOW_REFRESH_COST_UNVERIFIED'
  /** Only exact verified historical version IDs, never old input bodies or execution permits. */
  historicalInputRefs?: HistoricalRefreshInputRefs[]
  quote: Extract<RefreshQuote, { kind: 'bounded' }>
  state: 'admitted' | 'awaiting_human' | 'recovery_required'
  /** A new scoped C4 gate. This is a wait descriptor, never proof of human assent. */
  humanWait?: {nodeId:string;taskId:string;waitRevision:number;parentWaitRevision:number;gateId?:string;roleId?:string;proposalRefs?:AgentFlowAssetRef[]}
}
export interface SelectiveRefreshResult {
  operationId: string
  state: 'completed' | 'partial' | 'cancelled' | 'waiting' | 'recovery_required'
  humanWait?: {nodeId:string;taskId:string;waitRevision:number}
  approvedNodeIds: string[]
  completed: ActiveSelectiveRefresh['completed']
  retainedStale: string[]
  code?: string
}
export interface SelectiveRefreshRecord extends SelectiveRefreshResult {
  /** Cancelled operations had an authenticated review scope, although no execution was approved. */
  authorizedScopeNodeIds?: string[]
  historicalInputRefs?: HistoricalRefreshInputRefs[]
  /** Exact terminal continuation receipt identity; stripped from the public result. */
  resumedHumanWait?: {nodeId:string;taskId:string;waitRevision:number;authorizationDigest:string}
  actorDigest: string
  intentDigest: string
}
