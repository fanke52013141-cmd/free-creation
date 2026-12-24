import { LITE_EDITION } from '../../shared/edition'
import { dialog, safeStorage, type BrowserWindow } from 'electron'
import { businessMediaAllowed, ipcMain } from '../security/license/business-ipc'
import { IPC, type IpcEnvelope } from '../../shared/contracts'
import type { PiCapabilityCatalog } from '../../shared/pi-capabilities'
import { publishPiAccess } from '../agent-access/pi-capabilities-ops'
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../gateway/keycrypto'
import { fail, normalizeError, observe } from '../pi-capabilities/errors'
import { registerPiBroker } from '../pi-capabilities/runtime'
import { PiCapabilityService } from '../pi-capabilities/service'
import { getDb } from '../store/db'
import { openProject } from '../store/projects.repo'

function secureStorage(): void {
  if (!businessMediaAllowed()) fail('PI_SECRET_UNAVAILABLE')
  if (
    process.platform === 'linux' &&
    ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
  )
    fail('PI_SECRET_UNAVAILABLE')
}

export function registerPiCapabilityIpc(
  window: () => BrowserWindow | null,
  isActive: (projectId: string) => boolean
): void {
  const host = new PiCapabilityService(getDb(), {
    isActive: ({ projectId, nodeId, kind }) => {
      const active = window()
      if (!businessMediaAllowed() || !active || active.isDestroyed() || !isActive(projectId)) return false
      const project = openProject(projectId)
      const nodes = project?.nodes.filter((n) => n.id === nodeId)
      return project?.meta.id === projectId && nodes?.length === 1 && nodes[0].type === kind
    },
    confirm: async (detail) => {
      const active = window()
      if (!businessMediaAllowed() || !active || active.isDestroyed()) return false
      const answer = await dialog.showMessageBox(active, {
        type: 'warning',
        title: 'Free Creation · 节点能力',
        message: '需要你确认本次操作',
        detail,
        buttons: ['取消', '允许本次操作'],
        cancelId: 0,
        defaultId: 0,
        noLink: true
      })
      return businessMediaAllowed() && answer.response === 1 && active === window() && !active.isDestroyed()
    },
    chooseLocal: async () => {
      const active = window()
      if (!businessMediaAllowed() || !active || active.isDestroyed()) return
      const selection = await dialog.showOpenDialog(active, {
        title: '选择可信的独立 Node MCP 服务脚本',
        properties: ['openFile'],
        filters: [{ name: '独立 Node 脚本', extensions: ['mjs', 'cjs', 'js'] }]
      })
      if (
        !businessMediaAllowed() ||
        selection.canceled ||
        selection.filePaths.length !== 1 ||
        active !== window() ||
        active.isDestroyed()
      )
        return
      return selection.filePaths[0]
    },
    seal: (plain) => {
      secureStorage()
      return encryptSecret(plain)
    },
    unseal: (encrypted) => {
      secureStorage()
      if (!isEncryptedSecret(encrypted)) fail('PI_SECRET_UNAVAILABLE')
      return decryptSecret(encrypted)
    }
  })
  registerPiBroker(host)
  if (!LITE_EDITION) publishPiAccess((request) => host.dispatch(request, 'external'))
  ipcMain.handle(
    IPC.piCapabilities.manage,
    async (event, raw: unknown): Promise<IpcEnvelope<PiCapabilityCatalog>> => {
      try {
        const active = window()
        if (
          !active ||
          active.isDestroyed() ||
          event.sender !== active.webContents ||
          !event.senderFrame ||
          event.senderFrame !== event.sender.mainFrame
        )
          await observe(undefined, 'sender', async () => fail('PI_SENDER_REJECTED'))
        return { ok: true, data: await host.dispatch(raw) }
      } catch (error) {
        const { code, message } = normalizeError(error)
        return { ok: false, error: { code, message } }
      }
    }
  )
}
