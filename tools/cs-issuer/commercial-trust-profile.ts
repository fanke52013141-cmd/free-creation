/**
 * Seller-only policy floor. A trust profile is a requirement, never a claim
 * that a device was verified. There is intentionally no attestation hook or
 * hardware success result until an independently reviewed verifier exists.
 */
import {
  COMMERCIAL_OFFLINE_RELEASE,
  type CommercialIssuerTrustProfile
} from '../../build/commercial-offline-release.ts'

export type { CommercialIssuerTrustProfile }

export type CommercialTrustProfileErrorCode =
  | 'COMMERCIAL_ISSUER_TRUST_PROFILE_INVALID'
  | 'COMMERCIAL_ISSUER_TRUST_PROFILE_DOWNGRADE_DENIED'
  | 'COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE'

export class CommercialTrustProfileError extends Error {
  constructor(readonly code: CommercialTrustProfileErrorCode) {
    super(code)
    this.name = 'CommercialTrustProfileError'
  }
}

function parseProfile(value: unknown): CommercialIssuerTrustProfile {
  switch (value) {
    case 'signing-key-possession-v2':
    case 'tpm-attested-v1':
    case 'tpm-attested-fresh-v1':
      return value
    default:
      throw new CommercialTrustProfileError('COMMERCIAL_ISSUER_TRUST_PROFILE_INVALID')
  }
}

const assuranceOrder: Readonly<Record<CommercialIssuerTrustProfile, number>> = Object.freeze({
  'signing-key-possession-v2': 0,
  'tpm-attested-v1': 1,
  'tpm-attested-fresh-v1': 2
})

/** Check operator intent without treating the caller or a request file as an authority. */
export function validateCommercialTrustSelection(
  releaseMinimum: unknown,
  requested?: unknown
): CommercialIssuerTrustProfile {
  const floor = parseProfile(releaseMinimum)
  if (requested === undefined) return floor
  const selected = parseProfile(requested)
  if (assuranceOrder[selected] < assuranceOrder[floor]) {
    throw new CommercialTrustProfileError('COMMERCIAL_ISSUER_TRUST_PROFILE_DOWNGRADE_DENIED')
  }
  return selected
}

/** Every production issuance entry uses this fixed, reviewed floor. */
export function resolveCommercialIssuerTrustProfile(
  requested?: unknown
): CommercialIssuerTrustProfile {
  return validateCommercialTrustSelection(COMMERCIAL_OFFLINE_RELEASE.issuerTrustProfile, requested)
}

/** No parser, callback or software fixture can turn either hardware profile into a pass. */
export function requireAvailableCommercialIssuance(profile: CommercialIssuerTrustProfile): void {
  if (parseProfile(profile) !== 'signing-key-possession-v2') {
    throw new CommercialTrustProfileError('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
  }
}
