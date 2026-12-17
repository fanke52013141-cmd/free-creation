import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canonicalBytes, generateIssuerKey, generateRootKey, issueIssuerCert, issueLicense, issueRevocationPolicy,
  LICENSE_PRODUCT, signWithPurpose, sealCommercialRevocationPolicyV2, verifyCommercialRevocationPolicyV2,
  type CommercialRevocationPolicyV2Payload, type DeviceRequest, type TrustedRoot
} from '@free-creation/license-protocol'
import { LicenseService } from '../src/main/security/license/service'
import { createInMemorySoftwareAdapter } from '../src/main/security/license/device/software'
import type { DeviceKeyAdapter } from '../src/main/security/license/device/adapter'
import { buildCommercialRevocationDraft, verifyCommercialRevocationDraftSignature } from '../tools/cs-issuer/commercial-revocation-draft'

const writeFault = vi.hoisted(() => ({ target: '', fail: false, attempts: 0 }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rename: (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
      if (String(to) === writeFault.target) {
        writeFault.attempts++
        if (writeFault.fail) return Promise.reject(new Error('synthetic atomic rename failure'))
      }
      return fs.rename(from, to)
    }
  }
})

const now = 1_900_000_000
const idA = '11111111-1111-4111-a111-111111111111'
const idB = '22222222-2222-4222-a222-222222222222'
type Body = CommercialRevocationPolicyV2Payload
type Stream = Body['stream']

function fixture() {
  // Ephemeral software fixture only. No production keys, real TPM, or actual authorization records.
  const rootKey = generateRootKey()
  const issuer = generateIssuerKey()
  const root: TrustedRoot = { kid: rootKey.kid, publicKey: rootKey.publicKey }
  const cert = issueIssuerCert({
    root: rootKey, issuer, subject: 'synthetic-independent-l3', capabilities: ['license.issue'],
    notBefore: now - 3600, notAfter: now + 3600
  })
  const software = createInMemorySoftwareAdapter()
  const adapter: DeviceKeyAdapter = {
    keySource: 'tpm-pcp',
    probe: () => software.probe(), createDeviceKeys: () => software.createDeviceKeys(),
    readPublicKeys: async () => ({ ...await software.readPublicKeys(), keySource: 'tpm-pcp' }),
    attestChallenge: (request) => software.attestChallenge(request),
    sign: (input) => software.sign(input), unwrap: (input) => software.unwrap(input),
    destroyDeviceKeys: async () => { throw new Error('no key destruction expected') }
  }
  let clock = now
  const service = (directory: string, commercial = true) => new LicenseService({
    root, adapter, storageDir: directory, commercialRecipientOnly: commercial, now: () => clock
  })
  const body = (stream: Stream, sequence: number, ids: string[]): Body => ({
    v: 2, product: LICENSE_PRODUCT, channel: 'commercial-offline', rootKid: root.kid,
    stream, sequence, policyId: randomUUID(), issuedAt: now, revokedIds: [...ids].sort()
  })
  function rootSignature(document: Body): string {
    return signWithPurpose({
      purpose: 'commercialRevocationV2', kid: root.kid,
      privateKeyPem: rootKey.privateKeyPem, payloadBytes: canonicalBytes(document)
    })
  }
  const policy = (stream: Stream, sequence: number, ids: string[]) => {
    const document = body(stream, sequence, ids)
    return sealCommercialRevocationPolicyV2(document, rootSignature(document), root)
  }
  async function license(sequence: number) {
    await adapter.createDeviceKeys()
    const request: DeviceRequest = {
      v: 1, product: LICENSE_PRODUCT, requestId: randomUUID(), createdAt: now,
      device: await adapter.readPublicKeys()
    }
    const signed = issueLicense({
      issuer, issuerCert: cert.payload, request, sequence, role: 'recipient', term: 'permanent', nowSec: now
    })
    return { id: signed.payload.licenseId, text: JSON.stringify({ issuerCert: cert.envelope, license: signed.envelope }) }
  }
  return { root, rootKey, issuer, body, rootSignature, policy, service, license, setTime: (value: number) => { clock = value } }
}

