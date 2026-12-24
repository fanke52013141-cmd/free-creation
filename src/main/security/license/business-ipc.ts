/**
 * 商业桌面端的业务入口。授权窗的隔离通道不经过这里。
 * 保持 Electron 原生 handle/on 绑定，不改动全局 ipcMain，也不影响历史发行版。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { ipcMain as nativeIpc } from 'electron'
import { IPC } from '../../../shared/contracts'
import { liteBridgePolicy } from '../../../shared/lite-bridge-policy'
import { COMMERCIAL_OFFLINE_EDITION, LITE_EDITION, LITE_MEDIA_EDITION } from '../../../shared/edition'
import type { CommercialDesktop } from './commercial-desktop'

const lite = LITE_EDITION ? liteBridgePolicy(LITE_MEDIA_EDITION) : null
let desktop: CommercialDesktop | undefined

export function bindCommercialDesktop(session: CommercialDesktop): void {
  if (desktop) throw new Error('COMMERCIAL_DESKTOP_ALREADY_BOUND')
  desktop = session
}

export function businessMediaAllowed(): boolean {
  return !COMMERCIAL_OFFLINE_EDITION || desktop?.canStartWork() === true
}

// Do not retain IPC arguments, prompts, project files or credentials in the async scope.
// An operation started before suspension cannot create a new transport on reactivation.
const acceptedWork = new AsyncLocalStorage<() => boolean>()
const allow = (): boolean => true
const deny = (): boolean => false

export function captureBusinessOperation(): () => boolean {
  if (!COMMERCIAL_OFFLINE_EDITION) return allow
  return acceptedWork.getStore() ?? desktop?.captureWork() ?? deny
}

export function businessOperationAllowed(): boolean {
  return !COMMERCIAL_OFFLINE_EDITION || (acceptedWork.getStore()?.() ?? businessMediaAllowed())
}

function blocked(): { ok: false; error: { code: string; message: string } } {
  return { ok: false, error: { code: 'LICENSE_REQUIRED', message: '请先完成本机授权' } }
}

export const ipcMain: Pick<Electron.IpcMain, 'handle' | 'on'> = {
  handle(channel, handler) {
    if (lite && !lite.allowsChannel(channel)) return
    if (!COMMERCIAL_OFFLINE_EDITION) return nativeIpc.handle(channel, handler)
    nativeIpc.handle(channel, (event, ...args) => {
      if (!desktop?.allows(event, channel, args[0])) {
        return channel === IPC.windowChrome.setFullscreen ? false : blocked()
      }
      const admitted = desktop.captureWork()
      // Keep the authorized renderer's final diagnostics flush alive, but never
      // give a suspended diagnostics callback a usable business scope.
      if (channel !== IPC.diagnostics.event && !admitted())
        return channel === IPC.windowChrome.setFullscreen ? false : blocked()
      return acceptedWork.run(admitted, () => handler(event, ...args))
    })
  },
  on(channel, listener) {
    if (lite && !lite.allowsChannel(channel)) return nativeIpc
    if (!COMMERCIAL_OFFLINE_EDITION) return nativeIpc.on(channel, listener)
    return nativeIpc.on(channel, (event, ...args) => {
      if (desktop?.allows(event, channel, args[0])) {
        listener(event, ...args)
      } else if (channel === IPC.project.saveSync || channel === IPC.project.saveRecoveryCopySync) {
        // A rejected sendSync must still return or its renderer can hang on shutdown.
        event.returnValue = blocked()
      }
    })
  }
}
