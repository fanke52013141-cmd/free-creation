// 千问创作网页（create.qianwen.com）登录会话桥。
//
// 为什么需要它：千问创作网页的登录态保存在 HttpOnly Cookie（tongyi_sso_ticket）里，
// 主进程的 Node fetch 带不上这份 Cookie（直连会返回 2007 未登录）。只有持有登录态的
// 浏览器页面里发同源请求，才能复用网页账号的登录态和积分额度。
//
// 做法：主进程维护一个持久 partition（persist:qianwen-web）的 Electron 窗口，加载
// 千问创作页；所有接口调用都在这个页面上下文里 fetch（credentials: include）。
// 该 partition 与主窗口、系统浏览器的登录态互相隔离。
import { BrowserWindow, session } from 'electron'
import type { QianwenSessionStatus } from '../../shared/contracts'
import { emitGatewayEvent } from '../diagnostics/gateway-events'

export const QIANWEN_PARTITION = 'persist:qianwen-web'
export const QIANWEN_PAGE_URL =
  'https://create.qianwen.com/r/ai-studio-pc/main/gen?tab=video&click=ai_generate'
export const QIANWEN_API_ORIGIN = 'https://ai-studio-create.qianwen.com'
const QIANWEN_LOGIN_COOKIE = 'tongyi_sso_ticket'

let qianwenWindow: BrowserWindow | null = null
let windowReady: Promise<void> | null = null
let idleTimer: NodeJS.Timeout | null = null
const IDLE_CLOSE_MS = 5 * 60 * 1000

export interface PageFetchResult {
  status: number
  text: string
}

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleClose(): void {
  clearIdleTimer()
  idleTimer = setTimeout(() => {
    const win = qianwenWindow
    if (!win || win.isDestroyed()) return
    // 用户正开着登录窗时不关；其余情况释放内存。
    if (win.isVisible()) {
      scheduleIdleClose()
      return
    }
    destroyQianwenWindow()
  }, IDLE_CLOSE_MS)
  idleTimer.unref?.()
}

function destroyQianwenWindow(): void {
  clearIdleTimer()
  const win = qianwenWindow
  qianwenWindow = null
  windowReady = null
  if (win && !win.isDestroyed()) win.destroy()
}

/** 应用退出时调用，避免隐藏窗口拖住进程。 */
export function closeQianwenBridge(): void {
  destroyQianwenWindow()
}

async function createQianwenWindow(show: boolean): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show,
    autoHideMenuBar: true,
    title: '千问创作 · 登录',
    webPreferences: {
      partition: QIANWEN_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.setMenu(null)
  win.on('closed', () => {
    if (qianwenWindow === win) {
      qianwenWindow = null
      windowReady = null
    }
  })
  // 用户手动关掉可见的登录窗时，不应该连带退出主应用。
  qianwenWindow = win
  const ready = win
    .loadURL(QIANWEN_PAGE_URL)
    .then(() => undefined)
    .catch(() => {
      // 页面加载失败只影响会话可用性，由后续查询返回「未登录」；这里只记一条脱敏诊断。
      emitGatewayEvent('qianwen.page_load_failed', '千问创作页面加载失败', undefined, {
        level: 'warn',
        status: 'failed'
      })
    })
  windowReady = ready
  return win
}

/** 确保会话窗口存在并已加载千问创作页。 */
async function ensureQianwenWindow(options: { show?: boolean } = {}): Promise<BrowserWindow> {
  clearIdleTimer()
  let win = qianwenWindow
  if (!win || win.isDestroyed()) {
    win = await createQianwenWindow(Boolean(options.show))
  } else if (options.show && !win.isVisible()) {
    win.show()
    win.focus()
  }
  if (windowReady) await windowReady
  return win
}

/** 在千问页面上下文执行一段脚本（支持 async/await，返回 Promise 结果）。 */
async function evalInPage<T>(win: BrowserWindow, code: string): Promise<T> {
  return (await win.webContents.executeJavaScript(`(async () => { ${code} })()`, true)) as T
}

/**
 * 在千问创作页的页面上下文里 fetch 千问 API（自动带登录 Cookie）。
 * path 形如 `/api/web/credit/total`。
 */
