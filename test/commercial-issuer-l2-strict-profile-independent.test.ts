import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMMERCIAL_OFFLINE_RELEASE } from '../build/commercial-offline-release'
import { CommercialLedger } from '../tools/cs-issuer/commercial-ledger'
import { runCommercialIssuer } from '../tools/cs-commercial-issuer/command'
import { fixtureActor, fixtureAuthority, fixtureSeat, syntheticRequest } from './helpers/commercial-issuer-l1-fixture'

/** These tests never mock the real release profile or inject an alternate profile into production config. */
describe('L2 production trust floor independently fails closed', () => {
  let directory: string
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'cs-commercial-l2-trust-floor-qa-')) })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  })

  it('default CLI prepare/finalize reject before root, ledger, request, receipt or output I/O', () => {
    expect(COMMERCIAL_OFFLINE_RELEASE.issuerTrustProfile).toBe('tpm-attested-v1')
    const knownLocal = join(directory, 'kept-output.cslicense')
    writeFileSync(knownLocal, 'prior caller bytes')
    const database = join(directory, 'never-initialized.sqlite')
    const common = ['--ledger', database, '--root-public', join(directory, 'missing-root.json')]
    const prepare = [
      'prepare', ...common, '--actor-ref', 'qa-operator', '--order-ref', 'qa-order', '--seat-ref', 'qa-seat',
      '--request', join(directory, 'missing.csreq'), '--out', join(directory, 'unmade-job.json')
    ]
    const finalize = [
      'finalize', ...common, '--actor-ref', 'qa-operator', '--signature-receipt', join(directory, 'missing-receipt.json'),
      '--out', knownLocal
    ]
    const openLedger = vi.fn(() => { throw new Error('test oracle: denied release must never open the ledger') })
    const writeOutput = vi.fn(() => { throw new Error('test oracle: denied release must never write output') })
    const deps = { approvedRootKid: null, openLedger, writeOutput }
    for (const args of [prepare, finalize])
      expect(() => runCommercialIssuer(args, deps)).toThrow('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
    expect(() => runCommercialIssuer(prepare, { ...deps, requestedTrustProfile: 'tpm-attested-fresh-v1' }))
      .toThrow('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
    expect(() => runCommercialIssuer(prepare, { ...deps, requestedTrustProfile: 'signing-key-possession-v2' }))
      .toThrow('COMMERCIAL_ISSUER_TRUST_PROFILE_DOWNGRADE_DENIED')
    expect(openLedger).not.toHaveBeenCalled()
    expect(writeOutput).not.toHaveBeenCalled()
    expect(readdirSync(directory)).toEqual(['kept-output.cslicense'])
    expect(readFileSync(knownLocal, 'utf8')).toBe('prior caller bytes')
  })

  it('the actual operator entry only emits a stable blocked code and never creates a file', () => {
    const database = join(directory, 'never-initialized.sqlite')
    const entry = fileURLToPath(new URL('../tools/cs-commercial-issuer/cli.ts', import.meta.url))
    const child = spawnSync(process.execPath, [
      '--experimental-transform-types', '--no-warnings', entry, 'prepare', '--ledger', database,
      '--root-public', join(directory, 'missing-root.json'), '--actor-ref', 'qa-operator', '--order-ref', 'qa-order',
      '--seat-ref', 'qa-seat', '--request', join(directory, 'missing.csreq'), '--out', join(directory, 'never-created.json')
    ], {
      encoding: 'utf8', timeout: 8_000, windowsHide: true,
      env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
    })
    expect(child.error).toBeUndefined()
    expect(child.status).toBe(1)
    expect(child.stdout).toBe('')
    expect(JSON.parse(child.stderr.trim())).toEqual({ ok: false, code: 'COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE' })
    expect(readdirSync(directory)).toEqual([])
  })

  it('cannot make an ordinary signed request satisfy the production TPM requirement via the direct ledger', () => {
    const { root, certText } = fixtureAuthority()
    const database = join(directory, 'synthetic-seat.sqlite')
    expect(() => new CommercialLedger(database, root, 'signing-key-possession-v2'))
      .toThrow('COMMERCIAL_ISSUER_TRUST_PROFILE_DOWNGRADE_DENIED')
    expect(existsSync(database)).toBe(false)
    const strict = new CommercialLedger(database, root)
    try {
      strict.approvePurchase({ ...fixtureActor, ...fixtureSeat, approvalRef: 'qa-approval' })
      const signedV2 = syntheticRequest()
      const inputs = { ...fixtureActor, ...fixtureSeat, issuerCertificateText: certText() }
      for (const request of [signedV2, { ...signedV2, device: { ...signedV2.device, keySource: 'tpm-pcp' } }]) {
        expect(() => strict.prepareInitialIssue({ ...inputs, requestText: JSON.stringify(request) }))
          .toThrow('COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE')
      }
      expect(() => strict.readIssuedBytes('33333333-3333-4333-a333-000000000001'))
        .toThrow('COMMERCIAL_ISSUE_NOT_FOUND')
      const inspector = new DatabaseSync(database, { readOnly: true })
      try {
        expect(inspector.prepare('SELECT count(*) AS n FROM commercial_requests').get()?.n).toBe(0)
        expect(inspector.prepare('SELECT count(*) AS n FROM commercial_intents').get()?.n).toBe(0)
        expect(inspector.prepare('SELECT count(*) AS n FROM commercial_issued').get()?.n).toBe(0)
      } finally { inspector.close() }
    } finally { strict.close() }
  })
})
