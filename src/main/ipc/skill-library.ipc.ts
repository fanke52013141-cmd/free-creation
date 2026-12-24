import { LITE_EDITION } from '../../shared/edition'
import { type BrowserWindow } from 'electron'
import { ipcMain } from '../security/license/business-ipc'
import { IPC, type IpcEnvelope } from '../../shared/contracts'
import { FlowSkillStore } from '../agent-flow/skill-store'
import { getDb } from '../store/db'
import { AgentRuntimeError, type FixedSkill } from '../../shared/agent-flow/runtime-contracts'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newTraceId, newSpanId } from '../../shared/observability'
import { SkillCatalogRequestSchema, type SkillCatalog } from '../../shared/skill-catalog'
import { SkillCatalogError, SkillCatalogStore } from '../skill-catalog'
import { publishSkillCatalogAccess } from '../agent-access/skill-catalog-ops'

export function registerSkillLibraryIpc(
  window: () => BrowserWindow | null,
  isSavedActiveProject?: (projectId: string) => boolean
): void {
  const store = new FlowSkillStore(getDb())
  const currentWindow = (): BrowserWindow | null => {
    const active = window()
    return active && !active.isDestroyed() ? active : null
  }
  const catalog = new SkillCatalogStore(
    getDb(),
    (projectId) => Boolean(currentWindow() && isSavedActiveProject?.(projectId))
  )
  if (!LITE_EDITION) publishSkillCatalogAccess((projectId, page) => catalog.list(projectId, page))
  ipcMain.handle(
    IPC.skillLibrary.catalog,
    (event, raw: unknown): IpcEnvelope<SkillCatalog> => {
      try {
        const active = currentWindow()
        if (
          !active ||
          event.sender !== active.webContents ||
          !event.senderFrame ||
          event.senderFrame !== active.webContents.mainFrame
        )
          throw new SkillCatalogError('SKILL_CATALOG_SENDER_REJECTED')
        const parsed = SkillCatalogRequestSchema.safeParse(raw)
        if (!parsed.success) throw new SkillCatalogError('SKILL_CATALOG_INVALID')
        const { projectId, offset, limit } = parsed.data
        return { ok: true, data: catalog.list(projectId, { offset, limit }) }
      } catch (error) {
        const safe =
          error instanceof SkillCatalogError
            ? error
            : new SkillCatalogError('SKILL_CATALOG_SOURCE_UNAVAILABLE')
        if (safe.code === 'SKILL_CATALOG_INVALID' || safe.code === 'SKILL_CATALOG_SENDER_REJECTED')
          emitGatewayEvent(
            'skill.library.failed',
            '技能目录请求被拒绝',
            { traceId: newTraceId(), spanId: newSpanId() },
            { status: 'failed', attributes: { phase: 'catalog-admission', code: safe.code } }
          )
        return { ok: false, error: { code: safe.code, message: safe.message } }
      }
    }
  )
  for (const channel of [IPC.skillLibrary.list, IPC.skillLibrary.install]) {
    ipcMain.handle(channel, (event, raw: unknown): IpcEnvelope<FixedSkill[] | FixedSkill> => {
      const active = window()
      if (
        !active ||
        active.isDestroyed() ||
        event.sender !== active.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        emitGatewayEvent(
          'skill.library.failed',
          'Skill 库操作被拒绝',
          {
            traceId: newTraceId(),
            spanId: newSpanId()
          },
          { status: 'failed', attributes: { phase: 'authorize', code: 'SKILL_SENDER_REJECTED' } }
        )
        return {
          ok: false,
          error: { code: 'SKILL_SENDER_REJECTED', message: '此窗口无法操作技能库' }
        }
      }
      try {
        return {
          ok: true,
          data: channel === IPC.skillLibrary.list ? store.list() : store.import(raw)
        }
      } catch (error) {
        const code = error instanceof AgentRuntimeError ? error.code : 'SKILL_STORAGE_FAILED'
        return {
          ok: false,
          error: {
            code,
            message:
              code === 'SKILL_VERSION_IMMUTABLE'
                ? '该技能版本已存在且内容不同，请更新版本号后安装'
                : '技能读取或安装失败，请检查包格式和存储空间'
          }
        }
      }
    })
  }
}
