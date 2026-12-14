import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ModelRuntime,
  type ProviderValidationRequest,
  type ProviderValidationFinding
} from '@free-creation/model-runtime'
import type { ModelOperation } from '@free-creation/model-contracts'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import {
  cliMediaCapabilities,
  cliMediaEntry,
  DREAMINA_CATALOG_ORIGIN,
  type CliMediaProtocol
} from '../src/shared/cli-media-catalog'
import { VIDU_BASE_URL } from '../src/shared/vidu-cli'

function barrier(): { wait: Promise<void>; open: () => void } {
  let open!: () => void
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

function runtime(
  host: SqliteModelHost,
  protocol: CliMediaProtocol,
  validate: (request: ProviderValidationRequest) => Promise<ProviderValidationFinding>
): ModelRuntime {
  const service = new ModelRuntime({
    ports: {
      configuration: host,
      validations: host,
      secrets: { readSecret: async () => null, readSecretForRequest: async () => 'offline-token' },
      tasks: host,
      artifacts: host
    }
  })
  service.register({ id: protocol, supports: () => true, validate })
  return service
}

const testId = (protocol: CliMediaProtocol): string =>
  protocol === 'dreamina-cli' ? '5.0' : 'vidu-image-3.2_image_2_6_fast'

function model(protocol: CliMediaProtocol, conn: string, id = 'definition-' + conn) {
  const modelId = testId(protocol)
  return {
    id,
    connectionId: conn,
    modelId,
    name: id,
    capabilities: cliMediaCapabilities(cliMediaEntry(protocol, modelId)!)
  }
}

const primary = ['account-a', 'definition-account-a', 'image.generate'] as const
let dir: string
let db: Database.Database
let peerDb: Database.Database
let host: SqliteModelHost
let peer: SqliteModelHost
function lockCount(): number {
  return (
    db
      .prepare(
        "SELECT count(*) AS size FROM process_locks WHERE resource LIKE 'cli-model-validation:%'"
      )
      .get() as { size: number }
  ).size
}
async function seed(protocol: CliMediaProtocol, account = 'account-a'): Promise<void> {
  await host.saveConnection({
    id: account,
    name: account,
    protocol,
    baseUrl: protocol === 'dreamina-cli' ? DREAMINA_CATALOG_ORIGIN : VIDU_BASE_URL
  })
  host.saveModel(model(protocol, account))
}
const verified = { status: 'verified', message: 'synthetic fixture validated' } as const

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fc-cli-validation-'))
  const file = join(dir, 'fixture.db')
  db = new Database(file)
  db.pragma('journal_mode = WAL')
  migrateDatabase(db)
  peerDb = new Database(file)
  host = new SqliteModelHost(db)
  peer = new SqliteModelHost(peerDb)
})
afterEach(() => {
  peerDb.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe.each(['dreamina-cli', 'vidu-cli'] as const)(
  '%s paid verification admission',
  (protocol) => {
    it('allows one simulated submit across independent SQLite handles; second call does not steal the receipt', async () => {
      await seed(protocol)
      const submitted = barrier()
      const download = barrier()
      let writes = 0
      const service = runtime(host, protocol, async (request) => {
        expect(request.admissionToken).toBeTruthy()
        await request.beforeSubmit?.()
        if (protocol === 'dreamina-cli') {
          expect(host.claimDreaminaAccount(...primary, 'a'.repeat(64), 'wrong-owner')).toBe(false)
          expect(
            host.claimDreaminaAccount(...primary, 'a'.repeat(64), request.admissionToken)
          ).toBe(true)
          await request.beforeSubmit?.()
        }
        writes++
        request.recordAccepted?.('original-01')
        submitted.open()
        await download.wait
        return verified
      })
      const other = runtime(peer, protocol, async () => {
        writes++
        return verified
      })
      const first = service.validateModel(...primary)
      await submitted.wait
      const during = await peer.getValidation(...primary)
      expect(during).toMatchObject({
        status: 'validating',
        message: expect.stringContaining('original-01')
      })
      expect(lockCount()).toBe(1)
      expect(await other.validateModel(...primary)).toMatchObject({
        status: 'validating',
        message: expect.stringContaining('未重复提交')
      })
      expect(await peer.getValidation(...primary)).toEqual(during)
      expect(writes).toBe(1)
      download.open()
      await expect(first).resolves.toMatchObject(verified)
      expect(await peer.getValidation(...primary)).toMatchObject(verified)
      expect(lockCount()).toBe(0)
    })

    it('keeps connections and operations independent', async () => {
      await seed(protocol)
      await seed(protocol, 'account-b')
      const each = barrier()
      const done = barrier()
      const keyOf = (conn: string, operation: ModelOperation): string => conn + ':' + operation
      const writes = new Set<string>()
      const validate = async (request: ProviderValidationRequest) => {
        await request.beforeSubmit?.()
        writes.add(keyOf(request.connection.id, request.operation))
        if (writes.size === 3) each.open()
        await done.wait
        return verified
      }
      const service = runtime(host, protocol, validate)
      const other = runtime(peer, protocol, validate)
      const pending = [
        service.validateModel(...primary),
        other.validateModel(primary[0], primary[1], 'image.edit'),
        other.validateModel('account-b', 'definition-account-b', 'image.generate')
      ]
      await each.wait
      expect(lockCount()).toBe(3)
      expect(writes).toEqual(
        new Set(['account-a:image.generate', 'account-a:image.edit', 'account-b:image.generate'])
      )
      done.open()
      for (const result of await Promise.all(pending)) expect(result).toMatchObject(verified)
      expect(lockCount()).toBe(0)
    })

    it('releases pre-submit cancellation without counting a supplier write', async () => {
      await seed(protocol)
      const preparing = barrier()
      const allowNext = barrier()
      let writes = 0
      const service = runtime(host, protocol, async (request) => {
        preparing.open()
        await allowNext.wait
        await request.beforeSubmit?.()
        writes++
        return verified
      })
      const controller = new AbortController()
      const pending = service.validateModel(...primary, controller.signal)
      await preparing.wait
      controller.abort(new Error('offline cancellation before submit'))
      allowNext.open()
      expect(await pending).toMatchObject({ status: 'failed' })
      expect(writes).toBe(0)
      expect(lockCount()).toBe(0)
      await expect(service.validateModel(...primary)).resolves.toMatchObject(verified)
      expect(writes).toBe(1)
    })
  }
)

it('keeps an accepted ID for failed download and never automatically submits again', async () => {
  const protocol = 'vidu-cli'
  await seed(protocol)
  let writes = 0
  const service = runtime(host, protocol, async (request) => {
    await request.beforeSubmit?.()
    writes++
    request.recordAccepted?.('paid-offline-22')
    throw new Error('synthetic temporarily invalid output')
  })
  const result = await service.validateModel(...primary)
  expect(result).toMatchObject({
    status: 'failed',
    message: expect.stringContaining('paid-offline-22')
  })
  expect(await peer.getValidation(...primary)).toMatchObject({
    status: 'failed',
    message: result.message
  })
  expect(writes).toBe(1)
  expect(lockCount()).toBe(0)
})

it('stopping the wait after acceptance keeps the original ID and does not resend', async () => {
  const protocol = 'dreamina-cli'
  await seed(protocol)
  const accepted = barrier()
  const finish = barrier()
  let writes = 0
  const first = runtime(host, protocol, async (request) => {
    await request.beforeSubmit?.()
    writes++
    request.recordAccepted?.('already-accepted-42')
    accepted.open()
    await finish.wait
    request.signal?.throwIfAborted()
    return verified
  })
  const another = runtime(peer, protocol, async () => {
    writes++
    return verified
  })
  const controller = new AbortController()
  const running = first.validateModel(...primary, controller.signal)
  await accepted.wait
  controller.abort(new Error('offline stopped waiting'))
  expect(await another.validateModel(...primary)).toMatchObject({ status: 'validating' })
  finish.open()
  expect(await running).toMatchObject({
    status: 'failed',
    message: expect.stringContaining('already-accepted-42')
  })
  expect(await peer.getValidation(...primary)).toMatchObject({
    status: 'failed',
    message: expect.stringContaining('already-accepted-42')
  })
  expect(writes).toBe(1)
  expect(lockCount()).toBe(0)
})

it('keeps the old lock after redefining the exact same upstream model, but fences its send', async () => {
  const protocol = 'dreamina-cli'
  await seed(protocol)
  const entered = barrier()
  const go = barrier()
  let writes = 0
  const service = runtime(host, protocol, async (request) => {
    entered.open()
    await go.wait
    await request.beforeSubmit?.()
    writes++
    return verified
  })
  const original = service.validateModel(...primary)
  await entered.wait
  peer.deleteModel(primary[1])
  const replacement = peer.saveModel(model(protocol, primary[0], 'new-local-definition'))
  const next = runtime(peer, protocol, async (request) => {
    await request.beforeSubmit?.()
    writes++
    return verified
  })
  expect(await next.validateModel(primary[0], replacement.id, primary[2])).toMatchObject({
    status: 'validating'
  })
  expect(writes).toBe(0)
  go.open()
  expect(await original).toMatchObject({ status: 'failed' })
  expect(writes).toBe(0)
  expect(lockCount()).toBe(0)
  expect(await next.validateModel(primary[0], replacement.id, primary[2])).toMatchObject(verified)
  expect(writes).toBe(1)
})

it('safely clears only confirmed dead process ownership before a new explicit verification', async () => {
  const protocol = 'vidu-cli'
  await seed(protocol)
  const exitedPid = 12345
  const resource =
    'cli-model-validation:' + JSON.stringify([primary[0], testId(protocol), primary[2]])
  db.prepare('INSERT INTO process_locks (resource,token,pid) VALUES (?,?,?)').run(
    resource,
    'offline-exited-owner',
    exitedPid
  )
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect([pid, signal]).toEqual([exitedPid, 0])
    throw Object.assign(new Error('offline fixture owner exited'), { code: 'ESRCH' })
  })
  let count = 0
  const next = runtime(peer, protocol, async (request) => {
    await request.beforeSubmit?.()
    count++
    return verified
  })
  expect(await next.validateModel(...primary)).toMatchObject(verified)
  expect(count).toBe(1)
  expect(lockCount()).toBe(0)
})
