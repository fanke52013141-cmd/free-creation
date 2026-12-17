import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildLicensePayload, canonicalBytes, decodeBase64Url, deviceSummaryFromSpki, IssuerCertPayloadSchema,
  kidFromSpki, signingInput, verifyDeviceRequestV2, type DeviceRequestV2, type Envelope
} from '../packages/license-protocol/src/index'
import { CommercialLedger } from '../tools/cs-issuer/commercial-ledger'
import { fixtureActor, fixtureAuthority, fixtureNow, fixtureSeat, syntheticLegacyRequest, syntheticRequest } from './helpers/commercial-issuer-l1-fixture'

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

const alternateSeat = { orderRef: 'separately-paid-fixture-order', seatRef: 'seat-02' } as const
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function withPublicKey(request: DeviceRequestV2, alternate: DeviceRequestV2, part: 'signPublicKey' | 'wrapPublicKey'): DeviceRequestV2 {
  const keys = { ...request.device, [part]: alternate.device[part] }
  return {
    ...request,
    device: { ...keys, deviceSummary: deviceSummaryFromSpki(decodeBase64Url(keys.signPublicKey), decodeBase64Url(keys.wrapPublicKey)) }
  }
}

describe('L2 independent commercial issuer proof binding', () => {
  let fixture: ReturnType<typeof fixtureAuthority>
  let dir: string
  let dbPath: string
  let ledger: CommercialLedger
  beforeEach(() => {
    fixture = fixtureAuthority()
    dir = mkdtempSync(join(tmpdir(), 'cs-commercial-l2-binding-qa-'))
    dbPath = join(dir, 'synthetic-issuer-ledger.sqlite')
    ledger = new CommercialLedger(dbPath, fixture.root)
  })
  afterEach(() => {
    ledger.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function count(table: 'commercial_intents' | 'commercial_requests' | 'commercial_issued'): number {
    const inspector = new DatabaseSync(dbPath, { readOnly: true })
    try {
      return Number(inspector.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n)
    } finally { inspector.close() }
  }

  it('refuses unsigned v1 and v2 changes before writing intent or request rows', () => {
    ledger.approvePurchase({ ...fixtureActor, ...fixtureSeat, approvalRef: 'qa-payment' })
    const valid = syntheticRequest()
    const prepare = (request: unknown) => ledger.prepareInitialIssue({
      ...fixtureActor, ...fixtureSeat, requestText: JSON.stringify(request), issuerCertificateText: fixture.certText()
    })
    expect(() => prepare(syntheticLegacyRequest())).toThrow('COMMERCIAL_REQUEST_ASSURANCE_REQUIRED')
    const { proof: _proof, ...unsigned } = valid
    const alternate = syntheticRequest(2)
    const mutations: unknown[] = [
      unsigned, { ...valid, product: 'synthetic-foreign-product' },
      { ...valid, createdAt: fixtureNow + 1 }, { ...valid, requestId: alternate.requestId },
      { ...valid, nonce: alternate.nonce },
      { ...valid, device: { ...valid.device, deviceSummary: '0'.repeat(16) } },
      { ...valid, device: { ...valid.device, keySource: 'tpm-pcp' } },
      { ...valid, device: { ...valid.device, signKeyId: 'sha256-' + '0'.repeat(64) } },
      withPublicKey(valid, alternate, 'signPublicKey'), withPublicKey(valid, alternate, 'wrapPublicKey'),
      { ...valid, proof: { ...valid.proof, algorithm: 'different-synthetic-purpose' } },
      { ...valid, proof: { ...valid.proof, signature: alternate.proof.signature } },
      syntheticRequest(1, {}, true)
    ]
    for (const invalid of mutations) expect(() => prepare(invalid)).toThrow('COMMERCIAL_REQUEST_INVALID')
    for (const table of ['commercial_intents', 'commercial_requests', 'commercial_issued'] as const)
      expect(count(table)).toBe(0)
  })

  it('keeps the canonical signed-body and both fingerprints fixed, with same-seat PSS re-sign idempotency only', () => {
    const first = syntheticRequest()
    const second = syntheticRequest()
    const a = verifyDeviceRequestV2(JSON.stringify(first))
    const b = verifyDeviceRequestV2(JSON.stringify(second, null, 2))
    const { proof: _proof, ...body } = first
    expect(a.assurance).toBe('signing-key-possession')
    expect(a.signKeyId).toBe(kidFromSpki(decodeBase64Url(first.device.signPublicKey)))
    expect(a.wrapKeyId).toBe(kidFromSpki(decodeBase64Url(first.device.wrapPublicKey)))
    expect(a.requestText).toBe(canonicalBytes(first).toString('utf8'))
    expect(a.payloadSha256).toBe(sha256(canonicalBytes(body)))
    expect(b.payloadSha256).toBe(a.payloadSha256)
    expect(b.requestSha256).not.toBe(a.requestSha256)

    ledger.approvePurchase({ ...fixtureActor, ...fixtureSeat, approvalRef: 'qa-payment-first' })
    ledger.approvePurchase({ ...fixtureActor, ...alternateSeat, approvalRef: 'qa-payment-second' })
    const certificate = fixture.certText()
    const prepare = (seat: { orderRef: string; seatRef: string }, request: DeviceRequestV2) =>
      ledger.prepareInitialIssue({ ...fixtureActor, ...seat, requestText: JSON.stringify(request), issuerCertificateText: certificate })
    const intent = prepare(fixtureSeat, first)
    expect(intent).toMatchObject({ state: 'prepared', mode: 'signed-request-v2', assurance: 'signing-key-possession', sequence: 1 })
    expect(prepare(fixtureSeat, second)).toEqual(intent)
    expect(() => prepare(alternateSeat, first)).toThrow('COMMERCIAL_REQUEST_REPLAY_CONFLICT')
    expect(() => prepare(fixtureSeat, syntheticRequest(1, { createdAt: fixtureNow + 1 }))).toThrow('COMMERCIAL_REQUEST_ID_CONFLICT')
    expect(count('commercial_intents')).toBe(1)
    expect(count('commercial_requests')).toBe(1)
    expect(count('commercial_issued')).toBe(0)
  })

  it('does not claim client time proves freshness; a bound old request still cannot move to another seat', () => {
    ledger.approvePurchase({ ...fixtureActor, ...fixtureSeat, approvalRef: 'qa-old-request-payment' })
    ledger.approvePurchase({ ...fixtureActor, ...alternateSeat, approvalRef: 'qa-second-seat-payment' })
    const old = syntheticRequest(1, { createdAt: fixtureNow - 100 * 86_400 })
    const input = { ...fixtureActor, requestText: JSON.stringify(old), issuerCertificateText: fixture.certText() }
    const intent = ledger.prepareInitialIssue({ ...input, ...fixtureSeat })
    expect(intent).toMatchObject({ state: 'prepared', assurance: 'signing-key-possession' })
    expect(ledger.prepareInitialIssue({ ...input, ...fixtureSeat })).toEqual(intent)
    expect(() => ledger.prepareInitialIssue({ ...input, ...alternateSeat })).toThrow('COMMERCIAL_REQUEST_REPLAY_CONFLICT')
    expect(count('commercial_intents')).toBe(1)
  })
})

/** Synthetic historic schema 1 with exact relevant column names and types. */
const VERSION_ONE_LAYOUT = `
PRAGMA application_id = ${0x43534c31};
PRAGMA user_version = 1;
CREATE TABLE commercial_metadata (row_id INTEGER PRIMARY KEY, root_kid TEXT NOT NULL) STRICT;
CREATE TABLE commercial_purchases (
  order_ref TEXT NOT NULL, seat_ref TEXT NOT NULL, approval_ref TEXT NOT NULL UNIQUE,
  PRIMARY KEY (order_ref,seat_ref)
) STRICT;
CREATE TABLE commercial_requests (request_id TEXT PRIMARY KEY NOT NULL, request_sha256 TEXT NOT NULL) STRICT;
CREATE TABLE commercial_intents (
  intent_id TEXT PRIMARY KEY NOT NULL, order_ref TEXT NOT NULL, seat_ref TEXT NOT NULL,
  request_id TEXT NOT NULL, sign_kid TEXT NOT NULL, wrap_kid TEXT NOT NULL,
  sequence INTEGER NOT NULL, issued_at INTEGER NOT NULL, payload_b64 TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL, certificate_json TEXT NOT NULL,
  UNIQUE (order_ref,seat_ref), UNIQUE (sign_kid,wrap_kid,sequence)
) STRICT;
CREATE TABLE commercial_issued (
  intent_id TEXT PRIMARY KEY NOT NULL, signature TEXT NOT NULL, file_bytes BLOB NOT NULL, file_sha256 TEXT NOT NULL
) STRICT;
CREATE TABLE commercial_events (
  event_seq INTEGER PRIMARY KEY, action TEXT NOT NULL, order_ref TEXT NOT NULL,
  seat_ref TEXT NOT NULL, intent_id TEXT, actor_ref TEXT NOT NULL, utc_sec INTEGER NOT NULL
) STRICT;
`
const historicalOrder = 'synthetic-schema-one'
function seedHistoricIntent(db: DatabaseSync, authority: ReturnType<typeof fixtureAuthority>, variant: number, settled: boolean) {
  const request = syntheticLegacyRequest(variant)
  const seatRef = 'historical-seat-' + variant
  const issuerCert = JSON.parse(authority.certText()) as Envelope
  const publicCert = IssuerCertPayloadSchema.parse(JSON.parse(decodeBase64Url(issuerCert.payload).toString()))
  const intentId = '33333333-3333-4333-a333-' + String(variant).padStart(12, '0')
  const issuerKid = kidFromSpki(decodeBase64Url(publicCert.publicKey))
  const document = buildLicensePayload({
    issuerCert: publicCert, request, sequence: 1, role: 'recipient', term: 'permanent',
    nowSec: fixtureNow, licenseId: intentId
  })
  const raw = canonicalBytes(document)
  const message = signingInput('license', issuerKid, raw)
  const signature = authority.signIntent(message.toString('base64url'))
  const bytes = canonicalBytes({ issuerCert, license: { kid: issuerKid, payload: raw.toString('base64url'), sig: signature } })
  const input = {
    ...fixtureActor, intentId, signature,
    expected: { payloadSha256: sha256(raw), signerKid: issuerKid, signingMessageSha256: sha256(message) }
  }
  db.prepare('INSERT INTO commercial_purchases VALUES (?,?,?)').run(historicalOrder, seatRef, 'fixture-paid-' + variant)
  db.prepare('INSERT INTO commercial_requests VALUES (?,?)').run(request.requestId, sha256(canonicalBytes(request)))
  db.prepare('INSERT INTO commercial_intents VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
    intentId, historicalOrder, seatRef, request.requestId, document.signKeyId, document.wrapKeyId,
    1, fixtureNow, raw.toString('base64url'), input.expected.payloadSha256, canonicalBytes(issuerCert).toString()
  )
  if (settled) db.prepare('INSERT INTO commercial_issued VALUES (?,?,?,?)').run(intentId, signature, bytes, sha256(bytes))
  return { input, bytes, seatRef }
}

it('migrates v1 committed output byte-for-byte and refuses new finalization of a pending v1 row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-commercial-l2-legacy-fixture-'))
  const path = join(dir, 'historic-synthetic-issuer.sqlite')
  const authority = fixtureAuthority()
  let migrated: CommercialLedger | undefined
  try {
    const old = new DatabaseSync(path)
    old.exec(VERSION_ONE_LAYOUT)
    old.prepare('INSERT INTO commercial_metadata VALUES (1,?)').run(authority.root.kid)
    const settled = seedHistoricIntent(old, authority, 1, true)
    const pending = seedHistoricIntent(old, authority, 2, false)
    old.close()
    migrated = new CommercialLedger(path, authority.root)
    expect(migrated.readIssuedBytes(settled.input.intentId).equals(settled.bytes)).toBe(true)
    expect(() => migrated!.readIssuedBytes(pending.input.intentId)).toThrow('COMMERCIAL_ISSUE_PENDING')
    expect(() => migrated!.commitSignature(pending.input)).toThrow('COMMERCIAL_REQUEST_ASSURANCE_REQUIRED')
    const request = syntheticRequest(1, { requestId: '44444444-4444-4444-a444-444444444444' })
    expect(migrated.prepareInitialIssue({
      ...fixtureActor, orderRef: historicalOrder, seatRef: settled.seatRef, requestText: JSON.stringify(request)
    })).toMatchObject({ state: 'committed', intentId: settled.input.intentId, assurance: 'legacy-unverified' })
    expect(migrated.readIssuedBytes(settled.input.intentId).equals(settled.bytes)).toBe(true)
    const inspector = new DatabaseSync(path, { readOnly: true })
    try {
      expect(inspector.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
      expect(inspector.prepare('SELECT count(*) AS n FROM commercial_issued').get()?.n).toBe(1)
      expect(inspector.prepare('SELECT request_assurance FROM commercial_intents WHERE intent_id=?').get(pending.input.intentId)?.request_assurance)
        .toBe('legacy-unverified')
    } finally { inspector.close() }
  } finally {
    migrated?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
