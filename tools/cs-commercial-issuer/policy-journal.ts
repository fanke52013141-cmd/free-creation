/**
 * Seller-only, single-authoritative-copy journal for offline root revocations.
 * SQLite transaction ownership and predecessor verification live here. No signing,
 * license issuance, application IPC, network, dynamic commands or private-key inputs.
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  canonicalBytes,
  decodeBase64Url,
  parseStrictJson
} from '../../packages/license-protocol/src/canonical.ts'
import {
  assertCommercialRevocationPolicyRoot,
  COMMERCIAL_REVOCATION_POLICY_V2_CHANNEL,
  CommercialRevocationStreamV2Schema,
  verifyCommercialRevocationPolicyV2,
  type CommercialRevocationStreamV2,
  type VerifiedCommercialRevocationPolicyV2
} from '../../packages/license-protocol/src/commercial-policy-v2.ts'
import {
  FILE_SIZE_LIMITS,
  Base64UrlSchema,
  Hex64Schema,
  KidSchema,
  LICENSE_PRODUCT,
  UtcSecondsSchema,
  UuidSchema,
  type TrustedRoot
} from '../../packages/license-protocol/src/types.ts'
import {
  buildCommercialRevocationDraft,
  verifyCommercialRevocationDraftSignature,
  type CommercialRevocationDraftHead,
  type FrozenCommercialRevocationDraft
} from '../cs-issuer/commercial-revocation-draft.ts'
import { requireLedgerPath } from './files.ts'

const APPLICATION_ID = 0x43535032 // CSP2, not the license issuer or the desktop database
const VERSION = 1
const channel = COMMERCIAL_REVOCATION_POLICY_V2_CHANNEL
const uuid = UuidSchema.refine((id) => id === id.toLowerCase())
const ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/)
const actor = z.strictObject({ actorRef: ref, nowSec: UtcSecondsSchema })
const scope = {
  version: z.literal(1),
  product: z.literal(LICENSE_PRODUCT),
  channel: z.literal(channel),
  rootKid: KidSchema,
  journalId: uuid,
  stream: CommercialRevocationStreamV2Schema,
  previousPolicySha256: Hex64Schema.nullable()
}
const reviewSchema = z
  .strictObject({
    ...scope,
    approvalRef: ref,
    addRevokedIds: z.array(uuid).min(1).max(10_000)
  })
  .refine(({ addRevokedIds: ids }) => ids.every((id, i) => !i || ids[i - 1] < id))
const receiptSchema = z.strictObject({
  ...scope,
  purpose: z.literal('commercialRevocationV2'),
  policyId: uuid,
  sequence: z.number().int().positive(),
  signingMessageSha256: Hex64Schema,
  policySha256: Hex64Schema,
  signature: Base64UrlSchema.length(86)
})
type Review = z.infer<typeof reviewSchema>
type Receipt = z.infer<typeof receiptSchema>
type Actor = z.infer<typeof actor>
type Committed = {
  state: 'committed'
  policyId: string
  sequence: number
  policySha256: string
  fileSha256: string
}
type Prepared = { state: 'prepared'; policyId: string; sequence: number; bytes: Buffer }
type JournalStatus = {
  state: 'status'
  journalId: string
  stream: CommercialRevocationStreamV2
  rootKid: string
  product: typeof LICENSE_PRODUCT
  channel: typeof channel
  sequence: number
  headSha256: string | null
  headPolicyId: string | null
  revokedCount: number
  pendingPolicyId: string | null
}
type Delivered = Committed & { bytes: Buffer }
type Preparation =
  Prepared | (Committed & { bytes?: never }) | { state: 'unchanged'; sequence: number }
export type PolicyResult =
  | { state: 'initialized'; journalId: string }
  | JournalStatus
  | Exclude<Preparation, Prepared>
  | ((
      Omit<Prepared, 'bytes'> | (Omit<Committed, 'state'> & { state: 'committed' | 'exported' })
    ) & { output: 'written' | 'unchanged' })
type Snapshot = { head?: VerifiedCommercialRevocationPolicyV2; pending?: string }
type Intent = {
  approval_ref: string
  review_bytes: Uint8Array
  stream: CommercialRevocationStreamV2
  issued_at: number
  sequence: number
  policy_id: string
  job_bytes: Uint8Array
}
type Commit = {
  policy_id: string
  file_bytes: Uint8Array
  file_sha256: string
}
type JournalCode =
  | 'POLICY_JOURNAL_EXISTS'
  | 'POLICY_JOURNAL_INVALID'
  | 'POLICY_JOURNAL_BUSY'
  | 'POLICY_JOURNAL_IDENTITY'
  | 'POLICY_JOURNAL_STORAGE'
  | 'POLICY_ACTOR_INVALID'
  | 'POLICY_REVIEW_INVALID'
  | 'POLICY_APPROVAL_CONFLICT'
  | 'POLICY_HEAD_CHANGED'
  | 'POLICY_PENDING'
  | 'POLICY_NOT_FOUND'
  | 'POLICY_RECEIPT_INVALID'
export class PolicyJournalError extends Error {
  constructor(readonly code: JournalCode) {
    super(code)
  }
}
function fail(code: JournalCode): never {
  throw new PolicyJournalError(code)
}
function checked<T>(schema: z.ZodType<T>, value: unknown, code: JournalCode): T {
  const result = schema.safeParse(value)
  if (!result.success) fail(code)
  return result.data
}
function readJson<T>(schema: z.ZodType<T>, text: string, code: JournalCode): T {
  try {
    parseStrictJson(text) // reject duplicate fields before native own-property validation
    return checked(schema, JSON.parse(text) as unknown, code)
  } catch {
    return fail(code)
  }
}
function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function storage(error: unknown): never {
  if (error instanceof PolicyJournalError) throw error
  const n = (error as { errcode?: number })?.errcode
  if (typeof n === 'number' && [5, 6].includes(n & 255)) fail('POLICY_JOURNAL_BUSY')
  return fail('POLICY_JOURNAL_STORAGE')
}
function signedHead(head?: VerifiedCommercialRevocationPolicyV2): CommercialRevocationDraftHead {
  return head
    ? {
        kind: 'previous-reviewed-policy' as const,
        policyText: head.policyText,
        policySha256: head.policySha256
      }
    : { kind: 'new-reviewed-stream' as const }
}
function binding(
  draft: FrozenCommercialRevocationDraft,
  journalId: string
): Omit<Receipt, 'signature'> {
  const { product, channel, rootKid, policyId, stream, sequence } = draft.payload
  return {
    version: 1,
    purpose: 'commercialRevocationV2',
    product,
    channel,
    rootKid,
    journalId,
    stream,
    sequence,
    policyId,
    previousPolicySha256: draft.previousPolicySha256,
    policySha256: draft.policySha256,
    signingMessageSha256: draft.signingMessageSha256
  } as const
}
function jobBytes(draft: FrozenCommercialRevocationDraft, journalId: string): Buffer {
  return canonicalBytes({ ...binding(draft, journalId), signingMessage: draft.signingMessage })
}

const tables = ['policy_identity', 'policy_reviews', 'policy_commits'] as const
const schema = `
  PRAGMA application_id = ${APPLICATION_ID};
  PRAGMA user_version = ${VERSION};
  CREATE TABLE policy_identity (
    id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
    journal_id TEXT NOT NULL, root_kid TEXT NOT NULL, product TEXT NOT NULL, channel TEXT NOT NULL,
    actor_ref TEXT NOT NULL, approval_ref TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE policy_reviews (
    approval_ref TEXT NOT NULL PRIMARY KEY,
    actor_ref TEXT NOT NULL, review_bytes BLOB NOT NULL,
    stream TEXT NOT NULL CHECK(stream IN ('license-revocations', 'issuer-revocations')),
    issued_at INTEGER NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0),
    policy_id TEXT UNIQUE, job_bytes BLOB,
    CHECK ((policy_id IS NULL) = (job_bytes IS NULL))
  ) STRICT;
  CREATE UNIQUE INDEX one_draft_per_sequence ON policy_reviews(stream, sequence)
    WHERE policy_id IS NOT NULL;
  CREATE TABLE policy_commits (
    policy_id TEXT NOT NULL PRIMARY KEY REFERENCES policy_reviews(policy_id),
    actor_ref TEXT NOT NULL, committed_at INTEGER NOT NULL,
    file_bytes BLOB NOT NULL, file_sha256 TEXT NOT NULL
  ) STRICT;
  ${tables
    .flatMap((name) =>
      ['UPDATE', 'DELETE'].map(
        (verb) => `
    CREATE TRIGGER ${name}_no_${verb} BEFORE ${verb} ON ${name}
    BEGIN SELECT RAISE(ABORT, 'POLICY_IMMUTABLE'); END;`
      )
    )
    .join('\n')}
`

/** Only the separately reviewed, pinned public key may be supplied by the CLI. */
export class PolicyJournal {
  private readonly db: DatabaseSync
  private readonly root: TrustedRoot
  private readonly journalId: string
  private readonly initApprovalRef: string

