// 项目 IPC handlers（信封规范见《技术框架与规范》§10）
import { dialog, BrowserWindow } from 'electron'
import { ipcMain } from '../security/license/business-ipc'
import { IPC } from '../../shared/contracts'
import type {
  BootstrapInfo,
  ExportCanvasStructureInput,
  GatewayDiagnosticsContext,
  IpcEnvelope,
  SaveProjectInput
} from '../../shared/contracts'
import type { ProjectFile, ProjectMeta } from '../../shared/types'
import {
  GraphVersionConflictError,
  GraphWriteInProgressError
} from '../../shared/graph-snapshot-sync'
import { getSetting, setSetting } from '../store/db'
import { licenseSnapshot } from '../security/license/gate'
import * as repo from '../store/projects.repo'
import {
  getProjectConcurrency, readProjectConcurrency, setProjectConcurrency, onProjectConcurrencyChanged, ProjectConcurrencyError
} from '../store/project-concurrency'
import { configureGenerationAdmission, refreshGenerationAdmission } from '../gateway/generation-admission'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import { exportProject, importProject } from '../store/transfer'
import { exportCanvasStructure, importCanvasStructure } from '../store/canvas-structure-transfer'
import { AccessFailure } from '../agent-access/access-failure'
import { assertProjectDeletable } from '../agent-access/project-delete-ops'
import {
  confirmProjectCreativeAnchor,
  disableProjectCreativeAnchor,
  getProjectCreativeView,
  ProjectCreativeError,
  updateProjectCreativeBrief,
  upsertProjectCreativeAnchor
} from '../store/project-creative-service'
import type {
  ConfirmProjectCreativeAnchorInput,
  ProjectCreativeState,
  ProjectCreativeWriteResult,
  SaveProjectCreativeBriefInput,
  UpsertProjectCreativeAnchorInput,
  UpsertProjectCreativeAnchorResult
} from '../../shared/project-creative'
import { ProjectFileWatcher } from './project-watcher'
import { newTraceId, newSpanId } from '../../shared/observability'
import { projectSaveFailureDiagnostics } from '../store/project-save-error'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'

function ok<T>(data: T): IpcEnvelope<T> {
  return { ok: true, data }
}

function err(code: string, message: string): IpcEnvelope<never> {
  return { ok: false, error: { code, message } }
}

function projectSaveContext(input: SaveProjectInput): GatewayDiagnosticsContext {
  return { traceId: newTraceId(), spanId: newSpanId(), projectId: input.id }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Main-process validation is required because preload IPC is a public trust boundary. */
function hasInvalidAgentConfig(input: SaveProjectInput): boolean {
  const candidates: unknown[] = []
  const addNodes = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!isRecord(node)) continue
      if (node.type === 'agent' && isRecord(node.params)) candidates.push(node.params.config)
      if (isRecord(node.props) && node.props.nodeType === 'agent')
        candidates.push(node.props.config)
    }
  }

  addNodes(input.graph?.nodes)
  if (isRecord(input.tldrawSnapshot) && isRecord(input.tldrawSnapshot.store)) {
    addNodes(Object.values(input.tldrawSnapshot.store))
  }

  return candidates.some((raw) => {
    let config = raw
    if (typeof raw === 'string') {
      try {
        config = JSON.parse(raw)
      } catch {
        return true
      }
    }
    return !AgentNodeConfigSchema.safeParse(config).success
  })
}

function emitInvalidAgentConfigFailure(context: GatewayDiagnosticsContext): void {
  emitDomainEvent('project.save.failed', '项目保存失败', {
    context,
    status: 'failed',
    attributes: { phase: 'validate-agent-config', code: 'INVALID_AGENT_CONFIG' }
  })
}

