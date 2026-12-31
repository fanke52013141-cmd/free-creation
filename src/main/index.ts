import { app, clipboard, shell, BrowserWindow, dialog, protocol, Menu, net, powerMonitor } from 'electron'
import { execFileSync } from 'node:child_process'
import { setImageNetworkFetch } from './gateway/image'
import { join, extname, isAbsolute } from 'path'
import { pathToFileURL } from 'node:url'
import { createReadStream, existsSync, readFileSync } from 'fs'
import { stat } from 'fs/promises'
import { Readable } from 'stream'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import log from 'electron-log/main'
import icon from '../../resources/icon.png?asset'
import { drainInFlightProjectSaves, registerProjectIpc } from './ipc/project.ipc'
import { startLocalAccessServer } from './agent-access/server'
import { LocalAccessLifecycle } from './agent-access/server-lifecycle'
import { createAccessDesktop } from './agent-access/desktop'
import { registerLocalAgentTaskReports } from './agent-access/reports'
import { publishKeysPackageAccessPort } from './agent-access/keys-bridge'
import { emitDomainEvent } from './diagnostics/ipc-domain-events'
import { registerFlowAssetsIpc } from './ipc/flow-assets.ipc'
import { registerFlowCommandsIpc } from './ipc/flow-commands.ipc'
import { registerFlowAgentsIpc } from './ipc/flow-agents.ipc'
import { createFlowRendererTrust, type FlowRendererEntry } from './agent-flow/flow-renderer-trust'
import { IPC } from '../shared/contracts'
import { recoverProjectDeletions } from './store/project-deletion'
import { ProjectFileWatcher } from './ipc/project-watcher'
import { registerMediaIpc } from './ipc/media.ipc'
import { registerGatewayIpc } from './ipc/gateway.ipc'
import { closeQianwenBridge } from './gateway/qianwen-web-bridge'
import { registerWorkspaceStateIpc } from './ipc/workspace-state.ipc'
import { registerCompositeIpc } from './ipc/composite.ipc'
import { registerWindowChromeIpc, forwardWindowFullscreenState } from './ipc/window-chrome.ipc'
import { settleInterruptedCompositeRuns } from './store/composite-run.repo'
import { registerModelIpc } from './ipc/models.ipc'
import { registerDiagnosticsIpc, setDiagnosticsService } from './ipc/diagnostics.ipc'
import {
  initDiagnosticsService,
  checkPreviousSession,
  type DiagnosticsService
} from './diagnostics/service'
import { nodeFsStore } from './diagnostics/fs-types'
import { setGatewayEventSink } from './diagnostics/gateway-events'
import {
  DIAGNOSTICS_QUIT_FLUSH_TIMEOUT_MS,
  DiagnosticsProducer,
  newProducerId
} from '../shared/observability'
import { drainRendererDiagnostics } from './diagnostics/renderer-shutdown'
import { registerLibraryIpc } from './ipc/library.ipc'
import { SqliteModelHost } from './model-host/sqlite-model-host'
import { createDesktopModelRuntime } from './model-host/runtime'
import { closeDb, getDataDir, getDb, getProjectsDir } from './store/db'
import { acquireProcessLock, type ProcessLock } from './store/process-lock'
import { GraphWriteInProgressError } from '../shared/graph-snapshot-sync'
import {
  checkWorkspaceHealth,
  scheduleWorkspaceMaintenance,
  sweepStaleVideoTempFiles
} from './store/workspace-health'
import { bootstrapLegacyProvidersToCatalog, saveProvider } from './gateway/providers.repo'
import { DREAMINA_IMAGE_MODELS, DREAMINA_VIDEO_MODELS } from '../shared/dreamina-models'
import {
  COMMERCIAL_OFFLINE_APP_ID,
  COMMERCIAL_OFFLINE_EDITION,
  LICENSE_GATE_DISABLED,
  OWNER_EDITION
} from '../shared/edition'
import { QIANWEN_WEB_VIDEO_PROFILES } from '../shared/qianwen-web-models'
import { SecretVault, setActiveVault } from './security/keystore/vault'
import { migrateSecretsToVault } from './security/keystore/migrate'
import type { DeviceKeyAdapter } from './security/license/device/adapter'
import { getMediaAbsPath } from './store/media.repo'
import { getOrCreateThumb } from './media/thumb-cache'
import { mimeForExtension } from '../shared/mime'
import { runModelSmokeTest, printSmokeGateBlocked } from './model-smoke'
import { LicenseService, type LicenseSnapshot } from './security/license/service'
import { markLicenseGateRequired } from './security/license/gate'
import { bindCommercialDesktop, businessMediaAllowed } from './security/license/business-ipc'
import { CommercialDesktop, retireCommercialWindow } from './security/license/commercial-desktop'
import { registerLicenseIpc, setLicenseServiceForIpc } from './ipc/license.ipc'
import { createLicenseWindow, closeLicenseWindow, getLicenseWindow } from './security/license/license-window'
import { selectDeviceAdapter, setGateAdapter } from './security/license/device/select'
import { KeyPackageService, type KeyPackageDatabase } from './security/keystore/keypackage-service'
import { TRUSTED_ROOT } from './security/license/trusted-root.generated'
import { resolveLicenseBootPolicy } from './security/license/boot-policy'
import { claimCommercialInstance } from './security/license/commercial-instance'
import { verifyCommercialInstallation } from './security/license/commercial-integrity'
import type { LicenseErrorCode } from './security/license/errors'
import type { TrustedRoot } from '@free-creation/license-protocol'

