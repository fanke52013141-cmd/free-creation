/**
 * 窗口 chrome IPC：真·系统全屏切换与状态回推。
 *
 * 背景：Windows 下 titleBarOverlay 原生最小化/最大化/关闭按钮由系统绘制、固定占据
 * 右上角，DOM 无法遮盖；只有进入系统全屏（win.setFullScreen）系统才会隐藏它们，
 * 弹窗级「全屏显示」才能做到右上角只剩自身的退出全屏按钮。
 *
 * 边界：
 * - 仅视图层窗口状态，不读写任何业务数据；
 * - enter/leave-full-screen 双向回推，F11 等系统路径也能同步 renderer；
 * - 窗口不存在或已销毁时幂等返回当前状态，不抛错。
 */
import { type BrowserWindow } from 'electron'
import { ipcMain } from '../security/license/business-ipc'
import { IPC } from '../../shared/contracts'

export function registerWindowChromeIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle(IPC.windowChrome.setFullscreen, (_event, full: unknown): boolean => {
    const win = getWindow()
    if (!win || win.isDestroyed()) return false
    const next = full === true
    if (win.isFullScreen() !== next) win.setFullScreen(next)
    return win.isFullScreen()
  })
}

/** 在 createWindow 里挂载：系统进入/退出全屏时向 renderer 回推最新状态。 */
export function forwardWindowFullscreenState(win: BrowserWindow): void {
  const send = (): void => {
    if (!win.isDestroyed()) win.webContents.send(IPC.windowChrome.fullscreenState, win.isFullScreen())
  }
  win.on('enter-full-screen', send)
  win.on('leave-full-screen', send)
}
