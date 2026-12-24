// Dedicated entry: Lite has no license window, external controller, agent socket or workflow host.
// Only the two node-local Pi operations are registered. Paid and self-use products use another entry.
import { app, BrowserWindow, Menu, dialog, net, shell } from 'electron'
import { statSync } from 'node:fs'
import { join, delimiter, isAbsolute } from 'node:path'
import { LITE_IDENTITY, LITE_MEDIA_EDITION } from '../../shared/edition'
import {
  DiagnosticsProducer,
  newProducerId,
  DIAGNOSTICS_QUIT_FLUSH_TIMEOUT_MS
} from '../../shared/observability'
import { registerMediaProtocol } from '../media/desktop-protocol'
import { registerProjectIpc, drainInFlightProjectSaves } from '../ipc/project.ipc'
import { ProjectFileWatcher } from '../ipc/project-watcher'
import { registerLibraryIpc } from '../ipc/library.ipc'
import { registerMediaIpc } from '../ipc/media.ipc'
import { registerWorkspaceStateIpc } from '../ipc/workspace-state.ipc'
import { forwardWindowFullscreenState, registerWindowChromeIpc } from '../ipc/window-chrome.ipc'
import { registerModelIpc } from '../ipc/models.ipc'
import { registerGatewayIpc } from '../ipc/gateway.ipc'
import { registerNodePiIpc } from '../ipc/node-pi.ipc'
import { initializeDesktopDiagnosticTransport, registerDiagnosticsIpc, reportDesktopLifecycleFallback, setDiagnosticsService } from '../ipc/diagnostics.ipc'
import { initDiagnosticsService, type DiagnosticsService } from '../diagnostics/service'
import { setGatewayEventSink } from '../diagnostics/gateway-events'
import { drainRendererDiagnostics } from '../diagnostics/renderer-shutdown'
import { setImageNetworkFetch } from '../gateway/image'
import { closeQianwenBridge } from '../gateway/qianwen-web-bridge'
import { DREAMINA_IMAGE_MODELS, DREAMINA_VIDEO_MODELS } from '../../shared/dreamina-models'
import { QIANWEN_WEB_VIDEO_PROFILES } from '../../shared/qianwen-web-models'
import { saveProvider, bootstrapLegacyProvidersToCatalog } from '../gateway/providers.repo'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { createDesktopModelRuntime } from '../model-host/runtime'
import { acquireProcessLock, type ProcessLock } from '../store/process-lock'
import { closeDb, getDataDir, getDb } from '../store/db'
import { recoverProjectDeletions } from '../store/project-deletion'
import { registerLocalAgentTaskReports } from '../agent-access/reports'

import { markLiteStartup, failLiteStartup } from './startup-diagnostics'

let window: BrowserWindow | null = null
let ownership: ProcessLock | undefined
let diagnostics: DiagnosticsService | undefined
let closing = false
let finished = false
let operational = false
const producer = new DiagnosticsProducer({ process: 'main', producerId: newProducerId('main') })
const currentWindow = (): BrowserWindow | null => (window && !window.isDestroyed() ? window : null)
const watcher = new ProjectFileWatcher(currentWindow)
function openWindow(): void {
  if (currentWindow() || closing) return
  markLiteStartup('window-create')
  const w = new BrowserWindow({
    title: LITE_IDENTITY!.productName,
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: '#0d0d0d',
    autoHideMenuBar: true,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: { color: '#0d0d0d', symbolColor: '#aeb5c0', height: 46 }
        }
      : {}),
    webPreferences: {
      preload: join(app.getAppPath(), 'out', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      sandbox: false // existing business preload has external node dependencies
    }
  })
  window = w
  if (process.platform !== 'darwin') w.setMenu(null)
  forwardWindowFullscreenState(w)
  w.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (['http:', 'https:'].includes(new URL(url).protocol))
        void shell.openExternal(url).catch(() => undefined)
    } catch {
      /* malformed links never spawn windows */
    }
    return { action: 'deny' }
  })
  w.webContents.on('will-navigate', (event) => event.preventDefault())
  w.webContents.on('context-menu', (_event, params) => {
    if (params.isEditable || params.selectionText)
      Menu.buildFromTemplate(
        params.isEditable
          ? [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }]
          : [{ role: 'copy' }]
      ).popup({ window: w })
  })
  w.once('ready-to-show', () => {
    markLiteStartup('window-ready')
    w.show()
    markLiteStartup('window-shown')
  })
  w.webContents.on('render-process-gone', () => failLiteStartup(null, 'RENDERER_PROCESS_GONE'))
  // Drain the renderer first on an ordinary close, then allow its own beforeunload
  // project.saveSync/recovery handshake to run while the DB and owner lock are still live.
  let drainedClose = false
  let drainingClose = false
  w.on('close', (event) => {
    if (closing || drainedClose) return
    event.preventDefault()
    if (drainingClose) return
    drainingClose = true
    void drainRendererDiagnostics(w).finally(() => {
      drainedClose = true
      if (!w.isDestroyed()) w.close()
    })
  })
  w.once('closed', () => {
    if (w === window) {
      window = null
      watcher.stopWatching()
    }
  })
  markLiteStartup('window-load')
  void w.loadFile(join(app.getAppPath(), 'out', 'renderer', 'index.html')).catch(() => {
    failLiteStartup(null, 'RENDERER_LOAD_FAILED')
    dialog.showErrorBox('Free Creation Lite', '无法加载工作台，请重新下载完整压缩包。')
    app.quit()
  })
}

