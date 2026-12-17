import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommercialLedger } from '../tools/cs-issuer/commercial-ledger'
import {
  decodeBase64Url, IssuerCertPayloadSchema, kidFromSpki, LicensePayloadSchema, verifyEnvelope,
  type TrustedRoot
} from '../packages/license-protocol/src/index'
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

type Issue = ReturnType<CommercialLedger['prepareInitialIssue']>
type Prepared = Extract<Issue, { state: 'prepared' }>

function prepared(issue: Issue): Prepared {
  expect(issue.state).toBe('prepared')
  if (issue.state !== 'prepared') throw new Error('expected a synthetic prepared intent')
  return issue
}
function expectation(issued: Prepared) {
  return {
    payloadSha256: issued.payloadSha256, signerKid: issued.signerKid,
    signingMessageSha256: issued.signingMessageSha256
  }
}

const raceWorker = fileURLToPath(new URL('./helpers/commercial-issuer-l1-race.mjs', import.meta.url))
interface Work {
  database: string
  root: TrustedRoot
  approval: Parameters<CommercialLedger['approvePurchase']>[0]
  issue: Parameters<CommercialLedger['prepareInitialIssue']>[0]
}
type WorkerResult =
  | { state: 'result'; approval: { replayed: boolean }; issue: Issue }
  | { state: 'error'; error: string }
function issuerProcess(): ChildProcess {
  return fork(raceWorker, [], {
    execArgv: ['--experimental-transform-types', '--no-warnings'],
    env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true
  })
}
function nextWorkerMessage<T>(child: ChildProcess): Promise<T> {
  return new Promise((resolve, reject) => {
    const exit = (code: number | null): void => reject(new Error('local ledger worker exited before reply: ' + code))
    child.once('exit', exit)
    child.once('error', reject)
    child.once('message', (message) => {
      child.removeListener('exit', exit)
      child.removeListener('error', reject)
      resolve(message as T)
    })
  })
}

async function contend(fixtures: Work[]): Promise<WorkerResult[]> {
  const children = fixtures.map(() => issuerProcess())
  try {
    const ready = children.map((child) => nextWorkerMessage<{ state: string }>(child))
    children.forEach((child, index) => child.send(fixtures[index]!))
    expect((await Promise.all(ready)).map((result) => result.state)).toEqual(fixtures.map(() => 'ready'))
    const results = children.map((child) => nextWorkerMessage<WorkerResult>(child))
    for (const child of children) child.send({ go: true })
    return await Promise.all(results)
  } finally {
    for (const child of children) if (child.exitCode === null && child.connected) child.kill()
  }
}

