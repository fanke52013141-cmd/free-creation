/**
 * Seller-side pure offline preparation. The separate policy journal owns
 * reviewed head selection and storage; the operator entry requires the release pin.
 * It never signs, updates a ledger, writes a file, distributes or applies a policy.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalBytes } from '../../packages/license-protocol/src/canonical.ts'
import {
  assertCommercialRevocationPolicyRoot,
  COMMERCIAL_REVOCATION_POLICY_V2_CHANNEL,
  CommercialRevocationPolicyV2PayloadSchema,
  CommercialRevocationStreamV2Schema,
  commercialRevocationPolicyV2SigningInput,
  sealCommercialRevocationPolicyV2,
  verifyCommercialRevocationPolicyV2,
  type CommercialRevocationPolicyV2Payload,
  type CommercialRevocationStreamV2,
  type VerifiedCommercialRevocationPolicyV2
} from '../../packages/license-protocol/src/commercial-policy-v2.ts'
import {
  LICENSE_PRODUCT,
  UtcSecondsSchema,
  UuidSchema,
  type TrustedRoot
} from '../../packages/license-protocol/src/types.ts'

const SHA256 = /^[0-9a-f]{64}$/
const Ref = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/
const LowercaseUuid = UuidSchema.refine((value) => value === value.toLowerCase())
const PolicyPlanSchema = z.strictObject({
  approvalRef: z.string().regex(Ref),
  issuedAt: UtcSecondsSchema,
  policyId: LowercaseUuid,
  stream: CommercialRevocationStreamV2Schema,
  addRevokedIds: z.array(LowercaseUuid).min(1).max(10_000)
})

type DraftErrorCode =
  | 'COMMERCIAL_POLICY_DRAFT_INVALID'
  | 'COMMERCIAL_POLICY_DRAFT_HEAD_CONFLICT'
  | 'COMMERCIAL_POLICY_DRAFT_RECEIPT_MISMATCH'

export class CommercialPolicyDraftError extends Error {
  constructor(readonly code: DraftErrorCode) {
    super(code)
  }
}

function fail(code: DraftErrorCode): never {
  throw new CommercialPolicyDraftError(code)
}

function hash(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export interface CommercialRevocationBusinessApproval {
  approvalRef: string
  issuedAt: number
  policyId: string
  stream: CommercialRevocationStreamV2
  addRevokedIds: readonly string[]
}

export type CommercialRevocationDraftHead =
  | { kind: 'new-reviewed-stream' }
  | { kind: 'previous-reviewed-policy'; policyText: string; policySha256: string }

export interface FrozenCommercialRevocationDraft {
  state: 'draft'
  /** Operator-local reference; never enters the root-signed policy file. */
  approvalRef: string
  previousPolicySha256: string | null
  payload: CommercialRevocationPolicyV2Payload
  policySha256: string
  /** Encode the exact input bytes for the independent offline root signer. */
  signingMessage: string
  signingMessageSha256: string
}

export type CommercialRevocationDraftReceipt =
  | FrozenCommercialRevocationDraft
  | { state: 'unchanged'; previousPolicySha256: string; sequence: number }

/**
 * The seller reviews the authoritative head before calling this pure preflight.
 * A signed previous file does not prove it is the latest company-approved record.
 * The caller must CAS that head in the journal before claiming a reserved sequence.
 */
export function buildCommercialRevocationDraft(
  plan: CommercialRevocationBusinessApproval,
  head: CommercialRevocationDraftHead,
  root: TrustedRoot
): CommercialRevocationDraftReceipt {
  const reviewed = PolicyPlanSchema.safeParse(plan)
  if (!reviewed.success) return fail('COMMERCIAL_POLICY_DRAFT_INVALID')
  const value = reviewed.data
  assertCommercialRevocationPolicyRoot(root)
  const additions = new Set(value.addRevokedIds)
  if (additions.size !== value.addRevokedIds.length) return fail('COMMERCIAL_POLICY_DRAFT_INVALID')

  let previous: VerifiedCommercialRevocationPolicyV2 | undefined
  if (head.kind === 'previous-reviewed-policy') {
    previous = verifyCommercialRevocationPolicyV2(head.policyText, root)
    if (previous.policySha256 !== head.policySha256 || previous.payload.stream !== value.stream) {
      return fail('COMMERCIAL_POLICY_DRAFT_HEAD_CONFLICT')
    }
  } else if (head.kind !== 'new-reviewed-stream') {
    return fail('COMMERCIAL_POLICY_DRAFT_HEAD_CONFLICT')
  }

  const revoked = new Set(previous?.payload.revokedIds ?? [])
  for (const id of additions) revoked.add(id)
  if (previous && revoked.size === previous.payload.revokedIds.length) {
    return {
      state: 'unchanged',
      previousPolicySha256: previous.policySha256,
      sequence: previous.payload.sequence
    }
  }

  const body = CommercialRevocationPolicyV2PayloadSchema.safeParse({
    v: 2,
    product: LICENSE_PRODUCT,
    channel: COMMERCIAL_REVOCATION_POLICY_V2_CHANNEL,
    rootKid: root.kid,
    stream: value.stream,
    sequence: (previous?.payload.sequence ?? 0) + 1,
    policyId: value.policyId,
    issuedAt: value.issuedAt,
    revokedIds: [...revoked].sort()
  })
  if (!body.success || previous?.payload.policyId === body.data.policyId)
    return fail('COMMERCIAL_POLICY_DRAFT_INVALID')
  const frozen = body.data
  Object.freeze(frozen.revokedIds)
  Object.freeze(frozen)
  const signingMessage = commercialRevocationPolicyV2SigningInput(frozen)
  return Object.freeze({
    state: 'draft',
    approvalRef: value.approvalRef,
    previousPolicySha256: previous?.policySha256 ?? null,
    payload: frozen,
    policySha256: hash(canonicalBytes(frozen)),
    signingMessage: signingMessage.toString('base64url'),
    signingMessageSha256: hash(signingMessage)
  })
}

export interface CommercialRevocationDraftSignatureReceipt {
  rootKid: string
  policyId: string
  policySha256: string
  signingMessageSha256: string
  signature: string
}

/** Assemble signed bytes after external approval; this does not publish a file. */
export function verifyCommercialRevocationDraftSignature(
  draft: FrozenCommercialRevocationDraft,
  signed: CommercialRevocationDraftSignatureReceipt,
  root: TrustedRoot
): VerifiedCommercialRevocationPolicyV2 {
  const bytes = commercialRevocationPolicyV2SigningInput(draft.payload)
  if (
    draft.state !== 'draft' ||
    signed.rootKid !== root.kid ||
    signed.policyId !== draft.payload.policyId ||
    bytes.toString('base64url') !== draft.signingMessage ||
    hash(bytes) !== draft.signingMessageSha256 ||
    signed.signingMessageSha256 !== draft.signingMessageSha256 ||
    !SHA256.test(draft.policySha256) ||
    hash(canonicalBytes(draft.payload)) !== draft.policySha256 ||
    signed.policySha256 !== draft.policySha256
  ) {
    return fail('COMMERCIAL_POLICY_DRAFT_RECEIPT_MISMATCH')
  }
  return sealCommercialRevocationPolicyV2(draft.payload, signed.signature, root)
}
