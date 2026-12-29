import { startCanvasCompositeRun } from '../store/canvas-composite-run.repo'
import { getDb } from '../store/db'
import { ipcMain } from '../security/license/business-ipc'
import { IPC } from '../../shared/contracts'
import { flowDeclaredOutputPort } from '../../shared/agent-flow/video-adapter'
import type { CompositeRunReceiptQuery } from '../../shared/engine/composite-run-contract'
import type { IpcEnvelope } from '../../shared/contracts'
import type {
  CompositeCapabilitySummary,
  CompositeDraftRecord,
  CompositeDraftSaveInput,
  CompositePublishInput,
  CompositeSearchInput,
  CompositeVersionRecord
} from '../../shared/composite/types'
import type { CompositeValidationResult } from '../../shared/composite/validate'
import {
  archiveCompositeCapability,
  listCompositeVersions,
  getCompositeDraft,
  getCompositeVersion,
  getVerifiedCompositeVersion,
  listCompositeCapabilities,
  publishCompositeVersion,
  saveCompositeDraft,
  validateStoredCompositePublication,
  verifyCompositeVersion
} from '../store/composite.repo'
import {
  createCompositeRun,
  claimCompositeResume,
  finishCompositeRun,
  waitCompositeRun,
  recordCompositeStepOutput,
  getCompositeRun,
  projectCompositeWaitingFor,
  readCompositeReceipt,
  listCompositeRuns,
  recordCompositeRunStep
} from '../store/composite-run.repo'
import { openCompositeRunWait } from '../store/composite-run-wait.repo'
import { compositeErrorCode } from '../../shared/composite/errors'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import {
  previewCompositeUpgrade,
  findCompositeReferences,
  deleteCompositeCapabilityChecked
} from '../agent-access/composite-ops'
import { DesktopAccessError } from '../agent-access/desktop'
import { newSpanId } from '../../shared/observability'
import { unpackAndArchiveComposite } from '../agent-access/composite-unpack-ops'
import type { ProjectFileWatcher } from './project-watcher'
import type { GatewayDiagnosticsContext } from '../../shared/contracts'

function ok<T>(data: T): IpcEnvelope<T> {
  return { ok: true, data }
}

