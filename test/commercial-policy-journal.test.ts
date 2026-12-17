/** Synthetic in-memory public authority only. No production signing, app data or network. */
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { fork, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  canonicalBytes,
  generateIssuerKey,
  issueLicense,
  signingInput,
  type IssuerCertPayload,
  commercialRevocationPolicyV2SigningInput,
  kidFromSpki,
  LICENSE_PRODUCT,
  verifyCommercialRevocationPolicyV2
} from '../packages/license-protocol/src/index'
import {
  runPolicyOperator,
  type PolicyDependencies
} from '../tools/cs-commercial-issuer/policy-command'
import { PolicyJournal } from '../tools/cs-commercial-issuer/policy-journal'

import { LicenseService } from '../src/main/security/license/service'
import { createInMemorySoftwareAdapter } from '../src/main/security/license/device/software'
import type { DeviceKeyAdapter } from '../src/main/security/license/device/adapter'

const now = 1_800_000_000
const license = 'license-revocations'
const issuer = 'issuer-revocations'
const actor = ['--actor-ref', 'synthetic-operator']
const app = fileURLToPath(new URL('../tools/cs-commercial-issuer/policy-cli.ts', import.meta.url))
const workerPath = fileURLToPath(new URL('./helpers/commercial-policy-race.mjs', import.meta.url))
const nodeFlags = ['--experimental-transform-types', '--no-warnings']
const env = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
const actorContext = { actorRef: actor[1], nowSec: now }
type Job = {
  version: 1
  product: string
  channel: string
  purpose: string
  rootKid: string
  journalId: string
  stream: string
  previousPolicySha256: string | null
  sequence: number
  policyId: string
  policySha256: string
  signingMessage: string
  signingMessageSha256: string
}
function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const key = publicKey.export({ format: 'der', type: 'spki' })
  return {
    root: { kid: kidFromSpki(key), publicKey: key.toString('base64url') },
    syntheticCertificate(issuerPublic: string) {
      const payload: IssuerCertPayload = {
        v: 1,
        certId: randomUUID(),
        subject: 'isolated-fixture',
        purpose: 'license-issue',
        capabilities: ['license.issue'],
        publicKey: issuerPublic,
        notBefore: now - 100,
        notAfter: now + 100
      }
      const bytes = canonicalBytes(payload)
      const kid = kidFromSpki(key)
      return {
        payload,
        envelope: {
          kid,
          payload: bytes.toString('base64url'),
          sig: sign(null, signingInput('issuerCert', kid, bytes), privateKey).toString('base64url')
        }
      }
    },
    receipt({ signingMessage, ...job }: Job) {
      return {
        ...job,
        signature: sign(null, Buffer.from(signingMessage, 'base64url'), privateKey).toString(
          'base64url'
        )
      }
    }
  }
}
function next(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('worker exited before receiving barrier message'))
    child.once('error', reject)
    child.once('exit', fail)
    child.once('message', (result) => {
      child.off('error', reject)
      child.off('exit', fail)
      resolve(String(result))
    })
  })
}
describe('L3c offline policy journal and detached human handoff', () => {
  let dir: string
  let file: string
  let rootFile: string
  let request: string
  let output: string
  let acceptance: string
  let reviewFile: string
  let fixture: ReturnType<typeof signer>
  let deps: PolicyDependencies
  let base: string[]
  let journalId: string
  let initArgs: string[]
  let prepareArgs: string[]
  let finalizeArgs: string[]

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'fc-policy-l3-synthetic-')))
    fixture = signer()
    deps = { approvedRootKid: fixture.root.kid, nowSec: () => now }
    file = join(dir, 'isolated.sqlite')
    rootFile = join(dir, 'root.json')
    request = join(dir, 'request.json')
    output = join(dir, 'delivery.cspolicy')
    acceptance = join(dir, 'acceptance.json')
    reviewFile = join(dir, 'review.json')
    writeFileSync(
      rootFile,
      JSON.stringify({ version: 1, environment: 'production', ...fixture.root })
    )
    base = ['--journal', file, '--root-public', rootFile]
    initArgs = ['init', ...base, ...actor, '--approval-ref', 'init-once']
    prepareArgs = ['prepare', ...base, ...actor, '--review', reviewFile, '--out', request]
    finalizeArgs = [
      'finalize',
      ...base,
      ...actor,
      '--signature-receipt',
      acceptance,
      '--out',
      output
    ]
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function init() {
    const value = runPolicyOperator(initArgs, deps)
    if (value.state !== 'initialized') throw new Error('missing journal')
    journalId = value.journalId
  }
  function review(ids: string[], stream = license, head: string | null = null, approval = 'one') {
    return {
      version: 1,
      product: LICENSE_PRODUCT,
      channel: 'commercial-offline',
      rootKid: fixture.root.kid,
      journalId,
      stream,
      previousPolicySha256: head,
      approvalRef: approval,
      addRevokedIds: [...ids].sort()
    }
  }
  function prepare(value: object, out = request): Job {
    writeFileSync(reviewFile, JSON.stringify(value))
    const result = runPolicyOperator(
      prepareArgs.map((arg) => (arg === request ? out : arg)),
      deps
    )
    expect(result.state).toBe('prepared')
    return JSON.parse(readFileSync(out, 'utf8')) as Job
  }
  function finalize(job: Job, out = output) {
    writeFileSync(acceptance, JSON.stringify(fixture.receipt(job)))
    const result = runPolicyOperator(
      finalizeArgs.map((arg) => (arg === output ? out : arg)),
      deps
    )
    expect(result).toMatchObject({ state: 'committed', policyId: job.policyId })
    return verifyCommercialRevocationPolicyV2(readFileSync(out, 'utf8'), fixture.root)
  }
  const status = (stream = license) =>
    runPolicyOperator(['status', ...base, '--stream', stream], deps)
  function exportFile(id: string, out = output) {
    return runPolicyOperator(['export', ...base, '--policy-id', id, '--out', out], deps)
  }
  function sql<T>(callback: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(file)
    try {
      return callback(db)
    } finally {
      db.close()
    }
  }
  function count() {
    return sql((db) => db.prepare('SELECT count(*) AS n FROM policy_commits').get()?.n)
  }

  it('requires explicit fresh init, cannot reset, open an unrelated database or reinterpret another root', () => {
    expect(() => status()).toThrow('COMMERCIAL_ISSUER_LEDGER_PATH_INVALID')
    expect(existsSync(file)).toBe(false)
    init()
    expect(() => init()).toThrow('POLICY_JOURNAL_EXISTS')
    expect(() => PolicyJournal.open(file, signer().root)).toThrow('POLICY_JOURNAL_IDENTITY')
    expect(status()).toMatchObject({
      state: 'status',
      sequence: 0,
      headSha256: null,
      pendingPolicyId: null,
      journalId
    })
    const other = join(dir, 'other.sqlite')
    const unrelated = new DatabaseSync(other)
    unrelated.exec('CREATE TABLE not_a_policy(id INTEGER); INSERT INTO not_a_policy VALUES (3)')
    unrelated.close()
    const before = readFileSync(other)
    expect(() => PolicyJournal.open(other, fixture.root)).toThrow('POLICY_JOURNAL_INVALID')
    expect(() =>
      runPolicyOperator(
        initArgs.map((arg) => (arg === file ? other : arg)),
        deps
      )
    ).toThrow('POLICY_JOURNAL_EXISTS')
    expect(readFileSync(other)).toEqual(before)
  })

  it('does not let the actual production command enroll a root, supply a signer, or echo private inputs', () => {
    const run = (args: string[]) =>
      spawnSync(process.execPath, [...nodeFlags, app, ...args], {
        env,
        encoding: 'utf8',
        windowsHide: true
      })
    expect(run(['--help']).status).toBe(0)
    const unpinned = run(initArgs)
    expect(unpinned.status).toBe(1)
    expect(
      unpinned.stderr
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    ).toMatchObject([
      { event: 'start', operation: 'init', phase: 'arguments' },
      {
        ok: false,
        event: 'failure',
        phase: 'authority',
        code: 'COMMERCIAL_BUILD_ROOT_NOT_APPROVED'
      }
    ])
    for (const flag of [
      '--private-key',
      '--signer',
      '--approved-root',
      '--reset',
      '--skip-verification'
    ]) {
      expect(() => runPolicyOperator([...initArgs, flag, 'NON_SECRET_QA'], deps)).toThrow(
        'COMMERCIAL_ISSUER_ARGS_INVALID'
      )
    }
    const bad = run([...initArgs, '--private-key', 'NON_SECRET_QA'])
    expect(bad.stderr).not.toMatch(/NON_SECRET_QA|synthetic-operator|root.json/)
    expect(existsSync(file)).toBe(false)
  })

  it('prepares one immutable job, signs exactly the v2 purpose bytes, saves before export and replays exactly', () => {
    init()
    const id = randomUUID()
    const job = prepare(review([id]))
    const exact = readFileSync(request)
    expect(exact.toString()).not.toMatch(/approvalRef|actorRef|synthetic-operator/)
    expect(job).toMatchObject({
      sequence: 1,
      previousPolicySha256: null,
      journalId,
      stream: license
    })
    expect(runPolicyOperator(prepareArgs, { ...deps, nowSec: () => now + 600 })).toMatchObject({
      state: 'prepared',
      output: 'unchanged'
    })
    expect(readFileSync(request)).toEqual(exact)
    expect(() => exportFile(job.policyId)).toThrow('POLICY_PENDING')
    const signed = finalize(job)
    expect(Buffer.from(job.signingMessage, 'base64url')).toEqual(
      commercialRevocationPolicyV2SigningInput(signed.payload)
    )
    expect(signed.payload.revokedIds).toEqual([id])
    expect(signed.policySha256).toBe(job.policySha256)
    expect(
      createHash('sha256').update(Buffer.from(job.signingMessage, 'base64url')).digest('hex')
    ).toBe(job.signingMessageSha256)
    const delivery = readFileSync(output)
    expect(delivery.toString()).not.toMatch(/journalId|approvalRef|actorRef|synthetic-operator/)
    expect(delivery).toEqual(
      sql((db) =>
        Buffer.from(
          db.prepare('SELECT file_bytes FROM policy_commits').get()?.file_bytes as Uint8Array
        )
      )
    )
    expect(exportFile(job.policyId)).toMatchObject({ state: 'exported', output: 'unchanged' })
    expect(runPolicyOperator(finalizeArgs, deps)).toMatchObject({
      state: 'committed',
      output: 'unchanged'
    })
    expect(runPolicyOperator(prepareArgs, deps)).toMatchObject({
      state: 'committed',
      policyId: job.policyId
    })
    expect(status()).toMatchObject({
      sequence: 1,
      pendingPolicyId: null,
      headSha256: signed.policySha256
    })
    expect(count()).toBe(1)
  })

  it('independently advances two cumulative streams and records no-op approvals without taking another sequence', () => {
    init()
    const a = randomUUID(),
      b = randomUUID(),
      c = randomUUID()
    const first = prepare(review([a]))
    const other = prepare(review([c], issuer, null, 'second'), join(dir, 'issuer.json'))
    const otherSigned = finalize(other, join(dir, 'issuer.cspolicy'))
    expect(otherSigned.payload).toMatchObject({ sequence: 1, revokedIds: [c], stream: issuer })
    const signed1 = finalize(first)
    const stale = review([b], license, null, 'third')
    writeFileSync(reviewFile, JSON.stringify(stale))
    expect(() => runPolicyOperator(prepareArgs, deps)).toThrow('POLICY_HEAD_CHANGED')
    writeFileSync(reviewFile, JSON.stringify(review([a], license, signed1.policySha256, 'noop')))
    expect(runPolicyOperator(prepareArgs, deps)).toEqual({ state: 'unchanged', sequence: 1 })
    expect(runPolicyOperator(prepareArgs, deps)).toEqual({ state: 'unchanged', sequence: 1 })
    writeFileSync(reviewFile, JSON.stringify(review([b], license, signed1.policySha256, 'noop')))
    expect(() => runPolicyOperator(prepareArgs, deps)).toThrow('POLICY_APPROVAL_CONFLICT')
    const second = prepare(
      review([b], license, signed1.policySha256, 'third'),
      join(dir, 'job2.json')
    )
    const signed2 = finalize(second, join(dir, 'next.cspolicy'))
    expect(signed2.payload).toMatchObject({
      sequence: 2,
      revokedIds: [a, b].sort(),
      stream: license
    })
    expect(status(issuer)).toMatchObject({ sequence: 1, revokedCount: 1 })
    expect(status(license)).toMatchObject({ sequence: 2, revokedCount: 2 })
    expect(exportFile(first.policyId)).toMatchObject({ output: 'unchanged' })
    expect(finalize(first).policySha256).toBe(signed1.policySha256)
    expect(status(license)).toMatchObject({ sequence: 2, headSha256: signed2.policySha256 })
    expect(count()).toBe(3)
  })

  it('fails closed on wrong domain, malformed approvals, conflicting retries or a different signable pending intent', () => {
    init()
    const id = randomUUID()
    const valid = review([id])
    for (const fields of [
      { product: 'other' },
      { channel: 'distribution' },
      { rootKid: signer().root.kid },
      { approvalRef: 'init-once' },
      { journalId: randomUUID() },
      { stream: 'license' },
      { addRevokedIds: [id, id] },
      { addRevokedIds: [] },
      { addRevokedIds: ['invalid'] },
      { sequence: 7 },
      { privateKey: 'QA' }
    ]) {
      writeFileSync(reviewFile, JSON.stringify({ ...valid, ...fields }))
      expect(() => runPolicyOperator(prepareArgs, deps)).toThrow()
    }
    writeFileSync(reviewFile, '{"version":1,' + JSON.stringify(valid).slice(1))
    expect(() => runPolicyOperator(prepareArgs, deps)).toThrow('POLICY_REVIEW_INVALID')
    writeFileSync(reviewFile, Buffer.alloc(1024 * 1024 + 1))
    expect(() => runPolicyOperator(prepareArgs, deps)).toThrow('COMMERCIAL_ISSUER_INPUT_INVALID')
    expect(status()).toMatchObject({ sequence: 0, pendingPolicyId: null })
    const job = prepare(valid)
    for (const [approval, reason] of [
      ['one', 'POLICY_APPROVAL_CONFLICT'],
      ['other', 'POLICY_PENDING']
    ]) {
      writeFileSync(reviewFile, JSON.stringify(review([randomUUID()], license, null, approval)))
      expect(() => runPolicyOperator(prepareArgs, deps)).toThrow(reason)
    }
    expect(status()).toMatchObject({ sequence: 0, pendingPolicyId: job.policyId })
    expect(count()).toBe(0)
  })

  it('verifies every receipt field and the detached signature, including on an idempotent retry', () => {
    init()
    const job = prepare(review([randomUUID()]))
    const receipt = fixture.receipt(job)
    const mismatch = [
      { signature: signer().receipt(job).signature },
      { signature: receipt.signature + '=' },
      { rootKid: signer().root.kid },
      { purpose: 'license' },
      { product: 'foreign' },
      { channel: 'dev' },
      { version: 2 },
      { stream: issuer },
      { policySha256: '1'.repeat(64) },
      { signingMessageSha256: '2'.repeat(64) },
      { previousPolicySha256: '3'.repeat(64) },
      { journalId: randomUUID() },
      { policyId: randomUUID() },
      { sequence: 2 },
      { unexpected: 'not accepted' }
    ]
    for (const fields of mismatch) {
      writeFileSync(acceptance, JSON.stringify({ ...receipt, ...fields }))
      expect(() => runPolicyOperator(finalizeArgs, deps)).toThrow()
    }
    writeFileSync(acceptance, '{"sequence":1,' + JSON.stringify(receipt).slice(1))
    expect(() => runPolicyOperator(finalizeArgs, deps)).toThrow('POLICY_RECEIPT_INVALID')
    expect(count()).toBe(0)
    expect(existsSync(output)).toBe(false)
    finalize(job)
    writeFileSync(acceptance, JSON.stringify(signer().receipt(job)))
    expect(() => runPolicyOperator(finalizeArgs, deps)).toThrow('POLICY_RECEIPT_INVALID')
    expect(count()).toBe(1)
  })

  it('survives publication faults both before and after signing without modifying existing files', () => {
    init()
    const failing = {
      ...deps,
      writeOutput: () => {
        throw new Error('synthetic disk fault')
      }
    }
    writeFileSync(reviewFile, JSON.stringify(review([randomUUID()])))
    expect(() => runPolicyOperator(prepareArgs, failing)).toThrow('COMMERCIAL_ISSUER_OUTPUT_FAILED')
    const waiting = status()
    expect(runPolicyOperator(prepareArgs, deps)).toMatchObject({
      state: 'prepared',
      output: 'written'
    })
    const job = JSON.parse(readFileSync(request, 'utf8')) as Job
    expect(waiting).toMatchObject({ pendingPolicyId: job.policyId })
    writeFileSync(acceptance, JSON.stringify(fixture.receipt(job)))
    expect(() => runPolicyOperator(finalizeArgs, failing)).toThrow(
      'COMMERCIAL_ISSUER_OUTPUT_FAILED'
    )
    expect(count()).toBe(1)
    expect(existsSync(output)).toBe(false)
    writeFileSync(output, 'existing retained data')
    expect(() => exportFile(job.policyId)).toThrow('COMMERCIAL_ISSUER_OUTPUT_CONFLICT')
    expect(readFileSync(output, 'utf8')).toBe('existing retained data')
    const recovered = join(dir, 'after-recovery.cspolicy')
    expect(exportFile(job.policyId, recovered)).toMatchObject({ output: 'written' })
    expect(
      verifyCommercialRevocationPolicyV2(readFileSync(recovered, 'utf8'), fixture.root).policySha256
    ).toBe(job.policySha256)
  })

  it('rolls back a failed journal insert and later completes the exact original approved intent', () => {
    init()
    const job = prepare(review([randomUUID()]))
    sql((db) =>
      db.exec(
        "CREATE TRIGGER simulated_disk_failure BEFORE INSERT ON policy_commits BEGIN SELECT RAISE(ABORT, 'write fault'); END"
      )
    )
    writeFileSync(acceptance, JSON.stringify(fixture.receipt(job)))
    expect(() => runPolicyOperator(finalizeArgs, deps)).toThrow('POLICY_JOURNAL_STORAGE')
    expect(count()).toBe(0)
    expect(status()).toMatchObject({ pendingPolicyId: job.policyId, sequence: 0 })
    expect(existsSync(output)).toBe(false)
    sql((db) => db.exec('DROP TRIGGER simulated_disk_failure'))
    finalize(job)
    expect(count()).toBe(1)
  })

  it('refuses altered frozen bytes, malformed signed heads and local mutation of the immutable tables', () => {
    init()
    const first = prepare(review([randomUUID()]))
    const signed = finalize(first)
    const pending = prepare(
      review([randomUUID()], license, signed.policySha256, 'two'),
      join(dir, 'two.json')
    )
    sql((db) => {
      for (const table of ['policy_identity', 'policy_reviews', 'policy_commits']) {
        expect(() => db.exec('DELETE FROM ' + table)).toThrow('POLICY_IMMUTABLE')
        expect(() => db.exec('UPDATE ' + table + " SET actor_ref='changed'")).toThrow(
          'POLICY_IMMUTABLE'
        )
      }
      // Isolated synthetic corruption after deliberately removing the fixture's write guard.
      db.exec('DROP TRIGGER policy_reviews_no_UPDATE')
      db.prepare("UPDATE policy_reviews SET job_bytes=x'3132' WHERE policy_id=?").run(
        pending.policyId
      )
    })
    writeFileSync(acceptance, JSON.stringify(fixture.receipt(pending)))
    expect(() => runPolicyOperator(finalizeArgs, deps)).toThrow('POLICY_JOURNAL_INVALID')
    expect(count()).toBe(1)
    sql((db) =>
      db.exec("DROP TRIGGER policy_commits_no_UPDATE; UPDATE policy_commits SET file_bytes=x'3132'")
    )
    expect(() => status()).toThrow('POLICY_JOURNAL_INVALID')
    expect(() => exportFile(first.policyId)).toThrow('POLICY_JOURNAL_INVALID')
  })

  it('emits only allowlisted operation stages; optional logging failures do not affect the journal', () => {
    const trace: unknown[] = []
    const recorder = {
      ...deps,
      diagnostic: (value: unknown) => {
        trace.push(value)
      }
    }
    const result = runPolicyOperator(initArgs, recorder)
    if (result.state !== 'initialized') throw new Error('initialization failed')
    journalId = result.journalId
    expect(trace).toMatchObject([
      { event: 'start', operation: 'init' },
      { event: 'success', phase: 'journal' }
    ])
    trace.length = 0
    const reviewValue = review([randomUUID()])
    writeFileSync(reviewFile, JSON.stringify(reviewValue))
    expect(() =>
      runPolicyOperator(prepareArgs, {
        ...recorder,
        writeOutput() {
          throw new Error('raw local path')
        }
      })
    ).toThrow('COMMERCIAL_ISSUER_OUTPUT_FAILED')
    expect(trace).toMatchObject([
      { event: 'start' },
      { event: 'failure', phase: 'publication', code: 'COMMERCIAL_ISSUER_OUTPUT_FAILED' }
    ])
    expect(JSON.stringify(trace)).not.toMatch(
      /synthetic|sqlite|raw local path|approvalRef|json|rootKid/
    )
    expect(JSON.stringify(trace)).not.toContain(reviewValue.addRevokedIds[0])
    expect(
      runPolicyOperator(prepareArgs, {
        ...deps,
        diagnostic() {
          throw new Error('diagnostics unavailable')
        }
      })
    ).toMatchObject({ state: 'prepared', output: 'written' })
    const job = JSON.parse(readFileSync(request, 'utf8')) as Job
    expect(status()).toMatchObject({ pendingPolicyId: job.policyId })
  })

  it('rejects overflow of the issuer stream and keeps the approved head unchanged', () => {
    init()
    const ids = Array.from({ length: 1000 }, () => randomUUID())
    const job = prepare(review(ids, issuer))
    const head = finalize(job)
    expect(status(issuer)).toMatchObject({ sequence: 1, revokedCount: 1000 })
    writeFileSync(
      reviewFile,
      JSON.stringify(review([randomUUID()], issuer, head.policySha256, 'overflow'))
    )
    expect(() => runPolicyOperator(prepareArgs, deps)).toThrow('POLICY_REVIEW_INVALID')
    expect(status(issuer)).toMatchObject({
      sequence: 1,
      pendingPolicyId: null,
      headSha256: head.policySha256
    })
    expect(count()).toBe(1)
  })

  it.each([license, issuer])(
    'applies the exact exported %s file to the paid client only after manual import, including restart',
    async (stream) => {
      init()
      // Synthetic device facade: exercises the actual recipient service, not a Windows TPM.
      const dev = createInMemorySoftwareAdapter()
      const adapter: DeviceKeyAdapter = {
        keySource: 'tpm-pcp',
        probe: () => dev.probe(),
        createDeviceKeys: () => dev.createDeviceKeys(),
        readPublicKeys: async () => ({ ...(await dev.readPublicKeys()), keySource: 'tpm-pcp' }),
        sign: (data) => dev.sign(data),
        unwrap: (data) => dev.unwrap(data),
        attestChallenge: (data) => dev.attestChallenge(data),
        destroyDeviceKeys: async () => {
          throw new Error('unexpected device mutation')
        }
      }
      await adapter.createDeviceKeys()
      const signerKey = generateIssuerKey()
      const cert = fixture.syntheticCertificate(signerKey.publicKey)
      const customer = issueLicense({
        issuer: signerKey,
        issuerCert: cert.payload,
        sequence: 1,
        role: 'recipient',
        term: 'permanent',
        nowSec: now,
        request: {
          v: 1,
          product: LICENSE_PRODUCT,
          requestId: randomUUID(),
          createdAt: now,
          device: await adapter.readPublicKeys()
        }
      })
      const client = () =>
        new LicenseService({
          adapter,
          root: fixture.root,
          storageDir: join(dir, 'customer'),
          commercialRecipientOnly: true,
          now: () => now
        })
      const live = client()
      const appData = join(dir, 'retained-project')
      writeFileSync(appData, 'retained customer work')
      expect(
        await live.importLicense(
          JSON.stringify({ issuerCert: cert.envelope, license: customer.envelope })
        )
      ).toMatchObject({ state: 'active' })
      const id = stream === license ? customer.payload.licenseId : cert.payload.certId
      const job = prepare(review([id], stream))
      finalize(job)
      expect(status(stream)).toMatchObject({ headPolicyId: job.policyId })
      expect((await live.evaluateOnBoot()).state).toBe('active')
      const imported = readFileSync(output, 'utf8')
      expect(await live.importRevocationPolicy(imported)).toEqual({ applied: true, sequence: 1 })
      expect(live.snapshot).toMatchObject({ state: 'locked', reasonCode: 'LICENSE_REVOKED' })
      const reopened = client()
      expect(await reopened.evaluateOnBoot()).toMatchObject({
        state: 'locked',
        reasonCode: 'LICENSE_REVOKED'
      })
      expect(await reopened.importRevocationPolicy(imported)).toEqual({
        applied: false,
        sequence: 1
      })
      expect(readFileSync(appData, 'utf8')).toBe('retained customer work')
    }
  )

  function worker() {
    return fork(workerPath, [], {
      execArgv: nodeFlags,
      env,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    })
  }
  async function compete(tasks: { reviewText?: string; receiptText?: string }[]) {
    const workers = tasks.map(() => worker())
    try {
      const ready = workers.map(next)
      workers.forEach((child, i) =>
        child.send({ file, actor: actorContext, root: fixture.root, ...tasks[i] })
      )
      expect(await Promise.all(ready)).toEqual(tasks.map(() => 'ready'))
      const answers = workers.map(next)
      workers.forEach((child) => child.send('go'))
      return await Promise.all(answers)
    } finally {
      workers.forEach((child) => {
        if (child.connected) child.kill()
      })
    }
  }
  it('serializes two real SQLite processes to one pending approval and one committed BLOB', async () => {
    init()
    const reviews = ['a', 'b'].map((a) => review([randomUUID()], license, null, a))
    const answers = await compete(reviews.map((r) => ({ reviewText: JSON.stringify(r) })))
    expect([...answers].sort()).toEqual(['POLICY_PENDING', 'prepared'])
    const job = prepare(reviews[answers.indexOf('prepared')])
    const receiptText = JSON.stringify(fixture.receipt(job))
    expect(await compete([{ receiptText }, { receiptText }])).toEqual(['committed', 'committed'])
    expect(count()).toBe(1)
    expect(exportFile(job.policyId)).toMatchObject({ state: 'exported', output: 'written' })
    expect(status()).toMatchObject({ sequence: 1, revokedCount: 1, pendingPolicyId: null })
  })

  it('reopens a committed result even if the issuing process exits before any publication', async () => {
    init()
    const job = prepare(review([randomUUID()]))
    const proc = worker()
    try {
      const ready = next(proc)
      proc.send({
        file,
        actor: actorContext,
        root: fixture.root,
        receiptText: JSON.stringify(fixture.receipt(job)),
        exitAfterCommit: true
      })
      expect(await ready).toBe('ready')
      const exit = new Promise<number | null>((resolve) => proc.once('exit', resolve))
      proc.send('go')
      expect(await exit).toBe(71)
      expect(count()).toBe(1)
      expect(existsSync(output)).toBe(false)
      expect(exportFile(job.policyId)).toMatchObject({ state: 'exported', output: 'written' })
      expect(
        verifyCommercialRevocationPolicyV2(readFileSync(output, 'utf8'), fixture.root).policySha256
      ).toBe(job.policySha256)
    } finally {
      if (proc.connected) proc.kill()
    }
  })
})
