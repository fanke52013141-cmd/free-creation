import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import { TRUSTED_ROOT as DEV_ROOT } from '../src/main/security/license/trusted-root.generated'

/** RFC 8032 public test vector in SPKI. Never generates, imports or knows a private key. */
const publicSpki = Buffer.from('302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex')
const syntheticRoot = {
  kid: 'sha256-' + createHash('sha256').update(publicSpki).digest('hex'),
  publicKey: publicSpki.toString('base64url')
}
const shell = vi.hoisted(() => ({
  state: {
    ready: undefined as (() => Promise<void>) | undefined,
    packaged: true, rootDir: '', rootKid: '', windowOpen: false, rendererDev: false,
    picked: '', appPaths: new Map<string, string>(),
    nativeLockHeld: new Set<string>(),
    nativeLockCanRun: true,
    isReady: false,
    appEvents: new Map<string, (...args: unknown[]) => void>(),
    handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
  },
  acquire: vi.fn(() => { throw new Error('TEST: stop at business data-owner admission') }),
  // This is a process-boundary double only. Native owner release belongs to Electron/OS.
  integrity: vi.fn(async () => true),
  lock: vi.fn(), release: vi.fn(), exit: vi.fn(), quit: vi.fn(), errorBox: vi.fn(),
  openWindow: vi.fn(), noWindow: vi.fn(), businessWindows: vi.fn(), focus: vi.fn(), show: vi.fn(), restore: vi.fn(),
  getDb: vi.fn(), closeDb: vi.fn(), recoverDelete: vi.fn(() => 0),
  requestModel: vi.fn(), smokeBlocked: vi.fn(), log: vi.fn(), initLog: vi.fn(),
  registerProtocol: vi.fn(), openAccess: vi.fn(), openNetwork: vi.fn(), externalOpen: vi.fn(),
  pcpProbe: vi.fn(async () => ({ available: false, detail: 'synthetic test machine' }))
}))
const injectedWindow = vi.hoisted(() => ({
  webContents: { mainFrame: { frame: 'main' } }, isDestroyed: (): boolean => false,
  isMinimized: (): boolean => false, isVisible: (): boolean => true,
  focus: shell.focus, show: shell.show, restore: shell.restore
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged(): boolean { return shell.state.packaged },
    getVersion: () => '0.0.0-test',
    getAppPath: () => shell.state.rootDir,
    getPath: (name: string) => shell.state.appPaths.get(name) ?? shell.state.rootDir,
    setPath: (name: string, path: string) => shell.state.appPaths.set(name, path),
    setName: vi.fn(),
    on: (event: string, callback: (...args: unknown[]) => void) => shell.state.appEvents.set(event, callback),
    once: vi.fn(),
    isReady: (): boolean => shell.state.isReady,
    requestSingleInstanceLock: shell.lock, releaseSingleInstanceLock: shell.release,
    whenReady: () => ({
      then: (ready: () => Promise<void>): Promise<void> => {
        shell.state.ready = ready
        return Promise.resolve()
      }
    }),
    exit: shell.exit, quit: shell.quit
  },
  BrowserWindow: Object.assign(shell.businessWindows, {
    getAllWindows: (): unknown[] => [],
    fromWebContents: (contents: unknown) => contents === injectedWindow.webContents ? injectedWindow : null
  }),
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      shell.state.handlers.set(channel, handler)
    },
    on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn()
  },
  dialog: {
    showErrorBox: shell.errorBox,
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
    showOpenDialog: vi.fn(async () => ({ canceled: !shell.state.picked, filePaths: [shell.state.picked] }))
  },
  clipboard: {}, shell: { openExternal: shell.externalOpen }, powerMonitor: { on: vi.fn() }, Menu: {},
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: shell.registerProtocol },
  net: { fetch: shell.openNetwork },
  safeStorage: {}
}))
vi.mock('electron-log/main', () => ({
  default: { initialize: shell.initLog, info: shell.log, warn: shell.log, error: shell.log, debug: shell.log }
}))
vi.mock('@electron-toolkit/utils', () => ({
  electronApp: { setAppUserModelId: vi.fn() }, optimizer: { watchWindowShortcuts: vi.fn() },
  is: { get dev(): boolean { return shell.state.rendererDev } }, platform: { isWindows: false }
}))
vi.mock('../src/main/security/license/commercial-integrity', () => ({
  verifyCommercialInstallation: shell.integrity
}))
vi.mock('../src/main/security/license/license-window', () => ({
  createLicenseWindow: () => { shell.state.windowOpen = true; shell.openWindow(); return injectedWindow },
  getLicenseWindow: () => {
    const found = shell.state.windowOpen ? injectedWindow : null
    if (!found) shell.noWindow()
    return found
  },
  closeLicenseWindow: () => { shell.state.windowOpen = false }
}))
vi.mock('../src/main/security/license/device/windows-pcp', () => ({
  WindowsPcpDeviceAdapter: class {
    readonly keySource = 'tpm-pcp'
    probe = shell.pcpProbe
  }
}))
vi.mock('../src/main/security/license/service', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/main/security/license/service')>()
  return {
    ...mod,
    LicenseService: class extends mod.LicenseService {
      constructor(...args: ConstructorParameters<typeof mod.LicenseService>) {
        super(...args)
        shell.state.rootKid = args[0].root.kid
      }
    }
  }
})
vi.mock('../src/main/store/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/store/db')>(),
  getDb: shell.getDb, closeDb: shell.closeDb
}))
vi.mock('../src/main/store/process-lock', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/store/process-lock')>(),
  acquireProcessLock: shell.acquire
}))
vi.mock('../src/main/store/project-deletion', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/store/project-deletion')>(),
  recoverProjectDeletions: shell.recoverDelete
}))
vi.mock('../src/main/agent-access/server', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/agent-access/server')>(),
  startLocalAccessServer: shell.openAccess
}))
vi.mock('../src/main/model-smoke', () => ({
  runModelSmokeTest: shell.requestModel, printSmokeGateBlocked: shell.smokeBlocked
}))