function failure(error: unknown): IpcEnvelope<never> {
  return {
    ok: false,
    error: {
      code: error instanceof DesktopAccessError
        ? error.code
        : compositeErrorCode(error, 'COMPOSITE_ERROR'),
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 运行事件上下文：以节点流 runId 作 traceId，实例节点与项目用于定位；
 * 不携带错误正文、输入正文或媒体路径。
 */
function runDiagnostics(runId: string): GatewayDiagnosticsContext {
  const record = getCompositeRun(runId)?.run
  return {
    traceId: runId,
    spanId: newSpanId(),
    ...(record?.projectId ? { projectId: record.projectId } : {}),
    ...(record?.instanceNodeId ? { nodeId: record.instanceNodeId } : {})
  }
}

export function registerCompositeIpc(watcher?: ProjectFileWatcher): void {
  ipcMain.handle(
    IPC.composite.runStart,
    (_event, input: Parameters<typeof createCompositeRun>[0] & { resume?: boolean; supportsFailedStepReplay?: boolean }): IpcEnvelope<unknown> => {
      try {
        if (input.resume) return ok(claimCompositeResume(input))
        const record = startCanvasCompositeRun(input)
        emitGatewayEvent(
          'composite.run.started',
          '节点流运行开始',
          {
            traceId: record.id,
            spanId: newSpanId(),
            projectId: record.projectId,
            ...(record.instanceNodeId ? { nodeId: record.instanceNodeId } : {})
          },
          {
            phase: 'run',
            attributes: {
              capabilityId: record.capabilityId,
              capabilityVersion: record.capabilityVersion,
              ...(record.parentRunId ? { parentRunId: record.parentRunId } : {}),
              ...(record.instanceNodeId ? { instanceNodeId: record.instanceNodeId } : {})
            }
          }
        )
        return ok(record)
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.runStep,
    (_event, input: Parameters<typeof recordCompositeRunStep>[0]): IpcEnvelope<boolean> => {
      try {
        if (!recordCompositeRunStep(input)) return ok(false)
        if (input.status === 'failed') {
          const context = runDiagnostics(input.runId)
          emitGatewayEvent('composite.run.step_failed', '节点流内部步骤失败', context, {
            phase: 'step',
            attributes: {
              code: 'STEP_FAILED',
              stepKey: input.stepKey,
              nodeType: input.nodeType
            }
          })
        }
        return ok(true)
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.runFinish,
    (_event, input: Parameters<typeof finishCompositeRun>[0]): IpcEnvelope<boolean> => {
      try {
        const changed = finishCompositeRun(input)
        if (changed) {
          const context = runDiagnostics(input.runId)
          const record = getCompositeRun(input.runId)?.run
          const event =
            input.status === 'completed'
              ? 'composite.run.completed'
              : input.status === 'cancelled'
                ? 'composite.run.cancelled'
                : 'composite.run.failed'
          emitGatewayEvent(
            event,
            input.status === 'completed'
              ? record?.partial ? '节点流部分完成' : '节点流运行完成'
              : '节点流运行结束',
            context,
            {
              phase: input.failurePhase ?? 'run',
              attributes: {
                ...(input.errorCode ? { code: input.errorCode } : {}),
                ...(record?.capabilityId ? { capabilityId: record.capabilityId } : {}),
                ...(record?.capabilityVersion
                  ? { capabilityVersion: record.capabilityVersion }
                  : {}),
                ...(record?.failureNodeId ? { failureNodeId: record.failureNodeId } : {}),
                ...(record?.failurePortId ? { failurePortId: record.failurePortId } : {}),
                ...(record?.failurePublicPortId ? { failurePublicPortId: record.failurePublicPortId } : {}),
                outputPortCount: input.outputPorts?.length ?? 0
              }
            }
          )
        }
        return ok(changed)
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.runWait,
    (_event, input: Parameters<typeof waitCompositeRun>[0] & {
      nodeType: string
      inlineOutputType?: 'text' | 'json' | 'image' | 'video'
    }): IpcEnvelope<boolean> => {
      try {
        const changed = getDb().transaction(() => {
          if (input.nodeType !== 'human-task' || !waitCompositeRun(input)) return false
          const run = getCompositeRun(input.runId)?.run
          if (!run) throw new Error('COMPOSITE_WAIT_UNCONFIRMED')
          const stored = getCompositeVersion(run.capabilityId, run.capabilityVersion)
          const published = stored && getVerifiedCompositeVersion(run.capabilityId, run.capabilityVersion)
          const node = published?.contentHash === run.contentHash
            ? published.manifest.graph.nodes.find((item) => item.id === input.stepKey)
            : undefined
          const publicPortId = node?.nodeType === 'human-task'
            ? flowDeclaredOutputPort(node.nodeType, node.config) : null
          // Legacy inline canvas instances do not have a registry row; use their validated local contract.
          const inlineType = !stored && !!run.instanceNodeId && !run.projectId.startsWith('headless-')
            && (input.inlineOutputType === 'text' || input.inlineOutputType === 'json' ||
              input.inlineOutputType === 'image' || input.inlineOutputType === 'video')
            ? input.inlineOutputType : undefined
          const type = publicPortId?.slice(4) ?? inlineType
          if (!type) throw new Error('COMPOSITE_WAIT_CONTRACT_UNRESOLVED')
          openCompositeRunWait({
            requestId: `${input.runId}:${input.stepKey}`,
            runId: input.runId,
            stepKey: input.stepKey,
            kind: 'human',
            fields: [
              {
                fieldId: 'result',
                label: '人工任务结果',
                type,
                required: true,
                cardinality: 'one',
                target: { nodeId: input.stepKey, portId: publicPortId ?? `out-${type}` }
              }
            ]
          })
          return true
        }).immediate()
        if (changed) {
          emitGatewayEvent(
            'composite.run.waiting',
            '节点流等待人工提交',
            runDiagnostics(input.runId),
            {
              phase: 'step',
              attributes: { code: 'HUMAN_WAIT', stepKey: input.stepKey }
            }
          )
        }
        return ok(changed)
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.runStepOutput,
    (
      _event,
      input: Parameters<typeof recordCompositeStepOutput>[0]
    ): IpcEnvelope<boolean> => {
      try {
        return ok(recordCompositeStepOutput(input))
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(IPC.composite.runGet, (_event, input: string | CompositeRunReceiptQuery): IpcEnvelope<unknown> => {
    try {
      if (typeof input === 'string') {
        const record = getCompositeRun(input)
        const waitingFor = record ? projectCompositeWaitingFor(record.run) : undefined
        return ok(record && waitingFor ? { ...record, waitingFor } : record)
      }
      if (typeof input?.runId !== 'string' || typeof input?.attemptId !== 'string' || !input.attemptId ||
        (input.stepKey !== undefined && typeof input.stepKey !== 'string'))
        return ok(null)
      return ok(readCompositeReceipt(input))
    } catch (error) {
      return failure(error)
    }
  })
  ipcMain.handle(
    IPC.composite.runList,
    (_event, input: { projectId: string; limit?: number }): IpcEnvelope<unknown> => {
      try {
        return ok(listCompositeRuns(input?.projectId ?? '', input?.limit))
      } catch (error) {
        return failure(error)
      }
    }
  )

  ipcMain.handle(
    IPC.composite.search,
    (_event, input: CompositeSearchInput = {}): IpcEnvelope<CompositeCapabilitySummary[]> => {
      try {
        return ok(listCompositeCapabilities(input))
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.draftGet,
    (_event, capabilityId: string): IpcEnvelope<CompositeDraftRecord | null> => {
      try {
        return ok(getCompositeDraft(capabilityId ?? ''))
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.draftSave,
    async (_event, input: CompositeDraftSaveInput): Promise<IpcEnvelope<CompositeDraftRecord>> => {
      try {
        return ok(await saveCompositeDraft(input?.manifest, input?.expectedRevision))
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.validate,
    (_event, input: { manifest: unknown }): IpcEnvelope<CompositeValidationResult> => {
      try {
        return ok(validateStoredCompositePublication(input?.manifest))
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.publish,
    async (
      _event,
      input: CompositePublishInput
    ): Promise<IpcEnvelope<{ record: CompositeVersionRecord; created: boolean }>> => {
      try {
        return ok(
          await publishCompositeVersion(input?.manifest, {
            publishedBy: input?.publishedBy,
            expectedRevision: input?.expectedRevision
          })
        )
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.versionGet,
    (
      _event,
      input: { capabilityId: string; version: string }
    ): IpcEnvelope<CompositeVersionRecord | null> => {
      try {
        return ok(getVerifiedCompositeVersion(input?.capabilityId ?? '', input?.version ?? ''))
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.versionList,
    (_event, capabilityId: string): IpcEnvelope<unknown> => {
      try {
        return ok(listCompositeVersions(capabilityId ?? ''))
      } catch (error) {
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.archive,
    (_event, input: { capabilityId: string; archived?: boolean }): IpcEnvelope<boolean> => {
      try {
        return ok(archiveCompositeCapability(input?.capabilityId ?? '', input?.archived ?? true))
      } catch (error) {
        return failure(error)
      }
    }
  )
  // W3：GUI 删除前引用检查与 CLI/MCP composite.references 共用同一实现。
  ipcMain.handle(
    IPC.composite.references,
    (_event, input: { capabilityId: string }): IpcEnvelope<unknown> => {
      try {
        return ok(findCompositeReferences(input?.capabilityId ?? ''))
      } catch (error) {
        return failure(error)
      }
    }
  )
  // W3：GUI 物理删除与 CLI/MCP composite.delete 共用同一引用保护。
  ipcMain.handle(
    IPC.composite.delete,
    (_event, input: { capabilityId: string; unpack?: boolean; expectedGraphVersion?: number }): IpcEnvelope<unknown> => {
      try {
        if (input?.unpack === true) {
          const id = watcher?.activeProjectId
          if (id && typeof input.expectedGraphVersion !== 'number')
            return { ok: false, error: { code: 'RESOURCE_BUSY', message: '请先保存当前项目。' } }
          const result = unpackAndArchiveComposite(
            input.capabilityId,
            id ? { id, graphVersion: input.expectedGraphVersion! } : undefined
          )
          watcher?.notifyExternalWrite()
          return ok(result)
        }
        return ok(deleteCompositeCapabilityChecked(input?.capabilityId ?? ''))
      } catch (error) {
        if (input?.unpack === true && error instanceof Error && 'detail' in error) {
          const reasons: Record<string, string> = {
            'legacy-runtime': '存在旧版运行格式的实例',
            'invalid-instance': '有实例的固定版本配置无法读取',
            'active-instance-run': '有实例仍在运行或等待输入，请先结束本次运行',
            'instances-remain': '项目中的实例在拆分期间发生变化，原图已保留，请重新检查',
            'contract-version': '有嵌套节点流或历史节点无法恢复成可编辑节点',
            'fixed-version-missing': '某个实例引用的固定版本不可用',
            'fixed-media-missing': '某个实例使用的固定素材不可用',
            'project-unreadable': '有项目无法读取',
            'manual-gate': '节点流包含人工等待，需要保留在原实例中',
            'active-canvas': '当前画布已变化，请保存并重试'
          }
          const reason = typeof error.detail === 'string' ? reasons[error.detail] : undefined
          return { ok: false, error: {
            code: compositeErrorCode(error, 'COMPOSITE_UNPACK_FAILED'),
            message: reason ?? `有实例无法安全拆分（${typeof error.detail === 'string' ? error.detail : 'UNPACK_FAILED'}）。`
          } }
        }
        return failure(error)
      }
    }
  )
  ipcMain.handle(
    IPC.composite.verify,
    async (
      _event,
      input: { capabilityId: string; version: string }
    ): Promise<IpcEnvelope<{ ok: boolean; reason?: string }>> => {
      try {
        return ok(await verifyCompositeVersion(input?.capabilityId ?? '', input?.version ?? ''))
      } catch (error) {
        return failure(error)
      }
    }
  )
  // W3：GUI 升级预检与 CLI/MCP composite.upgrade.preview 共用同一实现。
  ipcMain.handle(
    IPC.composite.upgradePreview,
    (
      _event,
      input: { projectId: string; nodeId: string; nextManifest: unknown }
    ): IpcEnvelope<unknown> => {
      try {
        const preview = previewCompositeUpgrade(
          input?.projectId ?? '',
          input?.nodeId ?? '',
          input?.nextManifest
        )
        return ok({
          previousVersion: preview.previousVersion,
          nextVersion: preview.nextVersion,
          ok: preview.ok,
          ...(preview.runtimeVersion !== undefined
            ? { runtimeVersion: preview.runtimeVersion }
            : {}),
          ...(preview.issues ? { issues: preview.issues } : {}),
          impact: preview.impact
        })
      } catch (error) {
        return failure(error)
      }
    }
  )
}
