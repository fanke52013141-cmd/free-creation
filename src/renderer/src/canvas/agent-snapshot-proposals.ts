import {
  effectiveSnapshotProposal,
  mayAdvanceSnapshotProposal,
  reconcileSnapshotProposal
} from './snapshot-proposal-state'
import { z } from 'zod'
import {
  snapshotProposalDetails,
  snapshotProposalReceipt,
  type SnapshotProposal,
  type SnapshotProposalDetails,
  type SnapshotProposalStatus
} from '@shared/agent-access/snapshot-proposal'

// Receipts contain identifiers, counts and machine codes only; no graph, media, paths or credentials.
// Persisting before offering or admitting prevents a renderer restart from replaying a pending choice.
const rowsSchema = z
  .array(
    z
      .object({
        host: z.string().uuid(),
        mountId: z.string().uuid(),
        receipt: snapshotProposalReceipt
      })
      .strict()
  )
  .max(128)
type Row = z.infer<typeof rowsSchema>[number]
type Listener = (proposal: SnapshotProposal) => void
const TTL = 5 * 60_000
const RETENTION = 30 * 86400_000

interface SnapshotProposalInbox {
  request: (projectId: string, snapshotId: string, proposalId: string) => SnapshotProposal
  read: (projectId: string, proposalId: string) => SnapshotProposal
  resolve: (
    projectId: string,
    proposalId: string,
    readDurable: (id: { projectId: string; restoreId: string }) => Promise<unknown>,
    isCurrent: () => boolean
  ) => Promise<SnapshotProposal>
  subscribe: (projectId: string, listener: Listener) => () => void
  update: (
    projectId: string,
    proposalId: string,
    next: SnapshotProposalStatus,
    details?: SnapshotProposalDetails
  ) => boolean
}