const originalArgs = process.argv
let oldSentinel: string
let commercialSentinel: string
let oldDir: string
let commercialDir: string

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.useFakeTimers()
  shell.integrity.mockReset().mockResolvedValue(true)
  shell.state.ready = undefined
  shell.state.packaged = true
  shell.state.rootKid = ''
  shell.state.windowOpen = false
  shell.state.rendererDev = false
  shell.businessWindows.mockReset()
  shell.state.picked = ''
  shell.state.appPaths.clear()
  shell.state.handlers.clear()
  shell.state.appEvents.clear()
  shell.state.nativeLockHeld.clear()
  shell.state.nativeLockCanRun = true
  shell.state.isReady = false
  shell.lock.mockReset().mockImplementation(() => {
    if (!shell.state.nativeLockCanRun) throw new Error('synthetic Electron lock failure')
    const userData = shell.state.appPaths.get('userData')
    if (!userData || shell.state.isReady) throw new Error('test caught lock before isolated profile or after ready')
    if (shell.state.nativeLockHeld.has(userData)) return false
    shell.state.nativeLockHeld.add(userData)
    return true
  })
  shell.state.rootDir = mkdtempSync(join(tmpdir(), 'cs-l0-runtime-'))
  oldDir = join(shell.state.rootDir, 'old-or-user-data')
  commercialDir = join(shell.state.rootDir, 'canvas-studio-commercial-offline', 'data')
  oldSentinel = join(oldDir, 'projects', 'unchanged.bin')
  commercialSentinel = join(commercialDir, 'projects', 'unchanged.bin')
  for (const marker of [oldSentinel, commercialSentinel]) {
    mkdirSync(join(marker, '..'), { recursive: true })
    writeFileSync(marker, 'synthetic existing project')
  }
  vi.stubGlobal('__CANVAS_DISTRIBUTION__', false)
  vi.stubGlobal('__CANVAS_OWNER__', false)
  vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', true)
  vi.stubGlobal('__CANVAS_COMMERCIAL_TRUSTED_ROOT__', syntheticRoot)
  vi.stubEnv('APPDATA', shell.state.rootDir)
  vi.stubEnv('CANVAS_DATA_DIR', oldDir)
  vi.stubEnv('CANVAS_LICENSE_ALLOW_SOFTWARE_DEVICE', '1')
  vi.stubEnv('CANVAS_LICENSE_DEV_BYPASS', '1')
  vi.stubEnv('CANVAS_LICENSE_TRUSTED_ROOT_STORE', 'synthetic-no-developer-root')
  vi.stubEnv('ELECTRON_RENDERER_URL', 'https://example.invalid/unused-fixture')
  vi.stubEnv('CS_LICENSE_QA_CFG', 'synthetic-qa-flag')
  process.argv = ['test-electron', 'main', '--local-agent-access']
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  process.argv = originalArgs
  rmSync(shell.state.rootDir, { recursive: true, force: true })
})