  private constructor(
    path: string,
    trustedRoot: TrustedRoot,
    initial?: Actor & { approvalRef: string }
  ) {
    this.root = Object.freeze({ kid: trustedRoot.kid, publicKey: trustedRoot.publicKey })
    assertCommercialRevocationPolicyRoot(this.root)
    const file = requireLedgerPath(path, !!initial)
    if (initial) {
      checked(actor.extend({ approvalRef: ref }), initial, 'POLICY_ACTOR_INVALID')
      // O_EXCL: even an empty, corrupt or foreign file must never be reclaimed as a new stream.
      try {
        closeSync(openSync(file, 'wx', 0o600))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('POLICY_JOURNAL_EXISTS')
        storage(error)
      }
    }
    this.db = new DatabaseSync(file)
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;
        PRAGMA recursive_triggers = ON; PRAGMA synchronous = FULL;
      `)
      if (initial) {
        this.transaction(() => {
          this.db.exec(schema)
          this.db
            .prepare('INSERT INTO policy_identity VALUES(1, ?, ?, ?, ?, ?, ?, ?)')
            .run(
              randomUUID(),
              this.root.kid,
              LICENSE_PRODUCT,
              channel,
              initial.actorRef,
              initial.approvalRef,
              initial.nowSec
            )
        })
      }
      const identity = this.verifyIdentity()
      this.journalId = identity.journalId
      this.initApprovalRef = identity.approvalRef
    } catch (error) {
      this.db.close()
      storage(error)
    }
  }

  static initialize(
    path: string,
    root: TrustedRoot,
    initial: Actor & { approvalRef: string }
  ): { state: 'initialized'; journalId: string } {
    if (!initial) fail('POLICY_ACTOR_INVALID')
    const db = new PolicyJournal(path, root, initial)
    try {
      return { state: 'initialized' as const, journalId: db.journalId }
    } finally {
      db.close()
    }
  }

  static open(path: string, root: TrustedRoot): PolicyJournal {
    return new PolicyJournal(path, root)
  }
  close(): void {
    this.db.close()
  }

  private verifyIdentity(): { journalId: string; approvalRef: string } {
    const db = this.db
    if (
      db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID ||
      db.prepare('PRAGMA user_version').get()?.user_version !== VERSION
    )
      fail('POLICY_JOURNAL_INVALID')
    const row = db.prepare('SELECT * FROM policy_identity WHERE id = 1').get()
    if (
      !row ||
      row.root_kid !== this.root.kid ||
      row.product !== LICENSE_PRODUCT ||
      row.channel !== channel
    )
      fail('POLICY_JOURNAL_IDENTITY')
    return {
      journalId: checked(uuid, row.journal_id, 'POLICY_JOURNAL_INVALID'),
      approvalRef: checked(ref, row.approval_ref, 'POLICY_JOURNAL_INVALID')
    }
  }

  private transaction<T>(action: () => T): T {
    try {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        // Check the identity under our reservation even for long-lived operator processes.
        if (this.journalId) {
          const identity = this.verifyIdentity()
          if (
            identity.journalId !== this.journalId ||
            identity.approvalRef !== this.initApprovalRef
          )
            fail('POLICY_JOURNAL_IDENTITY')
        }
        const result = action()
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          /* never replace the original failure */
        }
        throw error
      }
    } catch (error) {
      return storage(error)
    }
  }

  private scope(review: Review): void {
    if (review.journalId !== this.journalId || review.rootKid !== this.root.kid)
      fail('POLICY_JOURNAL_IDENTITY')
  }

  private committed(
    stream: CommercialRevocationStreamV2,
    sequence: number
  ): { signed: VerifiedCommercialRevocationPolicyV2; bytes: Buffer; fileSha256: string } {
    const row = this.db
      .prepare(
        `
      SELECT c.policy_id, c.file_bytes, c.file_sha256
      FROM policy_commits c JOIN policy_reviews r ON c.policy_id=r.policy_id
      WHERE r.stream=? AND r.sequence=?`
      )
      .get(stream, sequence) as unknown as Commit | undefined
    if (!row) fail('POLICY_JOURNAL_INVALID')
    try {
      const bytes = Buffer.from(row.file_bytes)
      const signed = verifyCommercialRevocationPolicyV2(bytes.toString('utf8'), this.root)
      if (
        hash(bytes) !== row.file_sha256 ||
        !Buffer.from(signed.policyText).equals(bytes) ||
        signed.payload.stream !== stream ||
        signed.payload.sequence !== sequence ||
        signed.payload.policyId !== row.policy_id
      )
        fail('POLICY_JOURNAL_INVALID')
      return { signed, bytes, fileSha256: row.file_sha256 }
    } catch {
      return fail('POLICY_JOURNAL_INVALID')
    }
  }

  /** Never take a caller-supplied prior policy or allow multiple signable jobs for one stream. */
  private snapshot(stream: CommercialRevocationStreamV2): Snapshot {
    const row = this.db
      .prepare(
        `
      SELECT count(*) AS drafts, count(c.policy_id) AS commits,
        coalesce(max(r.sequence),0) AS latest,
        max(CASE WHEN c.policy_id IS NULL THEN r.sequence END) AS waiting_seq,
        max(CASE WHEN c.policy_id IS NULL THEN r.policy_id END) AS waiting_id
      FROM policy_reviews r LEFT JOIN policy_commits c ON r.policy_id=c.policy_id
      WHERE r.stream=? AND r.policy_id IS NOT NULL`
      )
      .get(stream)!
    const { drafts, commits, latest, waiting_seq: pendingSeq, waiting_id: pending } = row
    if (
      typeof drafts !== 'number' ||
      typeof commits !== 'number' ||
      drafts !== latest ||
      (commits !== drafts && (commits + 1 !== drafts || pendingSeq !== drafts))
    )
      fail('POLICY_JOURNAL_INVALID')
    return {
      ...(commits ? { head: this.committed(stream, commits).signed } : {}),
      ...(pending ? { pending: checked(uuid, pending, 'POLICY_JOURNAL_INVALID') } : {})
    }
  }

  status(rawStream: string): JournalStatus {
    const stream = checked(CommercialRevocationStreamV2Schema, rawStream, 'POLICY_REVIEW_INVALID')
    return this.transaction(() => {
      const { head, pending } = this.snapshot(stream)
      return {
        state: 'status' as const,
        journalId: this.journalId,
        stream,
        rootKid: this.root.kid,
        product: LICENSE_PRODUCT,
        channel,
        sequence: head?.payload.sequence ?? 0,
        headSha256: head?.policySha256 ?? null,
        headPolicyId: head?.payload.policyId ?? null,
        revokedCount: head?.payload.revokedIds.length ?? 0,
        pendingPolicyId: pending ?? null
      }
    })
  }
  private frozen(row: Intent): FrozenCommercialRevocationDraft {
    try {
      const text = Buffer.from(row.review_bytes).toString('utf8')
      const review = readJson(reviewSchema, text, 'POLICY_JOURNAL_INVALID')
      this.scope(review)
      const previous =
        row.sequence === 1 ? undefined : this.committed(row.stream, row.sequence - 1).signed
      if (
        review.approvalRef !== row.approval_ref ||
        review.stream !== row.stream ||
        review.previousPolicySha256 !== (previous?.policySha256 ?? null) ||
        !canonicalBytes(review).equals(row.review_bytes)
      )
        fail('POLICY_JOURNAL_INVALID')
      const draft = buildCommercialRevocationDraft(
        {
          stream: review.stream,
          approvalRef: review.approvalRef,
          addRevokedIds: review.addRevokedIds,
          issuedAt: row.issued_at,
          policyId: row.policy_id
        },
        signedHead(previous),
        this.root
      )
      if (
        draft.state !== 'draft' ||
        draft.payload.sequence !== row.sequence ||
        !jobBytes(draft, this.journalId).equals(row.job_bytes)
      )
        fail('POLICY_JOURNAL_INVALID')
      return draft
    } catch {
      return fail('POLICY_JOURNAL_INVALID')
    }
  }

  private intent(policyId: string): Intent {
    const row = this.db
      .prepare('SELECT * FROM policy_reviews WHERE policy_id=?')
      .get(policyId) as unknown as Intent | undefined
    if (!row) fail('POLICY_NOT_FOUND')
    return row
  }

  private issued(row: Intent, draft: FrozenCommercialRevocationDraft): Delivered {
    const { signed, bytes, fileSha256 } = this.committed(row.stream, row.sequence)
    if (signed.policySha256 !== draft.policySha256) fail('POLICY_JOURNAL_INVALID')
    return {
      state: 'committed' as const,
      policyId: row.policy_id,
      sequence: row.sequence,
      policySha256: draft.policySha256,
      fileSha256,
      bytes
    }
  }

  prepare(reviewText: string, by: Actor): Preparation {
    checked(actor, by, 'POLICY_ACTOR_INVALID')
    if (Buffer.byteLength(reviewText) > FILE_SIZE_LIMITS.policy) fail('POLICY_REVIEW_INVALID')
    const review = readJson(reviewSchema, reviewText, 'POLICY_REVIEW_INVALID')
    this.scope(review)
    const reviewed = canonicalBytes(review)
    const { stream, approvalRef, addRevokedIds } = review
    if (approvalRef === this.initApprovalRef) fail('POLICY_APPROVAL_CONFLICT')
    return this.transaction(() => {
      const previous = this.db
        .prepare('SELECT * FROM policy_reviews WHERE approval_ref=?')
        .get(approvalRef) as unknown as Intent | undefined
      const { head, pending } = this.snapshot(stream)
      if (previous) {
        if (!reviewed.equals(previous.review_bytes)) fail('POLICY_APPROVAL_CONFLICT')
        if (previous.policy_id === null)
          return { state: 'unchanged' as const, sequence: previous.sequence }
        const draft = this.frozen(previous)
        if (pending !== previous.policy_id) {
          const issued = this.issued(previous, draft)
          return {
            state: issued.state,
            policyId: issued.policyId,
            sequence: issued.sequence,
            policySha256: issued.policySha256,
            fileSha256: issued.fileSha256
          }
        }
        return {
          state: 'prepared' as const,
          policyId: previous.policy_id,
          sequence: previous.sequence,
          bytes: Buffer.from(previous.job_bytes)
        }
      }
      if (pending) fail('POLICY_PENDING')
      if (review.previousPolicySha256 !== (head?.policySha256 ?? null)) fail('POLICY_HEAD_CHANGED')
      let next: ReturnType<typeof buildCommercialRevocationDraft>
      try {
        next = buildCommercialRevocationDraft(
          {
            stream,
            approvalRef,
            addRevokedIds,
            issuedAt: by.nowSec,
            policyId: randomUUID()
          },
          signedHead(head),
          this.root
        )
      } catch {
        return fail('POLICY_REVIEW_INVALID')
      }
      const insert = this.db.prepare(`
        INSERT INTO policy_reviews
          (approval_ref,actor_ref,review_bytes,stream,issued_at,sequence,policy_id,job_bytes)
        VALUES (?,?,?,?,?,?,?,?)`)
      if (next.state === 'unchanged') {
        insert.run(approvalRef, by.actorRef, reviewed, stream, by.nowSec, next.sequence, null, null)
        return { state: 'unchanged' as const, sequence: next.sequence }
      }
      const { policyId, sequence } = next.payload
      const bytes = jobBytes(next, this.journalId)
      insert.run(approvalRef, by.actorRef, reviewed, stream, by.nowSec, sequence, policyId, bytes)
      return { state: 'prepared' as const, policyId, sequence, bytes }
    })
  }

  finalize(receiptText: string, by: Actor): Delivered {
    checked(actor, by, 'POLICY_ACTOR_INVALID')
    if (Buffer.byteLength(receiptText) > 8192) fail('POLICY_RECEIPT_INVALID')
    const receipt = readJson(receiptSchema, receiptText, 'POLICY_RECEIPT_INVALID')
    return this.transaction(() => {
      const row = this.intent(receipt.policyId)
      const snapshot = this.snapshot(row.stream)
      const draft = this.frozen(row)
      const customer = this.checkSignature(receipt, draft)
      if (snapshot.pending !== receipt.policyId) {
        const issued = this.issued(row, draft)
        if (!issued.bytes.equals(customer)) fail('POLICY_RECEIPT_INVALID')
        return issued
      }
      if (
        (snapshot.head?.policySha256 ?? null) !== draft.previousPolicySha256 ||
        (snapshot.head?.payload.sequence ?? 0) + 1 !== row.sequence
      )
        fail('POLICY_HEAD_CHANGED')
      this.db
        .prepare(
          `
        INSERT INTO policy_commits(policy_id,actor_ref,committed_at,file_bytes,file_sha256)
        VALUES(?,?,?,?,?)`
        )
        .run(row.policy_id, by.actorRef, by.nowSec, customer, hash(customer))
      return this.issued(row, draft)
    })
  }

  private checkSignature(receipt: Receipt, draft: FrozenCommercialRevocationDraft): Buffer {
    const { signature, ...received } = receipt
    try {
      if (
        !canonicalBytes(received).equals(canonicalBytes(binding(draft, this.journalId))) ||
        decodeBase64Url(signature).length !== 64
      )
        fail('POLICY_RECEIPT_INVALID')
      const signed = verifyCommercialRevocationDraftSignature(draft, receipt, this.root)
      return Buffer.from(signed.policyText, 'utf8')
    } catch {
      return fail('POLICY_RECEIPT_INVALID')
    }
  }

  export(policyId: string): Delivered {
    checked(uuid, policyId, 'POLICY_REVIEW_INVALID')
    return this.transaction(() => {
      const row = this.intent(policyId)
      if (this.snapshot(row.stream).pending === policyId) fail('POLICY_PENDING')
      return this.issued(row, this.frozen(row))
    })
  }
}