let bootstrapLoggerReady = false
function initializeBootstrapLogger(): void {
  log.initialize()
  bootstrapLoggerReady = true
}
if (!COMMERCIAL_OFFLINE_EDITION) initializeBootstrapLogger()
// Windows 控制台默认代码页（GBK/936）会把 UTF-8 日志显示成乱码。
// 若进程附着在控制台上（用户从命令行/快捷方式启动看到日志窗口），先切到 UTF-8。
if (process.platform === 'win32' && process.stdout.isTTY) {
  try {
    execFileSync('cmd.exe', ['/d', '/c', 'chcp', '65001'], { stdio: 'ignore', windowsHide: true })
  } catch {
    // 切码页失败不影响业务：日志文件本身始终是 UTF-8。
  }
}
function logMainStarting(): void {
  log.info('main process starting', {
    appVersion: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node
  })
}
if (!COMMERCIAL_OFFLINE_EDITION) logMainStarting()

// ── 统一诊断事件底座（L01/L02）──────────────────────────────────────────────
// main 侧生产者：app.* 生命周期与网关边界事件的唯一来源；sessionId 由服务分配，
// 环境/版本信息随服务写入 session 状态文件，诊断包据此携带。
let diagnostics: DiagnosticsService | null = null
let quitting = false
let cancelWorkspaceMaintenance: (() => void) | undefined
let localAccess: LocalAccessLifecycle | null = null
let desktopDataOwnership: ProcessLock | null = null
let rendererDiagnosticsComplete = true
let shutdownDeadlineAt: number | null = null
const rendererDrainPromises = new Map<BrowserWindow, Promise<boolean>>()
const mainProducer = new DiagnosticsProducer({
  process: 'main',
  producerId: newProducerId('main')
})

function remainingShutdownTimeMs(): number {
  if (shutdownDeadlineAt === null) return DIAGNOSTICS_QUIT_FLUSH_TIMEOUT_MS
  return Math.max(0, shutdownDeadlineAt - Date.now())
}

function drainWindowDiagnostics(window: BrowserWindow, timeoutMs: number): Promise<boolean> {
  const existing = rendererDrainPromises.get(window)
  if (existing) return existing
  const draining = drainRendererDiagnostics(window, timeoutMs).finally(() => {
    if (rendererDrainPromises.get(window) === draining) rendererDrainPromises.delete(window)
  })
  rendererDrainPromises.set(window, draining)
  return draining
}

async function initDiagnostics(): Promise<DiagnosticsService | null> {
  try {
    const service = await initDiagnosticsService({
      dataDir: getDataDir(),
      producer: mainProducer,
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
    setDiagnosticsService(service)
    setGatewayEventSink(service)
    diagnostics = service
    service.emit(mainProducer.build('app.session_started', undefined, '主进程会话开始', {}))
    const sessionsDir = join(getDataDir(), 'diagnostics', 'sessions')
    if (await checkPreviousSession(nodeFsStore(), sessionsDir, service.sessionId)) {
      service.emit(
        mainProducer.build('app.previous_session_unclean', undefined, '上次会话未正常结束', {})
      )
      log.warn('[diagnostics] previous session did not end cleanly')
    }
    return service
  } catch (error) {
    // 日志底座失败不阻断启动：降级为 electron-log 摘要。
    log.warn(
      '[diagnostics] structured event storage unavailable:',
      error instanceof Error ? error.message : String(error)
    )
    return null
  }
}

// media:// 协议：渲染进程加载本地媒体（stream 支持 <video> 播放）
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    // <video> 需要的不只是 stream：标准/安全来源和 Fetch 支持让 Chromium 能建立
    // Range 请求、读取元数据并在预览浮层里播放本地 MP4/WebM。
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
      corsEnabled: true
    }
  }
])