function noBusiness(): void {
  for (const call of [
    shell.acquire, shell.getDb, shell.recoverDelete, shell.openAccess, shell.registerProtocol,
    shell.requestModel, shell.openNetwork, shell.businessWindows
  ]) expect(call).not.toHaveBeenCalled()
  for (const dir of [oldDir, commercialDir]) {
    expect(existsSync(join(dir, 'app.db'))).toBe(false)
    expect(existsSync(join(dir, 'app.db-wal'))).toBe(false)
  }
  for (const marker of [oldSentinel, commercialSentinel])
    expect(readFileSync(marker, 'utf8')).toBe('synthetic existing project')
}

async function bootstrap(requireContinuation = true): Promise<{ ready: Promise<void> }> {
  await import('../src/main/index')
  const run = shell.state.ready
  if (!run && !requireContinuation) return { ready: Promise.resolve() }
  expect(run, 'production Electron whenReady continuation registered').toBeTypeOf('function')
  shell.state.isReady = true
  const ready = run!()
  await vi.advanceTimersByTimeAsync(0)
  return { ready }
}

async function closeUnactivated(ready: Promise<void>): Promise<void> {
  shell.state.windowOpen = false
  await vi.advanceTimersByTimeAsync(500)
  await ready
}

describe('Commercial L0: real main continuation, real license service and real IPC registration', () => {
  it('only admits isolated license IPC before activation and never touches business or legacy project data', async () => {
    const { ready } = await bootstrap()
    await vi.waitFor(() => expect(shell.openWindow).toHaveBeenCalledTimes(1))
    expect(shell.state.rootKid).toBe(syntheticRoot.kid)
    expect(shell.state.appPaths.get('userData')).toBe(dirname(commercialDir))
    expect(shell.initLog).toHaveBeenCalledOnce()
    expect([...shell.state.handlers.keys()].sort()).toEqual(Object.values(IPC.license).sort())
    expect(existsSync(join(oldDir, 'security'))).toBe(false)
    expect(existsSync(join(commercialDir, 'security'))).toBe(true)
    expect(existsSync(join(commercialDir, 'security', 'dev-device-keys.json'))).toBe(false)

    const { setLicenseWindowForIpc } = await import('../src/main/ipc/license.ipc')
    setLicenseWindowForIpc(injectedWindow as unknown as Electron.BrowserWindow)
    const own = { sender: injectedWindow.webContents, senderFrame: injectedWindow.webContents.mainFrame }
    const foreign = { sender: {}, senderFrame: injectedWindow.webContents.mainFrame }
    const subframe = { sender: injectedWindow.webContents, senderFrame: { frame: 'child' } }
    const noFrame = { sender: injectedWindow.webContents, senderFrame: null }
    const invoke = (channel: string, event: unknown): Promise<unknown> => shell.state.handlers.get(channel)!(event)

    for (const event of [foreign, subframe, noFrame])
      for (const channel of Object.values(IPC.license))
        expect(await invoke(channel, event)).toMatchObject({ ok: false, error: { code: 'LICENSE_WINDOW_ONLY' } })
    expect(await invoke(IPC.license.getStatus, own)).toMatchObject({ ok: true, data: { state: 'unlicensed' } })
    expect(await invoke(IPC.license.getDiagnostic, own)).toMatchObject({ ok: true, data: { license: { state: 'unlicensed' } } })
    expect(await invoke(IPC.license.probeDevice, own)).toMatchObject({ ok: true, data: { available: false } })
    expect(await invoke(IPC.license.exportRequest, own)).toMatchObject({ ok: true, data: { saved: false } })
    const invalid = join(shell.state.rootDir, 'invalid-fixture.cslicense')
    writeFileSync(invalid, '{}')
    shell.state.picked = invalid
    expect(await invoke(IPC.license.importLicense, own)).toMatchObject({ ok: false })
    expect(await invoke(IPC.license.getStatus, own)).toMatchObject({ ok: true, data: { state: 'unlicensed' } })
    expect(await invoke(IPC.license.exitApp, own)).toMatchObject({ ok: true, data: { quitting: true } })
    expect(shell.quit).toHaveBeenCalled()
    const { callLocalOperation, defaultDataDirectory } = await import('../src/local-agent/client')
    expect(defaultDataDirectory()).toBe(commercialDir)
    for (const client of ['cli', 'mcp'])
      expect(await callLocalOperation('app.status', { input: {} }, defaultDataDirectory(), client))
        .toMatchObject({ status: 'failed', error: { code: 'APP_NOT_RUNNING', phase: 'connect' } })
    noBusiness()
    await closeUnactivated(ready)
    noBusiness()
  })

  it('does not dispatch model smoke or local access requests with no authorization', async () => {
    process.argv = [...process.argv, '--model-smoke-test']
    const { ready } = await bootstrap(false)
    await ready
    expect(shell.smokeBlocked).toHaveBeenCalledWith('LICENSE_COMMERCIAL_CONFIG_INVALID')
    expect(shell.exit).toHaveBeenCalledWith(1)
    expect(shell.lock).not.toHaveBeenCalled()
    expect(shell.openWindow).not.toHaveBeenCalled()
    noBusiness()
  })

  it.each([
    ['missing pin', undefined, true, false, false],
    ['development pin', DEV_ROOT, true, false, false],
    ['wrong fingerprint', { ...syntheticRoot, kid: 'sha256-' + '0'.repeat(64) }, true, false, false],
    ['unpackaged', syntheticRoot, false, false, false],
    ['owner conflict', syntheticRoot, true, true, false],
    ['distribution conflict', syntheticRoot, true, false, true]
  ] as const)('fails closed before licensing or business initialization: %s', async (_case, root, packaged, owner, distribution) => {
    vi.stubGlobal('__CANVAS_COMMERCIAL_TRUSTED_ROOT__', root)
    vi.stubGlobal('__CANVAS_OWNER__', owner)
    vi.stubGlobal('__CANVAS_DISTRIBUTION__', distribution)
    shell.state.packaged = packaged
    process.argv = [...process.argv, '--model-smoke-test']
    const { ready } = await bootstrap(false)
    await ready
    expect(shell.smokeBlocked).toHaveBeenCalledWith('LICENSE_COMMERCIAL_CONFIG_INVALID')
    expect(shell.exit).toHaveBeenCalledWith(1)
    expect(shell.lock).not.toHaveBeenCalled()
    expect(shell.state.rootKid).toBe('')
    expect(shell.state.handlers.size).toBe(0)
    expect(shell.openWindow).not.toHaveBeenCalled()
    expect(shell.pcpProbe).not.toHaveBeenCalled()
    noBusiness()
  })

  it('commercial activation page uses only the local sandboxed window, even if renderer debug is configured', async () => {
    shell.state.rendererDev = true
    let newWindow: ((input: { url: string }) => { action: string }) | undefined
    let navigate: ((event: { preventDefault: () => void }) => void) | undefined
    const window = {
      ...injectedWindow,
      setMenu: vi.fn(), on: vi.fn(), loadFile: vi.fn(), loadURL: vi.fn(),
      webContents: {
        ...injectedWindow.webContents,
        setWindowOpenHandler: (handler: NonNullable<typeof newWindow>) => { newWindow = handler },
        on: (event: string, callback: NonNullable<typeof navigate>) => {
          if (event === 'will-navigate') navigate = callback
        }
      }
    }
    shell.businessWindows.mockImplementation(function () { return window })
    const licenseWindow = await vi.importActual<typeof import('../src/main/security/license/license-window')>(
      '../src/main/security/license/license-window'
    )
    licenseWindow.createLicenseWindow()
    expect(shell.businessWindows).toHaveBeenCalledWith(expect.objectContaining({
      webPreferences: expect.objectContaining({ sandbox: true, contextIsolation: true, nodeIntegration: false })
    }))
    expect(window.loadURL).not.toHaveBeenCalled()
    expect(window.loadFile).toHaveBeenCalledWith(expect.stringMatching(/renderer[\\/]license\.html$/))
    const preventDefault = vi.fn()
    expect(newWindow?.({ url: 'https://example.invalid/auth-fixture' })).toEqual({ action: 'deny' })
    navigate?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(shell.externalOpen).not.toHaveBeenCalled()
  })

  it('uses the static, business-free startup error when a commercial GUI profile cannot be admitted', async () => {
    vi.stubGlobal('__CANVAS_COMMERCIAL_TRUSTED_ROOT__', undefined)
    const { ready } = await bootstrap(false)
    await ready
    expect(shell.errorBox).toHaveBeenCalledTimes(1)
    expect(shell.exit).toHaveBeenCalledWith(1)
    expect(shell.state.handlers.size).toBe(0)
    expect(shell.openWindow).not.toHaveBeenCalled()
    expect(shell.initLog).not.toHaveBeenCalled()
    expect(existsSync(join(commercialDir, 'security'))).toBe(false)
    noBusiness()
  })

  it('fails closed with a stable diagnostic when the license storage path cannot be opened, without removing it', async () => {
    const protectedFile = join(commercialDir, 'security')
    writeFileSync(protectedFile, 'synthetic storage obstruction')
    const { ready } = await bootstrap()
    await ready
    expect(shell.errorBox).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE'))
    expect(shell.exit).toHaveBeenCalledWith(1)
    expect(shell.state.handlers.size).toBe(0)
    expect(shell.openWindow).not.toHaveBeenCalled()
    expect(readFileSync(protectedFile, 'utf8')).toBe('synthetic storage obstruction')
    noBusiness()
  })

  it.each([
    ['unpackaged developer bypass', false, false, false],
    ['personal', true, true, false],
    ['legacy distribution', true, false, true]
  ] as const)('preserves existing non-commercial admission: %s', async (_case, packaged, owner, distribution) => {
    vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', false)
    vi.stubGlobal('__CANVAS_COMMERCIAL_TRUSTED_ROOT__', undefined)
    vi.stubGlobal('__CANVAS_OWNER__', owner)
    vi.stubGlobal('__CANVAS_DISTRIBUTION__', distribution)
    shell.state.packaged = packaged
    const { ready } = await bootstrap()
    await ready
    // Deliberately abort at the existing owner lock. No real business DB is needed to prove admission.
    expect(shell.integrity).not.toHaveBeenCalled()
    expect(shell.acquire).toHaveBeenCalledWith('desktop-data-owner')
    expect(shell.lock).not.toHaveBeenCalled()
    expect(shell.release).not.toHaveBeenCalled()
    expect(shell.openWindow).not.toHaveBeenCalled()
    expect(shell.state.rootKid).toBe('')
  })
})


