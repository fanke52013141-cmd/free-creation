/**
 * Real Electron windows, native Menu callback, preload/IPC, signed test receipts and beforeunload.
 * The business page is a minimal fixture. OS file picks and in-memory test device are simulated.
 */
import { app, BrowserWindow, Menu, dialog } from 'electron'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { receipts } from './synthetic-receipts'
import {
  CommercialDesktop,
  retireCommercialWindow
} from '../../../src/main/security/license/commercial-desktop'
import { bindCommercialDesktop, ipcMain } from '../../../src/main/security/license/business-ipc'
import {
  assertLicenseActive,
  markLicenseGateRequired
} from '../../../src/main/security/license/gate'
import {
  getLicenseWindow,
  createLicenseWindow,
  closeLicenseWindow
} from '../../../src/main/security/license/license-window'
import { registerLicenseIpc, setLicenseServiceForIpc } from '../../../src/main/ipc/license.ipc'
import { IPC } from '../../../src/shared/contracts'

const testDir = join(__dirname, '../synthetic-profile')
mkdirSync(testDir)
app.setPath('userData', testDir)
app.disableHardwareAcceleration()

let stage = 'boot'
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 7000
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(30)
  }
  throw new Error('TIMEOUT')
}

async function run(): Promise<void> {
  const test = receipts(join(testDir, 'authorization'))
  const active = await test.issue(1)
  const second = await test.issue(2)
  const service = test.boot()
  await service.importLicense(active.text)
  markLicenseGateRequired()
  setLicenseServiceForIpc(service)
  registerLicenseIpc()

  const page = join(__dirname, '../renderer/index.html')
  const preload = join(__dirname, '../preload/fixture.js')
  const project = join(testDir, 'synthetic-project')
  const sentinel = join(testDir, 'already-saved')
  writeFileSync(sentinel, 'untouched')
  writeFileSync(page, '<!doctype html><title>Active customer</title><p>Workbench fixture</p>')
  writeFileSync(
    preload,
    `
    const { ipcRenderer, contextBridge } = require('electron')
    contextBridge.exposeInMainWorld('fixture', {
      start: () => ipcRenderer.invoke('fixture:protected'),
      selfImport: () => ipcRenderer.invoke('license:import-policy')
    })
    window.addEventListener('beforeunload', () => {
      ipcRenderer.sendSync('project:save-sync', { id: 'open', text: 'last edit' })
    })
  `
  )
  let selected = ''
  let chooses = 0
  let notifications = 0
  let suspended = false
  let stopped = 0
  let starts = 0
  let business: BrowserWindow | null = null
  let restored = 0
  const policy = join(testDir, 'sample.cspolicy')
  const license = join(testDir, 'new.cslicense')
  writeFileSync(license, second.text)
  dialog.showOpenDialog = (async (target: BrowserWindow) => {
    assert.equal(target, selected === license ? getLicenseWindow() : business)
    chooses++
    return { canceled: !selected, filePaths: selected ? [selected] : [] }
  }) as typeof dialog.showOpenDialog
  dialog.showMessageBox = (async () => {
    notifications++
    return { response: 0, checkboxChecked: false }
  }) as typeof dialog.showMessageBox

  const session = new CommercialDesktop({
    service,
    vault: {
      suspend: () => {
        suspended = true
      },
      resume: () => {
        suspended = false
      }
    },
    currentProject: () => 'open',
    currentWindow: () => business,
    expectedPage: pathToFileURL(page).href,
    quitting: () => false,
    stopLocalAccess: () => {
      stopped++
    },
    retireWindow: async (old) => {
      createLicenseWindow()
      assert.equal(old?.isVisible(), false)
      assert.equal(old?.isEnabled(), false)
      assert.throws(() => assertLicenseActive('agent.access.dispatch'))
      const start = await old!.webContents.executeJavaScript('window.fixture.start()')
      assert.equal(start.error.code, 'LICENSE_REQUIRED')
      await retireCommercialWindow(old, async () => {})
      business = null
    },
    waitForActivation: async () => {
      await until(() => service.snapshot.state === 'active')
      return true
    },
    reopen: () => {
      restored++
      business = open()
      closeLicenseWindow()
    },
    quit: () => {
      process.exitCode = 1
      app.quit()
    }
  })
  bindCommercialDesktop(session)
  ipcMain.handle('fixture:protected', () => {
    starts++
    return { ok: true }
  })
  ipcMain.on(IPC.project.saveSync, (event, input) => {
    if (input.id === 'open') writeFileSync(project, input.text)
    event.returnValue = { ok: true }
  })
  function open(): BrowserWindow {
    const window = new BrowserWindow({
      show: false,
      width: 640,
      height: 480,
      webPreferences: { preload, contextIsolation: true, sandbox: true }
    })
    const menu = Menu.buildFromTemplate([session.menu(window)])
    Menu.setApplicationMenu(menu)
    window.setMenu(menu)
    window.setMenuBarVisibility(true)
    void window.loadFile(page)
    window.once('ready-to-show', () => {
      window.show()
      window.focus()
      window.webContents.focus()
    })
    return window
  }
  business = open()
  const first = business
  const closed = once(first, 'closed')
  stage = 'workbench-ready'
  await until(
    () => first.isFocused() && first.webContents.focusedFrame === first.webContents.mainFrame
  )
  stage = 'native-menu'
  const menu = Menu.getApplicationMenu()!
  assert.equal(menu.items[0].label, '离线授权')
  const command = menu.items[0].submenu!.items[0]
  assert.equal(command.label, '导入撤销策略…')
  const select = (): void => command.click(undefined as never, first, {} as Electron.KeyboardEvent)
  const denied = await first.webContents.executeJavaScript('window.fixture.selfImport()')
  assert.equal(denied.error.code, 'LICENSE_WINDOW_ONLY')
  assert.equal(chooses, 0)
  assert.equal((await first.webContents.executeJavaScript('window.fixture.start()')).ok, true)
  stage = 'cancel'
  select()
  await until(() => chooses === 1)
  assert.equal(stopped, 0)
  stage = 'unrelated'
  selected = policy
  const unrelated = randomUUID()
  writeFileSync(policy, test.policy([unrelated]))
  select()
  await until(() => notifications === 1)
  assert.equal(service.snapshot.state, 'active')
  assert.equal(stopped, 0)
  assert.equal(suspended, false)
  stage = 'revocation'
  writeFileSync(policy, test.policy([unrelated, active.id], 2))
  select()
  await closed
  stage = 'isolated-license'
  await until(
    () => !!getLicenseWindow()?.isVisible() && !getLicenseWindow()!.webContents.isLoading()
  )
  assert.equal(stopped, 1)
  assert.equal(starts, 1)
  assert.equal(suspended, true)
  assert.equal(service.snapshot.reasonCode, 'LICENSE_REVOKED')
  assert.equal(readFileSync(project, 'utf8'), 'last edit')
  assert.equal(readFileSync(sentinel, 'utf8'), 'untouched')
  assert.equal((await test.boot().evaluateOnBoot()).reasonCode, 'LICENSE_REVOKED')
  const isolated = getLicenseWindow()!
  await until(() =>
    isolated.webContents.executeJavaScript(
      "document.querySelector('#state').textContent === '已锁定' && document.querySelector('#reason').textContent === 'LICENSE_REVOKED' && !window.api"
    )
  )
  stage = 'reactivation'
  selected = license
  await isolated.webContents.executeJavaScript(
    "document.querySelector('#btn-import-license').click()"
  )
  await until(
    () => restored === 1 && !!business && business !== first && !business.webContents.isLoading()
  )
  assert.equal(service.snapshot.licenseId, second.id)
  assert.equal(suspended, false)
  assert.equal(getLicenseWindow(), null)
  assert.equal((await business!.webContents.executeJavaScript('window.fixture.start()')).ok, true)
  assert.equal(starts, 2)
  assert.equal(chooses, 4)
  process.stdout.write(
    'COMMERCIAL_DESKTOP_CHECK ' +
      JSON.stringify({
        passed: true,
        nativeMenu: true,
        refusedBusinessPolicyIpc: true,
        unrelatedStayedActive: true,
        newCallsAfterRevocation: 0,
        beforeUnloadSaved: true,
        preservedExisting: true,
        reopenedRevoked: true,
        isolatedLicensePage: true,
        replacementAccepted: true,
        picks: chooses
      }) +
      '\n'
  )
}
void app
  .whenReady()
  .then(run)
  .then(
    () => app.quit(),
    (error) => {
      process.stderr.write(
        'COMMERCIAL_DESKTOP_FAILURE ' +
          JSON.stringify({ stage, error: error?.name ?? 'unknown' }) +
          '\n'
      )
      process.exitCode = 1
      app.quit()
    }
  )
