import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { auditDeviceRecords } from '../scripts/commercial-field-evidence'

const verified = { manifestSha256: 'a'.repeat(64), installerSha256: 'b'.repeat(64) }
function fieldRecords() {
  const common = (digest: string) => ({
    ...verified,
    deviceRef: randomUUID(),
    evidenceSha256: digest.repeat(64),
    source: 'physical-win32-x64-offline',
    publisherVerified: true,
    cleanInstallVerified: true,
    licenseNetworkAttempts: 0,
    unauthorizedProtectedWork: 0,
    customerFilesLost: 0,
    noLicenseRejected: true,
    modifiedInstallationRejected: true
  })
  const tpm = (digest: string, own: string, other: string) => ({
    ...common(digest),
    hardware: 'tpm',
    hardwareProofReviewed: true,
    approvedRuns: 4,
    successfulRuns: 4,
    licenseSha256: own.repeat(64),
    reexportedLicenseSha256: own.repeat(64),
    rejectedOtherMachineLicenseSha256: other.repeat(64),
    wrongSignatureRejected: true,
    staleAuthorizationRejected: true,
    cumulativeRevocationEnforced: true,
    repairPreservedProjects: true,
    simultaneousLaunchSingleOwner: true,
    coldStartMs: [1050, 950, 995],
    firstProjectOpenMs: [400, 550, 503]
  })
  return {
    format: 'commercial-field-records-v1',
    devices: [
      tpm('1', '4', '5'),
      tpm('2', '5', '4'),
      { ...common('3'), hardware: 'no-tpm', activationRejected: true, successfulRuns: 0 }
    ] as Record<string, unknown>[]
  }
}
function run(input: unknown) {
  const data = Buffer.from(JSON.stringify(input))
  return auditDeviceRecords(Readable.from([data.subarray(0, 23), data.subarray(23)]), verified)
}

describe('L5 field record consistency only (synthetic counters, no hardware assurance)', () => {
  it('requires matching paired artifacts, cross-device refusal, exact re-export and two out of two real roles', async () => {
    const records = fieldRecords()
    records.devices.reverse()
    await expect(run(records)).resolves.toEqual({
      devices: 3,
      successfulRuns: 8,
      approvedRuns: 8,
      coldStartP95Ms: 1050,
      firstProjectOpenP95Ms: 550,
      attestationEstablishedByThisCheck: false
    })
  })
  it.each([
    ['source', 'simulator'],
    ['publisherVerified', false],
    ['approvedRuns', 0],
    ['hardwareProofReviewed', false],
    ['successfulRuns', 3],
    ['customerFilesLost', 1],
    ['licenseNetworkAttempts', 1],
    ['unauthorizedProtectedWork', 1],
    ['installerSha256', 'c'.repeat(64)],
    ['manifestSha256', 'c'.repeat(64)],
    ['reexportedLicenseSha256', 'f'.repeat(64)],
    ['rejectedOtherMachineLicenseSha256', '4'.repeat(64)],
    ['wrongSignatureRejected', false],
    ['repairPreservedProjects', false],
    ['coldStartMs', [1]],
    ['firstProjectOpenMs', [1, 2, -1]],
    ['sensitiveExtra', 'must-never-echo']
  ] as const)('rejects unverifiable field %s', async (field, value) => {
    const input = fieldRecords()
    input.devices[0][field] = value
    await expect(run(input)).rejects.toThrow('COMMERCIAL_RELEASE_EVIDENCE_INVALID')
  })
  it('denies missing or duplicated devices and traces, no-TPM success and absent evidence', async () => {
    const extra = Buffer.from('{"__proto__":{},' + JSON.stringify(fieldRecords()).slice(1))
    await expect(auditDeviceRecords(Readable.from([extra]), verified)).rejects.toThrow(
      'COMMERCIAL_RELEASE_EVIDENCE_INVALID'
    )
    for (const field of ['deviceRef', 'evidenceSha256']) {
      const data = fieldRecords()
      data.devices[2][field] = data.devices[0][field]
      await expect(run(data)).rejects.toThrow('COMMERCIAL_RELEASE_EVIDENCE_INVALID')
    }
    const data = fieldRecords()
    data.devices[2].successfulRuns = 1
    await expect(run(data)).rejects.toThrow('COMMERCIAL_RELEASE_EVIDENCE_INVALID')
    data.devices.pop()
    await expect(run(data)).rejects.toThrow('COMMERCIAL_RELEASE_EVIDENCE_INVALID')
    await expect(
      auditDeviceRecords(Readable.from([Buffer.alloc(65537)]), verified)
    ).rejects.toThrow('COMMERCIAL_RELEASE_EVIDENCE_INVALID')
    await expect(auditDeviceRecords(Readable.from([]), verified)).rejects.toThrow(
      'COMMERCIAL_RELEASE_EVIDENCE_INVALID'
    )
  })
})