describe('Commercial L2: native single-instance admission with an Electron/OS lock double', () => {
  function absentNewSideEffects(): void {
    expect(shell.integrity).not.toHaveBeenCalled()
    expect(shell.state.ready).toBeUndefined()
    expect(shell.state.rootKid).toBe('')
    expect(shell.state.handlers.size).toBe(0)
    expect(shell.initLog).not.toHaveBeenCalled()
    expect(shell.openWindow).not.toHaveBeenCalled()
    expect(shell.pcpProbe).not.toHaveBeenCalled()
    expect(shell.release).not.toHaveBeenCalled()
    noBusiness()
  }

  it('sets the trusted profile and acquires the OS lock before ready, log, or authority storage', async () => {
    const profile = dirname(commercialDir)
    const observations: unknown[] = []
    const native = shell.lock.getMockImplementation()!
    shell.lock.mockImplementation((...args: unknown[]) => {
      observations.push({
        profile: shell.state.appPaths.get('userData'),
        ready: shell.state.isReady,
        logger: shell.initLog.mock.calls.length,
        ipc: shell.state.handlers.size,
        licenseStore: existsSync(join(commercialDir, 'security')),
        args
      })
      return native(...args)
    })
    const { ready } = await bootstrap()
    expect(observations).toEqual([{
      profile, ready: false, logger: 0, ipc: 0, licenseStore: false, args: []
    }])
    await vi.waitFor(() => expect(shell.openWindow).toHaveBeenCalledOnce())
    expect(shell.state.nativeLockHeld).toEqual(new Set([profile]))
    expect(shell.state.rootKid).toBe(syntheticRoot.kid)
    expect(shell.release).not.toHaveBeenCalled()
    const notifyPrimary = shell.state.appEvents.get('second-instance')
    expect(notifyPrimary).toBeTypeOf('function')
    // Electron can notify soon after ready, before an application window exists.
    shell.state.windowOpen = false
    try {
      expect(() => notifyPrimary?.({}, [], oldDir, {})).not.toThrow()
      expect(shell.focus).not.toHaveBeenCalled()
    } finally { shell.state.windowOpen = true }
    const channels = [...shell.state.handlers.keys()]
    notifyPrimary?.({}, ['synthetic-desktop', '--ignored-fixture-argument'], oldDir, { ignored: true })
    expect(shell.focus).toHaveBeenCalledOnce()
    expect(shell.openWindow).toHaveBeenCalledTimes(1)
    expect([...shell.state.handlers.keys()]).toEqual(channels)
    noBusiness()
    await closeUnactivated(ready)
    expect(shell.release).not.toHaveBeenCalled()
  })

  it('does not open an authorization store/window or any business path in a second installed process', async () => {
    const profile = dirname(commercialDir)
    // Simulate a same-profile owner held by the OS, not a real second OS process.
    shell.state.nativeLockHeld.add(profile)
    const authorizeDir = join(commercialDir, 'security')
    const authorityMarker = join(authorizeDir, 'commercial-license.json')
    mkdirSync(authorizeDir)
    writeFileSync(authorityMarker, 'prior owner authority bytes; not parsed by the rejected process')
    const logWarning = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { ready } = await bootstrap(false)
      await ready
      expect(shell.lock).toHaveBeenCalledOnce()
      expect(shell.state.nativeLockHeld).toEqual(new Set([profile]))
      expect(shell.state.appEvents.has('second-instance')).toBe(false)
      expect(shell.exit).toHaveBeenCalledExactlyOnceWith(0)
      expect(logWarning.mock.calls.flat().join(' ')).toContain('LICENSE_COMMERCIAL_INSTANCE_ACTIVE')
      expect(shell.errorBox).not.toHaveBeenCalled()
      expect(readFileSync(authorityMarker, 'utf8')).toBe('prior owner authority bytes; not parsed by the rejected process')
      expect(existsSync(join(oldDir, 'security'))).toBe(false)
      absentNewSideEffects()
    } finally { logWarning.mockRestore() }
  })

  it('fails closed if the native lock is unavailable without falling back to the SQLite owner', async () => {
    shell.state.nativeLockCanRun = false
    const { ready } = await bootstrap(false)
    await ready
    expect(shell.lock).toHaveBeenCalledOnce()
    expect(shell.errorBox).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('LICENSE_COMMERCIAL_INSTANCE_LOCK_UNAVAILABLE'))
    expect(shell.exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(existsSync(join(commercialDir, 'security'))).toBe(false)
    expect(existsSync(join(oldDir, 'security'))).toBe(false)
    absentNewSideEffects()
  })

  it('keeps an old edition independent while the commercial profile is occupied', async () => {
    shell.state.nativeLockHeld.add(dirname(commercialDir))
    vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', false)
    vi.stubGlobal('__CANVAS_COMMERCIAL_TRUSTED_ROOT__', undefined)
    vi.stubGlobal('__CANVAS_DISTRIBUTION__', true)
    const { ready } = await bootstrap()
    await ready
    expect(shell.lock).not.toHaveBeenCalled()
    expect(shell.state.appPaths.get('userData')).toBeUndefined()
    expect(shell.acquire).toHaveBeenCalledExactlyOnceWith('desktop-data-owner')
    expect(shell.openWindow).not.toHaveBeenCalled()
    expect(shell.state.nativeLockHeld.size).toBe(1)
    expect(existsSync(join(commercialDir, 'security'))).toBe(false)
  })
})

