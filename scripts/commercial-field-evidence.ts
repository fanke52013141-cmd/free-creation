/**
 * L5 consistency check over a human-reviewed, sanitized summary. This is not a
 * hardware attestation verifier and cannot authorize issuance or packaging.
 */
import { z } from 'zod'
import { parseStrictJson } from '../packages/license-protocol/src/canonical.ts'
import { CommercialIntegrityError } from '../build/commercial-integrity.ts'

const sha = z.string().regex(/^[0-9a-f]{64}$/)
const common = {
  deviceRef: z.string().uuid(),
  source: z.literal('physical-win32-x64-offline'),
  evidenceSha256: sha,
  installerSha256: sha,
  manifestSha256: sha,
  publisherVerified: z.literal(true),
  cleanInstallVerified: z.literal(true),
  licenseNetworkAttempts: z.literal(0),
  unauthorizedProtectedWork: z.literal(0),
  customerFilesLost: z.literal(0),
  noLicenseRejected: z.literal(true),
  modifiedInstallationRejected: z.literal(true)
}
const positiveCount = z.number().int().positive().max(1_000_000)
const duration = z.number().int().nonnegative().max(3_600_000)
const hardware = z.strictObject({
  ...common,
  hardware: z.literal('tpm'),
  hardwareProofReviewed: z.literal(true),
  approvedRuns: positiveCount,
  successfulRuns: positiveCount,
  licenseSha256: sha,
  reexportedLicenseSha256: sha,
  rejectedOtherMachineLicenseSha256: sha,
  wrongSignatureRejected: z.literal(true),
  staleAuthorizationRejected: z.literal(true),
  cumulativeRevocationEnforced: z.literal(true),
  repairPreservedProjects: z.literal(true),
  simultaneousLaunchSingleOwner: z.literal(true),
  coldStartMs: z.array(duration).min(3).max(100),
  firstProjectOpenMs: z.array(duration).min(3).max(100)
})
const noHardware = z.strictObject({
  ...common,
  hardware: z.literal('no-tpm'),
  activationRejected: z.literal(true),
  successfulRuns: z.literal(0)
})
const summary = z.strictObject({
  format: z.literal('commercial-field-records-v1'),
  devices: z.array(z.discriminatedUnion('hardware', [hardware, noHardware])).length(3)
})
const MAX_BYTES = 64 * 1024
type Binding = { manifestSha256: string; installerSha256: string }
type EvidenceSummary = {
  devices: number
  successfulRuns: number
  approvedRuns: number
  coldStartP95Ms: number
  firstProjectOpenP95Ms: number
  attestationEstablishedByThisCheck: false
}
function invalid(): never {
  throw new CommercialIntegrityError('COMMERCIAL_RELEASE_EVIDENCE_INVALID')
}
function p95(values: number[]): number {
  const sorted = values.sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * 0.95) - 1]
}

export async function auditDeviceRecords(
  input: AsyncIterable<Uint8Array>,
  verified: Binding
): Promise<EvidenceSummary> {
  try {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of input) {
      total += chunk.byteLength
      if (total > MAX_BYTES) invalid()
      chunks.push(Buffer.from(chunk))
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks)
    )
    // Reject duplicates/deep nesting. Some schema validators silently ignore special
    // object keys; explicitly reject them before interpreting any counters.
    parseStrictJson(text)
    const raw = JSON.parse(text, (key, value: unknown) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') invalid()
      return value
    })
    const { devices } = summary.parse(raw)
    if (
      new Set(devices.map((d) => d.deviceRef.toLowerCase())).size !== 3 ||
      new Set(devices.map((d) => d.evidenceSha256)).size !== 3 ||
      devices.some(
        (d) =>
          d.installerSha256 !== verified.installerSha256 ||
          d.manifestSha256 !== verified.manifestSha256
      )
    )
      invalid()
    const tpm = devices.filter((d) => d.hardware === 'tpm')
    if (
      tpm.length !== 2 ||
      tpm[0].licenseSha256 === tpm[1].licenseSha256 ||
      tpm.some(
        (d, i) =>
          d.successfulRuns !== d.approvedRuns ||
          d.licenseSha256 !== d.reexportedLicenseSha256 ||
          d.rejectedOtherMachineLicenseSha256 !== tpm[1 - i].licenseSha256
      )
    )
      invalid()
    return {
      devices: devices.length,
      successfulRuns: tpm.reduce((n, d) => n + d.successfulRuns, 0),
      approvedRuns: tpm.reduce((n, d) => n + d.approvedRuns, 0),
      coldStartP95Ms: p95(tpm.flatMap((d) => d.coldStartMs)),
      firstProjectOpenP95Ms: p95(tpm.flatMap((d) => d.firstProjectOpenMs)),
      attestationEstablishedByThisCheck: false
    }
  } catch {
    return invalid()
  }
}
