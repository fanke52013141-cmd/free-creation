import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const t = vi.hoisted(() => ({ connect: vi.fn(), file: vi.fn(), realpath: vi.fn(), handshakes: [] as unknown[] }))
vi.mock('node:net', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:net')>(), createConnection: t.connect
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    realpath: (...args: unknown[]) => {
      t.realpath(args[0])
      return Reflect.apply(fs.realpath, undefined, args)
    },
    open: (...args: unknown[]) => {
      t.file(args[0])
      return Reflect.apply(fs.open, undefined, args)
    }
  }
})

const instance = '11111111-1111-4111-a111-111111111111'
const otherInstance = '22222222-2222-4222-a222-222222222222'
const storeId = '33333333-3333-4333-a333-333333333333'
const requestId = '44444444-4444-4444-a444-444444444444'
const token = '1'.repeat(64)
const callers = ['cli', 'mcp-a13b51a1ef0b9f52']
const request = { input: {}, requestId }
const common = { instanceId: instance, dataStoreId: storeId, token, appVersion: 'test-fixture', pid: 1 }

function transportDouble(): EventEmitter {
  const socket = new EventEmitter()
  Object.assign(socket, {
    setTimeout: vi.fn(), destroy: vi.fn(),
    write(text: string) {
      const handshake = JSON.parse(text) as { request: { operationId: string; requestId: string } }
      t.handshakes.push(handshake)
      queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify({
        apiVersion: 1, requestId: handshake.request.requestId, operationId: handshake.request.operationId,
        traceId: 'fixture', status: 'completed', data: { fixture: true }
      }) + '\n')))
    }
  })
  queueMicrotask(() => socket.emit('connect'))
  return socket
}