describe('L3 independent signed policy, seller draft, and client failure boundary', () => {
  let directory: string
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'fc-l3-policy-independent-'))
    writeFault.target = ''
    writeFault.fail = false
    writeFault.attempts = 0
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('seals only the seller-reviewed frozen bytes, and keeps repeated additions and other streams isolated', () => {
    const f = fixture()
    const initial = { approvalRef: 'QA-APPROVAL', issuedAt: now, policyId: randomUUID(),
      stream: 'license-revocations' as const, addRevokedIds: [idA] }
    const draft = buildCommercialRevocationDraft(initial, { kind: 'new-reviewed-stream' }, f.root)
    expect(draft.state).toBe('draft')
    if (draft.state !== 'draft') throw new Error('fixture did not prepare')
    const handoff = {
      rootKid: f.root.kid, policyId: draft.payload.policyId, policySha256: draft.policySha256,
      signingMessageSha256: draft.signingMessageSha256, signature: f.rootSignature(draft.payload)
    }
    expect(() => verifyCommercialRevocationDraftSignature(draft, { ...handoff, policyId: idB }, f.root))
      .toThrow('COMMERCIAL_POLICY_DRAFT_RECEIPT_MISMATCH')
    const sealed = verifyCommercialRevocationDraftSignature(draft, handoff, f.root)
    const head = { kind: 'previous-reviewed-policy' as const, policyText: sealed.policyText, policySha256: sealed.policySha256 }
    expect(sealed.policyText).not.toContain(initial.approvalRef)
    expect(verifyCommercialRevocationPolicyV2(sealed.policyText, f.root).payload.revokedIds).toEqual([idA])
    expect(buildCommercialRevocationDraft({ ...initial, policyId: randomUUID() }, head, f.root))
      .toEqual({ state: 'unchanged', previousPolicySha256: sealed.policySha256, sequence: 1 })
    expect(buildCommercialRevocationDraft({ ...initial, policyId: randomUUID(), addRevokedIds: [idB] }, head, f.root))
      .toMatchObject({ state: 'draft', payload: { sequence: 2, revokedIds: [idA, idB] }, previousPolicySha256: sealed.policySha256 })
    for (const bad of [
      () => buildCommercialRevocationDraft({ ...initial, stream: 'issuer-revocations' }, head, f.root),
      () => buildCommercialRevocationDraft(initial, { ...head, policySha256: 'f'.repeat(64) }, f.root)
    ]) expect(bad).toThrow('COMMERCIAL_POLICY_DRAFT_HEAD_CONFLICT')
  })

  it('does not let the daily issuer, a legacy-purpose signature, or malformed canonical lists enter the paid store', async () => {
    const f = fixture()
    const payload = f.body('license-revocations', 1, [idA, idB])
    const wrongList = { ...payload, revokedIds: [idB, idA, idA] }
    const signedText = (body: Body, mode: 'issuer' | 'legacy-purpose' | 'root'): string => {
      const bytes = canonicalBytes(body)
      const sig = signWithPurpose({
        kid: f.root.kid, privateKeyPem: mode === 'issuer' ? f.issuer.privateKeyPem : f.rootKey.privateKeyPem,
        purpose: mode === 'legacy-purpose' ? 'revocation' : 'commercialRevocationV2', payloadBytes: bytes
      })
      return JSON.stringify({ policy: { kid: f.root.kid, payload: bytes.toString('base64url'), sig } })
    }
    const legacySigned = issueRevocationPolicy({
      signer: f.rootKey, sequence: 1, kind: 'license-revocation', revokedLicenseIds: [idA], nowSec: now
    })
    const legacy = JSON.stringify({ policy: legacySigned.envelope })
    const service = f.service(directory)
    for (const candidate of [signedText(payload, 'issuer'), signedText(payload, 'legacy-purpose'),
      signedText(wrongList, 'root'), legacy, signedText(payload, 'root').replace('{', '{"policy":{},')]) {
      await expect(service.importRevocationPolicy(candidate)).rejects.toThrow()
      expect(existsSync(join(directory, 'commercial-license.json'))).toBe(false)
    }
    const legacyService = f.service(join(directory, 'legacy'), false)
    expect(await legacyService.importRevocationPolicy(legacy)).toEqual({ applied: true, sequence: 1 })
    expect(existsSync(join(directory, 'legacy', 'license-state.json'))).toBe(true)
  })

  it('preserves active authorization and project bytes when the first policy write fails, then retries the same signed bytes', async () => {
    const f = fixture()
    const service = f.service(directory)
    const license = await f.license(1)
    await service.importLicense(license.text)
    writeFault.target = join(directory, 'commercial-license.json')
    const oldBytes = readFileSync(writeFault.target)
    const sentinel = join(directory, 'synthetic-project.txt')
    writeFileSync(sentinel, 'unchanged-project')
    const selected = f.policy('license-revocations', 1, [license.id])
    writeFault.fail = true
    await expect(service.importRevocationPolicy(selected.policyText)).rejects.toMatchObject({ code: 'ACTIVATION_STORE_FAILED' })
    expect(writeFault.attempts).toBe(1)
    expect(service.snapshot).toMatchObject({ state: 'active', licenseId: license.id })
    expect(readFileSync(writeFault.target)).toEqual(oldBytes)
    writeFault.fail = false
    expect(await service.importRevocationPolicy(selected.policyText)).toEqual({ applied: true, sequence: 1 })
    expect(service.snapshot).toMatchObject({ state: 'locked', reasonCode: 'LICENSE_REVOKED' })
    expect(writeFault.attempts).toBe(2)
    const updated = readFileSync(writeFault.target)
    expect(await service.importRevocationPolicy(selected.policyText)).toEqual({ applied: false, sequence: 1 })
    expect(writeFault.attempts).toBe(2)
    expect(readFileSync(writeFault.target)).toEqual(updated)
    expect(readFileSync(sentinel, 'utf8')).toBe('unchanged-project')
  })

  it('updates an unrelated signed policy in one commit without rewriting the accepted clock watermark', async () => {
    const f = fixture()
    const service = f.service(directory)
    const license = await f.license(1)
    await service.importLicense(license.text)
    writeFault.target = join(directory, 'commercial-license.json')
    f.setTime(now + 30)
    expect(await service.importRevocationPolicy(f.policy('license-revocations', 1, [idA]).policyText))
      .toEqual({ applied: true, sequence: 1 })
    expect(service.snapshot).toMatchObject({ state: 'active', licenseId: license.id })
    expect(writeFault.attempts).toBe(1)
    expect(JSON.parse(readFileSync(writeFault.target, 'utf8')).state).toMatchObject({
      lastAcceptedUtcSec: now,
      updatedAtUtcSec: now + 30,
      revokedLicenseIds: [idA]
    })
  })

  it('serializes concurrent policy imports so a lower sequence cannot overwrite the accepted snapshot', async () => {
    const f = fixture()
    const service = f.service(directory)
    writeFault.target = join(directory, 'commercial-license.json')
    const results = await Promise.allSettled([
      service.importRevocationPolicy(f.policy('license-revocations', 8, [idA, idB]).policyText),
      service.importRevocationPolicy(f.policy('license-revocations', 7, [idA]).policyText)
    ])
    expect(results).toMatchObject([
      { status: 'fulfilled', value: { applied: true, sequence: 8 } },
      { status: 'rejected', reason: { code: 'COMMERCIAL_POLICY_STALE' } }
    ])
    expect(writeFault.attempts).toBe(1)
    expect(JSON.parse(readFileSync(writeFault.target, 'utf8')).state).toMatchObject({
      revokedLicenseIds: [idA, idB], commercialRevocationV2: { 'license-revocations': { sequence: 8 } }
    })
  })

  it('does not claim an offline snapshot changes before a signed policy has been locally imported', async () => {
    const f = fixture()
    // Same synthetic device with two isolated snapshots, not a cross-device authorization fixture.
    const local = f.service(join(directory, 'first-snapshot'))
    const detached = f.service(join(directory, 'unreached-snapshot'))
    const license = await f.license(1)
    await local.importLicense(license.text)
    await detached.importLicense(license.text)
    const payload = f.policy('license-revocations', 5, [license.id])
    await local.importRevocationPolicy(payload.policyText)
    expect(local.snapshot).toMatchObject({ state: 'locked', reasonCode: 'LICENSE_REVOKED' })
    expect(await detached.evaluateOnBoot()).toMatchObject({ state: 'active' })
    await detached.importRevocationPolicy(payload.policyText)
    expect(detached.snapshot).toMatchObject({ state: 'locked', reasonCode: 'LICENSE_REVOKED' })
  })
})
