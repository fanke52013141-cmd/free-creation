import { DesktopAccessError, type AccessDesktop } from './desktop'
import {
  confirmProjectCreativeAnchor,
  disableProjectCreativeAnchor,
  getProjectCreativeView,
  ProjectCreativeError,
  updateProjectCreativeBrief,
  upsertProjectCreativeAnchor
} from '../store/project-creative-service'
import { ProjectCreativeRevisionConflictError } from '../store/projects.repo'
import { ProjectSaveStorageError } from '../store/project-save-error'
import type { AccessOperationId } from '../../shared/agent-access/registry'
import type {
  ProjectCreativeBrief,
  ProjectCreativeState,
  ProjectCreativeWriteResult
} from '../../shared/project-creative'

export interface ProjectCreativeOperationContext {
  desktop?: AccessDesktop
  activeProjectId: () => string | null
}

export const PROJECT_CREATIVE_OPERATION_IDS: ReadonlySet<AccessOperationId> = new Set([
  'project.creative.get',
  'project.creative.update',
  'project.creativeAnchor.upsert',
  'project.creativeAnchor.confirm',
  'project.creativeAnchor.disable'
] as AccessOperationId[])

function fail(error: unknown): never {
  if (error instanceof DesktopAccessError) throw error
  if (error instanceof ProjectCreativeRevisionConflictError) {
    throw new DesktopAccessError(
      'CREATIVE_REVISION_CONFLICT',
      false,
      `creative-revision:${error.expectedRevision}:${error.actualRevision}`
    )
  }
  if (error instanceof ProjectCreativeError) {
    throw new DesktopAccessError(
      error.code,
      false,
      `project-creative:${error.detail ?? error.code}`
    )
  }
  if (error instanceof ProjectSaveStorageError) {
    // 进入写路径后的存储故障结果不确定，保守按 unknown 交由调用方重读核对。
    throw new DesktopAccessError('SAVE_FAILED', true, `project-creative:${error.phase}`)
  }
  throw new DesktopAccessError('PROJECT_CREATIVE_FAILED', true, 'project-creative')
}

function saved(state: ProjectCreativeState): ProjectCreativeWriteResult {
  return { ...state, saved: true }
}

async function confirmAnchor(
  projectId: string,
  expectedRevision: number,
  anchorId: string,
  context: ProjectCreativeOperationContext
): Promise<unknown> {
  const before = getProjectCreativeView(projectId)
  const anchor = before.profile.anchors.find((item) => item.anchorId === anchorId)
  if (!anchor) throw new ProjectCreativeError('ANCHOR_NOT_FOUND', '锚点不存在')
  if (anchor.status === 'disabled') {
    throw new ProjectCreativeError('ANCHOR_DISABLED', '已停用锚点不能确认')
  }
  if (before.creativeRevision !== expectedRevision) {
    throw new ProjectCreativeRevisionConflictError(expectedRevision, before.creativeRevision)
  }
  if (anchor.status === 'confirmed') {
    if (anchor.integrity === 'verified') return saved(before)
    if (anchor.issue) throw new ProjectCreativeError(anchor.issue, '已确认锚点的媒体不可用')
  }
  if (context.activeProjectId() !== projectId) {
    throw new DesktopAccessError(
      'ACTIVE_PROJECT_REQUIRED',
      false,
      'project-creative-confirm: activate the project before human confirmation'
    )
  }
  if (!context.desktop) {
    throw new DesktopAccessError('DESKTOP_UNAVAILABLE', false, 'project-creative-confirm')
  }
  const reply = await context.desktop.ask(
    {
      action: 'confirm-sensitive',
      projectId,
      confirmTitle: '确认视觉参考锚点',
      confirmMessage: `确认将锚点 ${anchor.anchorId} 绑定到媒体 ${anchor.mediaId} 的当前内容？确认后若媒体被替换，档案会提示变化。`,
      confirmText: '确认锚点',
      cancelText: '取消'
    },
    // 与桌面确认弹窗共用的人工决策上限；不占用唯一写入槽。
    5 * 60 * 1000
  )
  if (!reply.authorized) {
    const code = String(reply.code ?? '').toUpperCase()
    if (code.includes('EXPIRED') || code.includes('TIMEOUT')) {
      throw new DesktopAccessError('HUMAN_DECISION_TIMEOUT', false, 'project-creative-confirm')
    }
    throw new DesktopAccessError('HUMAN_DENIED', false, 'project-creative-confirm')
  }
  return saved(confirmProjectCreativeAnchor(projectId, expectedRevision, anchorId))
}

export async function runProjectCreativeOperation(
  operationId: AccessOperationId,
  input: Record<string, unknown>,
  context: ProjectCreativeOperationContext
): Promise<unknown> {
  const projectId = input.projectId as string
  try {
    switch (operationId) {
      case 'project.creative.get':
        return getProjectCreativeView(projectId)
      case 'project.creative.update':
        return saved(
          updateProjectCreativeBrief(
            projectId,
            input.expectedCreativeRevision as number,
            input.brief as ProjectCreativeBrief
          )
        )
      case 'project.creativeAnchor.upsert': {
        const result = upsertProjectCreativeAnchor(
          projectId,
          input.expectedCreativeRevision as number,
          {
            projectId,
            expectedCreativeRevision: input.expectedCreativeRevision as number,
            ...(typeof input.anchorId === 'string' ? { anchorId: input.anchorId } : {}),
            mediaId: input.mediaId as string,
            role: input.role as never,
            ...(typeof input.note === 'string' ? { note: input.note } : {})
          }
        )
        return { ...saved(result.state), anchorId: result.anchorId }
      }
      case 'project.creativeAnchor.confirm':
        return await confirmAnchor(
          projectId,
          input.expectedCreativeRevision as number,
          input.anchorId as string,
          context
        )
      case 'project.creativeAnchor.disable':
        return saved(
          disableProjectCreativeAnchor(
            projectId,
            input.expectedCreativeRevision as number,
            input.anchorId as string
          )
        )
      default:
        throw new DesktopAccessError('UNSUPPORTED_OPERATION', false, 'project-creative-dispatch')
    }
  } catch (error) {
    fail(error)
  }
}