describe('L3 independent paid CLI/MCP common host path with no-network connector double', () => {
  let appData: string
  let paid: string
  let old: string
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    t.handshakes.length = 0
    t.connect.mockImplementation(transportDouble)
    appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'fc-l3-agent-path-')))
    paid = join(appData, 'canvas-studio-commercial-offline', 'data')
    old = join(appData, 'original-edition')
    vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', true)
    vi.stubGlobal('__CANVAS_DISTRIBUTION__', false)
    vi.stubGlobal('__CANVAS_OWNER__', false)
    vi.stubEnv('APPDATA', appData)
    vi.stubEnv('CANVAS_DATA_DIR', old)
  })
  afterEach(() => {
    vi.doUnmock('node:path')
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(appData, { recursive: true, force: true })
  })

  function writeDescriptor(folder: string, descriptor: unknown): void {
    const dir = join(folder, 'agent-access')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'connection.json'), JSON.stringify(descriptor))
  }
  async function paidFixture() {
    const { commercialLocalEndpoint } = await import('../src/shared/agent-access/connection')
    return { apiVersion: 2, profile: 'commercial-offline', ...common, endpoint: commercialLocalEndpoint(instance) }
  }

  it.each(callers)('%s rejects a different or alias user-data path before any descriptor/transport access', async (caller) => {
    writeDescriptor(old, { apiVersion: 1, ...common, endpoint: 'fixture-old-endpoint' })
    mkdirSync(paid, { recursive: true })
    const alias = join(appData, 'alias')
    symlinkSync(paid, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const { callLocalOperation, defaultDataDirectory } = await import('../src/local-agent/client')
    expect(defaultDataDirectory()).toBe(paid)
    for (const path of [old, alias, 'relative-folder'])
      expect(await callLocalOperation('app.status', request, path, caller))
        .toMatchObject({ status: 'failed', error: { code: 'PATH_NOT_ALLOWED', phase: 'connect' } })
    expect(t.realpath).not.toHaveBeenCalled()
    expect(t.file).not.toHaveBeenCalled()
    expect(t.connect).not.toHaveBeenCalled()
  })

  it.each(callers)('%s refuses old/mismatched host descriptors and endpoint identity before connecting', async (caller) => {
    const { callLocalOperation } = await import('../src/local-agent/client')
    const { commercialLocalEndpoint } = await import('../src/shared/agent-access/connection')
    expect(await callLocalOperation('app.status', request, undefined, caller))
      .toMatchObject({ status: 'failed', error: { code: 'APP_NOT_RUNNING' } })
    const descriptor = await paidFixture()
    const { profile: _profile, ...withoutProfile } = descriptor
    for (const invalid of [
      { ...withoutProfile, apiVersion: 1 },
      { ...descriptor, profile: 'personal' },
      { ...descriptor, endpoint: commercialLocalEndpoint(otherInstance) },
      { ...descriptor, endpoint: 'fixture-unrecognized-endpoint' }
    ]) {
      writeDescriptor(paid, invalid)
      const response = await callLocalOperation('app.status', request, paid, caller)
      expect(response).toMatchObject({ status: 'failed', error: { code: 'INSTANCE_MISMATCH', phase: 'connect' } })
      expect(JSON.stringify(response)).not.toContain(token)
    }
    expect(t.connect).not.toHaveBeenCalled()
    expect(t.handshakes).toEqual([])
  })

  it.each(callers)('%s uses one exact paid host socket and stable store/instance IDs when it matches', async (caller) => {
    const descriptor = await paidFixture()
    writeDescriptor(paid, descriptor)
    const { callLocalOperation } = await import('../src/local-agent/client')
    expect(await callLocalOperation('app.status', request, undefined, caller)).toMatchObject({
      status: 'completed', requestId, operationId: 'app.status'
    })
    expect(t.connect).toHaveBeenCalledExactlyOnceWith(descriptor.endpoint)
    expect(t.handshakes).toHaveLength(1)
    expect(t.handshakes[0]).toMatchObject({
      token, instanceId: instance, request: { expectedDataStoreId: storeId, clientId: caller, requestId }
    })
  })

  it('does not reinterpret a paid descriptor for an older v1 client', async () => {
    writeDescriptor(paid, await paidFixture())
    writeDescriptor(old, { apiVersion: 1, ...common, endpoint: 'fixture-old-endpoint' })
    vi.resetModules()
    vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', false)
    const { callLocalOperation, defaultDataDirectory } = await import('../src/local-agent/client')
    expect(defaultDataDirectory()).toBe(old)
    expect(await callLocalOperation('app.status', request, paid)).toMatchObject({ status: 'failed' })
    expect(t.connect).not.toHaveBeenCalled()
    expect(await callLocalOperation('app.status', request)).toMatchObject({ status: 'completed' })
    expect(t.connect).toHaveBeenCalledExactlyOnceWith('fixture-old-endpoint')
  })

  it('rejects Windows UNC and extended UNC AppData with Windows path rules before any FS or transport access', async () => {
    vi.doMock('node:path', async (importOriginal) => {
      const path = await importOriginal<typeof import('node:path')>()
      return { ...path, ...path.win32 }
    })
    const windows = Object.create(process) as NodeJS.Process
    Object.defineProperty(windows, 'platform', { value: 'win32' })
    vi.stubGlobal('process', windows)
    const { isLocalAbsolutePath } = await import('../src/shared/bounded-local-text')
    const { callLocalOperation } = await import('../src/local-agent/client')
    expect(isLocalAbsolutePath('C:\\Synthetic\\UserData')).toBe(true)
    for (const path of ['\\\\qa-fs-not-contacted\\synthetic', '\\\\?\\UNC\\qa-fs-not-contacted\\synthetic']) {
      vi.stubEnv('APPDATA', path)
      expect(await callLocalOperation('app.status', request)).toMatchObject({
        status: 'failed', error: { code: 'PATH_NOT_ALLOWED', phase: 'connect' }
      })
    }
    expect(t.realpath).not.toHaveBeenCalled()
    expect(t.file).not.toHaveBeenCalled()
    expect(t.connect).not.toHaveBeenCalled()
  })
})
