/**
 * Offline commercial issuance ledger. This is an operator-side library, not an app service.
 * It has no private-key, hardware adapter, payment provider, network or command execution API.
 */
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { DatabaseSync } from 'node:sqlite'
import {
  buildLicensePayload,
  canonicalBytes,
  decodeBase64Url,
  DEVICE_REQUEST_V2_ASSURANCE,
  EnvelopeSchema,
  FILE_SIZE_LIMITS,
  IssuerCertPayloadSchema,
  kidFromSpki,
  LicensePayloadSchema,
  LicenseProtocolError,
  parseFileJson,
  signingInput,
  UtcSecondsSchema,
  UuidSchema,
  verifyEnvelope,
  verifyWithPurpose,
  verifyDeviceRequestV2,
  type VerifiedDeviceRequestV2,
  type Envelope,
  type IssuerCertPayload,
  type TrustedRoot
} from '../../packages/license-protocol/src/index.ts'
import {
  requireAvailableCommercialIssuance,
  resolveCommercialIssuerTrustProfile,
  type CommercialIssuerTrustProfile
} from './commercial-trust-profile.ts'

export type CommercialLedgerCode =
  | 'COMMERCIAL_LEDGER_FORMAT_INVALID'
  | 'COMMERCIAL_LEDGER_ROOT_MISMATCH'
  | 'COMMERCIAL_LEDGER_BUSY'
  | 'COMMERCIAL_LEDGER_DATA_INVALID'
  | 'COMMERCIAL_INPUT_INVALID'
  | 'COMMERCIAL_PURCHASE_REQUIRED'
  | 'COMMERCIAL_PURCHASE_CONFLICT'
  | 'COMMERCIAL_DEVICE_UNSUPPORTED'
  | 'COMMERCIAL_REQUEST_INVALID'
  | 'COMMERCIAL_REQUEST_ASSURANCE_REQUIRED'
  | 'COMMERCIAL_REQUEST_REPLAY_CONFLICT'
  | 'COMMERCIAL_REQUEST_ID_CONFLICT'
  | 'COMMERCIAL_SEAT_ALREADY_BOUND'
  | 'COMMERCIAL_ISSUER_CERT_INVALID'
  | 'COMMERCIAL_ISSUE_NOT_FOUND'
  | 'COMMERCIAL_ISSUE_PENDING'
  | 'COMMERCIAL_SIGNATURE_INVALID'
  | 'COMMERCIAL_FINALIZATION_CONFLICT'

export class CommercialLedgerError extends Error {
  constructor(readonly code: CommercialLedgerCode) {
    super(code)
    this.name = 'CommercialLedgerError'
  }
}

const APPLICATION_ID = 0x43534c31 // CSL1, deliberately not the desktop project database.
const SCHEMA_VERSION = 2
const OPAQUE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const SHA256 = /^[a-f0-9]{64}$/
const KEY_ID = /^sha256-[a-f0-9]{64}$/

