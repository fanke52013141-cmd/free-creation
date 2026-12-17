import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, truncateSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommercialLedger } from '../tools/cs-issuer/commercial-ledger'
import {
  runCommercialIssuer, type CommercialIssuerDependencies
} from '../tools/cs-commercial-issuer/command'
import { absoluteFile, readIssuerInput } from '../tools/cs-commercial-issuer/files'
import { FILE_SIZE_LIMITS } from '../packages/license-protocol/src/index'
import { fixtureActor, fixtureAuthority, fixtureNow, fixtureSeat, syntheticRequest } from './helpers/commercial-issuer-l1-fixture'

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

type Job = {
  version: 1
  profile: 'commercial-offline'
  purpose: 'license'
  intentId: string
  sequence: number
  payloadSha256: string
  signerKid: string
  signingMessageSha256: string
  signingMessage: string
}
type Signed = Omit<Job, 'sequence' | 'signingMessage'> & { signature: string }
function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

describe('Commercial L1 independent operator CLI and file boundaries', () => {
  let dir: string
  let fixture: ReturnType<typeof fixtureAuthority>
  let deps: CommercialIssuerDependencies
  let common: string[]
  let actor: string[]
  let seat: string[]
  let db: string
  let deviceRequest: string
  let issuerCert: string
  let preparedPath: string
  let signedPath: string
  let output: string

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-commercial-l1-cli-qa-')))
    fixture = fixtureAuthority()
    const rootFile = join(dir, 'synthetic-public-root.json')
    writeFileSync(rootFile, JSON.stringify({ version: 1, environment: 'production', ...fixture.root }))
    db = join(dir, 'synthetic-offline-operator.sqlite')
    deviceRequest = join(dir, 'synthetic.csreq')
    issuerCert = join(dir, 'synthetic-issuer-cert.json')
    preparedPath = join(dir, 'synthetic-signing-job.json')
    signedPath = join(dir, 'synthetic-signature-receipt.json')
    output = join(dir, 'synthetic-delivery.cslicense')
    writeFileSync(deviceRequest, JSON.stringify(syntheticRequest()))
    writeFileSync(issuerCert, fixture.certText())
    common = ['--ledger', db, '--root-public', rootFile]
    actor = ['--actor-ref', fixtureActor.actorRef]
    seat = ['--order-ref', fixtureSeat.orderRef, '--seat-ref', fixtureSeat.seatRef]
    deps = {
      approvedRootKid: fixture.root.kid, nowSec: () => fixtureNow,
      openLedger: (path, root) => new CommercialLedger(path, root)
    }
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function approvalArgs(): string[] {
    return ['approve', ...common, ...actor, ...seat, '--approval-ref', 'qa-order-approved']
  }
  function preparationArgs(): string[] {
    return [
      'prepare', ...common, ...actor, ...seat,
      '--request', deviceRequest, '--issuer-cert', issuerCert, '--out', preparedPath
    ]
  }
  function finalizationArgs(out = output): string[] {
    return ['finalize', ...common, ...actor, '--signature-receipt', signedPath, '--out', out]
  }
  function exportArgs(intentId: string, out = output): string[] {
    return ['export', ...common, '--intent-id', intentId, '--out', out]
  }
  function prepare(): Job {
    expect(runCommercialIssuer(approvalArgs(), deps)).toEqual({ state: 'approved', replayed: false })
    expect(runCommercialIssuer(preparationArgs(), deps)).toMatchObject({
      state: 'prepared', sequence: 1, output: 'written'
    })
    return JSON.parse(readFileSync(preparedPath, 'utf8')) as Job
  }
  function signOnlyForFixture(job: Job): Signed {
    const { sequence: _ignored, signingMessage, ...binding } = job
    return { ...binding, signature: fixture.signIntent(signingMessage) }
  }

  it('hands off only fixed public signing bytes and recovers a committed result if first publication fails', () => {
    const job = prepare()
    expect(Object.keys(job).sort()).toEqual([
      'version', 'profile', 'purpose', 'intentId', 'sequence',
      'payloadSha256', 'signerKid', 'signingMessageSha256', 'signingMessage'
    ].sort())
    const stagedJob = readFileSync(preparedPath)
    expect(stagedJob.toString()).not.toContain(fixtureSeat.orderRef)
    expect(runCommercialIssuer(preparationArgs(), deps)).toMatchObject({
      state: 'prepared', intentId: job.intentId, sequence: job.sequence, output: 'unchanged'
    })
    expect(readFileSync(preparedPath).equals(stagedJob)).toBe(true)
    expect(() => runCommercialIssuer(exportArgs(job.intentId), deps)).toThrow('COMMERCIAL_ISSUE_PENDING')
    expect(existsSync(output)).toBe(false)

    const signed = signOnlyForFixture(job)
    writeFileSync(signedPath, JSON.stringify(signed))
    const failOnce = vi.fn(() => { throw new Error('SYNTHETIC OUTPUT FAULT while publishing') })
    expect(() => runCommercialIssuer(finalizationArgs(), { ...deps, writeOutput: failOnce }))
      .toThrow('COMMERCIAL_ISSUER_OUTPUT_FAILED')
    expect(failOnce).toHaveBeenCalledOnce()
    expect(existsSync(output)).toBe(false)

    const stored = new CommercialLedger(db, fixture.root)
    const exact = stored.readIssuedBytes(job.intentId)
    stored.close()
    const committedSha = sha256(exact)
    expect(runCommercialIssuer(exportArgs(job.intentId), deps)).toEqual({
      state: 'exported', intentId: job.intentId, output: 'written'
    })
    expect(readFileSync(output).equals(exact)).toBe(true)
    expect(runCommercialIssuer(exportArgs(job.intentId), deps)).toMatchObject({ output: 'unchanged' })
    expect(runCommercialIssuer(finalizationArgs(), deps)).toMatchObject({
      state: 'committed', intentId: job.intentId, fileSha256: committedSha, output: 'unchanged'
    })
    expect(readFileSync(output).equals(exact)).toBe(true)
    expect(readdirSync(dir).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('never replaces an existing unrelated output, even after committing a valid synthetic receipt', () => {
    const job = prepare()
    writeFileSync(signedPath, JSON.stringify(signOnlyForFixture(job)))
    writeFileSync(output, 'owner retained file, not issuer output')
    expect(() => runCommercialIssuer(finalizationArgs(), deps)).toThrow('COMMERCIAL_ISSUER_OUTPUT_CONFLICT')
    expect(readFileSync(output, 'utf8')).toBe('owner retained file, not issuer output')
    const alternate = join(dir, 'read-only-recovery.cslicense')
    expect(runCommercialIssuer(exportArgs(job.intentId, alternate), deps)).toMatchObject({ output: 'written' })
    expect(() => runCommercialIssuer(exportArgs(job.intentId), deps)).toThrow('COMMERCIAL_ISSUER_OUTPUT_CONFLICT')
    expect(readFileSync(output, 'utf8')).toBe('owner retained file, not issuer output')
  })

  it.each([
    ['--private-key', 'NON_SECRET_QA_CANARY'],
    ['--password', 'NON_SECRET_QA_CANARY'],
    ['--signer-command', 'NON_SECRET_QA_CANARY'],
    ['--allow-soft-dev', 'true']
  ])('refuses unauthorized CLI input %s before opening the ledger', (flag, value) => {
    const openLedger = vi.fn(deps.openLedger)
    expect(() => runCommercialIssuer([...approvalArgs(), flag, value], { ...deps, openLedger }))
      .toThrow('COMMERCIAL_ISSUER_ARGS_INVALID')
    expect(openLedger).not.toHaveBeenCalled()
    expect(existsSync(db)).toBe(false)
  })

  it('keeps the confidential issuer ledger and handoff artifacts out of application source', () => {
    const codeRoot = fileURLToPath(new URL('../', import.meta.url))
    const unmadeLedger = join(codeRoot, '.synthetic-forbidden-' + randomUUID() + '.sqlite')
    const unmadeOutput = join(codeRoot, '.synthetic-forbidden-' + randomUUID() + '.json')
    const openLedger = vi.fn(deps.openLedger)
    try {
      expect(() => runCommercialIssuer(approvalArgs().map((arg) => arg === db ? unmadeLedger : arg), { ...deps, openLedger }))
        .toThrow('COMMERCIAL_ISSUER_LEDGER_PATH_INVALID')
      expect(runCommercialIssuer(approvalArgs(), deps)).toMatchObject({ state: 'approved' })
      expect(() => runCommercialIssuer(
        preparationArgs().map((arg) => arg === preparedPath ? unmadeOutput : arg), { ...deps, openLedger }
      )).toThrow('COMMERCIAL_ISSUER_OUTPUT_FAILED')
      expect(openLedger).not.toHaveBeenCalled()
      expect(existsSync(unmadeLedger)).toBe(false)
      expect(existsSync(unmadeOutput)).toBe(false)
    } finally {
      // These are only this test's unique canaries if a regression created them.
      rmSync(unmadeLedger, { force: true })
      rmSync(unmadeOutput, { force: true })
    }
  })

  it('does not replace the production pin with the synthetic test root via inputs', () => {
    const openLedger = vi.fn(deps.openLedger)
    expect(() => runCommercialIssuer(approvalArgs(), { ...deps, approvedRootKid: null, openLedger }))
      .toThrow('COMMERCIAL_BUILD_ROOT_NOT_APPROVED')
    expect(openLedger).not.toHaveBeenCalled()
    expect(existsSync(db)).toBe(false)
  })

  it('refuses malformed signer receipts and wrong fixed metadata without creating a received license', () => {
    const job = prepare()
    const signed = signOnlyForFixture(job)
    const openLedger = vi.fn(deps.openLedger)
    for (const invalid of [
      { ...signed, privateKeyPem: 'NON_SECRET_QA_CANARY' },
      { ...signed, purpose: 'issuerCert' },
      { ...signed, profile: 'distribution' },
      { ...signed, signature: signed.signature + '=' }
    ]) {
      writeFileSync(signedPath, JSON.stringify(invalid))
      expect(() => runCommercialIssuer(finalizationArgs(), { ...deps, openLedger }))
        .toThrow('COMMERCIAL_ISSUER_RECEIPT_INVALID')
    }
    expect(openLedger).not.toHaveBeenCalled()
    writeFileSync(signedPath, JSON.stringify({ ...signed, signingMessageSha256: '0'.repeat(64) }))
    expect(() => runCommercialIssuer(finalizationArgs(), deps)).toThrow('COMMERCIAL_FINALIZATION_CONFLICT')
    expect(() => runCommercialIssuer(exportArgs(job.intentId), deps)).toThrow('COMMERCIAL_ISSUE_PENDING')
    expect(existsSync(output)).toBe(false)
  })

  it('refuses Windows alternate stream paths without writing an output or opening the ledger', () => {
    const file = join(dir, 'synthetic-ordinary.json')
    const alternate = file + ':auxiliary-stream'
    if (process.platform !== 'win32') expect(absoluteFile(alternate)).toBe(alternate)
    const simulatedWindows = Object.create(process) as NodeJS.Process
    Object.defineProperty(simulatedWindows, 'platform', { value: 'win32' })
    vi.stubGlobal('process', simulatedWindows)
    try {
      expect(absoluteFile(file)).toBe(file)
      expect(() => absoluteFile(alternate)).toThrow('COMMERCIAL_ISSUER_ARGS_INVALID')
    } finally {
      vi.unstubAllGlobals()
    }
    expect(existsSync(file)).toBe(false)
  })

  it.each(['tpm-attested-v1', 'tpm-attested-fresh-v1'] as const)(
    'strict policy %s blocks new prepare/finalize before reading files, touching the ledger or emitting an artifact',
    (requestedTrustProfile) => {
      const openLedger = vi.fn(deps.openLedger)
      const writeOutput = vi.fn()
      const strict = { ...deps, requestedTrustProfile, openLedger, writeOutput }
      // The approval, root and customer request are valid for possession-only mode, never for strict mode.
      expect(runCommercialIssuer(approvalArgs(), deps)).toMatchObject({ state: 'approved' })
      const before = readFileSync(db)
      const directory = readdirSync(dir).sort()
      const withMissingRoot = preparationArgs().map((value) => value === common[3] ? `${value}.missing` : value)
      for (const args of [preparationArgs(), finalizationArgs(), withMissingRoot]) {
        expect(() => runCommercialIssuer(args, strict)).toThrow('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
      }
      expect(openLedger).not.toHaveBeenCalled()
      expect(writeOutput).not.toHaveBeenCalled()
      expect(readFileSync(db).equals(before)).toBe(true)
      expect(readdirSync(dir).sort()).toEqual(directory)
      expect(existsSync(preparedPath)).toBe(false)
      expect(existsSync(output)).toBe(false)
      expect(() => runCommercialIssuer(
        [...preparationArgs(), '--trust-profile', 'signing-key-possession-v2'], strict
      )).toThrow('COMMERCIAL_ISSUER_ARGS_INVALID')
    }
  )

  it.each(['tpm-attested-v1', 'tpm-attested-fresh-v1'] as const)(
    'strict ledger %s cannot promote a previously prepared valid possession-only request',
    (trustProfile) => {
      const job = prepare()
      const received = signOnlyForFixture(job)
      const issuedArgs = { ...fixtureActor, intentId: job.intentId, signature: received.signature, expected: received }
      const before = readFileSync(db)
      const strictLedger = new CommercialLedger(db, fixture.root, trustProfile)
      try {
        expect(() => strictLedger.prepareInitialIssue({
          ...fixtureActor, ...fixtureSeat, requestText: readFileSync(deviceRequest, 'utf8'),
          issuerCertificateText: readFileSync(issuerCert, 'utf8')
        })).toThrow('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
        expect(() => strictLedger.commitSignature(issuedArgs)).toThrow('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
        expect(() => strictLedger.readIssuedBytes(job.intentId)).toThrow('COMMERCIAL_ISSUE_PENDING')
      } finally { strictLedger.close() }
      expect(readFileSync(db).equals(before)).toBe(true)
      expect(existsSync(output)).toBe(false)
    }
  )

  it('retrieves a historical license under a strict profile without promoting its assurance or re-signing', () => {
    const job = prepare()
    writeFileSync(signedPath, JSON.stringify(signOnlyForFixture(job)))
    expect(runCommercialIssuer(finalizationArgs(), deps)).toMatchObject({
      state: 'committed', assurance: 'signing-key-possession'
    })
    const exact = readFileSync(output)
    const before = readFileSync(db)
    const recovery = join(dir, 'strict-mode-recovery.cslicense')
    const strict = {
      ...deps,
      requestedTrustProfile: 'tpm-attested-fresh-v1' as const,
      openLedger: (path: string, root: Parameters<CommercialIssuerDependencies['openLedger']>[1]) =>
        new CommercialLedger(path, root, 'tpm-attested-fresh-v1')
    }
    expect(runCommercialIssuer(exportArgs(job.intentId, recovery), strict)).toEqual({
      state: 'exported', intentId: job.intentId, output: 'written'
    })
    expect(readFileSync(recovery).equals(exact)).toBe(true)
    expect(() => runCommercialIssuer(finalizationArgs(recovery), strict)).toThrow('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
    expect(readFileSync(db).equals(before)).toBe(true)
  })

  it('enforces the bounded regular-file read before opening or changing the issuance store', () => {
    expect(runCommercialIssuer(approvalArgs(), deps)).toMatchObject({ state: 'approved' })
    const originalBytes = readFileSync(db)
    const openLedger = vi.fn(deps.openLedger)
    truncateSync(deviceRequest, FILE_SIZE_LIMITS.request + 1)
    expect(() => runCommercialIssuer(preparationArgs(), { ...deps, openLedger }))
      .toThrow('COMMERCIAL_ISSUER_INPUT_INVALID')
    expect(openLedger).not.toHaveBeenCalled()
    expect(readFileSync(db).equals(originalBytes)).toBe(true)
    expect(existsSync(preparedPath)).toBe(false)

    const candidate = join(dir, 'utf8-boundary.json')
    const text = '中汉🌲'
    const bytes = Buffer.byteLength(text)
    writeFileSync(candidate, text)
    expect(readIssuerInput(candidate, bytes)).toBe(text)
    expect(readIssuerInput(candidate, bytes + 1)).toBe(text)
    expect(() => readIssuerInput(candidate, bytes - 1)).toThrow('COMMERCIAL_ISSUER_INPUT_INVALID')
    writeFileSync(candidate, Buffer.from([0xc3, 0x28]))
    expect(() => readIssuerInput(candidate, bytes)).toThrow('COMMERCIAL_ISSUER_INPUT_INVALID')
    expect(() => readIssuerInput(dir, bytes)).toThrow('COMMERCIAL_ISSUER_INPUT_INVALID')
    expect(() => readIssuerInput(candidate + '.not-found', bytes)).toThrow('COMMERCIAL_ISSUER_INPUT_UNREADABLE')
  })
})