function transferFailure(
  context: { traceId: string; spanId: string; projectId?: string },
  error: unknown,
  operation: string
): void {
  const known = new Set([
    'FLOW_TRANSFER_DEPTH_INVALID',
    'FLOW_TRANSFER_ASSET_INVALID',
    'FLOW_TRANSFER_VALUE_INVALID',
    'FLOW_TRANSFER_MEDIA_INVALID',
    'FLOW_TRANSFER_MEDIA_DUPLICATE',
    'FLOW_TRANSFER_PINNED_INVALID',
    'FLOW_TRANSFER_SOURCE_MISSING',
    'FLOW_TRANSFER_REFERENCE_MISSING'
  ])
  const io = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  const code =
    error instanceof Error && known.has(error.message)
      ? error.message
      : typeof io === 'string' && ['ENOENT', 'EACCES', 'ENOSPC', 'EBUSY', 'EIO'].includes(io)
        ? io
        : 'FLOW_TRANSFER_FAILED'
  emitDomainEvent('project.transfer.failed', '项目迁移未提交', {
    context,
    status: 'failed',
    attributes: {
      operation,
      phase: code.startsWith('FLOW_TRANSFER_') ? 'validation-or-transaction' : 'storage',
      code
    }
  })
}

const inFlightAsyncSaves = new Set<Promise<unknown>>()

/** 等待在途异步项目保存落盘并完成终态诊断写入，避免退出阶段截断落盘或留下未配对 started 事件。 */
export async function drainInFlightProjectSaves(timeoutMs = 2000): Promise<void> {
  if (inFlightAsyncSaves.size === 0) return
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (inFlightAsyncSaves.size > 0) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await Promise.race([
      Promise.allSettled([...inFlightAsyncSaves]),
      new Promise<void>((resolve) => setTimeout(resolve, remaining))
    ])
  }
}