const ASSURANCE_COLUMN = `
  request_assurance TEXT NOT NULL CHECK (request_assurance IN ('legacy-unverified', 'signing-key-possession'))
`
const MIGRATION_ASSURANCE_COLUMN = ASSURANCE_COLUMN.replace('NOT NULL', "NOT NULL DEFAULT 'legacy-unverified'")
const PROOF_DIGEST_COLUMN = `
  request_proof_sha256 TEXT CHECK (
    (request_assurance = 'legacy-unverified' AND request_proof_sha256 IS NULL)
    OR (request_assurance = 'signing-key-possession' AND request_proof_sha256 IS NOT NULL
      AND length(request_proof_sha256) = 64 AND request_proof_sha256 NOT GLOB '*[^0-9a-f]*')
  )
`
const REQUEST_BINDING_SCHEMA = `
CREATE TABLE commercial_request_bindings (
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES commercial_requests(request_id),
  order_ref TEXT NOT NULL,
  seat_ref TEXT NOT NULL,
  FOREIGN KEY (order_ref, seat_ref) REFERENCES commercial_purchases(order_ref, seat_ref)
) STRICT;
CREATE TRIGGER commercial_request_binding_no_update BEFORE UPDATE ON commercial_request_bindings
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_REQUEST_BINDING'); END;
CREATE TRIGGER commercial_request_binding_no_delete BEFORE DELETE ON commercial_request_bindings
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_REQUEST_BINDING'); END;
`
const SCHEMA = `
CREATE TABLE commercial_metadata (
  row_id INTEGER PRIMARY KEY CHECK (row_id = 1),
  root_kid TEXT NOT NULL
) STRICT;
CREATE TABLE commercial_purchases (
  order_ref TEXT NOT NULL,
  seat_ref TEXT NOT NULL,
  approval_ref TEXT UNIQUE NOT NULL,
  PRIMARY KEY (order_ref, seat_ref)
) STRICT;
CREATE TABLE commercial_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  request_sha256 TEXT NOT NULL
) STRICT;
CREATE TABLE commercial_intents (
  intent_id TEXT PRIMARY KEY NOT NULL,
  order_ref TEXT NOT NULL,
  seat_ref TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES commercial_requests(request_id),
  sign_kid TEXT NOT NULL,
  wrap_kid TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  issued_at INTEGER NOT NULL,
  payload_b64 TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  certificate_json TEXT NOT NULL,
  ${ASSURANCE_COLUMN},
  ${PROOF_DIGEST_COLUMN},
  UNIQUE (order_ref, seat_ref),
  UNIQUE (sign_kid, wrap_kid, sequence),
  FOREIGN KEY (order_ref, seat_ref) REFERENCES commercial_purchases(order_ref, seat_ref)
) STRICT;
CREATE TABLE commercial_issued (
  intent_id TEXT PRIMARY KEY NOT NULL REFERENCES commercial_intents(intent_id),
  signature TEXT NOT NULL,
  file_bytes BLOB NOT NULL,
  file_sha256 TEXT NOT NULL
) STRICT;
CREATE TABLE commercial_events (
  event_seq INTEGER PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('purchase-approved', 'issue-prepared', 'issue-committed')),
  order_ref TEXT NOT NULL,
  seat_ref TEXT NOT NULL,
  intent_id TEXT REFERENCES commercial_intents(intent_id),
  actor_ref TEXT NOT NULL,
  utc_sec INTEGER NOT NULL,
  FOREIGN KEY (order_ref, seat_ref) REFERENCES commercial_purchases(order_ref, seat_ref)
) STRICT;
${REQUEST_BINDING_SCHEMA}
CREATE TRIGGER commercial_intent_no_update BEFORE UPDATE ON commercial_intents
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_INTENT'); END;
CREATE TRIGGER commercial_intent_no_delete BEFORE DELETE ON commercial_intents
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_INTENT'); END;
CREATE TRIGGER commercial_issue_no_update BEFORE UPDATE ON commercial_issued
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_ISSUE'); END;
CREATE TRIGGER commercial_issue_no_delete BEFORE DELETE ON commercial_issued
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_ISSUE'); END;
CREATE TRIGGER commercial_event_no_update BEFORE UPDATE ON commercial_events
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_EVENT'); END;
CREATE TRIGGER commercial_event_no_delete BEFORE DELETE ON commercial_events
  BEGIN SELECT RAISE(ABORT, 'COMMERCIAL_IMMUTABLE_EVENT'); END;
`

interface Actor {
  /** Identifier from the operator environment, not an authentication mechanism in this library. */
  actorRef: string
  nowSec: number
}

interface Seat {
  /** Opaque local references, never passed to the client or signer as customer data. */
  orderRef: string
  seatRef: string
}

interface IntentRow {
  intent_id: string
  order_ref: string
  seat_ref: string
  request_id: string
  sign_kid: string
  wrap_kid: string
  sequence: number
  issued_at: number
  payload_b64: string
  payload_sha256: string
  certificate_json: string
  request_assurance: CommercialRequestAssurance
  request_proof_sha256: string | null
}

interface IssuedRow {
  signature: string
  file_bytes: Uint8Array
  file_sha256: string
}

interface ReceiptBase {
  /** Equal to the immutable v1 license ID. */
  intentId: string
  sequence: number
  payloadSha256: string
}

