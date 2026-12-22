import type {
  SnapshotProposal,
  SnapshotProposalDetails,
  SnapshotProposalStatus
} from '@shared/agent-access/snapshot-proposal'

export function effectiveSnapshotProposal(
  receipt: SnapshotProposal,
  sameHost: boolean,
  now: number
): SnapshotProposal {
  if (!sameHost || now >= receipt.expiresAt) {
    if (receipt.status === 'preparing' || receipt.status === 'awaiting_confirmation')
      return { ...receipt, status: 'stale', reason: 'PREVIEW_EXPIRED' }
    if (receipt.status === 'applying')
      return { ...receipt, status: 'unknown', reason: 'CHECK_RESTORE_RECEIPT' }
  }
  return { ...receipt }
}

/** Pure projection from the trusted durable restore journal. No decision or mutation. */
export function reconcileSnapshotProposal(
  receipt: SnapshotProposal,
  fact: unknown
): SnapshotProposal {
  if (receipt.status !== 'unknown' || !receipt.restoreId || !fact || typeof fact !== 'object')
    return receipt
  const evidence = fact as Record<string, unknown>
  if (
    evidence.projectId !== receipt.projectId ||
    evidence.snapshotId !== receipt.snapshotId ||
    evidence.restoreId !== receipt.restoreId ||
    typeof evidence.graphVersion !== 'number' ||
    !Number.isSafeInteger(evidence.graphVersion) ||
    evidence.graphVersion < 0
  )
    return receipt
  if (
    evidence.outcome === 'applied' &&
    typeof evidence.checkpointSnapshotId === 'string' &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(evidence.checkpointSnapshotId)
  ) {
    return {
      ...receipt,
      status: 'restored',
      graphVersion: evidence.graphVersion,
      checkpointSnapshotId: evidence.checkpointSnapshotId,
      reason: undefined
    }
  }
  if (evidence.outcome === 'not-applied')
    return {
      ...receipt,
      status: 'failed',
      graphVersion: evidence.graphVersion,
      reason: 'RESTORE_NOT_APPLIED'
    }
  return receipt
}

const edges: Partial<Record<SnapshotProposalStatus, readonly SnapshotProposalStatus[]>> = {
  preparing: ['awaiting_confirmation', 'blocked', 'failed', 'stale', 'cancelled'],
  awaiting_confirmation: ['applying', 'cancelled', 'stale', 'blocked', 'failed'],
  applying: ['restored', 'failed', 'blocked', 'stale', 'unknown']
}

export function mayAdvanceSnapshotProposal(
  receipt: SnapshotProposal,
  next: SnapshotProposalStatus,
  details: SnapshotProposalDetails
): boolean {
  if (!edges[receipt.status]?.includes(next)) return false
  if (next === 'applying' && !(details.restoreId ?? receipt.restoreId)) return false
  if (next === 'restored' && (!details.checkpointSnapshotId || details.graphVersion === undefined))
    return false
  return true
}