export function registerProjectIpc(watcher?: ProjectFileWatcher): void {
  configureGenerationAdmission(readProjectConcurrency)
  ipcMain.handle(IPC.app.bootstrap, (): IpcEnvelope<BootstrapInfo> => {
    const snapshot = licenseSnapshot()
    return ok({
      lastProjectId: getSetting('lastProjectId'),
      license: {
        state: snapshot.state,
        capabilities: [...snapshot.capabilities],
        term: snapshot.term,
        expiresAt: snapshot.expiresAt
      }
    })
  })

  // 纯窗口外观控制（非业务动作）：节点流全屏编辑期间隐藏 Windows 标题栏覆盖按钮，
  // 退出编辑恢复。height=0 即隐藏覆盖层；非 Windows 平台无覆盖层，直接回执。
  ipcMain.handle(
    IPC.app.setTitleBarOverlay,
    (event, visible: boolean): IpcEnvelope<{ visible: boolean }> => {
      if (process.platform !== 'win32') return ok({ visible })
      const window = BrowserWindow.fromWebContents(event.sender)
      if (!window) return err('WINDOW_NOT_FOUND', '窗口不存在')
      window.setTitleBarOverlay({
        color: '#0d0d0d',
        symbolColor: '#aeb5c0',
        height: visible ? 46 : 0
      })
      return ok({ visible })
    }
  )

  const concurrencyReply = (readOrWrite: () => number): IpcEnvelope<number> => {
    try {
      return ok(readOrWrite())
    } catch (error) {
      if (error instanceof ProjectConcurrencyError)
        return err(error.code, error.code === 'NOT_FOUND' ? '项目不存在' : '模型任务额度必须是 1–8 的整数')
      return err('PROJECT_CONCURRENCY_FAILED', '无法读写项目模型任务额度')
    }
  }
  ipcMain.handle(IPC.project.getConcurrency, (_event, projectId: string) =>
    concurrencyReply(() => getProjectConcurrency(projectId))
  )
  ipcMain.handle(IPC.project.setConcurrency, (_event, input: { projectId: string; limit: number }) =>
    concurrencyReply(() => setProjectConcurrency(input?.projectId, input?.limit))
  )
  onProjectConcurrencyChanged((projectId, limit) => {
    refreshGenerationAdmission()
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send(IPC.project.concurrencyChanged, { projectId, limit })
    }
  })

  ipcMain.handle(IPC.project.list, (): IpcEnvelope<ProjectMeta[]> => {
    return ok(repo.listProjects())
  })

  ipcMain.handle(
    IPC.project.create,
    (_e, input: import('../../shared/contracts').CreateProjectInput): IpcEnvelope<ProjectMeta> => {
      if (!input?.name || !input.name.trim()) return err('INVALID_NAME', '项目名不能为空')
      try {
        return ok(repo.createProject(input.name.trim(), input.workspaceProfile))
      } catch (error) {
        return err('CREATE_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  ipcMain.handle(
    IPC.project.clone,
    (_e, input: import('../../shared/contracts').CloneProjectInput): IpcEnvelope<ProjectMeta> => {
      if (!input?.sourceId || !input?.name?.trim()) return err('INVALID_INPUT', '项目名称不能为空')
      try {
        return ok(repo.cloneProject(input.sourceId, input.name))
      } catch (error) {
        return err('CLONE_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  ipcMain.handle(
    IPC.project.saveWorkspaceProfile,
    (
      _e,
      input: import('../../shared/contracts').SaveWorkspaceProfileInput
    ): IpcEnvelope<ProjectMeta | null> => {
      if (!input?.projectId || !input.workspaceProfile)
        return err('INVALID_INPUT', '工作台配置不完整')
      const context = projectSaveContext({ id: input.projectId })
      emitDomainEvent('project.save.started', '项目工作台配置保存开始', {
        context,
        attributes: { operation: 'workspace-profile' }
      })
      try {
        const result = repo.saveWorkspaceProfile(input.projectId, input.workspaceProfile)
        emitDomainEvent('project.save.completed', '项目工作台配置保存完成', {
          context,
          status: 'success',
          attributes: { operation: 'workspace-profile', graphVersion: result?.graphVersion }
        })
        return ok(result)
      } catch (error) {
        const failure = projectSaveFailureDiagnostics(error)
        emitDomainEvent('project.save.failed', '项目工作台配置保存失败', {
          context,
          status: 'failed',
          ...failure,
          attributes: { ...failure.attributes, operation: 'workspace-profile' }
        })
        return err('SAVE_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  const creativeFailure = (error: unknown): { code: string; message: string } => {
    if (error instanceof repo.ProjectCreativeRevisionConflictError) {
      return {
        code: 'CREATIVE_REVISION_CONFLICT',
        message: '项目创作档案已被其他窗口或 Agent 更新，请重新打开档案后再保存'
      }
    }
    if (error instanceof ProjectCreativeError) {
      switch (error.code) {
        case 'NOT_FOUND':
          return { code: 'NOT_FOUND', message: '项目不存在' }
        case 'ANCHOR_NOT_FOUND':
          return { code: 'ANCHOR_NOT_FOUND', message: '视觉参考锚点不存在' }
        case 'ANCHOR_DISABLED':
          return { code: 'ANCHOR_DISABLED', message: '该锚点已停用，不能确认' }
        case 'ANCHOR_MEDIA_MISSING':
          return { code: 'ANCHOR_MEDIA_MISSING', message: '锚点引用的媒体文件不存在' }
        case 'ANCHOR_MEDIA_CHANGED':
          return {
            code: 'ANCHOR_MEDIA_CHANGED',
            message: '已确认锚点的媒体内容已变化，请重新添加为候选锚点后再确认'
          }
        case 'ANCHOR_MEDIA_NOT_IN_PROJECT':
          return { code: 'ANCHOR_MEDIA_NOT_IN_PROJECT', message: '所选媒体不属于当前项目' }
        case 'CREATIVE_ANCHOR_LIMIT':
          return { code: 'CREATIVE_ANCHOR_LIMIT', message: '视觉参考锚点数量已达上限' }
        case 'INVALID_INPUT':
          return { code: 'INVALID_INPUT', message: '创作档案内容不完整或超出长度限制' }
        default:
          break
      }
    }
    return { code: 'CREATIVE_SAVE_FAILED', message: '项目创作档案未保存，请检查磁盘与写入权限后重试' }
  }

  const creativeMutation = <T>(
    projectId: string,
    task: () => T
  ): IpcEnvelope<T> => {
    const context = { traceId: newTraceId(), spanId: newSpanId(), projectId }
    emitDomainEvent('project.save.started', '项目创作档案保存开始', {
      context,
      attributes: { operation: 'creative-profile' }
    })
    try {
      const result = task()
      emitDomainEvent('project.save.completed', '项目创作档案保存完成', {
        context,
        status: 'success',
        attributes: { operation: 'creative-profile' }
      })
      return ok(result)
    } catch (error) {
      const failure = creativeFailure(error)
      emitDomainEvent('project.save.failed', '项目创作档案保存失败', {
        context,
        status: 'failed',
        attributes: { operation: 'creative-profile', phase: 'validate-or-save', code: failure.code }
      })
      return err(failure.code, failure.message)
    }
  }

  ipcMain.handle(
    IPC.project.creativeGet,
    (_e, input: { projectId?: string }): IpcEnvelope<ProjectCreativeState> => {
      if (!input?.projectId) return err('INVALID_INPUT', '参数不完整')
      try {
        return ok(getProjectCreativeView(input.projectId))
      } catch (error) {
        const failure = creativeFailure(error)
        return err(failure.code, failure.message)
      }
    }
  )

  ipcMain.handle(
    IPC.project.creativeUpdate,
    (_e, input: SaveProjectCreativeBriefInput): IpcEnvelope<ProjectCreativeWriteResult> => {
      if (!input?.projectId || !input.brief || typeof input.expectedCreativeRevision !== 'number')
        return err('INVALID_INPUT', '参数不完整')
      return creativeMutation(input.projectId, () => ({
        ...updateProjectCreativeBrief(
          input.projectId,
          input.expectedCreativeRevision,
          input.brief
        ),
        saved: true as const
      }))
    }
  )

  ipcMain.handle(
    IPC.project.creativeAnchorUpsert,
    (
      _e,
      input: UpsertProjectCreativeAnchorInput
    ): IpcEnvelope<UpsertProjectCreativeAnchorResult> => {
      if (!input?.projectId || !input.mediaId || !input.role)
        return err('INVALID_INPUT', '参数不完整')
      if (typeof input.expectedCreativeRevision !== 'number')
        return err('INVALID_INPUT', '参数不完整')
      return creativeMutation(input.projectId, () => {
        const result = upsertProjectCreativeAnchor(
          input.projectId,
          input.expectedCreativeRevision,
          input
        )
        return { ...result.state, saved: true as const, anchorId: result.anchorId }
      })
    }
  )

  ipcMain.handle(
    IPC.project.creativeAnchorConfirm,
    (
      _e,
      input: ConfirmProjectCreativeAnchorInput
    ): IpcEnvelope<ProjectCreativeWriteResult> => {
      if (!input?.projectId || !input.anchorId || typeof input.expectedCreativeRevision !== 'number')
        return err('INVALID_INPUT', '参数不完整')
      return creativeMutation(input.projectId, () => ({
        ...confirmProjectCreativeAnchor(
          input.projectId,
          input.expectedCreativeRevision,
          input.anchorId
        ),
        saved: true as const
      }))
    }
  )

  ipcMain.handle(
    IPC.project.creativeAnchorDisable,
    (
      _e,
      input: ConfirmProjectCreativeAnchorInput
    ): IpcEnvelope<ProjectCreativeWriteResult> => {
      if (!input?.projectId || !input.anchorId || typeof input.expectedCreativeRevision !== 'number')
        return err('INVALID_INPUT', '参数不完整')
      return creativeMutation(input.projectId, () => ({
        ...disableProjectCreativeAnchor(
          input.projectId,
          input.expectedCreativeRevision,
          input.anchorId
        ),
        saved: true as const
      }))
    }
  )

  ipcMain.handle(
    IPC.project.rename,
    (_e, input: { id: string; name: string }): IpcEnvelope<ProjectMeta | null> => {
      if (!input?.id || !input?.name?.trim()) return err('INVALID_INPUT', '参数不完整')
      const context = projectSaveContext({ id: input.id })
      emitDomainEvent('project.save.started', '项目名称保存开始', {
        context,
        attributes: { operation: 'project-rename' }
      })
      try {
        // Closed-project UI and external callers share the versioned snapshot transaction.
        // The active canvas keeps its existing metadata-only behavior until online flush is adapted;
        // external mutations of that project are rejected by the desktop ownership boundary.
        const file = repo.openProject(input.id)
        if (!file && repo.getProject(input.id)) throw new Error('PROJECT_OPEN_FAILED')
        const result = !file
          ? null
          : watcher?.activeProjectId === input.id
            ? repo.renameProject(input.id, input.name.trim())
            : repo.renameProjectAtVersion(input.id, input.name.trim(), file.meta.graphVersion)
        emitDomainEvent('project.save.completed', '项目名称保存完成', {
          context,
          status: result ? 'success' : 'skipped',
          attributes: { operation: 'project-rename', graphVersion: result?.graphVersion }
        })
        return ok(result)
      } catch (error) {
        emitDomainEvent('project.save.failed', '项目名称保存失败', {
          context,
          status: 'failed',
          ...projectSaveFailureDiagnostics(error),
          attributes: {
            ...projectSaveFailureDiagnostics(error).attributes,
            operation: 'project-rename'
          }
        })
        return err('RENAME_FAILED', '项目名称未保存，请检查项目或存储状态后重试')
      }
    }
  )

  ipcMain.handle(IPC.project.remove, (_e, id: string): IpcEnvelope<boolean> => {
    if (!id) return err('INVALID_INPUT', '参数不完整')
    const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: id }
    emitDomainEvent('project.delete.started', '项目删除开始', { context })
    try {
      const removed = repo.deleteProject(id, () => assertProjectDeletable(id))
      if (removed && watcher?.activeProjectId === id) watcher.stopWatching()
      emitDomainEvent('project.delete.completed', '项目删除结束', {
        context, status: removed ? 'success' : 'skipped'
      })
      return ok(removed)
    } catch (error) {
      const busy = error instanceof AccessFailure || error instanceof GraphWriteInProgressError
      const code = busy ? 'RESOURCE_BUSY' : 'DELETE_FAILED'
      emitDomainEvent('project.delete.failed', '项目未删除', {
        context, status: 'failed', attributes: { code }
      })
      if (busy) return err(code, '请先完成保存、停止运行并处理恢复副本，再删除项目')
      return err(code, '删除失败，请检查文件占用和存储状态后重试')
    }
  })

  ipcMain.handle(IPC.project.open, (_e, id: string): IpcEnvelope<ProjectFile | null> => {
    const file = repo.openProject(id)
    if (file) {
      if (getSetting('lastProjectId') !== id) file.meta.lastOperatedAt = repo.markProjectOperated(id)
      setSetting('lastProjectId', id)
      watcher?.startWatching(id)
    } else {
      setSetting('lastProjectId', '')
      watcher?.stopWatching()
      if (repo.getProject(id)) {
        emitDomainEvent('project.open.failed', '项目文件及备份不可读取', {
          context: { traceId: newTraceId(), spanId: newSpanId(), projectId: id },
          status: 'failed',
          attributes: { phase: 'read-snapshot', code: 'PROJECT_OPEN_FAILED' }
        })
      }
    }
    return ok(file)
  })

  ipcMain.handle(
    IPC.project.save,
    (_e, input: SaveProjectInput): Promise<IpcEnvelope<{ graphVersion: number } | null>> => {
      const task = (async (): Promise<IpcEnvelope<{ graphVersion: number } | null>> => {
        if (!input?.id) return err('INVALID_INPUT', '参数不完整')
        const context = projectSaveContext(input)
        emitDomainEvent('project.save.started', '项目保存开始', {
          context
        })
        if (hasInvalidAgentConfig(input)) {
          emitInvalidAgentConfigFailure(context)
          return err('INVALID_AGENT_CONFIG', 'Agent 节点配置无效，项目未保存')
        }
        try {
          const generation = watcher?.generation
          const result = await repo.saveProjectAsync(input)
          if (!result) {
            emitDomainEvent('project.save.failed', '项目已不存在，保存未完成', {
              context, status: 'failed', attributes: { phase: 'read-snapshot', code: 'NOT_FOUND' }
            })
            return ok(null)
          }
          if (input.backgroundGeneration === true || input.backgroundImage === true) {
            if (watcher?.activeProjectId === input.id) watcher.notifyExternalWrite()
          } else watcher?.notifySelfSave(result.graphVersion, input.id, generation)
          emitDomainEvent('project.save.completed', '项目保存完成', {
            context,
            status: 'success',
            attributes: { graphVersion: result.graphVersion }
          })
          return ok(result)
        } catch (e) {
          if (e instanceof GraphVersionConflictError) {
            emitDomainEvent('project.save.conflict', '项目保存版本冲突', {
              context,
              error: e
            })
            return err('REVISION_CONFLICT', e.message)
          }
          if (e instanceof GraphWriteInProgressError) {
            emitDomainEvent('project.save.conflict', '项目保存被并发写入阻塞', {
              context,
              error: e
            })
            return err('REVISION_CONFLICT', '项目正在被另一项写入操作更新，请稍后重试')
          }
          emitDomainEvent('project.save.failed', '项目保存失败', {
            context,
            status: 'failed',
            ...projectSaveFailureDiagnostics(e)
          })
          return err('SAVE_FAILED', e instanceof Error ? e.message : String(e))
        }
      })()
      inFlightAsyncSaves.add(task)
      void task.finally(() => inFlightAsyncSaves.delete(task))
      return task
    }
  )

  ipcMain.handle(IPC.project.close, (): IpcEnvelope<true> => {
    setSetting('lastProjectId', '')
    watcher?.stopWatching()
    return ok(true)
  })

  // 导出项目到用户选择的 .canvasbundle 文件
  ipcMain.handle(
    IPC.project.export,
    async (
      _e,
      input: { id: string; name?: string }
    ): Promise<IpcEnvelope<{ path: string; missingMediaCount: number }>> => {
      if (!input?.id) return err('INVALID_INPUT', '参数不完整')
      const result = await dialog.showSaveDialog({
        title: '导出项目',
        defaultPath: `${input.name || 'project'}.canvasbundle`,
        filters: [{ name: 'Canvas Studio 项目备份', extensions: ['canvasbundle'] }]
      })
      if (result.canceled || !result.filePath) return err('CANCELLED', '已取消导出')
      const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: input.id }
      emitDomainEvent('project.transfer.started', '项目导出开始', { context })
      try {
        const exported = exportProject(input.id, result.filePath)
        emitDomainEvent('project.transfer.committed', '项目导出完成', {
          context,
          status: 'success',
          attributes: { projectId: input.id, itemCount: exported.missingMediaCount }
        })
        return ok({ path: exported.path, missingMediaCount: exported.missingMediaCount })
      } catch (e) {
        transferFailure(context, e, 'project-export')
        return err('EXPORT_FAILED', e instanceof Error ? e.message : String(e))
      }
    }
  )

  // 从 .canvasbundle 文件导入项目
  ipcMain.handle(IPC.project.import, async (): Promise<IpcEnvelope<ProjectMeta>> => {
    const result = await dialog.showOpenDialog({
      title: '导入项目备份',
      properties: ['openFile'],
      filters: [{ name: 'Canvas Studio 项目备份', extensions: ['canvasbundle'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return err('CANCELLED', '已取消导入')
    const context = { traceId: newTraceId(), spanId: newSpanId() }
    emitDomainEvent('project.transfer.started', '项目导入开始', { context })
    try {
      const meta = importProject(result.filePaths[0])
      emitDomainEvent('project.transfer.committed', '项目导入事务提交', {
        context: { ...context, projectId: meta.id },
        status: 'success',
        attributes: { projectId: meta?.id }
      })
      return ok(meta as ProjectMeta)
    } catch (e) {
      transferFailure(context, e, 'project-import')
      return err('IMPORT_FAILED', e instanceof Error ? e.message : String(e))
    }
  })

  ipcMain.handle(
    IPC.project.exportStructure,
    async (
      _e,
      input: ExportCanvasStructureInput
    ): Promise<IpcEnvelope<{ path: string; nodeCount: number }>> => {
      if (!input?.id || !input.name || !input.snapshot || !input.graph) {
        return err('INVALID_INPUT', '画布结构参数不完整')
      }
      const defaultName = input.name
        .replace(/[<>:"/\\|?*]/g, '-')
        .split('')
        .map((character) => (character.charCodeAt(0) <= 0x1f ? '-' : character))
        .join('')
        .slice(0, 100)
      const result = await dialog.showSaveDialog({
        title: '导出画布结构',
        defaultPath: `${defaultName || '画布'}.canvasflow`,
        filters: [{ name: 'Canvas Studio 画布结构', extensions: ['canvasflow'] }]
      })
      if (result.canceled || !result.filePath) return err('CANCELLED', '已取消导出')
      const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: input.id }
      emitDomainEvent('project.transfer.started', '画布结构导出开始', { context })
      try {
        const exported = exportCanvasStructure(result.filePath, input)
        emitDomainEvent('project.transfer.committed', '画布结构导出完成', {
          context,
          status: 'success',
          attributes: { itemCount: exported.nodeCount }
        })
        return ok(exported)
      } catch (error) {
        transferFailure(context, error, 'structure-export')
        return err('EXPORT_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  ipcMain.handle(IPC.project.importStructure, async (): Promise<IpcEnvelope<ProjectMeta>> => {
    const result = await dialog.showOpenDialog({
      title: '导入画布结构',
      properties: ['openFile'],
      filters: [{ name: 'Canvas Studio 画布结构', extensions: ['canvasflow'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return err('CANCELLED', '已取消导入')
    const context = { traceId: newTraceId(), spanId: newSpanId() }
    emitDomainEvent('project.transfer.started', '画布结构导入开始', { context })
    try {
      const meta = importCanvasStructure(result.filePaths[0])
      emitDomainEvent('project.transfer.committed', '画布结构导入事务提交', {
        context: { ...context, projectId: meta.id },
        status: 'success'
      })
      return ok(meta)
    } catch (error) {
      transferFailure(context, error, 'structure-import')
      return err('IMPORT_FAILED', error instanceof Error ? error.message : String(error))
    }
  })

  // 同步保存：渲染进程 beforeunload 时用 sendSync 保证落盘后才销毁页面。
  // F02/F03 修复：语义与异步 save 对齐 —— expectedGraphVersion 原样透传，冲突时
  // 返回 REVISION_CONFLICT 信封（含服务端最新版本），由渲染层决定是否接受覆盖。
  // 不再在主进程里剥离乐观锁，也不再把失败伪装成 ok:true。
  ipcMain.on(IPC.project.saveSync, (e, input: SaveProjectInput) => {
    const context = projectSaveContext(input)
    emitDomainEvent('project.save.started', '项目同步保存开始', { context })
    if (hasInvalidAgentConfig(input)) {
      emitInvalidAgentConfigFailure(context)
      e.returnValue = err('INVALID_AGENT_CONFIG', 'Agent 节点配置无效，项目未保存')
      return
    }
    try {
      const generation = watcher?.generation
      const result = repo.saveProject(input)
      if (result) watcher?.notifySelfSave(result.graphVersion, input.id, generation)
      emitDomainEvent('project.save.completed', '项目同步保存完成', {
        context,
        status: 'success',
        attributes: { graphVersion: result?.graphVersion }
      })
      e.returnValue = ok(result)
    } catch (saveErr) {
      if (saveErr instanceof GraphVersionConflictError) {
        emitDomainEvent('project.save.conflict', '项目同步保存版本冲突', {
          context,
          error: saveErr
        })
        e.returnValue = err('REVISION_CONFLICT', saveErr.message)
      } else if (saveErr instanceof GraphWriteInProgressError) {
        emitDomainEvent('project.save.conflict', '项目同步保存被并发写入阻塞', {
          context,
          error: saveErr
        })
        e.returnValue = err('REVISION_CONFLICT', '项目正在被另一项写入操作更新，请稍后重试')
      } else {
        emitDomainEvent('project.save.failed', '项目同步保存失败', {
          context,
          status: 'failed',
          ...projectSaveFailureDiagnostics(saveErr)
        })
        e.returnValue = err(
          'SAVE_FAILED',
          saveErr instanceof Error ? saveErr.message : String(saveErr)
        )
      }
    }
  })

  // ── T04（F01）：恢复副本四入口 ──────────────────────────────────────────
  // 关窗冲突时渲染层调用 saveRecoveryCopySync 写独立副本，不再剥离乐观锁覆盖
  // 外部修改；下次 openProject 后渲染层查询 hasRecoveryCopy 并让用户裁决。
  ipcMain.on(IPC.project.saveRecoveryCopySync, (e, input: SaveProjectInput) => {
    const context = projectSaveContext(input)
    emitDomainEvent('project.save.started', '项目恢复副本保存开始', { context })
    if (hasInvalidAgentConfig(input)) {
      emitInvalidAgentConfigFailure(context)
      e.returnValue = err('INVALID_AGENT_CONFIG', 'Agent 节点配置无效，恢复副本未保存')
      return
    }
    try {
      const result = repo.saveRecoveryCopySync(input)
      emitDomainEvent('project.save.completed', '项目恢复副本保存完成', {
        context,
        status: result ? 'success' : 'failed'
      })
      e.returnValue = ok(result)
    } catch (error) {
      emitDomainEvent('project.save.failed', '恢复副本写入失败', {
        context,
        status: 'failed',
        error
      })
      e.returnValue = ok(false)
    }
  })

  ipcMain.handle(IPC.project.hasRecoveryCopy, (_e, input: { id: string }): IpcEnvelope<boolean> => {
    if (!input?.id) return err('INVALID_INPUT', '参数不完整')
    return ok(repo.hasRecoveryCopy(input.id))
  })

  ipcMain.handle(
    IPC.project.readRecoveryCopy,
    (_e, input: { id: string }): IpcEnvelope<ProjectFile | null> => {
      if (!input?.id) return err('INVALID_INPUT', '参数不完整')
      return ok(repo.readRecoveryCopy(input.id))
    }
  )

  ipcMain.handle(
    IPC.project.discardRecoveryCopy,
    (_e, input: { id: string }): IpcEnvelope<boolean> => {
      if (!input?.id) return err('INVALID_INPUT', '参数不完整')
      return ok(repo.discardRecoveryCopy(input.id))
    }
  )

  // T04：用户选择「使用恢复副本」——副本内容经正式保存路径落盘（推进版本、
  // 外部版本进 .bak），删除副本并返回重开后的项目文件。
  ipcMain.handle(
    IPC.project.restoreRecoveryCopy,
    (_e, input: { id: string }): IpcEnvelope<ProjectFile | null> => {
      if (!input?.id) return err('INVALID_INPUT', '参数不完整')
      const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: input.id }
      emitDomainEvent('project.save.started', '项目恢复副本正式保存开始', { context })
      try {
        const generation = watcher?.generation
        const restored = repo.restoreRecoveryCopy(input.id)
        if (!restored && repo.hasRecoveryCopy(input.id)) throw new Error('恢复副本无效，已保留原件')
        if (restored) watcher?.notifySelfSave(restored.meta.graphVersion, input.id, generation)
        emitDomainEvent('project.save.completed', '项目恢复副本正式保存完成', {
          context,
          status: restored ? 'success' : 'skipped',
          ...(restored ? { attributes: { graphVersion: restored.meta.graphVersion } } : {})
        })
        return ok(restored)
      } catch (restoreErr) {
        emitDomainEvent('project.save.failed', '项目恢复副本正式保存失败', {
          context,
          status: 'failed',
          error: restoreErr
        })
        return err(
          'RECOVERY_RESTORE_FAILED',
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
        )
      }
    }
  )
}