export interface CommercialSigningBinding {
  payloadSha256: string
  signerKid: string
  signingMessageSha256: string
}

export type CommercialRequestAssurance = 'legacy-unverified' | typeof DEVICE_REQUEST_V2_ASSURANCE

export interface CommercialPreparedIssue extends ReceiptBase, CommercialSigningBinding {
  state: 'prepared'
  mode: 'signed-request-v2'
  assurance: typeof DEVICE_REQUEST_V2_ASSURANCE
  /** Exact v1 signable bytes, including the purpose discriminator, encoded as base64url. */
  signingMessage: string
}

export interface CommercialCommittedIssue extends ReceiptBase {
  state: 'committed'
  fileSha256: string
  assurance: CommercialRequestAssurance
}

export type CommercialIssueReceipt = CommercialPreparedIssue | CommercialCommittedIssue

function fail(code: CommercialLedgerCode): never {
  throw new CommercialLedgerError(code)
}

function digest(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function requireRef(value: string): void {
  if (typeof value !== 'string' || !OPAQUE_REF.test(value)) fail('COMMERCIAL_INPUT_INVALID')
}

function requireActor(input: Actor): void {
  requireRef(input.actorRef)
  if (!UtcSecondsSchema.safeParse(input.nowSec).success) fail('COMMERCIAL_INPUT_INVALID')
}

function requireSeat(input: Seat): void {
  requireRef(input.orderRef)
  requireRef(input.seatRef)
}

function requireIntentId(value: string): void {
  if (!UuidSchema.safeParse(value).success) fail('COMMERCIAL_INPUT_INVALID')
}

function checkedIssuerSpki(value: string): Buffer {
  if (value.length > 128) throw new Error('SPKI exceeds limit')
  const der = decodeBase64Url(value)
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(der)) {
    throw new Error('SPKI does not match required algorithm')
  }
  return der
}

function readSignedRequest(text: string): VerifiedDeviceRequestV2 {
  try {
    return verifyDeviceRequestV2(text)
  } catch (error) {
    if (error instanceof LicenseProtocolError && error.code === 'VERSION_UNSUPPORTED') {
      fail('COMMERCIAL_REQUEST_ASSURANCE_REQUIRED')
    }
    fail('COMMERCIAL_REQUEST_INVALID')
  }
}

function issuanceAssurance(intent: IntentRow): CommercialRequestAssurance {
  if (intent.request_assurance === 'legacy-unverified' && intent.request_proof_sha256 === null) {
    return 'legacy-unverified'
  }
  if (
    intent.request_assurance === DEVICE_REQUEST_V2_ASSURANCE &&
    typeof intent.request_proof_sha256 === 'string' &&
    SHA256.test(intent.request_proof_sha256)
  ) {
    return DEVICE_REQUEST_V2_ASSURANCE
  }
  return fail('COMMERCIAL_LEDGER_DATA_INVALID')
}

function requireSignedIntent(intent: IntentRow): void {
  if (issuanceAssurance(intent) !== DEVICE_REQUEST_V2_ASSURANCE) {
    fail('COMMERCIAL_REQUEST_ASSURANCE_REQUIRED')
  }
}

function verifyCertificate(text: string, root: TrustedRoot): {
  envelope: Envelope
  cert: IssuerCertPayload
  signerKid: string
  canonicalText: string
} {
  try {
    const envelope = EnvelopeSchema.parse(parseFileJson(text, FILE_SIZE_LIMITS.license, '签发证书'))
    if (envelope.kid !== root.kid) fail('COMMERCIAL_ISSUER_CERT_INVALID')
    const cert = verifyEnvelope({
      envelope,
      purpose: 'issuerCert',
      schema: IssuerCertPayloadSchema,
      signerPublicKey: root.publicKey,
      maxPayloadBytes: FILE_SIZE_LIMITS.license,
      label: '签发证书'
    })
    const signerKid = kidFromSpki(checkedIssuerSpki(cert.publicKey))
    if (
      signerKid === root.kid ||
      cert.capabilities.length !== 1 ||
      cert.capabilities[0] !== 'license.issue' ||
      !canonicalBytes(cert).equals(decodeBase64Url(envelope.payload))
    ) {
      fail('COMMERCIAL_ISSUER_CERT_INVALID')
    }
    return { envelope, cert, signerKid, canonicalText: canonicalBytes(envelope).toString('utf8') }
  } catch {
    fail('COMMERCIAL_ISSUER_CERT_INVALID')
  }
}