/** Detect an installed CLI without downloading/executing it. Never select an account. */
function hasDreamina(): boolean {
  const exe = process.platform === 'win32' ? 'dreamina.exe' : 'dreamina'
  const override = process.env.CANVAS_STUDIO_DREAMINA_PATH?.trim()
  const paths = override
    ? [override]
    : [
        join(process.resourcesPath, 'bin', exe),
        join(app.getPath('home'), 'bin', exe),
        join(app.getPath('home'), '.local', 'bin', exe),
        ...(process.env.PATH ?? '')
          .split(delimiter)
          .filter((p) => isAbsolute(p))
          .map((p) => join(p, exe))
      ]
  return paths.some((p) => {
    try {
      return isAbsolute(p) && statSync(p).isFile()
    } catch {
      return false
    }
  })
}
async function seedCatalog(): Promise<void> {
  // Metadata only; cloud connections still require explicit local credentials/verification.
  const present = getDb().prepare('SELECT id FROM providers WHERE id = ?')
  if (!present.get('dreamina') && hasDreamina()) {
    await saveProvider({
      id: 'dreamina',
      name: '即梦（本机 CLI）',
      specId: 'dreamina',
      baseURL: '',
      models: [
        ...DREAMINA_IMAGE_MODELS.map((id) => ({ id, modality: 'image' as const })),
        ...(LITE_MEDIA_EDITION
          ? DREAMINA_VIDEO_MODELS.map((id) => ({ id, modality: 'video' as const }))
          : [])
      ]
    })
  }
  if (LITE_MEDIA_EDITION && !present.get('qianwen-web')) {
    await saveProvider({
      id: 'qianwen-web',
      name: '千问创作（网页额度）',
      specId: 'qianwen-web',
      baseURL: '',
      models: QIANWEN_WEB_VIDEO_PROFILES.map(({ id, name }) => ({
        id,
        name,
        modality: 'video' as const
      }))
    })
  }
}

