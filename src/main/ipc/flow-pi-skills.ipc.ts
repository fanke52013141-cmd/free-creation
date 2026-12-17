import { dialog, type BrowserWindow } from 'electron'
import { businessOperationAllowed, ipcMain } from '../security/license/business-ipc'
import { IPC, type IpcEnvelope } from '../../shared/contracts'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { FLOW_PI_SKILL_ERRORS, FlowPiSkillRequestSchema,
  type FlowPiSkillErrorCode, type FlowPiSkillGrantView } from '../../shared/agent-flow/flow-pi-skill'
import { FlowPiSkillGrantStore, savedFlowPiSkillScope } from '../agent-flow/flow-pi-skills'
import { CoordinationStore } from '../agent-flow/coordination-store'
import { readFlowPiRecipient, requireFlowPiRecipient } from '../model-host/flow-pi-recipient'
import { getDb } from '../store/db'
import { openProject } from '../store/projects.repo'

const fail = (code: FlowPiSkillErrorCode): never => {
  throw new AgentRuntimeError(code, 'flow-pi-authorization')
}
const safeCode = (error: unknown): FlowPiSkillErrorCode =>
  error instanceof AgentRuntimeError && Object.hasOwn(FLOW_PI_SKILL_ERRORS, error.code)
    ? error.code as FlowPiSkillErrorCode : 'FLOW_PI_SKILL_STORAGE_FAILED'
const display = (value: string): string =>
  value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').slice(0, 160)

/** No CLI/MCP channel for approval; a remembered studio selection is not approval. */
export function registerFlowPiSkillsIpc(
  window: () => BrowserWindow | null,
  isSavedActiveProject: (projectId: string) => boolean
): void {
  const store = new FlowPiSkillGrantStore(getDb())
  const coordinator = new CoordinationStore(getDb())
  ipcMain.handle(IPC.skillLibrary.flowPiGrant, async (event, raw: unknown): Promise<IpcEnvelope<FlowPiSkillGrantView>> => {
    try {
      const request = FlowPiSkillRequestSchema.safeParse(raw)
      if (!request.success) return fail('FLOW_PI_SKILL_REQUEST_INVALID')
      const { action, ...scope } = request.data
      const active = window()
      const authorizedSender = (): boolean =>
        businessOperationAllowed() && !!active && window() === active && !active.isDestroyed() &&
        event.sender === active.webContents && !!event.senderFrame &&
        event.senderFrame === active.webContents.mainFrame && isSavedActiveProject(scope.projectId)
      const read = (): ReturnType<typeof savedFlowPiSkillScope> => {
        if (!authorizedSender()) return fail('FLOW_PI_SKILL_SCOPE_INVALID')
        const file = openProject(scope.projectId)
        if (!file) return fail('FLOW_PI_SKILL_SCOPE_INVALID')
        return savedFlowPiSkillScope(file, scope)
      }
      const idle = (): void => {
        const current = coordinator.latest(scope.projectId, scope.coordinatorNodeId)
        if (current && ['ready', 'running', 'waiting', 'blocked'].includes(current.state))
          fail('FLOW_PI_SKILL_SCOPE_BUSY')
      }
      const saved = read()
      if (action === 'revoke') {
        store.revoke(scope)
        return { ok: true, data: saved.method
          ? { state: 'authorization-required', method: saved.method } : { state: 'not-declared' } }
      }
      if (!saved.method) {
        return { ok: true, data: { state: 'not-declared' } }
      }
      if (action === 'inspect') {
        try {
          store.assertMetadataReady(saved)
          const route = readFlowPiRecipient(getDb(), saved.modelDefinitionId)
          const recipient = { origin: new URL(route.baseUrl).origin, connectionId: route.connectionId, modelId: route.modelId }
          try {
            return { ok: true, data: { state: store.authorized(saved) ? 'authorized' : 'authorization-required', method: saved.method, recipient } }
          } catch (error) {
            const errorCode = safeCode(error)
            if (errorCode !== 'FLOW_PI_SKILL_RECIPIENT_CHANGED') throw error
            return { ok: true, data: { state: 'authorization-required', method: saved.method, recipient, errorCode } }
          }
        } catch (error) {
          return { ok: true, data: { state: 'unavailable', method: saved.method, errorCode: safeCode(error) } }
        }
      }
      idle()
      const route = readFlowPiRecipient(getDb(), saved.modelDefinitionId)
      const recipient = { origin: new URL(route.baseUrl).origin, connectionId: route.connectionId, modelId: route.modelId }
      const metadata = store.assertMetadataReady(saved)
      const initial = store.declarationHash(saved)
      const previous = store.revision(scope)
      const approved = await dialog.showMessageBox(active!, {
        type: 'warning',
        title: '批准流程使用固定 Pi 内容',
        message: `在本项目的专业环节「${display(saved.title)}」允许以下固定内容？`,
        detail: [
          `接收方：${display(recipient.origin)} · 连接 ${display(recipient.connectionId)} · 模型 ${display(recipient.modelId)}`,
          '此授权只允许将列出的文本发送给此环节的模型。不安装、不启用任何技能，不授予工具；讨论也不会自动附带这些文件。',
          ...metadata.bindings.map(({ pin, resources }) => [
            `Pi · ${pin.id}@${pin.version}`,
            pin.contentHash,
            resources?.length ? `核心正文 + ${resources.map(display).join('、')}` : '仅核心正文'
          ].join('\n'))
        ].join('\n\n'),
        buttons: ['取消', '批准使用固定内容'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      if (approved.response !== 1) return fail('FLOW_PI_SKILL_CANCELLED')
      const latest = read()
      idle()
      if (!latest.method || store.declarationHash(latest) !== initial) return fail('FLOW_PI_SKILL_SCOPE_CHANGED')
      requireFlowPiRecipient(getDb(), latest.modelDefinitionId, route.fingerprint)
      store.saveConfirmed(latest, previous, route.fingerprint)
      return { ok: true, data: { state: 'authorized', method: latest.method, recipient } }
    } catch (error) {
      const code = safeCode(error)
      return { ok: false, error: { code, message: FLOW_PI_SKILL_ERRORS[code] } }
    }
  })
}