function registerMediaProtocol(): void {
  protocol.handle('media', async (request) => {
    if (!businessMediaAllowed()) return new Response(null, { status: 403 })
    const url = new URL(request.url)
    // privileges.standard=true 时 Chromium 按标准 URL 解析 media:///a/b/c：
    // 首段路径会被当作主机名（host='a'，pathname='/b/c'）。因此 relPath 必须
    // 由 host + pathname 拼接还原，否则 `projects/` 前缀丢失，所有媒体 404 破图。
    // 约定：所有媒体相对路径都以字面量 `projects/` 开头（全小写，见 media.repo），
    // 它成为 host 时不会被 Chromium 的小写化破坏；plain 模式下 host 为空，拼接同样成立。
    const relPath = decodeURIComponent(`${url.host}${url.pathname}`).replace(/^\/+/, '')
    const abs = getMediaAbsPath(relPath)
    if (!abs) {
      return new Response(null, { status: 403 })
    }

    const ext = extname(abs).toLowerCase()
    const contentType = mimeForExtension(ext)

    // 可选 2x Retina 缩略图参数 ?w=128|680|1024（大画布 Tier 1+ 卡片渲染用，未命中或非栅格图自动回退原图）。
    const wParam = url.searchParams.get('w')
    if (wParam) {
      const requestedWidth = Number.parseInt(wParam, 10)
      const thumb = await getOrCreateThumb(abs, requestedWidth)
      if (thumb) {
        return new Response(new Uint8Array(thumb), {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(thumb.byteLength),
            'Cache-Control': 'public, max-age=31536000, immutable'
          }
        })
      }
    }

    // 异步 stat：避免在主进程事件循环同步阻塞（慢盘 / 网络盘会卡住整个主进程）。
    let fileSize: number
    try {
      fileSize = (await stat(abs)).size
    } catch {
      // 文件不存在或不可读：返回 404，不抛错（协议处理器抛错会被吞）
      return new Response(null, { status: 404 })
    }

    // 解析 Range 头（<video> 拖进度条时浏览器发送）
    const range = request.headers.get('range') ?? request.headers.get('Range')
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0
        let end = m[2] ? parseInt(m[2], 10) : fileSize - 1
        // 边界钳制：畸形 Range 不能产生错误的 Content-Range / Content-Length
        if (start < 0) start = 0
        if (end > fileSize - 1) end = fileSize - 1
        if (start >= fileSize) {
          // 起点越过文件尾：标准要求 416 + Content-Range: bytes */<size>
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` }
          })
        }
        if (end < start) end = start
        const chunkSize = end - start + 1
        const stream = createReadStream(abs, { start, end })
        return new Response(Readable.toWeb(stream) as ReadableStream, {
          status: 206,
          headers: {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(chunkSize),
            'Content-Type': contentType
          }
        })
      }
    }

    // 无 Range 或格式异常 → 返回完整文件
    const stream = createReadStream(abs)
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: {
        'Content-Length': String(fileSize),
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': 'null',
        'Accept-Ranges': 'bytes'
      }
    })
  })
}

// The main entry owns both navigation and the exact URL authority. Vite can split IPC
// implementation into out/main/chunks, so no IPC module may infer this path from its own dirname.
const mainRendererFile = join(__dirname, '../renderer/index.html')
const mainDevelopmentRendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
function mainRendererEntry(session?: CommercialDesktop): FlowRendererEntry {
  return !session && mainDevelopmentRendererUrl
    ? { kind: 'development', url: mainDevelopmentRendererUrl }
    : { kind: 'file', path: mainRendererFile }
}

function createWindow(session?: CommercialDesktop): BrowserWindow {
  // Keep native edit roles for Ctrl+C/X/V/A. Only the paid profile adds the offline menu.
  const entries: Electron.MenuItemConstructorOptions[] = [{
    label: '编辑',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' }
    ]
  }]
  if (!session) Menu.setApplicationMenu(Menu.buildFromTemplate(entries))
  const mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: !session,
    ...(process.platform === 'win32' ? {
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: {
        color: '#0d0d0d',
        symbolColor: '#aeb5c0',
        height: 46
      }
    } : {}),
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // The business preload still uses external Node dependencies. Unlike the standalone
      // license preload it cannot move to sandbox:true until its complete bundle is tested.
      ...(session ? { contextIsolation: true, nodeIntegration: false, webviewTag: false } : {}),
      sandbox: false
    }
  })

  if (session) {
    const menu = Menu.buildFromTemplate([...entries, session.menu(mainWindow)])
    Menu.setApplicationMenu(menu)
    mainWindow.setMenu(menu)
    mainWindow.setMenuBarVisibility(true)
    mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())
  } else mainWindow.setMenu(null)
  forwardWindowFullscreenState(mainWindow)

  // 右键上下文菜单：可编辑区给剪切/复制/粘贴，有选区给复制，链接/图片给对应复制项。
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const template: Electron.MenuItemConstructorOptions[] = []
    if (params.isEditable) {
      template.push(
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { role: 'selectAll' }
      )
    } else if (params.selectionText.trim()) {
      template.push({ role: 'copy' })
    } else if (params.mediaType === 'image' && params.srcURL) {
      template.push({
        label: '复制图片链接',
        click: () => clipboard.writeText(params.srcURL)
      })
    } else if (params.linkURL) {
      template.push({
        label: '复制链接地址',
        click: () => clipboard.writeText(params.linkURL)
      })
    }
    // The custom Windows title bar can hide the native menu. Keep a second native route.
    if (session && params.frame === mainWindow.webContents.mainFrame) {
      if (template.length) template.push({ type: 'separator' })
      template.push(session.menu(mainWindow))
    }
    if (template.length) Menu.buildFromTemplate(template).popup({ window: mainWindow })
  })

  mainWindow.on('ready-to-show', () => {
    if (!session || session.canStartWork()) mainWindow.show()
  })

  let closeDrainPending = false
  let closeAfterDiagnosticsDrain = false
  mainWindow.on('close', (event) => {
    if (quitting || closeAfterDiagnosticsDrain || !diagnostics) return
    event.preventDefault()
    if (closeDrainPending) return
    closeDrainPending = true
    // On platforms that quit after the last window closes, the renderer and main
    // queues share one deadline. macOS may keep the session alive after window close.
    const isLastWindow = BrowserWindow.getAllWindows().length <= 1
    if (process.platform !== 'darwin' && isLastWindow && shutdownDeadlineAt === null) {
      shutdownDeadlineAt = Date.now() + DIAGNOSTICS_QUIT_FLUSH_TIMEOUT_MS
    }
    const timeoutMs =
      process.platform === 'darwin' || !isLastWindow
        ? DIAGNOSTICS_QUIT_FLUSH_TIMEOUT_MS
        : remainingShutdownTimeMs()
    void drainWindowDiagnostics(mainWindow, timeoutMs)
      .then((complete) => {
        rendererDiagnosticsComplete = rendererDiagnosticsComplete && complete
      })
      .catch(() => {
        rendererDiagnosticsComplete = false
      })
      .finally(() => {
        closeDrainPending = false
        closeAfterDiagnosticsDrain = true
        if (!mainWindow.isDestroyed()) mainWindow.close()
      })
  })

  // 渲染进程崩溃/被杀：记录可用退出码，异常后仍执行原有窗口策略（不吞异常继续）。
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    rendererDiagnosticsComplete = false
    diagnostics?.emit(
      mainProducer.build(
        'app.process_exited',
        undefined,
        '渲染进程异常退出',
        {},
        {
          error: { code: 'PROCESS_EXITED', category: 'process', retryable: false },
          attributes: { reason: details.reason, exitCode: details.exitCode ?? 0 }
        }
      )
    )
    log.error('[diagnostics] renderer process gone', details.reason, details.exitCode ?? '')
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (session && !session.canStartWork()) return { action: 'deny' }
    try {
      const url = new URL(details.url)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        void shell.openExternal(details.url).catch(() => undefined)
      }
    } catch {
      // An invalid URL must not interrupt the main process or create a child window.
    }
    return { action: 'deny' }
  })

  const entry = mainRendererEntry(session)
  if (entry.kind === 'development') {
    mainWindow.loadURL(entry.url)
  } else {
    mainWindow.loadFile(entry.path)
  }
  return mainWindow
}

const isModelSmokeTest = process.argv.includes('--model-smoke-test')

// ── 授权门禁实现（方案 §3.3 / §6 P1）────────────────────────────────────────

interface LicenseGateOutcome {
  service: LicenseService
  adapter: DeviceKeyAdapter
  keyPackageTrustRoot: TrustedRoot
}

/**
 * 开发构建的授权便利开关（**仅未打包构建生效**，发布包一律忽略）：
 *
 * 背景：授权是"设备 + 信任根"双绑定的。开发根一旦被重新 init-root，旧根签发的授权
 * 立刻作废，本机就会反复被要求授权；而新根的私钥往往只在生成它的那台机器上。
 *
 * 两个环境变量只服务于本机开发/自测：
 * - `CANVAS_LICENSE_TRUSTED_ROOT_STORE=<dir>`：用该目录的 `root.public.json` 作为信任根。
 *   本机只有旧根私钥时，用它就能继续用旧根签发/校验，不被仓库里的新根阻断。
 * - `CANVAS_LICENSE_DEV_BYPASS=1`：完全跳过授权门禁（调试用，日志会留痕）。
 *
 * 发布包（`app.isPackaged`）不读这两个变量，因此不影响发行版安全。
 */
function fixedLegacyTrustedRoot(): TrustedRoot {
  if (COMMERCIAL_OFFLINE_EDITION) throw new Error('LICENSE_COMMERCIAL_CONFIG_INVALID')
  return TRUSTED_ROOT
}

function resolveDevelopmentTrustedRoot(): TrustedRoot {
  const legacyRoot = fixedLegacyTrustedRoot()
  if (app.isPackaged) return legacyRoot
  // 优先读"本机开发配置"（gitignored，一次写好就不用再管）：
  //   <repo>/.canvas-license-dev.json  →  { "trustedRootStore": "qa/security-dev-root" }
  let storeDir = process.env.CANVAS_LICENSE_TRUSTED_ROOT_STORE
  if (!storeDir) {
    try {
      const configPath = join(app.getAppPath(), '.canvas-license-dev.json')
      if (existsSync(configPath)) {
        const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
          trustedRootStore?: unknown
        }
        if (typeof config.trustedRootStore === 'string' && config.trustedRootStore.trim())
          storeDir = config.trustedRootStore.trim()
      }
    } catch {
      // 配置损坏不阻断启动：回退到构建内固定根。
    }
  }
  if (!storeDir) return legacyRoot
  const resolvedStore = isAbsolute(storeDir) ? storeDir : join(app.getAppPath(), storeDir)
  try {
    const file = join(resolvedStore, 'root.public.json')
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      kid?: unknown
      publicKey?: unknown
      environment?: unknown
    }
    if (typeof raw.kid !== 'string' || typeof raw.publicKey !== 'string')
      throw new Error('root.public.json 缺少 kid/publicKey')
    log.warn(
      `license: 开发构建使用了信任根覆盖 store=${resolvedStore} kid=${raw.kid}（发布包不会这样）`
    )
    return {
      ...legacyRoot,
      kid: raw.kid,
      publicKey: raw.publicKey
    }
  } catch (error) {
    log.error(
      'license: 忽略无效的开发信任根配置（' +
        (error instanceof Error ? error.message : String(error)) +
        '），回退到构建内固定根'
    )
    return legacyRoot
  }
}

async function bootLicenseGate(commercialRoot?: TrustedRoot): Promise<LicenseGateOutcome | null> {
  // 先关上所有业务守卫；初始化失败不能沿用开发路径的默认行为。
  markLicenseGateRequired()
  // Select roots before reading device state or initializing business dependencies.
  const licenseRoot = commercialRoot ?? resolveDevelopmentTrustedRoot()
  const keyPackageTrustRoot = commercialRoot ?? fixedLegacyTrustedRoot()
  const dataDir = getDataDir()
  const { adapter, detail } = await selectDeviceAdapter({ dataDir })
  if (commercialRoot) log.info('license: commercial-offline 设备适配器已选择')
  else log.info(`license: 设备适配器=${adapter.keySource}（${detail}）`)
  const service = new LicenseService({
    root: licenseRoot,
    adapter,
    storageDir: join(dataDir, 'security'),
    commercialRecipientOnly: commercialRoot !== undefined
  })
  // 授权窗 IPC 先于业务 IPC 注册；服务注入同时接通业务守卫。
  registerLicenseIpc()
  setLicenseServiceForIpc(service)
  const admitted = { service, adapter, keyPackageTrustRoot }

  const snapshot = await service.evaluateOnBoot('boot')
  if (snapshot.state === 'active') {
    return admitted
  }

  // 无界面模型冒烟同样被门禁封闭：不落库、不发起请求，输出原因码退出。
  if (isModelSmokeTest) {
    printSmokeGateBlocked(snapshot.reasonCode ?? snapshot.state)
    app.exit(1)
    return null
  }

  // 授权窗路径：等待用户完成激活，或关闭窗口退出。
  log.info(`license: 未激活（${snapshot.reasonCode ?? snapshot.state}），进入授权窗`)
  createLicenseWindow()
  const activated = await waitForLicenseActivation(service)
  if (!activated) {
    app.exit(0)
    return null
  }
  // 注意：此处不关闭授权窗 —— win32 下零窗口会触发 window-all-closed → app.quit，
  // 业务窗尚未创建。授权窗在业务窗就绪后由 whenReady 主体关闭。
  return admitted
}

function waitForLicenseActivation(service: LicenseService): Promise<boolean> {
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      if (service.snapshot.state === 'active') {
        clearInterval(poll)
        resolve(true)
        return
      }
      const window = getLicenseWindow()
      if (!window || window.isDestroyed()) {
        clearInterval(poll)
        resolve(false)
      }
    }, 500)
  })
}

type CommercialStartupCode = Extract<
  LicenseErrorCode,
  | 'LICENSE_COMMERCIAL_CONFIG_INVALID'
  | 'LICENSE_COMMERCIAL_INTEGRITY_FAILED'
  | 'LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE'
  | 'LICENSE_COMMERCIAL_INSTANCE_ACTIVE'
  | 'LICENSE_COMMERCIAL_INSTANCE_LOCK_UNAVAILABLE'
>

function reportCommercialBootBlocked(code: CommercialStartupCode): void {
  markLicenseGateRequired()
  try {
    if (bootstrapLoggerReady) log.warn('license: commercial-offline 启动被拒绝', { code })
    else process.stderr.write('license: commercial-offline 启动被拒绝 ' + code + '\n')
  } catch {
    // 诊断不可用不得改变启动结果。
  }
}

function stopCommercialBoot(code: Exclude<CommercialStartupCode, 'LICENSE_COMMERCIAL_INSTANCE_ACTIVE'>): void {
  reportCommercialBootBlocked(code)
  try {
    if (isModelSmokeTest) printSmokeGateBlocked(code)
    else {
      const help = code === 'LICENSE_COMMERCIAL_INSTANCE_LOCK_UNAVAILABLE'
        ? '无法取得本机启动锁。请关闭同一版本的其他窗口后重试。'
        : code === 'LICENSE_COMMERCIAL_INTEGRITY_FAILED'
          ? '安装完整性无法确认，已停止启动。请保留项目和授权数据，联系授权方核验官方签名安装包后修复；不要删除数据目录。'
          : '请联系授权方核对安装包或本机数据目录。'
      dialog.showErrorBox('Canvas Studio Offline 无法启动', `${help}\n${code}`)
    }
  } finally {
    app.exit(1)
  }
}

// Pin the paid Chromium profile before app.ready, and before the lock or any file-backed service.
const commercialBootPolicy = COMMERCIAL_OFFLINE_EDITION
  ? resolveLicenseBootPolicy({ packaged: app.isPackaged, developmentBypassRequested: false })
  : null
const commercialAdmission = commercialBootPolicy?.mode === 'commercial-gated' && !isModelSmokeTest
  ? claimCommercialInstance(app)
  : null
// Authorization can be the only window, or there can be no window while startup is still pending.
let getCommercialMainWindow: (() => BrowserWindow | null) | undefined

if (commercialAdmission?.state === 'occupied') {
  reportCommercialBootBlocked('LICENSE_COMMERCIAL_INSTANCE_ACTIVE')
  app.exit(0)
} else if (commercialAdmission?.state === 'storage-unavailable') {
  stopCommercialBoot('LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE')
} else if (commercialAdmission?.state === 'lock-unavailable') {
  stopCommercialBoot('LICENSE_COMMERCIAL_INSTANCE_LOCK_UNAVAILABLE')
} else {
  if (commercialAdmission?.state === 'owner') {
    // The second invocation cannot start a command or open files; it only refocuses an existing window.
    app.on('second-instance', () => {
      if (quitting) return
      const target = getLicenseWindow() ?? getCommercialMainWindow?.()
      if (!target || target.isDestroyed()) return
      if (target.isMinimized()) target.restore()
      target.focus()
    })
  }
  void app.whenReady().then(onDesktopReady)
}

async function onDesktopReady(): Promise<void> {
  const licenseBoot = commercialBootPolicy ?? resolveLicenseBootPolicy({
    packaged: app.isPackaged,
    developmentBypassRequested: process.env.CANVAS_LICENSE_DEV_BYPASS === '1'
  })
  if (licenseBoot.mode === 'commercial-invalid' || (COMMERCIAL_OFFLINE_EDITION && isModelSmokeTest)) {
    stopCommercialBoot('LICENSE_COMMERCIAL_CONFIG_INVALID')
    return
  }
  const commercial = licenseBoot.mode === 'commercial-gated'
  if (commercial) {
    if (commercialAdmission?.state !== 'owner') {
      stopCommercialBoot('LICENSE_COMMERCIAL_INSTANCE_LOCK_UNAVAILABLE')
      return
    }
    // Only the paid owner may inspect the installation. Never open business or
    // authorization storage on a missing/invalid signature, verification fault or mismatch.
    let installationVerified = false
    try {
      installationVerified = await verifyCommercialInstallation(app, licenseBoot.root.kid)
    } catch {
      // Native/filesystem diagnostics can contain private paths. Report a stable code only.
    }
    if (installationVerified !== true) {
      stopCommercialBoot('LICENSE_COMMERCIAL_INTEGRITY_FAILED')
      return
    }
    try {
      initializeBootstrapLogger()
      logMainStarting()
    } catch {
      stopCommercialBoot('LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE')
      return
    }
  }

  // 仅安装传输适配器；请求阶段仍由 gateway/image.ts 的 emitGatewayEvent 统一记录。
  setImageNetworkFetch((input, init) => net.fetch(input instanceof URL ? input.href : input, init))
  electronApp.setAppUserModelId(commercial ? COMMERCIAL_OFFLINE_APP_ID : 'com.canvas-studio.app')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // ── 授权门禁（方案 §3.3）───────────────────────────────────────────────
  // 必须先于一切数据库访问（含进程锁的 SQLite 表）、诊断、密钥迁移、
  // 业务 IPC、媒体协议与外部接入：未激活时只提供授权窗。
  // 发行版与自用版跳过授权。自用版可以继续读取本机授权版已保存的设备密钥。
  let gate: LicenseGateOutcome | null = null
  let vault: SecretVault | null = null
  if (licenseBoot.mode === 'legacy-gated' || licenseBoot.mode === 'commercial-gated') {
    try {
      gate = await bootLicenseGate(licenseBoot.mode === 'commercial-gated' ? licenseBoot.root : undefined)
    } catch (error) {
      if (!commercial) throw error
      stopCommercialBoot('LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE')
      return
    }
    if (!gate) {
      return // 授权窗路径：waitForLicenseActivation 未通过，应用已退出
    }
  } else if (licenseBoot.mode === 'development-bypass') {
    log.warn('license: 已通过 CANVAS_LICENSE_DEV_BYPASS 跳过授权门禁（仅开发构建；发布包不生效）')
  }
  const licenseService = gate?.service

  // A single desktop owner per data store protects unsaved renderers even without local access.
  // 进程锁基于 SQLite，因此放在授权门禁之后（未授权实例不得触碰项目数据库）。
  try {
    desktopDataOwnership = acquireProcessLock('desktop-data-owner')
  } catch (error) {
    // Startup has not admitted this process: no business diagnostics or windows yet.
    // Use only stable, non-sensitive bootstrap codes, and close this connection
    // before app.exit bypasses the normal before-quit drain. Never release the live owner's row.
    try {
      log.warn(
        error instanceof GraphWriteInProgressError
          ? 'DESKTOP_OWNER_ACTIVE'
          : 'DESKTOP_OWNER_STARTUP_ERROR'
      )
    } catch {
      // Logger failure must not alter rejection.
    }
    try {
      closeDb()
    } catch {
      // Still fail closed; the OS will close this process's handles.
    }
    app.exit(1)
    return
  }
  // ── 门禁通过：进入既有业务启动路径 ─────────────────────────────────────

  // 数据目录锁准入后，先启用诊断，再执行业务：session_started / 上次非正常结束检查。
  await initDiagnostics()

  const database = getDb()
  const pendingDeletes = recoverProjectDeletions()
  if (pendingDeletes) {
    emitDomainEvent('project.delete.pending', '项目文件清理或还原待重试', {
      status: 'failed',
      attributes: { phase: 'startup', count: pendingDeletes }
    })
  }
  settleInterruptedCompositeRuns()
  // 发行版/自用版：预置即梦供应商与模型清单——打开模型设置即可见「即梦（本机 CLI）」，
  // 只需点「登录即梦」完成本机 OAuth 即可使用（CLI 已随包内置，无需下载）。
  if (LICENSE_GATE_DISABLED) {
    const dreaminaRow = database.prepare('SELECT id FROM providers WHERE id = ?').get('dreamina')
    if (!dreaminaRow) {
      try {
        await saveProvider({
          id: 'dreamina',
          name: '即梦（本机 CLI）',
          specId: 'dreamina',
          baseURL: '',
          models: [
            ...DREAMINA_IMAGE_MODELS.map((id) => ({ id, modality: 'image' as const })),
            ...DREAMINA_VIDEO_MODELS.map((id) => ({ id, modality: 'video' as const }))
          ]
        })
        log.info('distribution: 已预置即梦供应商（登录后即可使用）')
      } catch (error) {
        log.warn(`distribution: 即梦供应商预置失败：${String((error as Error).message).slice(0, 120)}`)
      }
    }
    // 千问创作网页额度通道：预置供应商与 7 个视频模型，打开设置扫码登录即可在视频节点里选用。
    const qianwenRow = database.prepare('SELECT id FROM providers WHERE id = ?').get('qianwen-web')
    if (!qianwenRow) {
      try {
        await saveProvider({
          id: 'qianwen-web',
          name: '千问创作（网页额度）',
          specId: 'qianwen-web',
          baseURL: '',
          models: QIANWEN_WEB_VIDEO_PROFILES.map((profile) => ({
            id: profile.id,
            name: profile.name,
            modality: 'video' as const
          }))
        })
        log.info('distribution: 已预置千问创作网页额度供应商（扫码登录后即可使用）')
      } catch (error) {
        log.warn(`distribution: 千问创作供应商预置失败：${String((error as Error).message).slice(0, 120)}`)
      }
    }
  }
  // P2 设备绑定密钥库：迁移在激活后的启动事务中执行（方案 §4.3）；
  // 失败的行保留原值并计入 pending，下次启动重试。plain:/裸值曾在磁盘上
  // 存在过可复制明文，结果里带轮换提示。
  if (gate) {
    vault = new SecretVault({ adapter: gate.adapter, database: getDb })
    setActiveVault(vault)
    setGateAdapter(gate.adapter)
    const migrationResult = await migrateSecretsToVault({ vault, database })
    if (migrationResult.migrated || migrationResult.pending) {
      log.info(
        `vault: 密钥迁移完成 ${migrationResult.migrated} 条，待修复 ${migrationResult.pending} 条` +
          (migrationResult.rotatedRecommended ? `；其中 ${migrationResult.rotatedRecommended} 条曾为可复制明文，建议在供应商侧轮换` : '')
      )
    }
  }
  if (OWNER_EDITION && database.prepare('SELECT 1 FROM secret_vault LIMIT 1').get()) {
    const { adapter } = await selectDeviceAdapter({ dataDir: getDataDir() })
    setActiveVault(new SecretVault({ adapter, database: getDb }))
    log.info('vault: 自用版已接入本机已有密钥库')
  }
  // 工作区健康扫描与过期临时文件清扫是纯家务（只产出报告/清扫，不影响首屏数据），
  // 延后到业务窗创建之后执行，避免同步目录全扫描挡住窗口创建（繁忙机器上尤其明显）。
  registerMediaProtocol()

  // 无界面真实验收：复用桌面端主进程的安全存储与网关，避免把真实 Token 测试建立在
  // 外部 GUI 自动化是否能捕获 Electron 窗口这一不稳定前提上。
  if (isModelSmokeTest) {
    const kindArg = process.argv.find((arg) => arg.startsWith('--model-smoke-kind='))
    const runVoiceClone = process.argv.includes('--model-smoke-voice-clone')
    const runVoiceDesign = process.argv.includes('--model-smoke-voice-design')
    const runChatNode = process.argv.includes('--model-smoke-chat-node')
    const requestedKinds = kindArg
      ?.slice('--model-smoke-kind='.length)
      .split(',')
      .map((kind) => kind.trim())
      .filter(
        (kind): kind is 'text' | 'image' | 'speech' =>
          kind === 'text' || kind === 'image' || kind === 'speech'
      )
    const { report, reportPath } = await runModelSmokeTest({
      kinds: requestedKinds?.length ? requestedKinds : undefined,
      // 单项复测不应顺带再花一次音色设计费用。
      includeVoiceDesign: !requestedKinds || runVoiceDesign,
      includeVoiceClone: !requestedKinds || runVoiceClone,
      includeChatNode: runChatNode
    })
    log.info(`model smoke test finished: ${reportPath}`)
    // stdout 只输出路径和汇总，完整报告不含密钥并写入用户数据目录。
    console.log(JSON.stringify({ reportPath, totals: report.totals }))
    app.exit(report.totals.fail > 0 ? 1 : 0)
    return
  }

  // 文件监听器用于外部文件变更；本地 Agent 仅通过主进程服务调用，不直写快照。
  // 窗口创建后赋值给引用，监听器通过 getter 延迟获取。
  let mainWindow: BrowserWindow | null = null
  if (commercial) getCommercialMainWindow = () => mainWindow
  const projectWatcher = new ProjectFileWatcher(() => mainWindow)
  let commercialDesktop: CommercialDesktop | undefined
  if (commercial) {
    if (!licenseService || !vault) {
      stopCommercialBoot('LICENSE_COMMERCIAL_CONFIG_INVALID')
      return
    }
    commercialDesktop = new CommercialDesktop({
      service: licenseService,
      vault,
      currentWindow: () => mainWindow,
      currentProject: () => projectWatcher.activeProjectId,
      expectedPage: pathToFileURL(mainRendererFile).href,
      quitting: () => quitting,
      stopLocalAccess: () => localAccess?.disable(),
      restartLocalAccess: () => {
        if (!quitting) void localAccess?.enable()
      },
      retireWindow: async (window) => {
        // Create the isolated window first to avoid a transient zero-window exit on Windows.
        createLicenseWindow()
        try {
          await retireCommercialWindow(window, drainInFlightProjectSaves)
        } catch {
          dialog.showErrorBox('离线授权已暂停', '工作窗口未能正常关闭，最近的修改可能没有保存。请重新启动并检查项目恢复副本。')
          throw new Error('COMMERCIAL_DESKTOP_CLOSE_FAILED')
        }
        projectWatcher.stopWatching()
        mainWindow = null
      },
      waitForActivation: () => waitForLicenseActivation(licenseService),
      reopen: () => {
        mainWindow = createWindow(commercialDesktop)
        closeLicenseWindow()
      },
      quit: () => app.quit()
    })
    bindCommercialDesktop(commercialDesktop)
  }

  registerProjectIpc(projectWatcher)
  app.on('browser-window-focus', (_event, focused) => {
    if (focused === mainWindow) projectWatcher.notifyExternalWrite()
  })
  registerLibraryIpc()
  registerMediaIpc()
  registerWorkspaceStateIpc(() => projectWatcher.activeProjectId, (id, version) => projectWatcher.notifySelfSave(version, id, projectWatcher.generation))
  registerWindowChromeIpc(() => mainWindow)
  registerCompositeIpc(projectWatcher)
  registerDiagnosticsIpc()
  const modelHost = new SqliteModelHost(database)
  const importedLegacyModels = await bootstrapLegacyProvidersToCatalog(modelHost)
  if (importedLegacyModels.length) {
    log.info(`model catalog: 已同步 ${importedLegacyModels.length} 个旧版模型配置，等待能力验证`)
  }
  registerModelIpc(modelHost, createDesktopModelRuntime(modelHost))
  mainWindow = createWindow(commercialDesktop)
  // 业务窗就绪后再关授权窗，避免零窗口触发 window-all-closed 退出。
  closeLicenseWindow()

  // 启动家务（健康扫描 + 过期成片临时文件清扫）延后到首屏之后：
  // 两者都只产出报告/清扫，不影响首屏数据；给首屏让出主进程事件循环。
  cancelWorkspaceMaintenance = scheduleWorkspaceMaintenance(database, () => quitting, () => {
    checkWorkspaceHealth({
      projectsDir: getProjectsDir(),
      projectIds: (
        database.prepare('SELECT id FROM projects WHERE deleted = 0').all() as Array<{ id: string }>
      ).map((row) => row.id),
      knownProjectIds: (
        database.prepare('SELECT id FROM projects').all() as Array<{ id: string }>
      ).map((row) => row.id)
    })
    // 数据根目录残留超过 24 小时的成片临时文件（tmp-video-*）兜底清扫；
    // 时限内不动，避免误删并行实例正在写的文件。
    const sweptVideoTemps = sweepStaleVideoTempFiles(getDataDir())
    if (sweptVideoTemps.length) {
      log.info(`workspace health: 已清扫 ${sweptVideoTemps.length} 个过期的成片临时文件`)
    }
  })

  // 系统恢复后在下一次敏感操作前复验（方案 §3.3）：resume 时完整复验，
  // 失效则停收新任务（业务守卫即刻拒绝）、关闭外部接入，回到授权窗等待重新激活。
  // 发行版无授权体系，不挂 resume 复验。
  if (gate && licenseService && vault) powerMonitor.on('resume', () => {
    void (async () => {
      const snapshot: LicenseSnapshot = await licenseService.evaluateOnBoot('resume')
      // The paid observer handles the same transition for resume, expiry and policy import.
      if (commercialDesktop) return
      vault.clearMemo()
      if (snapshot.state === 'active') return
      log.warn(`license: 系统恢复后授权失效（${snapshot.reasonCode ?? snapshot.state}），转入授权窗`)
      localAccess?.disable()
      // 先开授权窗再关业务窗，避免零窗口触发 window-all-closed 退出。
      createLicenseWindow()
      for (const window of BrowserWindow.getAllWindows()) {
        if (window !== getLicenseWindow()) window.close()
      }
      const activated = await waitForLicenseActivation(licenseService)
      if (!activated) {
        app.exit(0)
        return
      }
      mainWindow = createWindow()
      if (!quitting) await localAccess?.enable()
      closeLicenseWindow()
    })()
  })

  const keysService = gate && licenseService && vault
    ? new KeyPackageService({
    license: licenseService,
    vault,
    host: modelHost,
    database: () => getDb() as unknown as KeyPackageDatabase,
    trustedRoot: gate.keyPackageTrustRoot,
    signFn: (message) => gate.adapter.sign(message),
    unwrapFn: (wrapped) => gate.adapter.unwrap(wrapped),
    deviceKeys: async () => {
      const keys = await gate.adapter.readPublicKeys()
      return {
        wrapPublicKey: keys.wrapPublicKey,
        signPublicKey: keys.signPublicKey,
        deviceSummary: keys.deviceSummary
      }
    }
  })
  : null
  registerGatewayIpc(() => mainWindow, keysService ?? undefined)
  // F9 收尾：把**同一个** KeyPackageService 发布给 agent-access（导出/预览侧），
  // 外部入口经 keys-bridge 调用它；不另建实例、不绕开设备绑定与授权门禁。
  if (keysService) publishKeysPackageAccessPort(keysService)
  registerFlowAssetsIpc(() => mainWindow)
  registerFlowCommandsIpc(
    () => mainWindow,
    (desktop) =>
      registerFlowAgentsIpc(() => mainWindow, desktop, (projection) => {
        const active = mainWindow
        if (active && !active.isDestroyed())
          active.webContents.send(IPC.flowAgents.stateProjection, projection)
      }, createFlowRendererTrust(mainRendererEntry(commercialDesktop)))
  )

  const localAccessEnabled = process.argv.includes('--local-agent-access')
  const desktop = localAccessEnabled ? createAccessDesktop(() => mainWindow) : undefined
  // Internal GUI busy reports also protect deletion with external access disabled.
  registerLocalAgentTaskReports(() => mainWindow, localAccessEnabled)
  if (desktop) {
    localAccess = new LocalAccessLifecycle(
      () => startLocalAccessServer({
        dataDirectory: getDataDir(),
        appVersion: app.getVersion(),
        activeProjectId: () => projectWatcher.activeProjectId,
        diagnostics,
        desktop,
        settleOrphanedRuns: true
      }),
      (ready, failure) => {
        if (ready) emitDomainEvent('agent.access.server_ready', '本地外部接入已就绪')
        else emitDomainEvent('agent.access.server_failed', '本地外部接入未启动', {
          status: 'failed',
          attributes: failure ?? { phase: 'startup', code: 'ACCESS_START_FAILED' }
        })
      }
    )
    await localAccess.enable()
  }

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0 && (!commercialDesktop || commercialDesktop.canStartWork())) {
      mainWindow = createWindow(commercialDesktop)
    }
  })
}

app.on('window-all-closed', () => {
  if (process.platform === 'darwin') shutdownDeadlineAt = null
  else app.quit()
})

// 正常退出：等待日志 flush（≤2s，超时留非完整状态），写 session_ended，再关库退出。
app.on('before-quit', (event) => {
  if (quitting) return
  quitting = true
  // 先锁掉千问会话桥的隐藏窗口，别让它参与退出诊断的窗口枚举。
  closeQianwenBridge()
  cancelWorkspaceMaintenance?.()
  cancelWorkspaceMaintenance = undefined
  localAccess?.disable()
  event.preventDefault()
  if (shutdownDeadlineAt === null) {
    shutdownDeadlineAt = Date.now() + DIAGNOSTICS_QUIT_FLUSH_TIMEOUT_MS
  }
  void (async () => {
    try {
      let upstreamDrainComplete = rendererDiagnosticsComplete
      try {
        const windows = BrowserWindow.getAllWindows()
        const drained = await Promise.all(
          windows.map((window) => drainWindowDiagnostics(window, remainingShutdownTimeMs()))
        )
        upstreamDrainComplete = upstreamDrainComplete && drained.every(Boolean)
      } catch {
        upstreamDrainComplete = false
        log.warn('[diagnostics] renderer shutdown drain failed')
      }
      await drainInFlightProjectSaves(remainingShutdownTimeMs())
      rendererDiagnosticsComplete = upstreamDrainComplete
      if (diagnostics) {
        diagnostics.emit(mainProducer.build('app.session_ended', undefined, '主进程会话结束', {}))
        await diagnostics.flushOnQuit({
          upstreamDrainComplete,
          timeoutMs: remainingShutdownTimeMs()
        })
      }
    } catch {
      log.warn('[diagnostics] shutdown flush failed')
    } finally {
      try {
        desktopDataOwnership?.release()
      } catch {
        // Retain an unreleasable dead-owner row for conservative startup recovery.
      }
      desktopDataOwnership = null
      closeDb()
      app.quit()
    }
  })()
})
