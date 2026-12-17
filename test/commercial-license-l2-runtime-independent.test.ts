import { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeBase64Url, verifyDeviceRequestV2 } from '../packages/license-protocol/src/index'
import { emitGatewayEvent } from '../src/main/diagnostics/gateway-events'
import { createInMemorySoftwareAdapter } from '../src/main/security/license/device/software'
import type { DeviceAttestationResult, DeviceKeyAdapter } from '../src/main/security/license/device/adapter'
import { LicenseService } from '../src/main/security/license/service'
import { CommercialLedger } from '../tools/cs-issuer/commercial-ledger'
import { fixtureActor, fixtureAuthority, fixtureNow } from './helpers/commercial-issuer-l1-fixture'

// Only this test module models the historical possession-only channel. Production never lowers its floor.
vi.mock('../build/commercial-offline-release', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../build/commercial-offline-release')>()
  return {
    ...actual,
    COMMERCIAL_OFFLINE_RELEASE: Object.freeze({
      ...actual.COMMERCIAL_OFFLINE_RELEASE, issuerTrustProfile: 'signing-key-possession-v2'
    })
  }
})

vi.mock('../src/main/diagnostics/gateway-events', () => ({ emitGatewayEvent: vi.fn() }))
const storageFault = vi.hoisted(() => ({ path: '', calls: 0 }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: (source: Parameters<typeof actual.rename>[0], destination: Parameters<typeof actual.rename>[1]) => {
      if (String(destination) === storageFault.path) {
        storageFault.calls++
        return Promise.reject(new Error('SYNTHETIC_COMMIT_FAULT'))
      }
      return actual.rename(source, destination)
    }
  }
})

type Mode = 'valid' | 'incorrect-signature' | 'incorrect-mac' | 'replay' | 'invalid-request-signature'
type Challenge = Parameters<DeviceKeyAdapter['attestChallenge']>[0]
function different(base64: string): string {
  const bytes = decodeBase64Url(base64)
  bytes[0] ^= 1
  return bytes.toString('base64url')
}
/** Test double: disposable software keys, not real TPM provenance or hardware attestation. */
function qaAdapter() {
  const actual = createInMemorySoftwareAdapter()
  const outcomes: DeviceAttestationResult[] = []
  const prompts: Challenge[] = []
  const signs: Buffer[] = []
  let mode: Mode = 'valid'
  let lastValid: DeviceAttestationResult | undefined
  const device: DeviceKeyAdapter = {
    keySource: 'tpm-pcp',
    probe: () => actual.probe(),
    createDeviceKeys: vi.fn(() => actual.createDeviceKeys()),
    readPublicKeys: async () => ({ ...await actual.readPublicKeys(), keySource: 'tpm-pcp' }),
    attestChallenge: async (prompt) => {
      prompts.push({ ...prompt })
      if (mode === 'replay' && lastValid) {
        outcomes.push(lastValid)
        return lastValid
      }
      const real = await actual.attestChallenge(prompt)
      const proof = mode === 'incorrect-signature'
        ? { ...real, challengeSignature: different(real.challengeSignature) }
        : mode === 'incorrect-mac' ? { ...real, secretHmac: different(real.secretHmac) } : real
      if (mode === 'valid') lastValid = proof
      outcomes.push(proof)
      return proof
    },
    sign: async (input) => {
      signs.push(Buffer.from(input))
      const signature = await actual.sign(input)
      return mode === 'invalid-request-signature' ? different(signature) : signature
    },
    unwrap: (bytes) => actual.unwrap(bytes),
    destroyDeviceKeys: vi.fn(async () => { throw new Error('TEST: should never delete keys') })
  }
  return { device, actual, prompts, outcomes, signs, use: (next: Mode): void => { mode = next } }
}