export async function qianwenPageFetch(
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<PageFetchResult> {
  const win = await ensureQianwenWindow()
  // 传完整地址时原样请求（素材上传走 aistudio-resource.qianwen.com）；否则按 API 源拼路径。
  const url = /^https?:\/\//.test(path) ? path : `${QIANWEN_API_ORIGIN}${path}`
  const method = init.method ?? 'POST'
  const body = init.body === undefined ? '{}' : JSON.stringify(init.body)
  const result = await evalInPage<PageFetchResult>(
    win,
    `
    try {
      const res = await fetch(${JSON.stringify(url)}, {
        method: ${JSON.stringify(method)},
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: ${JSON.stringify(body)},
        signal: AbortSignal.timeout(30000)
      });
      const text = await res.text();
      return { status: res.status, text };
    } catch (error) {
      return { status: 0, text: String(error) };
    }
    `
  )
  scheduleIdleClose()
  return result
}

/** 页面全局里的请求指纹（browserId / 风控 nonce）；每次提交前在页面上下文现取。 */
export interface QianwenPageStamp {
  chid: string
  token: string
  browserId: string
  timestamp: number
  nonceId: string
  signKey: string
  product: 'ai_studio'
  platform: 'pc'
}

export async function qianwenPageStamp(): Promise<QianwenPageStamp | null> {
  const win = await ensureQianwenWindow()
  const stamp = await evalInPage<QianwenPageStamp | null>(
    win,
    `
    try {
      const raw = (() => {
        try { const parsed = JSON.parse(localStorage.getItem('__z_br_uid') || 'null'); return parsed && typeof parsed === 'object' ? parsed.value : undefined } catch { return undefined }
      })();
      const browserId = typeof raw === 'string' && raw ? raw : '';
      const sm = window.__sm_req_token__ || {};
      const hex = () => Array.from({ length: 32 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
      if (!browserId) return null;
      return {
        chid: hex(),
        token: hex(),
        browserId,
        timestamp: Date.now(),
        nonceId: typeof sm.nonceId === 'string' ? sm.nonceId : '',
        signKey: typeof sm.signKey === 'string' ? sm.signKey : '',
        product: 'ai_studio',
        platform: 'pc'
      };
    } catch { return null; }
    `
  )
  scheduleIdleClose()
  return stamp
}

/** 读取登录 Cookie（Electron 主进程可读 HttpOnly Cookie）。 */
async function hasLoginCookie(): Promise<boolean> {
  const ses = session.fromPartition(QIANWEN_PARTITION)
  const cookies = await ses.cookies.get({ name: QIANWEN_LOGIN_COOKIE })
  const nowSec = Date.now() / 1000
  return cookies.some((cookie) => !cookie.expirationDate || cookie.expirationDate > nowSec)
}

export async function qianwenSessionStatus(): Promise<QianwenSessionStatus> {
  const loggedIn = await hasLoginCookie()
  const win = await ensureQianwenWindow()
  let origin = ''
  try {
    origin = win.webContents.getURL()
  } catch {
    origin = ''
  }
  if (!loggedIn) {
    return { loggedIn: false, windowOpen: !win.isDestroyed() && win.isVisible() }
  }
  // 页面若被重定向到登录页，页面上下文不在 create.qianwen.com 下，先导航回来再查积分。
  if (!origin.startsWith('https://create.qianwen.com/')) {
    await win.loadURL(QIANWEN_PAGE_URL).catch(() => undefined)
  }
  const res = await qianwenPageFetch('/api/web/credit/total', { body: {} })
  let totalAmount: number | undefined
  try {
    const parsed = JSON.parse(res.text) as {
      code?: number
      success?: boolean
      data?: { totalAmount?: number }
    }
    if (parsed.code === 0 && typeof parsed.data?.totalAmount === 'number')
      totalAmount = parsed.data.totalAmount
    else if (parsed.code === 2007) return { loggedIn: false }
  } catch {
    // 解析失败保持 loggedIn 的 Cookie 判断
  }
  return { loggedIn: true, totalCredit: totalAmount }
}

/** 打开可见的登录窗口，由用户本人扫码登录。 */
export async function openQianwenLoginWindow(): Promise<QianwenSessionStatus> {
  await ensureQianwenWindow({ show: true })
  return qianwenSessionStatus()
}

export function hideQianwenLoginWindow(): void {
  const win = qianwenWindow
  if (win && !win.isDestroyed()) {
    win.hide()
    scheduleIdleClose()
  }
}

export async function logoutQianwen(): Promise<{ loggedOut: true }> {
  const ses = session.fromPartition(QIANWEN_PARTITION)
  await ses.clearStorageData()
  await ses.clearCache().catch(() => undefined)
  destroyQianwenWindow()
  return { loggedOut: true }
}