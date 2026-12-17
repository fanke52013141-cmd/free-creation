import { dialog, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { extname } from 'node:path'
import { IPC } from '../../../shared/contracts'
import { readLicenseFile } from '../../ipc/license.ipc'
import { LicenseError } from './errors'
import { setCommercialBusinessSuspended } from './gate'
import type { LicenseService, LicenseSnapshot } from './service'
import type { SecretVault } from '../keystore/vault'

interface CommercialDesktopOptions {
  service: LicenseService
  vault: Pick<SecretVault, 'suspend' | 'resume'>
  currentWindow(): BrowserWindow | null
  currentProject(): string | null
  expectedPage: string
  quitting(): boolean
  stopLocalAccess(): void
  restartLocalAccess?(): void
  // Close only the retired business window, allowing normal save and recovery handling.
  retireWindow(window: BrowserWindow | null): Promise<void>
  waitForActivation(): Promise<boolean>
  reopen(): void
  quit(): void
}

type Sender = Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>

function isLocalMainFrame(window: BrowserWindow, page: string): boolean {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return false
  const frame = window.webContents.mainFrame
  return !!frame && !frame.detached && !frame.isDestroyed() && frame.url === page
}

function policyFailure(error: unknown): string {
  if (error instanceof LicenseError) {
    switch (error.code) {
      case 'COMMERCIAL_POLICY_STALE':
      case 'COMMERCIAL_POLICY_NOT_CUMULATIVE':
      case 'COMMERCIAL_POLICY_CONFLICT':
      case 'ACTIVATION_STORE_FAILED':
      case 'LICENSE_FILE_NOT_REGULAR':
      case 'LICENSE_FILE_UNREADABLE':
      case 'FILE_TOO_LARGE':
        return error.message
    }
  }
  // Do not echo an OS error, selected path, policy bytes, or signer material.
  return '未能验证撤销策略。请使用授权方提供的有效 .cspolicy 文件。'
}

/** One per paid desktop process. The native command does not accept renderer-supplied data. */
export class CommercialDesktop {
  private suspended = false
  private importing = false
  private epoch = 0
  private closingProject: string | null = null

  constructor(private readonly options: CommercialDesktopOptions) {
    options.service.observeCommercialState((state) => this.stateChanged(state))
  }

  /** An old callback cannot inherit a replacement activation, even on the same project. */
  captureWork(): () => boolean {
    const epoch = this.epoch
    if (!this.canStartWork()) return () => false
    return () => this.epoch === epoch && this.canStartWork()
  }

  canStartWork(): boolean {
    if (this.suspended || this.options.quitting()) return false
    try {
      this.options.service.assertActive('desktop.admission')
      return true
    } catch {
      return false
    }
  }

  allows(event: Sender, channel: string, input: unknown): boolean {
    try {
      const window = this.options.currentWindow()
      if (
        !window ||
        !isLocalMainFrame(window, this.options.expectedPage) ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame
      )
        return false
      if (this.canStartWork()) return true
      // An already open, local document may finish its normal beforeunload save or recovery.
      // Do not authorize arbitrary projects, asynchronous new edits, export or any model work.
      if (channel === IPC.diagnostics.event) return true
      const project = this.suspended ? this.closingProject : this.options.currentProject()
      return (
        !!project &&
        (channel === IPC.project.saveSync || channel === IPC.project.saveRecoveryCopySync) &&
        !!input &&
        typeof input === 'object' &&
        'id' in input &&
        input.id === project
      )
    } catch {
      // Electron can detach a frame while a queued event is delivered.
      return false
    }
  }

  menu(window: BrowserWindow): MenuItemConstructorOptions {
    return {
      label: '离线授权',
      submenu: [
        {
          label: '导入撤销策略…',
          accelerator: 'CommandOrControl+Alt+Shift+L',
          click: (_item, target) => {
            if (target === window) void this.choosePolicy(window)
          }
        }
      ]
    }
  }

  private async choosePolicy(window: BrowserWindow): Promise<void> {
    if (this.importing) return
    this.importing = true
    const epoch = this.epoch
    let navigated = false
    const invalidate = (): void => {
      navigated = true
    }
    try {
      if (
        window !== this.options.currentWindow() ||
        !isLocalMainFrame(window, this.options.expectedPage) ||
        !window.isFocused() ||
        window.webContents.focusedFrame !== window.webContents.mainFrame ||
        !this.canStartWork()
      )
        return
      const frame = window.webContents.mainFrame
      const current = (): boolean => {
        try {
          return (
            epoch === this.epoch &&
            !navigated &&
            window === this.options.currentWindow() &&
            isLocalMainFrame(window, this.options.expectedPage) &&
            frame === window.webContents.mainFrame &&
            this.canStartWork()
          )
        } catch {
          return false
        }
      }
      window.webContents.on('did-start-navigation', invalidate)
      window.on('close', invalidate)
      try {
        const selection = await dialog.showOpenDialog(window, {
          title: '导入撤销策略',
          filters: [{ name: '离线撤销策略', extensions: ['cspolicy'] }],
          properties: ['openFile']
        })
        if (selection.canceled || selection.filePaths.length !== 1 || !current()) return
        const path = selection.filePaths[0]
        if (extname(path).toLowerCase() !== '.cspolicy') throw new Error('INVALID_POLICY_SELECTION')
        const text = await readLicenseFile(path, 'policy')
        if (!current()) return
        const result = await this.options.service.importRevocationPolicy(text, current)
        if (!current()) return // Committed suspension is explained in the isolated license window.
        await dialog.showMessageBox(window, {
          type: 'info',
          title: '离线授权',
          message: result.applied
            ? '撤销策略已更新，当前授权仍然有效。'
            : '此策略已生效，无需重复导入。'
        })
      } catch (error) {
        if (current()) {
          await dialog.showMessageBox(window, {
            type: 'warning',
            title: '撤销策略未导入',
            message: policyFailure(error)
          })
        }
      } finally {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.removeListener('did-start-navigation', invalidate)
        }
        window.removeListener('close', invalidate)
      }
    } catch {
      // A destroyed window or an unavailable dialog cannot grant access or reverse a committed policy.
    } finally {
      this.importing = false
    }
  }

  private stateChanged(state: LicenseSnapshot['state']): void {
    if (state === 'active') {
      if (!this.suspended) this.options.vault.resume()
      return
    }
    if (state === 'checking') {
      this.options.vault.suspend()
      return
    }
    if (this.suspended || this.options.quitting()) return
    this.suspended = true
    this.epoch++
    setCommercialBusinessSuspended(true)
    this.options.vault.suspend()
    // Stop entry synchronously, before the first async drain or a fresh activation.
    try {
      this.options.stopLocalAccess()
      this.closingProject = this.options.currentProject()
      const window = this.options.currentWindow()
      if (window && !window.isDestroyed()) {
        window.setEnabled(false)
        window.hide()
      }
      void this.recover(window).catch(() => this.options.quit())
    } catch {
      this.options.quit()
    }
  }

  private async recover(window: BrowserWindow | null): Promise<void> {
    await this.options.retireWindow(window)
    this.closingProject = null
    if (this.options.quitting()) return
    if (!(await this.options.waitForActivation())) {
      this.options.quit()
      return
    }
    // A previous activation can never revive a retired renderer or its in-flight secrets.
    if (this.options.quitting()) return
    this.options.service.assertActive('desktop.reopen')
    // Create the new window while the retired process is still blocked. Never briefly
    // reopen access when window creation throws (e.g. exhausted desktop resources).
    this.options.reopen()
    this.options.vault.resume()
    this.suspended = false
    setCommercialBusinessSuspended(false)
    // startLocalAccessServer asserts the global gate before binding a fresh descriptor.
    this.options.restartLocalAccess?.()
  }
}

/**
 * Keep beforeunload (optimistic save / recovery fallback) alive and wait for the actual close.
 * An unresponsive renderer must not silently overlap a newly authorized workbench.
 */
export async function retireCommercialWindow(
  window: BrowserWindow | null,
  drainSaves: (timeoutMs: number) => Promise<void>,
  timeoutMs = 8000
): Promise<void> {
  await drainSaves(2000)
  if (window && !window.isDestroyed()) {
    await new Promise<void>((resolve, reject) => {
      const closed = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        window.removeListener('closed', closed)
        reject(new Error('COMMERCIAL_WINDOW_DRAIN_TIMED_OUT'))
      }, timeoutMs)
      window.once('closed', closed)
      try {
        window.close()
      } catch (error) {
        window.removeListener('closed', closed)
        clearTimeout(timer)
        reject(error)
      }
    })
  }
  await drainSaves(2000)
}
