import { z } from 'zod'
import { identifier } from './ops/common'

export const snapshotProposalId = z.string().uuid()
export const snapshotProposalStatus = z.enum([
  'preparing',
  'awaiting_confirmation',
  'applying',
  'restored',
  'cancelled',
  'blocked',
  'stale',
  'failed',
  'unknown'
])
export const snapshotProposalDetails = z
  .object({
    restoreId: identifier.optional(),
    checkpointSnapshotId: identifier.optional(),
    graphVersion: z.number().int().nonnegative().optional(),
    reason: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
      .optional(),
    changes: z
      .object({
        added: z.number().int().nonnegative(),
        removed: z.number().int().nonnegative(),
        modified: z.number().int().nonnegative()
      })
      .strict()
      .optional()
  })
  .strict()
export const snapshotProposalReceipt = snapshotProposalDetails
  .extend({
    projectId: identifier,
    snapshotId: identifier,
    proposalId: snapshotProposalId,
    status: snapshotProposalStatus,
    expiresAt: z.number().int().positive()
  })
  .strict()
export type SnapshotProposal = z.infer<typeof snapshotProposalReceipt>
export type SnapshotProposalDetails = z.infer<typeof snapshotProposalDetails>
export type SnapshotProposalStatus = z.infer<typeof snapshotProposalStatus>