describe('Commercial L4: real main admits only an explicitly verified installation', () => {
  it.each(['denied', 'missing verdict', 'read failure'])('preserves both workspaces and does not initialize the license or business: %s', async (reason) => {
    if (reason === 'read failure') shell.integrity.mockRejectedValueOnce(new Error('private-install-path-sentinel'))
    else shell.integrity.mockResolvedValueOnce(reason === 'denied' ? false : undefined as unknown as boolean)
    const { ready } = await bootstrap()
    await ready
    expect(shell.integrity).toHaveBeenCalledWith(expect.anything(), syntheticRoot.kid)
    expect(shell.lock.mock.invocationCallOrder[0]).toBeLessThan(shell.integrity.mock.invocationCallOrder[0])
    expect(shell.errorBox).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('LICENSE_COMMERCIAL_INTEGRITY_FAILED'))
    expect(shell.errorBox.mock.calls[0][1]).toContain('保留项目和授权数据')
    expect(shell.errorBox.mock.calls[0][1]).not.toContain('private-install-path-sentinel')
    expect(shell.exit).toHaveBeenCalledWith(1)
    expect(shell.initLog).not.toHaveBeenCalled()
    expect(shell.openWindow).not.toHaveBeenCalled()
    expect(shell.state.handlers.size).toBe(0)
    expect(shell.pcpProbe).not.toHaveBeenCalled()
    expect(existsSync(join(commercialDir, 'security'))).toBe(false)
    const { assertLicenseActive } = await import('../src/main/security/license/gate')
    expect(() => assertLicenseActive('commercial.l4.test')).toThrow()
    noBusiness()
  })

  it('does not equate matching installation bytes with an active license', async () => {
    const { ready } = await bootstrap()
    await vi.waitFor(() => expect(shell.openWindow).toHaveBeenCalledTimes(1))
    expect(shell.integrity).toHaveBeenCalledOnce()
    expect(shell.integrity.mock.invocationCallOrder[0]).toBeLessThan(shell.initLog.mock.invocationCallOrder[0])
    noBusiness()
    await closeUnactivated(ready)
  })
})