async function start(): Promise<void> {
  markLiteStartup('app-ready')
  markLiteStartup('diagnostics-transport')
  initializeDesktopDiagnosticTransport()
  markLiteStartup('database')
  const db = getDb()
  markLiteStartup('owner-lock')
  ownership = acquireProcessLock('desktop-data-owner', db)
  markLiteStartup('recovery')
  recoverProjectDeletions()
  markLiteStartup('diagnostics-store')
  try {
    diagnostics = await initDiagnosticsService({
      dataDir: getDataDir(),
      producer,
      env: {
        appVersion: app.getVersion(),
        packaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron ?? '',
        chromium: process.versions.chrome ?? '',
        node: process.versions.node ?? ''
      }
    })
    setDiagnosticsService(diagnostics)
    setGatewayEventSink(diagnostics)
    diagnostics.emit(producer.build('app.session_started', undefined, '主进程会话开始', {}))
  } catch {
    reportDesktopLifecycleFallback('LITE_DIAGNOSTICS_UNAVAILABLE')
  }
  markLiteStartup('media-protocol')
  registerMediaProtocol()
  setImageNetworkFetch((input, init) => net.fetch(input instanceof URL ? input.href : input, init))
  markLiteStartup('project-ipc')
  registerProjectIpc(watcher)
  markLiteStartup('library-ipc')
  registerLibraryIpc()
  markLiteStartup('media-ipc')
  registerMediaIpc()
  markLiteStartup('diagnostics-ipc')
  registerDiagnosticsIpc()
  markLiteStartup('workspace-ipc')
  registerWorkspaceStateIpc(
    () => watcher.activeProjectId,
    (id, version) => watcher.notifySelfSave(version, id, watcher.generation)
  )
  markLiteStartup('chrome-ipc')
  registerWindowChromeIpc(currentWindow)
  markLiteStartup('provider-seed')
  try {
    await seedCatalog()
  } catch {
    reportDesktopLifecycleFallback('LITE_OPTIONAL_PROVIDER_PRESET_UNAVAILABLE')
  }
  markLiteStartup('model-host')
  const host = new SqliteModelHost(db)
  markLiteStartup('catalog-bootstrap')
  await bootstrapLegacyProvidersToCatalog(host)
  markLiteStartup('model-ipc')
  registerModelIpc(host, createDesktopModelRuntime(host))
  markLiteStartup('gateway-ipc')
  const recoverVideo = registerGatewayIpc(currentWindow, undefined, { deferVideoRecovery: true })
  markLiteStartup('pi-ipc')
  registerNodePiIpc(currentWindow, (id) => Boolean(id) && watcher.activeProjectId === id)
  // Only the workbench's own busy reports: no socket, external operation or CLI service.
  markLiteStartup('gui-busy')
  registerLocalAgentTaskReports(currentWindow, false)
  app.on('browser-window-focus', (_event, w) => {
    if (w === window) watcher.notifyExternalWrite()
  })
  operational = true
  openWindow()
  // openWindow assigns the true owner synchronously. Do not re-run this on activate
  // or bind pending task callbacks to a replacement window.
  if (LITE_MEDIA_EDITION)
    void recoverVideo().catch(() => reportDesktopLifecycleFallback('LITE_VIDEO_RECOVERY_FAILED'))
}

{ // The lightweight bootstrap has already admitted this instance.
  app.on('second-instance', () => {
    const w = currentWindow()
    if (w?.isMinimized()) w.restore()
    w?.focus()
  })
  void app
    .whenReady()
    .then(start)
    .catch((error: unknown) => {
      failLiteStartup(error)
      // Never log third-party payloads, credentials or file paths on boot errors.
      dialog.showErrorBox(
        'Free Creation Lite',
        '启动失败，请检查应用文件是否完整、用户目录是否可写。'
      )
      app.quit()
    })
  app.on('activate', () => {
    if (operational) openWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('before-quit', (event) => {
    if (finished) return
    event.preventDefault()
    if (closing) return
    closing = true
    void (async () => {
      try {
        closeQianwenBridge()
        const w = currentWindow()
        const drained = w ? await drainRendererDiagnostics(w) : true
        if (w && !w.isDestroyed()) {
          // app.quit() fires before-quit before window.beforeunload. Do not release the
          // owner lock or close SQLite before the renderer has made its final sync save.
          const closed = new Promise<boolean>((resolve) => {
            w.once('closed', () => resolve(true))
            w.webContents.once('will-prevent-unload', () => resolve(false))
          })
          w.close()
          if (!(await closed)) {
            closing = false
            return
          }
        }
        await drainInFlightProjectSaves()
        if (diagnostics) {
          diagnostics.emit(producer.build('app.session_ended', undefined, '主进程会话结束', {}))
          await diagnostics.flushOnQuit({
            upstreamDrainComplete: drained,
            timeoutMs: DIAGNOSTICS_QUIT_FLUSH_TIMEOUT_MS
          })
        }
      } finally {
        if (closing) {
          // a window that vetoed quit keeps the DB and owner lock
          try {
            watcher.stopWatching()
            ownership?.release()
          } finally {
            try {
              closeDb()
            } finally {
              finished = true
              app.quit()
            }
          }
        }
      }
    })().catch(() => reportDesktopLifecycleFallback('LITE_SHUTDOWN_INCOMPLETE'))
  })
}