export function createSnapshotProposalInbox(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  host: string,
  now = Date.now
): SnapshotProposalInbox {
  const listeners = new Map<string, { id: string; notify: Listener }>()
  const key = (id: string): string => 'fc-snapshot-proposal-v1:' + id
  function load(projectId: string): Row[] {
    try {
      const rows = rowsSchema.parse(JSON.parse(storage.getItem(key(projectId)) ?? '[]'))
      if (rows.some((r) => r.receipt.projectId !== projectId)) throw new Error()
      return rows
    } catch {
      throw new Error('PROPOSAL_STORAGE_UNAVAILABLE')
    }
  }
  function save(projectId: string, rows: Row[]): void {
    try {
      storage.setItem(key(projectId), JSON.stringify(rows))
    } catch {
      throw new Error('PROPOSAL_STORAGE_UNAVAILABLE')
    }
  }
  function statusOf(row: Row): SnapshotProposal {
    return effectiveSnapshotProposal(
      row.receipt,
      row.host === host && listeners.get(row.receipt.projectId)?.id === row.mountId,
      now()
    )
  }
  function read(projectId: string, proposalId: string): SnapshotProposal {
    const row = load(projectId).find((r) => r.receipt.proposalId === proposalId)
    if (!row) throw new Error('PROPOSAL_NOT_FOUND')
    return statusOf(row)
  }
  async function resolve(
    projectId: string,
    proposalId: string,
    readDurable: (id: { projectId: string; restoreId: string }) => Promise<unknown>,
    isCurrent: () => boolean
  ): Promise<SnapshotProposal> {
    const before = read(projectId, proposalId)
    if (before.status !== 'unknown' || !before.restoreId) return before
    let evidence: unknown
    try {
      evidence = await readDurable({ projectId, restoreId: before.restoreId })
    } catch {
      return before
    }
    if (!isCurrent()) throw new Error('DESKTOP_CHANGED')
    // A deliberate desktop update may have won while the receipt lookup was in flight.
    const rows = load(projectId)
    const row = rows.find((r) => r.receipt.proposalId === proposalId)
    if (!row) return before
    const latest = statusOf(row)
    if (latest.restoreId !== before.restoreId || latest.snapshotId !== before.snapshotId)
      return latest
    const reconciled = reconcileSnapshotProposal(latest, evidence)
    if (reconciled === latest) return latest
    row.receipt = snapshotProposalReceipt.parse(reconciled)
    try {
      save(projectId, rows)
    } catch {
      /* The durable journal still proved this result; status works without a writable cache. */
    }
    return reconciled
  }
  function update(
    projectId: string,
    proposalId: string,
    next: SnapshotProposalStatus,
    details: SnapshotProposalDetails = {}
  ): boolean {
    const rows = load(projectId)
    const row = rows.find((r) => r.receipt.proposalId === proposalId)
    if (!row || row.host !== host || listeners.get(projectId)?.id !== row.mountId) return false
    const parsed = snapshotProposalDetails.safeParse(details)
    if (!parsed.success || !mayAdvanceSnapshotProposal(statusOf(row), next, parsed.data))
      return false
    row.receipt = { ...row.receipt, ...parsed.data, status: next }
    save(projectId, rows)
    return true
  }
  function request(projectId: string, snapshotId: string, proposalId: string): SnapshotProposal {
    const rows = load(projectId).filter((r) => now() - r.receipt.expiresAt < RETENTION)
    const prior = rows.find((r) => r.receipt.proposalId === proposalId)
    if (prior) {
      if (prior.receipt.snapshotId !== snapshotId) throw new Error('IDEMPOTENCY_CONFLICT')
      return statusOf(prior)
    }
    const listener = listeners.get(projectId)
    if (!listener) throw new Error('HOST_NOT_READY')
    if (
      rows.some((r) =>
        ['preparing', 'awaiting_confirmation', 'applying'].includes(statusOf(r).status)
      )
    )
      throw new Error('RESOURCE_BUSY')
    if (rows.length >= 128) throw new Error('PROPOSAL_LIMIT_REACHED')
    const receipt = snapshotProposalReceipt.parse({
      projectId,
      snapshotId,
      proposalId,
      status: 'preparing',
      expiresAt: now() + TTL
    })
    save(projectId, [...rows, { host, mountId: listener.id, receipt }])
    try {
      listener.notify(receipt)
    } catch {
      update(projectId, proposalId, 'failed', { reason: 'PREVIEW_UNAVAILABLE' })
    }
    return read(projectId, proposalId)
  }
  function subscribe(projectId: string, listener: Listener): () => void {
    if (listeners.has(projectId)) throw new Error('RESTORE_HOST_ALREADY_MOUNTED')
    const handle = { id: crypto.randomUUID(), notify: listener }
    listeners.set(projectId, handle)
    return () => {
      // A new mount gets different authority. Cleanup must not need writable storage.
      if (listeners.get(projectId) === handle) listeners.delete(projectId)
    }
  }
  return { request, read, resolve, subscribe, update }
}

let current: ReturnType<typeof createSnapshotProposalInbox> | undefined
function inbox(): ReturnType<typeof createSnapshotProposalInbox> {
  return (current ??= createSnapshotProposalInbox(window.localStorage, crypto.randomUUID()))
}
export const subscribeSnapshotProposal = (projectId: string, listener: Listener): (() => void) =>
  inbox().subscribe(projectId, listener)
export const updateSnapshotProposal = (
  projectId: string,
  proposalId: string,
  state: SnapshotProposalStatus,
  details?: SnapshotProposalDetails
): boolean => inbox().update(projectId, proposalId, state, details)
export const requestSnapshotProposal = (
  projectId: string,
  snapshotId: string,
  proposalId: string
): SnapshotProposal => inbox().request(projectId, snapshotId, proposalId)
export const readSnapshotProposal = (
  projectId: string,
  proposalId: string,
  isCurrent: () => boolean
): Promise<SnapshotProposal> =>
  inbox().resolve(
    projectId,
    proposalId,
    async (identity) => {
      const response = await window.api.workspace.readCanvasRestore(identity)
      return response.ok ? response.data : undefined
    },
    isCurrent
  )