function requireCertValidAt(cert: IssuerCertPayload, nowSec: number): void {
  if (nowSec < cert.notBefore || nowSec > cert.notAfter) fail('COMMERCIAL_ISSUER_CERT_INVALID')
}

/**
 * The caller must come from a controlled offline operator environment and supply an
 * independently approved root. No production root is provisioned by this library.
 */
export class CommercialLedger {
  private readonly db: DatabaseSync
  private readonly root: TrustedRoot
  private readonly trustProfile: CommercialIssuerTrustProfile

  constructor(path: string, approvedRoot: TrustedRoot, requestedTrustProfile?: CommercialIssuerTrustProfile) {
    this.trustProfile = resolveCommercialIssuerTrustProfile(requestedTrustProfile)
    try {
      if (kidFromSpki(checkedIssuerSpki(approvedRoot.publicKey)) !== approvedRoot.kid) {
        fail('COMMERCIAL_LEDGER_ROOT_MISMATCH')
      }
    } catch {
      fail('COMMERCIAL_LEDGER_ROOT_MISMATCH')
    }
    this.root = { kid: approvedRoot.kid, publicKey: approvedRoot.publicKey }
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;')
      this.write(() => this.ensureSchema())
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  /** Operator attestation of a purchase already verified outside this tool. */
  approvePurchase(input: Actor & Seat & { approvalRef: string }): { replayed: boolean } {
    requireActor(input)
    requireSeat(input)
    requireRef(input.approvalRef)
    return this.write(() => {
      const purchase = this.findPurchase(input)
      if (purchase) {
        if (purchase.approval_ref !== input.approvalRef) fail('COMMERCIAL_PURCHASE_CONFLICT')
        return { replayed: true }
      }
      if (this.db.prepare(`
        SELECT 1 FROM commercial_purchases WHERE approval_ref = ?
      `).get(input.approvalRef)) {
        fail('COMMERCIAL_PURCHASE_CONFLICT')
      }
      this.db.prepare(`
        INSERT INTO commercial_purchases (order_ref, seat_ref, approval_ref) VALUES (?, ?, ?)
      `).run(input.orderRef, input.seatRef, input.approvalRef)
      this.event('purchase-approved', input)
      return { replayed: false }
    })
  }

  /** Initial perpetual recipient issuance only; a verified signed request is required. */
  prepareInitialIssue(input: Actor & Seat & {
    requestText: string
    /** v1 issuer certificate envelope (public). Required only when preparing a new intent. */
    issuerCertificateText?: string
  }): CommercialIssueReceipt {
    requireAvailableCommercialIssuance(this.trustProfile)
    requireActor(input)
    requireSeat(input)
    const request = readSignedRequest(input.requestText)
    return this.write(() => {
      if (!this.findPurchase(input)) fail('COMMERCIAL_PURCHASE_REQUIRED')
      const recorded = this.db.prepare(`
        SELECT request_sha256 FROM commercial_requests WHERE request_id = ?
      `).get(request.request.requestId)
      if (recorded && recorded.request_sha256 !== request.payloadSha256) {
        fail('COMMERCIAL_REQUEST_ID_CONFLICT')
      }
      const existing = this.db.prepare(`
        SELECT * FROM commercial_intents WHERE order_ref = ? AND seat_ref = ?
      `).get(input.orderRef, input.seatRef) as unknown as IntentRow | undefined
      if (existing && (existing.sign_kid !== request.signKeyId || existing.wrap_kid !== request.wrapKeyId)) {
        fail('COMMERCIAL_SEAT_ALREADY_BOUND')
      }
      if (!recorded) {
        this.db.prepare(`
          INSERT INTO commercial_requests (request_id, request_sha256) VALUES (?, ?)
        `).run(request.request.requestId, request.payloadSha256)
      }
      // A valid captured request can only be reused for its original purchase seat;
      // client nonce and clock do not attest freshness for a first-time request.
      const binding = this.db.prepare(`
        SELECT order_ref, seat_ref FROM commercial_request_bindings WHERE request_id = ?
      `).get(request.request.requestId)
      if (binding && (binding.order_ref !== input.orderRef || binding.seat_ref !== input.seatRef)) {
        fail('COMMERCIAL_REQUEST_REPLAY_CONFLICT')
      }
      if (!binding) {
        this.db.prepare(`
          INSERT INTO commercial_request_bindings (request_id, order_ref, seat_ref) VALUES (?, ?, ?)
        `).run(request.request.requestId, input.orderRef, input.seatRef)
      }
      if (existing) return this.receipt(existing)

      const certificate = verifyCertificate(input.issuerCertificateText ?? '', this.root)
      requireCertValidAt(certificate.cert, input.nowSec)
      const previous = this.db.prepare(`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM commercial_intents
        WHERE sign_kid = ? AND wrap_kid = ?
      `).get(request.signKeyId, request.wrapKeyId)
      const sequence = Number(previous?.sequence) + 1
      if (!Number.isSafeInteger(sequence) || sequence < 1) fail('COMMERCIAL_LEDGER_DATA_INVALID')

      const intentId = randomUUID()
      const payload = buildLicensePayload({
        issuerCert: certificate.cert,
        request: request.request,
        sequence,
        role: 'recipient',
        term: 'permanent',
        nowSec: input.nowSec,
        licenseId: intentId
      })
      const bytes = canonicalBytes(payload)
      const intent: IntentRow = {
        intent_id: intentId,
        order_ref: input.orderRef,
        seat_ref: input.seatRef,
        request_id: request.request.requestId,
        sign_kid: request.signKeyId,
        wrap_kid: request.wrapKeyId,
        sequence,
        issued_at: input.nowSec,
        payload_b64: bytes.toString('base64url'),
        payload_sha256: digest(bytes),
        certificate_json: certificate.canonicalText,
        request_assurance: request.assurance,
        request_proof_sha256: request.requestSha256
      }
      this.db.prepare(`
        INSERT INTO commercial_intents
        (intent_id, order_ref, seat_ref, request_id, sign_kid, wrap_kid, sequence, issued_at,
         payload_b64, payload_sha256, certificate_json, request_assurance, request_proof_sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        intent.intent_id, intent.order_ref, intent.seat_ref, intent.request_id, intent.sign_kid,
        intent.wrap_kid, intent.sequence, intent.issued_at, intent.payload_b64,
        intent.payload_sha256, intent.certificate_json, intent.request_assurance,
        intent.request_proof_sha256
      )
      this.event('issue-prepared', input, intentId)
      return this.receipt(intent)
    })
  }

  /**
   * Signing itself is outside SQLite and may happen more than once.
   * Only one verified immutable issuance can be submitted; no signing or network call in the lock.
   */
  commitSignature(input: Actor & {
    intentId: string
    signature: string
    expected: CommercialSigningBinding
  }): CommercialCommittedIssue {
    requireAvailableCommercialIssuance(this.trustProfile)
    requireActor(input)
    requireIntentId(input.intentId)
    if (typeof input.signature !== 'string' || !SIGNATURE.test(input.signature)) {
      fail('COMMERCIAL_SIGNATURE_INVALID')
    }
    if (
      !input.expected ||
      typeof input.expected.payloadSha256 !== 'string' ||
      typeof input.expected.signerKid !== 'string' ||
      typeof input.expected.signingMessageSha256 !== 'string' ||
      !SHA256.test(input.expected.payloadSha256) ||
      !KEY_ID.test(input.expected.signerKid) ||
      !SHA256.test(input.expected.signingMessageSha256)
    ) {
      fail('COMMERCIAL_INPUT_INVALID')
    }
    return this.write(() => {
      const intent = this.requireIntent(input.intentId)
      requireSignedIntent(intent)
      const { envelope, cert, signerKid } = verifyCertificate(intent.certificate_json, this.root)
      requireCertValidAt(cert, intent.issued_at)
      const payloadBytes = this.checkedPayload(intent)
      if (
        intent.payload_sha256 !== input.expected.payloadSha256 ||
        signerKid !== input.expected.signerKid ||
        digest(signingInput('license', signerKid, payloadBytes)) !== input.expected.signingMessageSha256
      ) {
        fail('COMMERCIAL_FINALIZATION_CONFLICT')
      }
      const issued = this.findIssued(intent.intent_id)
      if (issued) {
        if (issued.signature !== input.signature) fail('COMMERCIAL_FINALIZATION_CONFLICT')
        return this.committedReceipt(intent, issued)
      }
      requireCertValidAt(cert, input.nowSec)
      if (input.nowSec < intent.issued_at) fail('COMMERCIAL_INPUT_INVALID')
      if (!verifyWithPurpose({
        purpose: 'license', kid: signerKid, publicKey: cert.publicKey,
        payloadBytes, sig: input.signature
      })) {
        fail('COMMERCIAL_SIGNATURE_INVALID')
      }

      const file = canonicalBytes({
        issuerCert: envelope,
        license: { kid: signerKid, payload: intent.payload_b64, sig: input.signature }
      })
      const issuedRow: IssuedRow = {
        signature: input.signature, file_bytes: file, file_sha256: digest(file)
      }
      this.db.prepare(`
        INSERT INTO commercial_issued (intent_id, signature, file_bytes, file_sha256)
          VALUES (?, ?, ?, ?)
      `).run(intent.intent_id, issuedRow.signature, issuedRow.file_bytes, issuedRow.file_sha256)
      this.event('issue-committed', {
        ...input, orderRef: intent.order_ref, seatRef: intent.seat_ref
      }, intent.intent_id)
      return this.committedReceipt(intent, issuedRow)
    })
  }

  readIssuedBytes(intentId: string): Buffer {
    requireIntentId(intentId)
    this.requireIntent(intentId)
    const issued = this.findIssued(intentId)
    if (!issued) fail('COMMERCIAL_ISSUE_PENDING')
    return this.checkedFile(issued)
  }

  private ensureSchema(): void {
    const applicationId = this.db.prepare('PRAGMA application_id').get()?.application_id
    const schemaVersion = this.db.prepare('PRAGMA user_version').get()?.user_version
    if (applicationId === 0 && schemaVersion === 0) {
      const existing = this.db.prepare(`
        SELECT COUNT(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'
      `).get()?.n
      if (existing !== 0) fail('COMMERCIAL_LEDGER_FORMAT_INVALID')
      this.db.exec(SCHEMA)
      this.db.prepare('INSERT INTO commercial_metadata (row_id, root_kid) VALUES (1, ?)').run(this.root.kid)
      this.db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`)
      return
    }
    if (applicationId !== APPLICATION_ID || (schemaVersion !== 1 && schemaVersion !== SCHEMA_VERSION)) {
      fail('COMMERCIAL_LEDGER_FORMAT_INVALID')
    }
    const meta = this.db.prepare('SELECT root_kid FROM commercial_metadata WHERE row_id = 1').get()
    if (meta?.root_kid !== this.root.kid) fail('COMMERCIAL_LEDGER_ROOT_MISMATCH')
    if (schemaVersion === 1) {
      // Historical immutable rows get an explicit unverified default. Never
      // rewrite existing license bytes or infer a signature from stored IDs.
      this.db.exec(`
        ALTER TABLE commercial_intents ADD COLUMN ${MIGRATION_ASSURANCE_COLUMN};
        ALTER TABLE commercial_intents ADD COLUMN ${PROOF_DIGEST_COLUMN};
        ${REQUEST_BINDING_SCHEMA}
        PRAGMA user_version = ${SCHEMA_VERSION};
      `)
    }
  }

  private write<T>(operation: () => T): T {
    let began = false
    try {
      this.db.exec('BEGIN IMMEDIATE')
      began = true
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (began) {
        try { this.db.exec('ROLLBACK') } catch { /* SQLite may already have rolled back. */ }
      }
      const sqliteCode = (error as { errcode?: number } | null)?.errcode
      if (typeof sqliteCode === 'number' && ((sqliteCode & 255) === 5 || (sqliteCode & 255) === 6)) {
        fail('COMMERCIAL_LEDGER_BUSY')
      }
      throw error
    }
  }

  private findPurchase(seat: Seat): { approval_ref: string } | undefined {
    return this.db.prepare(`
      SELECT approval_ref FROM commercial_purchases WHERE order_ref = ? AND seat_ref = ?
    `).get(seat.orderRef, seat.seatRef) as { approval_ref: string } | undefined
  }

  private requireIntent(intentId: string): IntentRow {
    const row = this.db.prepare('SELECT * FROM commercial_intents WHERE intent_id = ?')
      .get(intentId) as unknown as IntentRow | undefined
    if (!row) fail('COMMERCIAL_ISSUE_NOT_FOUND')
    return row
  }

  private findIssued(intentId: string): IssuedRow | undefined {
    return this.db.prepare('SELECT * FROM commercial_issued WHERE intent_id = ?')
      .get(intentId) as unknown as IssuedRow | undefined
  }

  private receipt(intent: IntentRow): CommercialIssueReceipt {
    const issued = this.findIssued(intent.intent_id)
    if (issued) return this.committedReceipt(intent, issued)
    requireSignedIntent(intent)
    const { cert, signerKid } = verifyCertificate(intent.certificate_json, this.root)
    requireCertValidAt(cert, intent.issued_at)
    const message = signingInput('license', signerKid, this.checkedPayload(intent))
    return {
      state: 'prepared',
      mode: 'signed-request-v2',
      assurance: DEVICE_REQUEST_V2_ASSURANCE,
      intentId: intent.intent_id,
      sequence: intent.sequence,
      payloadSha256: intent.payload_sha256,
      signerKid,
      signingMessage: message.toString('base64url'),
      signingMessageSha256: digest(message)
    }
  }

  private committedReceipt(intent: IntentRow, issued: IssuedRow): CommercialCommittedIssue {
    this.checkedFile(issued)
    return {
      state: 'committed',
      intentId: intent.intent_id,
      sequence: intent.sequence,
      payloadSha256: intent.payload_sha256,
      fileSha256: issued.file_sha256,
      assurance: issuanceAssurance(intent)
    }
  }

  private checkedPayload(intent: IntentRow): Buffer {
    try {
      const bytes = decodeBase64Url(intent.payload_b64)
      const payload = LicensePayloadSchema.parse(parseFileJson(
        bytes.toString('utf8'), FILE_SIZE_LIMITS.license, '冻结授权'
      ))
      if (
        !canonicalBytes(payload).equals(bytes) ||
        digest(bytes) !== intent.payload_sha256 ||
        payload.licenseId !== intent.intent_id ||
        payload.sequence !== intent.sequence ||
        payload.signKeyId !== intent.sign_kid ||
        payload.wrapKeyId !== intent.wrap_kid ||
        payload.issuedAt !== intent.issued_at ||
        payload.term !== 'permanent' ||
        payload.capabilities.length !== 1 ||
        payload.capabilities[0] !== 'app.run'
      ) {
        fail('COMMERCIAL_LEDGER_DATA_INVALID')
      }
      return bytes
    } catch {
      fail('COMMERCIAL_LEDGER_DATA_INVALID')
    }
  }

  private checkedFile(row: IssuedRow): Buffer {
    const bytes = Buffer.from(row.file_bytes)
    if (!bytes.length || bytes.length > FILE_SIZE_LIMITS.license || digest(bytes) !== row.file_sha256) {
      fail('COMMERCIAL_LEDGER_DATA_INVALID')
    }
    return bytes
  }

  private event(
    action: 'purchase-approved' | 'issue-prepared' | 'issue-committed',
    input: Actor & Seat,
    intentId?: string
  ): void {
    this.db.prepare(`
      INSERT INTO commercial_events (action, order_ref, seat_ref, intent_id, actor_ref, utc_sec)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(action, input.orderRef, input.seatRef, intentId ?? null, input.actorRef, input.nowSec)
  }
}