describe('L2 independent signed export and local dual possession', () => {
  let dir: string
  let storage: string
  let authority: ReturnType<typeof fixtureAuthority>
  let ledger: CommercialLedger
  let appliance: ReturnType<typeof qaAdapter>
  let license: LicenseService
  let seq: number

  beforeEach(() => {
    vi.clearAllMocks()
    storageFault.path = ''
    storageFault.calls = 0
    dir = mkdtempSync(join(tmpdir(), 'cs-commercial-l2-device-fixture-'))
    storage = join(dir, 'synthetic-customer-security')
    authority = fixtureAuthority()
    ledger = new CommercialLedger(join(dir, 'synthetic-operator.sqlite'), authority.root)
    appliance = qaAdapter()
    license = service(appliance.device)
    seq = 0
  })
  afterEach(() => {
    ledger.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function service(adapter: DeviceKeyAdapter, commercialRecipientOnly = true, storageDir = storage): LicenseService {
    return new LicenseService({ root: authority.root, adapter, storageDir, now: () => fixtureNow, commercialRecipientOnly })
  }
  async function syntheticIssue() {
    const exported = await license.createDeviceRequest()
    const request = verifyDeviceRequestV2(exported.requestText)
    const seat = { orderRef: 'fixture-device-order', seatRef: 'seat-' + ++seq }
    ledger.approvePurchase({ ...fixtureActor, ...seat, approvalRef: 'fixture-payment-' + seq })
    const job = ledger.prepareInitialIssue({
      ...fixtureActor, ...seat, requestText: exported.requestText, issuerCertificateText: authority.certText()
    })
    if (job.state !== 'prepared') throw new Error('expected synthetic prepared intent')
    ledger.commitSignature({
      ...fixtureActor, intentId: job.intentId, signature: authority.signIntent(job.signingMessage),
      expected: { payloadSha256: job.payloadSha256, signerKid: job.signerKid, signingMessageSha256: job.signingMessageSha256 }
    })
    return { text: ledger.readIssuedBytes(job.intentId).toString('utf8'), request: request.request }
  }

  it('exports independent signed v2, then checks both private key responses on actual import and cold boot', async () => {
    const valid = await syntheticIssue()
    expect(valid.request.v).toBe(2)
    expect(valid.request.device).not.toHaveProperty('keySource')
    expect(valid.request.device).not.toHaveProperty('ekPublicKeyHash')
    expect(appliance.signs).toHaveLength(1)
    expect(appliance.signs[0].subarray(0, 'CS/device-request/v2'.length + 1).toString()).toBe('CS/device-request/v2\0')
    expect(appliance.prompts).toEqual([])
    await expect(license.importLicense(valid.text)).resolves.toMatchObject({ state: 'active', sequence: 1 })
    expect(appliance.prompts).toHaveLength(1)
    await expect(service(appliance.device).evaluateOnBoot('cold-qa')).resolves.toMatchObject({ state: 'active', sequence: 1 })
    expect(appliance.prompts).toHaveLength(2)
    expect(new Set(appliance.prompts.map(({ nonceBase64Url }) => nonceBase64Url)).size).toBe(2)
    expect(new Set(appliance.prompts.map(({ challengeId }) => challengeId)).size).toBe(2)
    expect(appliance.device.destroyDeviceKeys).not.toHaveBeenCalled()

    const events = JSON.stringify(vi.mocked(emitGatewayEvent).mock.calls)
    expect(events).not.toContain(valid.request.proof.signature)
    for (const prompt of appliance.prompts) expect(events).not.toContain(prompt.wrappedSecretBase64Url)
    for (const proof of appliance.outcomes) {
      expect(events).not.toContain(proof.challengeSignature)
      expect(events).not.toContain(proof.secretHmac)
    }
  })

  it.each([
    ['incorrect-signature', 'DEVICE_SIGN_FAILED'], ['incorrect-mac', 'DEVICE_UNWRAP_FAILED']
  ] as const)('does not replace existing license bytes when local proof is %s', async (mode, reasonCode) => {
    const valid = await syntheticIssue()
    await expect(license.importLicense(valid.text)).resolves.toMatchObject({ state: 'active', sequence: 1 })
    const replacement = await syntheticIssue()
    const file = join(storage, 'commercial-license.json')
    const before = readFileSync(file)
    const project = join(dir, 'unrelated-project-marker')
    writeFileSync(project, 'existing user data stays unchanged')
    appliance.use(mode)
    await expect(license.importLicense(replacement.text)).rejects.toMatchObject({ code: reasonCode })
    expect(readFileSync(file).equals(before)).toBe(true)
    expect(readFileSync(project, 'utf8')).toBe('existing user data stays unchanged')
    await expect(service(appliance.device).evaluateOnBoot('cold-denied-qa')).resolves.toMatchObject({ state: 'locked', reasonCode })
    appliance.use('valid')
    await expect(service(appliance.device).evaluateOnBoot('cold-retry-qa')).resolves.toMatchObject({ state: 'active', sequence: 1 })
    expect(appliance.device.destroyDeviceKeys).not.toHaveBeenCalled()
  })

  it('does not use a cached local response even when the request proof has already verified', async () => {
    const valid = await syntheticIssue()
    verifyDeviceRequestV2(JSON.stringify(valid.request))
    await expect(license.importLicense(valid.text)).resolves.toMatchObject({ state: 'active' })
    const prior = appliance.prompts.at(-1)!
    appliance.use('replay')
    const result = await service(appliance.device).evaluateOnBoot('cold-replayed-response-qa')
    expect(result.state).toBe('locked')
    expect(['DEVICE_SIGN_FAILED', 'DEVICE_UNWRAP_FAILED']).toContain(result.reasonCode)
    expect(appliance.prompts.at(-1)!.nonceBase64Url).not.toBe(prior.nonceBase64Url)
    expect(appliance.prompts.at(-1)!.challengeId).not.toBe(prior.challengeId)
  })

  it('keeps the previous authority and active snapshot if a valid replacement cannot commit', async () => {
    const first = await syntheticIssue()
    const active = await license.importLicense(first.text)
    const replacement = await syntheticIssue()
    const file = join(storage, 'commercial-license.json')
    const before = readFileSync(file)
    storageFault.path = file
    await expect(license.importLicense(replacement.text)).rejects.toMatchObject({ code: 'ACTIVATION_STORE_FAILED' })
    expect(storageFault.calls).toBe(1)
    expect(license.snapshot).toEqual(active)
    expect(readFileSync(file).equals(before)).toBe(true)
    storageFault.path = ''
    await expect(service(appliance.device).evaluateOnBoot('cold-after-commit-fault-qa'))
      .resolves.toMatchObject({ state: 'active', sequence: 1, licenseId: active.licenseId })
  })

  it('does not silently adopt or delete historic split commercial storage', async () => {
    mkdirSync(storage, { recursive: true })
    const historic = join(storage, 'license-current.json')
    writeFileSync(historic, 'untouched synthetic historical marker')
    await expect(license.evaluateOnBoot('old-storage-qa')).resolves.toMatchObject({
      state: 'locked', reasonCode: 'LICENSE_COMMERCIAL_STORAGE_FORMAT_UNSUPPORTED'
    })
    expect(readFileSync(historic, 'utf8')).toBe('untouched synthetic historical marker')
    expect(existsSync(join(storage, 'commercial-license.json'))).toBe(false)
  })

  it('refuses unsigned or software-sourced commercial export, while legacy still exports v1', async () => {
    appliance.use('invalid-request-signature')
    await expect(license.createDeviceRequest()).rejects.toBeDefined()
    expect(existsSync(join(storage, 'commercial-license.json'))).toBe(false)
    const softwareInput = service(appliance.actual, true, join(dir, 'synthetic-no-hardware'))
    await expect(softwareInput.createDeviceRequest()).rejects.toMatchObject({ code: 'DEVICE_UNSUPPORTED' })
    const old = service(appliance.actual, false, join(dir, 'synthetic-legacy-developer'))
    const exported = await old.createDeviceRequest()
    const body = JSON.parse(exported.requestText)
    expect(body).toMatchObject({ v: 1, device: { keySource: 'software-dev' } })
    expect(body).not.toHaveProperty('proof')
    expect(body).not.toHaveProperty('nonce')
  })
})
