import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startLocalAccessServer } from '../src/main/agent-access/server'
import { LocalAccessLifecycle } from '../src/main/agent-access/server-lifecycle'
import { closeDb, getDb } from '../src/main/store/db'
import { acquireProcessLock } from '../src/main/store/process-lock'

// Exercise the real SQLite lock, lifecycle, and descriptor filesystem. The listener
// is a failure-injection boundary, NOT a successful native CLI/MCP transport test.
const binding = vi.hoisted(() => ({ create: vi.fn(), settle: vi.fn() }))
vi.mock('electron', () => ({ app: undefined }))
vi.mock('node:net', async (original) => ({
  ...(await original<typeof import('node:net')>()),
  createServer: binding.create
}))
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  chmodSync: vi.fn()
}))
vi.mock('../src/main/agent-access/runs', async (original) => ({
  ...(await original<typeof import('../src/main/agent-access/runs')>()),
  settleOrphanedExternalRuns: binding.settle
}))
// ACL behavior itself is covered separately in windows-descriptor-acl.test.ts.
vi.mock('../src/main/agent-access/windows-descriptor-acl', async (original) => ({
  ...(await original<typeof import('../src/main/agent-access/windows-descriptor-acl')>()),
  writeWindowsDescriptor: (path: string, payload: string) =>
    writeFileSync(path, payload, { flag: 'wx' })
}))

let root: string
let directory: string
let descriptor: string
const resource = 'local-agent-access-server'
const start = (dataDirectory = root, settleOrphanedRuns = false) =>
  startLocalAccessServer({
    dataDirectory,
    appVersion: 'test',
    activeProjectId: () => null,
    settleOrphanedRuns
  })
const held = () => getDb().prepare('SELECT pid FROM process_locks WHERE resource=?').get(resource)
function listener(onListen?: (endpoint: string) => void, failure?: Error) {
  const socket = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn() })
  const server = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    listen: vi.fn((endpoint: string, ready: () => void): void => {
      onListen?.(endpoint)
      if (failure) return queueMicrotask(() => server.emit('error', failure))
      binding.create.mock.calls.at(-1)![0](socket)
      ready()
    })
  })
  binding.create.mockReturnValueOnce(server)
  return { server, socket }
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'local-agent-startup-'))
  vi.stubEnv('CANVAS_DATA_DIR', root)
  directory = join(root, 'agent-access')
  descriptor = join(directory, 'connection.json')
  binding.create.mockReset()
  binding.settle.mockReset().mockReturnValue([])
})
afterEach(() => {
  closeDb()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('local Agent startup rollback', () => {
  it('releases the SQLite lock after path resolution fails before binding', async () => {
    await expect(start(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(binding.create).not.toHaveBeenCalled()
    expect(held()).toBeUndefined()
    acquireProcessLock(resource).release()
  })

  it('does not strand a live process lock when orphan settlement fails', async () => {
    const fault = new Error('settle failure')
    binding.settle.mockImplementationOnce(() => {
      throw fault
    })
    await expect(start(root, true)).rejects.toBe(fault)
    expect(binding.create).not.toHaveBeenCalled()
    expect(held()).toBeUndefined()
    acquireProcessLock(resource).release()
  })

  it('does not replace a listen error with a listener-close error or leave an owner', async () => {
    const fault = Object.assign(new Error('private diagnostic'), {
      code: 'EPERM',
      syscall: 'listen'
    })
    const { server } = listener(undefined, fault)
    server.close.mockImplementationOnce(() => {
      throw new Error('close failure')
    })
    await expect(start()).rejects.toBe(fault)
    expect(held()).toBeUndefined()
    expect(readdirSync(directory)).toEqual([])
  })

  it.each(['EPERM', 'EACCES'])(
    'reports %s on listen without private data and allows retry',
    async (code) => {
      const fault = Object.assign(new Error('private diagnostic'), {
        code,
        syscall: 'listen',
        path: root
      })
      listener(undefined, fault)
      const report = vi.fn()
      const lifecycle = new LocalAccessLifecycle(() => start(), report)
      await lifecycle.enable()
      expect(report.mock.calls).toEqual([
        [false, { phase: 'listen', code: 'ACCESS_LISTEN_DENIED' }]
      ])
      expect(held()).toBeUndefined()
      expect(existsSync(descriptor)).toBe(false)
      listener()
      await lifecycle.enable()
      expect(report.mock.calls[1]).toEqual([true])
      expect(existsSync(descriptor)).toBe(true)
      lifecycle.disable()
      expect(held()).toBeUndefined()
      expect(existsSync(descriptor)).toBe(false)
    }
  )

  it('does not misclassify unrelated filesystem denials as listen failures', async () => {
    const report = vi.fn()
    const lifecycle = new LocalAccessLifecycle(async () => {
      throw Object.assign(new Error('private diagnostic'), { code: 'EPERM', syscall: 'open' })
    }, report)
    await lifecycle.enable()
    expect(report.mock.calls).toEqual([[false]])
  })

  it('does not remove a temporary file it did not create or a prior descriptor', async () => {
    mkdirSync(directory)
    writeFileSync(descriptor, 'prior owner')
    let collision = ''
    const { server, socket } = listener((endpoint) => {
      const id = /([0-9a-f-]{36})(?:\.sock)?$/.exec(endpoint)![1]
      collision = join(directory, id + '.tmp')
      writeFileSync(collision, 'not ours')
    })
    await expect(start()).rejects.toMatchObject({ code: 'EEXIST' })
    expect(readFileSync(collision, 'utf8')).toBe('not ours')
    expect(readFileSync(descriptor, 'utf8')).toBe('prior owner')
    expect(held()).toBeUndefined()
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect(server.close).toHaveBeenCalledOnce()
  })

  it('closes accepted sockets and removes its temporary file if publication fails', async () => {
    mkdirSync(descriptor, { recursive: true })
    writeFileSync(join(descriptor, 'protected'), 'keep')
    const { server, socket } = listener()
    await expect(start()).rejects.toBeInstanceOf(Error)
    expect(held()).toBeUndefined()
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect(server.close).toHaveBeenCalledOnce()
    expect(readdirSync(directory)).toEqual(['connection.json'])
    expect(readFileSync(join(descriptor, 'protected'), 'utf8')).toBe('keep')
  })

  it('does not release an existing owner or delete another published instance', async () => {
    listener()
    const first = await start()
    const bytes = readFileSync(descriptor)
    await expect(start()).rejects.toThrow()
    expect(binding.create).toHaveBeenCalledOnce()
    expect(held()).toEqual({ pid: process.pid })
    expect(readFileSync(descriptor)).toEqual(bytes)
    writeFileSync(descriptor, JSON.stringify({ instanceId: 'other' }))
    first.close()
    expect(held()).toBeUndefined()
    expect(JSON.parse(readFileSync(descriptor, 'utf8')).instanceId).toBe('other')
  })
})