describe('Commercial L1 independent durable issuance evidence', () => {
  let rootDir: string
  let database: string
  let fixture: ReturnType<typeof fixtureAuthority>
  let ledger: CommercialLedger | undefined

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cs-commercial-l1-independent-'))
    database = join(rootDir, 'synthetic-ledger.sqlite')
    fixture = fixtureAuthority()
    ledger = new CommercialLedger(database, fixture.root)
  })
  afterEach(() => {
    ledger?.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  function approve(approvalRef = 'qa-approval-01'): ReturnType<CommercialLedger['approvePurchase']> {
    return ledger!.approvePurchase({ ...fixtureActor, ...fixtureSeat, approvalRef })
  }
  function issueText(requestText: string, issuerCertificateText = fixture.certText()): Issue {
    return ledger!.prepareInitialIssue({ ...fixtureActor, ...fixtureSeat, requestText, issuerCertificateText })
  }
  function issue(): Prepared {
    return prepared(issueText(JSON.stringify(syntheticRequest())))
  }
  function receipt(issue: Prepared, signature = fixture.signIntent(issue.signingMessage)) {
    return { ...fixtureActor, intentId: issue.intentId, signature, expected: expectation(issue) }
  }
  function rowCount(table: 'commercial_intents' | 'commercial_issued'): number {
    const inspector = new DatabaseSync(database, { readOnly: true })
    try {
      return (inspector.prepare(`SELECT count(*) AS total FROM ${table}`).get() as { total: number }).total
    } finally {
      inspector.close()
    }
  }

  function contention(seat: { orderRef: string; seatRef: string }, approvalRef: string, variant: number): Work {
    return {
      database, root: fixture.root,
      approval: { ...seat, ...fixtureActor, approvalRef },
      issue: {
        ...seat, ...fixtureActor, requestText: JSON.stringify(syntheticRequest(variant)),
        issuerCertificateText: fixture.certText()
      }
    }
  }

  it('uses two real processes contending for one paid order/seat and produces one durable intent', async () => {
    const work = contention(fixtureSeat, 'qa-concurrent-order', 1)
    const [first, second] = await contend([work, work])
    expect([first.state, second.state]).toEqual(['result', 'result'])
    if (first.state !== 'result' || second.state !== 'result') throw new Error('ledger worker failed')
    expect([first.approval.replayed, second.approval.replayed].sort()).toEqual([false, true])
    expect(prepared(first.issue)).toEqual(prepared(second.issue))
    expect(rowCount('commercial_intents')).toBe(1)
    expect(rowCount('commercial_issued')).toBe(0)
    const committed = ledger!.commitSignature(receipt(prepared(first.issue)))
    expect(committed).toMatchObject({ state: 'committed', sequence: 1 })
    expect(rowCount('commercial_issued')).toBe(1)
  })

  it('cannot spend the same verified purchase approval on two different seats concurrently', async () => {
    const work = [
      contention(fixtureSeat, 'qa-once-only', 1),
      contention({ orderRef: 'qa-order-second', seatRef: 'seat-02' }, 'qa-once-only', 2)
    ]
    const results = await contend(work)
    expect(results.filter((result) => result.state === 'result')).toHaveLength(1)
    expect(results.filter((result) => result.state === 'error')).toEqual([
      { state: 'error', error: 'CommercialLedgerError: COMMERCIAL_PURCHASE_CONFLICT' }
    ])
    expect(rowCount('commercial_intents')).toBe(1)
    expect(rowCount('commercial_issued')).toBe(0)
  })

  it('does not move payment approval between seats or let another device take a frozen paid seat', () => {
    expect(approve()).toMatchObject({ replayed: false })
    expect(approve()).toMatchObject({ replayed: true })
    expect(() => ledger!.approvePurchase({
      ...fixtureActor, orderRef: 'qa-order-other', seatRef: 'seat-02', approvalRef: 'qa-approval-01'
    })).toThrow('COMMERCIAL_PURCHASE_CONFLICT')
    expect(() => approve('qa-other-approval')).toThrow('COMMERCIAL_PURCHASE_CONFLICT')
    const first = issue()
    expect(() => issueText(JSON.stringify(syntheticRequest(2)))).toThrow('COMMERCIAL_SEAT_ALREADY_BOUND')
    expect(issueText(JSON.stringify(syntheticRequest(), null, 4))).toEqual(first)
    expect(() => issueText(JSON.stringify(syntheticRequest(1, { createdAt: fixtureNow + 1 }))))
      .toThrow('COMMERCIAL_REQUEST_ID_CONFLICT')
    expect(issue()).toEqual(first)
    expect(rowCount('commercial_intents')).toBe(1)
    expect(rowCount('commercial_issued')).toBe(0)
  })

  it('refuses mismatched receipt identity even with a correctly signed intent and does not reserve an issued row', () => {
    approve()
    const first = issue()
    const valid = receipt(first)
    const wrongDigest = 'f'.repeat(64)
    for (const wrong of [
      { payloadSha256: wrongDigest },
      { signerKid: 'sha256-' + wrongDigest },
      { signingMessageSha256: wrongDigest }
    ]) {
      expect(() => ledger!.commitSignature({ ...valid, expected: { ...valid.expected, ...wrong } }))
        .toThrow('COMMERCIAL_FINALIZATION_CONFLICT')
    }
    expect(() => ledger!.commitSignature(receipt(first, fixture.wrongSigner(first.signingMessage)))).toThrow()
    expect(() => ledger!.readIssuedBytes(first.intentId)).toThrow()
    expect(rowCount('commercial_issued')).toBe(0)
    expect(ledger!.commitSignature(valid).state).toBe('committed')
    expect(() => ledger!.commitSignature({ ...valid, expected: { ...valid.expected, payloadSha256: wrongDigest } }))
      .toThrow('COMMERCIAL_FINALIZATION_CONFLICT')
    expect(rowCount('commercial_issued')).toBe(1)
  })

  it('rolls back a fault at the audit boundary, then reopens and re-exports identical immutable signed bytes', () => {
    approve()
    const first = issue()
    const signed = receipt(first)
    const inject = new DatabaseSync(database)
    try {
      inject.exec("CREATE TRIGGER qa_fail_commit BEFORE INSERT ON commercial_events WHEN NEW.action='issue-committed' BEGIN SELECT RAISE(ABORT,'QA_COMMIT_FAULT'); END")
      expect(() => ledger!.commitSignature(signed)).toThrow()
      expect(() => ledger!.readIssuedBytes(first.intentId)).toThrow()
      expect(rowCount('commercial_issued')).toBe(0)
      expect(issue()).toEqual(first)
      inject.exec('DROP TRIGGER qa_fail_commit')
    } finally {
      inject.close()
    }
    ledger!.close()
    ledger = new CommercialLedger(database, fixture.root)
    const committed = ledger.commitSignature(signed)
    const firstBytes = ledger.readIssuedBytes(first.intentId)
    expect(committed).toMatchObject({ state: 'committed', sequence: 1, intentId: first.intentId })
    ledger.close()
    ledger = new CommercialLedger(database, fixture.root)
    const replay = ledger.commitSignature(signed)
    expect(replay).toEqual(committed)
    expect(ledger.readIssuedBytes(first.intentId).equals(firstBytes)).toBe(true)
    expect(rowCount('commercial_issued')).toBe(1)
    const { license, issuerCert } = JSON.parse(firstBytes.toString('utf8'))
    const certificate = verifyEnvelope({
      envelope: issuerCert, purpose: 'issuerCert', schema: IssuerCertPayloadSchema,
      signerPublicKey: fixture.root.publicKey, maxPayloadBytes: 16_384, label: 'synthetic issuer fixture'
    })
    expect(certificate.capabilities).toEqual(['license.issue'])
    const verified = verifyEnvelope({
      envelope: license, purpose: 'license', schema: LicensePayloadSchema,
      signerPublicKey: certificate.publicKey, maxPayloadBytes: 16_384, label: 'synthetic QA fixture'
    })
    const device = syntheticRequest().device
    expect(verified).toMatchObject({
      capabilities: ['app.run'], term: 'permanent', sequence: 1,
      signKeyId: kidFromSpki(decodeBase64Url(device.signPublicKey)),
      wrapKeyId: kidFromSpki(decodeBase64Url(device.wrapPublicKey))
    })
    expect(firstBytes.toString('utf8')).not.toContain(fixtureSeat.orderRef)
    expect(firstBytes.toString('utf8')).not.toContain(fixtureSeat.seatRef)
    expect(firstBytes.toString('utf8')).not.toContain(fixtureActor.actorRef)
  })

  it('preserves signed bytes across a hard local issuer process exit before any file export', async () => {
    approve()
    const first = issue()
    const child = issuerProcess()
    const signed = receipt(first)
    try {
      const ready = nextWorkerMessage<{ state: string }>(child)
      child.send({ database, root: fixture.root, signed })
      expect((await ready).state).toBe('ready')
      const terminated = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', resolve)
      })
      child.send({ go: true })
      expect(await terminated).toBe(71)
    } finally {
      if (child.exitCode === null && child.connected) child.kill()
    }
    // This client never saw a written file or successful return. It can safely re-export without signing.
    expect(rowCount('commercial_issued')).toBe(1)
    const bytes = ledger!.readIssuedBytes(first.intentId)
    ledger!.close()
    ledger = new CommercialLedger(database, fixture.root)
    expect(ledger.readIssuedBytes(first.intentId).equals(bytes)).toBe(true)
    expect(ledger.commitSignature(signed)).toMatchObject({ state: 'committed', intentId: first.intentId })
    expect(rowCount('commercial_issued')).toBe(1)
  })

  it('does not create an initial issue without the purchased seat, admissible issuer certificate or exact device keys', () => {
    expect(() => issue()).toThrow()
    approve()
    const request = syntheticRequest()
    expect(() => issueText(JSON.stringify(request), fixtureAuthority().certText())).toThrow()
    expect(() => issueText(JSON.stringify(request),
      fixture.certText({ capabilities: ['license.issue', 'revocation.issue'] }))).toThrow()
    expect(() => issueText(JSON.stringify({
      ...request, device: { ...request.device, keySource: 'software-dev' }
    }))).toThrow()
    expect(() => issueText(JSON.stringify({
      ...request, device: { ...request.device, deviceSummary: '0'.repeat(16) }
    }))).toThrow()
    expect(() => issueText(JSON.stringify({
      ...request, device: { ...request.device, wrapPublicKey: request.device.signPublicKey }
    }))).toThrow()
    expect(rowCount('commercial_intents')).toBe(0)
    expect(rowCount('commercial_issued')).toBe(0)
  })

  it('does not accept a pending signature from an expired certificate; a committed receipt stays exportable', () => {
    approve()
    const request = JSON.stringify(syntheticRequest())
    const first = prepared(issueText(request, fixture.certText({ expiresAt: fixtureNow + 100 })))
    const signed = receipt(first)
    expect(() => ledger!.commitSignature({ ...signed, nowSec: fixtureNow + 101 })).toThrow()
    expect(rowCount('commercial_issued')).toBe(0)
    const committed = ledger!.commitSignature({ ...signed, nowSec: fixtureNow + 50 })
    expect(ledger!.commitSignature({ ...signed, nowSec: fixtureNow + 101 })).toEqual(committed)
    expect(ledger!.readIssuedBytes(first.intentId).length).toBeGreaterThan(0)
    expect(rowCount('commercial_issued')).toBe(1)
  })
})
