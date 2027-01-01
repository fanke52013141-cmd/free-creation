import {createFlowPlanHost} from '../agent-flow/flow-plan-host'
import { registerFlowMethodGui } from './flow-method-gui.ipc'
import { MethodPackageHost } from '../agent-flow/method-package-host'
import { assertTargetModels,validTargetBinding } from '../agent-flow/method-target-policy'
import {MethodSelectionSchema,type MethodSelection} from '../../shared/agent-flow/method-contracts'
import { revisionProjectionMatches } from '../../shared/agent-flow/stage-revision-projection'
import { runWithRootReadback } from '../agent-flow/external-root-projection'
import { z } from 'zod'
import { AdoptionQuerySchema } from '../../shared/agent-flow/coordination'
import { admitAgentModel } from '../agent-flow/admitted-model'
import { graphCanvasVersion } from '../agent-flow/graph-canvas-version'
import type { BrowserWindow } from 'electron'
import { ipcMain } from '../security/license/business-ipc'
import { IPC, type IpcEnvelope } from '../../shared/contracts'
import {
  FlowAgentQuerySchema,
  FlowAgentCollaborationSchema,
  FlowAgentRunSchema,
  FlowAgentStopSchema,
  FlowDispatchControlSchema
} from '../../shared/agent-flow/desktop-tasks'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { flowAgentFailureMessage } from '../../shared/agent-flow/failure-messages'
import { FlowCommandError } from '../../shared/agent-flow/commands'
import { FlowAssetError } from '../../shared/agent-flow/assets'
import { FlowAgentDesktopHost } from '../agent-flow/desktop-host'
import { publishFlowAgentAccessPort } from '../agent-access/flow-bridge'
import type { FlowCommandDesktop } from './flow-commands.ipc'
import { getDb } from '../store/db'
import { hasSavedProjectSnapshot, openProject, projectJsonPath, readStageRevisionProject } from '../store/projects.repo'
import { statSync } from 'node:fs'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import {
  flowModelCapabilityMetadata,
  readFlowToolModelCredential,
  resolveFlowToolModelBinding
} from '../model-host/flow-model-binding'
import { createCatalogScopedAgentChatTransport } from '../agent-flow/catalog-agent-transport'
import { AgentSdkModel } from '../agent-flow/runtime-model'
import { FlowAssetStore } from '../agent-flow/asset-store'
import { FlowDefinitionStore } from '../agent-flow/definition-store'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newTraceId, newSpanId } from '../../shared/observability'
import { FlowCoordinatorHost } from '../agent-flow/coordinator-host'
import { CoordinationStore } from '../agent-flow/coordination-store'
import type { ModelIdentity } from '../../shared/agent-flow/coordination'
import type { AgentModelPort } from '../agent-flow/runtime'
import { FlowBuilderHost } from '../agent-flow/builder-host'
import { BuildRequestSchema, type BuildRequest } from '../../shared/agent-flow/builder'
import {
  getGraphPatchPreview,
  listGraphPatchPreviews,
  updateGraphPatchPreviewState
} from '../agent-access/graph-patch-preview'
import { listMedia } from '../store/media.repo'
import { getCompositeVersion } from '../store/composite.repo'
import { FlowReviewHost } from '../agent-flow/review-host'
import { FlowReviewStore, reviewBinding } from '../agent-flow/review-store'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import {
  AgentNodeConfigSchema,
  ReviewNodeConfigSchema
} from '../../shared/agent-flow/node-contracts'
import { ReviewRequestSchema, type ReviewRequest } from '../../shared/agent-flow/review'
import { guardFlowPiRecipientFetch, requireFlowPiRecipient } from '../model-host/flow-pi-recipient'
import { providerNetworkFetch } from '../gateway/glm-request'
import { registerPiCapabilityIpc } from './pi-capabilities.ipc'
import { registerFlowPiSkillsIpc } from './flow-pi-skills.ipc'
import { registerSkillLibraryIpc } from './skill-library.ipc'

import {registerStageWorkspacesIpc} from './stage-workspaces.ipc'
import { denyFlowRendererTrust, type FlowRendererTrust } from '../agent-flow/flow-renderer-trust'

export function registerFlowAgentsIpc(
  window: () => BrowserWindow | null,
  desktop: FlowCommandDesktop,
  // O1：可信状态投影发送器（main→renderer，正常模式）。缺省则协调器不投影（存量兼容）。
  sendStateProjection?: (projection: {
    projectId: string
    stateNodeId: string
    event: string
    expectedRevision: number
    eventId: string
    phaseProjection?: import('../../shared/agent-flow/desktop-tasks').FlowPhaseProjection
  }) => void,
  rendererTrust: FlowRendererTrust = denyFlowRendererTrust
): FlowAgentDesktopHost {
  const isSavedActiveProject = (projectId: string): boolean =>
    desktop.isActive(projectId) && hasSavedProjectSnapshot(projectId)
  registerSkillLibraryIpc(window, isSavedActiveProject)
  registerFlowPiSkillsIpc(window, isSavedActiveProject)
  registerPiCapabilityIpc(window, (projectId) => desktop.isActive(projectId))
  process.env.LANGSMITH_TRACING = 'false'
  process.env.LANGCHAIN_TRACING_V2 = 'false'
  const catalog = new SqliteModelHost(getDb())
  const assets = new FlowAssetStore(getDb(), openProject)
  const inspectFailures = new Map<string, number>()
  const assertToolCallingModel = async (
    modelDefinitionId: string,
    requirements: { image?: boolean; audio?: boolean } = {}
  ): Promise<void> => {
    const binding = await resolveFlowToolModelBinding(catalog, modelDefinitionId, requirements, 'preflight')
    await readFlowToolModelCredential(catalog, binding)
  }
  const assertAgentScopeToolCalling = async (
    projectId: string,
    nodeId: string,
    visited = new Set<string>()
  ): Promise<void> => {
    if (visited.has(nodeId)) return
    visited.add(nodeId)
    const file = openProject(projectId)
    const shape = (
      file?.tldrawSnapshot as {
        store?: Record<string, { props?: { nodeType?: string; config?: string } }>
      }
    )?.store?.[nodeId]
    if (!shape || shape.props?.nodeType !== 'agent') return
    let rawConfig: unknown
    try {
      rawConfig = JSON.parse(shape.props.config ?? '')
    } catch {
      throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
    }
    const parsed = AgentNodeConfigSchema.safeParse(rawConfig)
    if (!parsed.success) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
    if (parsed.data.modelDefinitionId) await assertToolCallingModel(parsed.data.modelDefinitionId)
    for (const targetId of parsed.data.allowedNodeIds) {
      const target = (
        file?.tldrawSnapshot as {
          store?: Record<string, { props?: { nodeType?: string; config?: string } }>
        }
      )?.store?.[targetId]
      if (target?.props?.nodeType === 'agent') {
        await assertAgentScopeToolCalling(projectId, targetId, visited)
      } else if (target?.props?.nodeType === 'ai-review') {
        let rawReview: unknown
        try {
          rawReview = JSON.parse(target.props.config ?? '')
        } catch {
          throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
        }
        const review = ReviewNodeConfigSchema.safeParse(rawReview)
        if (!review.success) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
        if (review.data.modelDefinitionId)
          await assertToolCallingModel(review.data.modelDefinitionId, {
            image: ['image', 'sampled-video', 'audio-video'].includes(
              review.data.reviewMode ?? 'text-json'
            ),
            audio: ['audio', 'audio-video'].includes(review.data.reviewMode ?? 'text-json')
          })
      }
    }
  }
  /**
   * 与 IPC review 分支同一预检：ai-review 节点若配置了模型，必须已通过工具调用/
   * 审核证据验证。IPC 与本地外部接入共用本函数，避免两条入口的模型门禁漂移。
   */
  const assertReviewToolCalling = async (projectId: string, nodeId: string): Promise<void> => {
    const file = openProject(projectId)
    const shape = (
      file?.tldrawSnapshot as {
        store?: Record<string, { props?: { nodeType?: string; config?: string } }>
      }
    )?.store?.[nodeId]
    if (shape?.props?.nodeType !== 'ai-review') return
    let rawConfig: unknown
    try {
      rawConfig = JSON.parse(shape.props.config ?? '')
    } catch {
      throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
    }
    const parsed = ReviewNodeConfigSchema.safeParse(rawConfig)
    if (!parsed.success) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
    if (parsed.data.modelDefinitionId)
      await assertToolCallingModel(parsed.data.modelDefinitionId, {
        image: ['image', 'sampled-video', 'audio-video'].includes(
          parsed.data.reviewMode ?? 'text-json'
        ),
        audio: ['audio', 'audio-video'].includes(parsed.data.reviewMode ?? 'text-json')
      })
  }
  const resolveModel = async (
    snapshot: ModelIdentity,
    _signal?: AbortSignal,
    assertPiSkillDispatch?: () => void
  ): Promise<AgentModelPort> => {
    if (snapshot.piSkillTaskPin && !assertPiSkillDispatch)
      throw new AgentRuntimeError('FLOW_PI_SKILL_SCOPE_CHANGED', 'professional-pi-skill')
    const binding = await resolveFlowToolModelBinding(
      catalog,
      snapshot.config.modelDefinitionId ?? '',
      { image: snapshot.requiresImageInput, audio: snapshot.requiresAudioInput },
      'dispatch'
    )
    const { definition, connection, address } = binding
    const piRecipient = snapshot.piSkillTaskPin ? () =>
      requireFlowPiRecipient(getDb(), definition.id, snapshot.piSkillTaskPin?.recipientFingerprint, binding)
      : undefined
    piRecipient?.()
    const secret = await readFlowToolModelCredential(catalog, binding)
    piRecipient?.()
    const transport = createCatalogScopedAgentChatTransport({
      connectionId: connection.id,
      baseURL: connection.baseUrl,
      apiKey: secret ?? undefined,
      headers: connection.headers,
      modelId: definition.modelId
    }, snapshot.piSkillTaskPin
      ? guardFlowPiRecipientFetch(
          getDb(), definition.id, snapshot.piSkillTaskPin.recipientFingerprint,
          providerNetworkFetch, assertPiSkillDispatch
        )
      : undefined)
    const context = {
      traceId: snapshot.traceId,
      spanId: snapshot.spanId,
      projectId: snapshot.projectId,
      nodeId: snapshot.agentNodeId,
      taskId: snapshot.taskId
    }
    // Seed 2.1 thinking can consume the entire bounded discussion timeout.
    // Discussion and single-result builder/review opt out; task decisions retain their defaults.
    const discussionProviderOptions =
      address.hostname === 'ark.cn-beijing.volces.com' &&
      /^doubao-seed-2-1-(turbo|pro)-\d{6}$/.test(definition.modelId)
        ? { [connection.id]: { thinking: { type: 'disabled' } } }
        : undefined
    return admitAgentModel(new AgentSdkModel(
      transport.model, snapshot.projectId, assets, context, discussionProviderOptions, transport
    ), snapshot.projectId, connection.id)
  }
  const host = new FlowAgentDesktopHost(getDb(), openProject, desktop, resolveModel)
  const builder = new FlowBuilderHost(getDb(), openProject, desktop.isActive, resolveModel)
  const suggestPlan = createFlowPlanHost(builder,catalog,desktop.isActive)
  const methods = new MethodPackageHost(getDb(),{
    readProject:(id)=>readStageRevisionProject(id), isActive:isSavedActiveProject, builder,
    admitTargetBinding:(_projectId,slot,value)=>validTargetBinding(slot,value),
    assertTargetGraph:(_projectId,graph)=>assertTargetModels(catalog,graph)
  })
  registerFlowMethodGui(window,methods,catalog,getDb(),rendererTrust)
  const review = new FlowReviewHost(getDb(), openProject, desktop.isActive, resolveModel)
  const coordinator = new FlowCoordinatorHost(
      getDb(),
      openProject,
      desktop.isActive,
      host,
      resolveModel,
      async (grant, signal) => {
        const active = window()
        if (!active || active.isDestroyed() || !desktop.isActive(grant.projectId))
          throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'publication')
        active.webContents.send(IPC.flowAgents.publication, grant)
        const deadline = Date.now() + 30000
        // Every confirmation condition below is derived from the saved snapshot;
        // while project.json is byte-identical (same file id/size/mtime) the
        // outcome cannot change, so the full parse is skipped between saves.
        const snapshotPath = projectJsonPath(grant.projectId)
        let lastStatKey: string | undefined
        while (!signal.aborted && Date.now() < deadline && desktop.isActive(grant.projectId)) {
          let statKey: string | undefined
          try {
            const stat = statSync(snapshotPath)
            statKey = `${stat.ino}|${stat.size}|${stat.mtimeMs}`
          } catch {
            /* Ordinary publications may recover; D4 requires a committed primary. */
          }
          if (statKey === undefined || statKey !== lastStatKey) {
            lastStatKey = statKey
            const file = grant.stageRevision
              ? readStageRevisionProject(grant.projectId)
              : openProject(grant.projectId)
            // A writer can finish its SQLite commit or remove its journal without changing
            // the primary's stat key. Recheck an unresolved D4 primary on the next poll.
            if (grant.stageRevision && !file) lastStatKey = undefined
            const shape = (
              file?.tldrawSnapshot as {
                store?: Record<string, { meta?: { agentTask?: string; nodeResult?: string } }>
              }
            )?.store?.[grant.nodeId]
            try {
              if (grant.stageRevision) {
                // A revision may advance only after the actual saved result matches the
                // immutable CAS proof. Never fall through to the old taskId-only ack.
                const meta = shape?.meta as Record<string, unknown> | undefined
                if (
                  file &&
                  meta &&
                  revisionProjectionMatches(meta, grant.taskId, grant.stageRevision.newRefs, grant.stageRevision.newOutputs)
                ) return
              } else {
                const task = JSON.parse(shape?.meta?.agentTask ?? '{}')
                const result = JSON.parse(shape?.meta?.nodeResult ?? '{}')
              if (grant.kind === 'review') {
                const record =
                  new FlowReviewStore(getDb()).forRequest(grant.projectId, grant.taskId) ??
                  new FlowReviewStore(getDb()).latest(grant.projectId, grant.nodeId)
                const nodeRun = (shape?.meta as Record<string, unknown>)?.nodeRun
                if (
                  file &&
                  record &&
                  record.signature === reviewBinding(file, grant.nodeId).signature &&
                  record.decision.reviewId === result.reviewId &&
                  readStoredNodeRunStatus(nodeRun) === 'success' &&
                  (nodeRun as { runId: string }).runId === grant.taskId
                )
                  return
              }
              if (
                task.taskId === grant.taskId &&
                ['success', 'skipped'].includes(
                  readStoredNodeRunStatus((shape?.meta as Record<string, unknown>)?.nodeRun) ?? ''
                ) &&
                (
                  (shape?.meta as Record<string, unknown>)?.nodeRun as
                    { runId?: string } | undefined
                )?.runId === grant.taskId &&
                (task.state === 'waiting' ||
                  (task.state === 'completed' && result.taskId === grant.taskId))
              )
                return
              }
            } catch {
              /* Wait only for the saved public projection. */
            }
          }
          await new Promise((done) => setTimeout(done, 100))
        }
        throw new AgentRuntimeError('FLOW_PUBLICATION_UNCONFIRMED', 'publication')
      },
      (projectId, nodeId, requestId) => review.cancel(projectId, nodeId, requestId),
      async (projectId, stateNodeId, event, expectedRevision, eventId, phaseProjection) => {
        sendStateProjection?.({ projectId, stateNodeId, event, expectedRevision, eventId, phaseProjection })
      }
  )
  host.setCoordinator(coordinator)
  registerStageWorkspacesIpc(window,isSavedActiveProject,coordinator, desktop.attachmentEpoch,rendererTrust)
  // An in-flight model check is not a host run and cannot stop a different owner.
  const preflightAdmissions = new Map<string, { cancelled: boolean }>()
  const preflightKey = (projectId: string, nodeId: string, requestId: string): string =>
    JSON.stringify([projectId, nodeId, requestId])
  for (const phase of [
    'run','adoptionPreview','adoptionReceipt',
    'build',
    'review',
    'inspect',
    'stop',
    'pause',
    'catalog',
    'collaboration',
    'cooperate',
    'stageContextPreview',
    'stageRework',
    'stageReworkPreview'
  ] as const) {
    ipcMain.handle(IPC.flowAgents[phase], async (event, raw): Promise<IpcEnvelope<unknown>> => {
      // Keep the base run DTO closed. Only this trusted desktop channel may
      // carry a method pin; it never becomes a human-approval field or a new tool.
      let methodVersion:unknown
      if(phase==='run' && raw && typeof raw==='object' && Object.hasOwn(raw,'methodVersion')){
        const {methodVersion:pin,...request}=raw
        methodVersion=pin
        raw=request
      }
      const context = { traceId: newTraceId(), spanId: newSpanId() }
      const stop = phase === 'stop' ? FlowAgentStopSchema.safeParse(raw) : null
      const dispatch = phase === 'pause' ? FlowDispatchControlSchema.safeParse(raw) : null
      const query = stop ?? dispatch ?? FlowAgentQuerySchema.safeParse(
        [
          'run','adoptionPreview','adoptionReceipt',
          'cooperate',
          'build',
          'review',
          'stageContextPreview',
          'stageRework',
          'stageReworkPreview'
        ].includes(
          phase
        ) &&
          raw &&
          typeof raw === 'object'
          ? { projectId: raw.projectId, nodeId: raw.nodeId }
          : raw
      )
      if (query.success)
        Object.assign(context, { projectId: query.data.projectId, nodeId: query.data.nodeId })
      const collaboration =
        phase === 'cooperate' ? FlowAgentCollaborationSchema.safeParse(raw) : null
      const build = phase === 'build' ? BuildRequestSchema.safeParse(raw) : null
      const action = build?.success
        ? build.data.action
        : collaboration?.success
          ? collaboration.data.action
          : dispatch?.success ? dispatch.data.action : undefined
      if (dispatch?.success) Object.assign(context, { taskId: dispatch.data.expectedTaskId })
      if (collaboration?.success) Object.assign(context, { taskId: collaboration.data.taskId })
      const log =
        phase !== 'inspect' &&
        phase !== 'stageContextPreview' &&
        !(phase === 'build' && action === 'inspect')
      if (log)
        emitGatewayEvent('agent.desktop.started', '画布 Agent 操作开始', context, {
          attributes: { phase, action }
        })
      try {
        const active = window()
        if (
          !active ||
          active.isDestroyed() ||
          event.sender !== active.webContents ||
          event.senderFrame !== event.sender.mainFrame
        )
          throw new AgentRuntimeError('FLOW_SENDER_REJECTED', 'authorize')
        if (!query.success) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
        const expected = stop?.success ? stop.data.expectedRequestId : undefined
        const preflight = expected
          ? preflightAdmissions.get(preflightKey(query.data.projectId, query.data.nodeId, expected))
          : undefined
        if (preflight) preflight.cancelled = true
        if (phase === 'run') {
          const run = FlowAgentRunSchema.safeParse(raw)
          if (!run.success || run.data.runOrigin || run.data.receiptActorScope ||
            (methodVersion!==undefined && (!MethodSelectionSchema.safeParse(methodVersion).success ||
             run.data.action!=='start'|| run.data.humanConfirmed || run.data.contextMaterial)))
            throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
          const history=run.success&&run.data.action==='continue'?host.continuationReceipt(run.data):null
          if(history){
            emitGatewayEvent('agent.desktop.completed','画布 Agent 历史回执已读取',context,{status:'success',attributes:{phase,action}})
            return {ok:true,data:history}
          }
          if (run.success && ['start', 'continue'].includes(run.data.action)) {
            const key = preflightKey(run.data.projectId, run.data.nodeId, run.data.requestId)
            if (preflightAdmissions.has(key))
              throw new AgentRuntimeError('AGENT_TASK_BUSY', 'admission')
            const admission = { cancelled: false }
            preflightAdmissions.set(key, admission)
            try {
              await assertAgentScopeToolCalling(run.data.projectId, run.data.nodeId)
              if (admission.cancelled)
                throw new AgentRuntimeError('AGENT_CANCELLED', 'admission')
            } finally {
              preflightAdmissions.delete(key)
            }
          }
        } else if (phase === 'cooperate' && collaboration?.success) {
          if (['discuss', 'revise'].includes(collaboration.data.action))
            await assertAgentScopeToolCalling(
              collaboration.data.projectId,
              collaboration.data.nodeId
            )
        } else if (phase === 'build' && build?.success && action === 'propose') {
          await assertAgentScopeToolCalling(build.data.projectId, build.data.nodeId)
        } else if (phase === 'review') {
          const request = ReviewRequestSchema.safeParse(raw)
          if (request.success)
            await assertReviewToolCalling(request.data.projectId, request.data.nodeId)
        }
        const data =
          phase === 'adoptionPreview'
            ? host.previewAdoption(parseAdoptionPreview(raw))
            : phase === 'adoptionReceipt'
              ? host.continuationReceipt(parseAdoptionReceipt(raw,context))
              : phase === 'stageRework'
            ? host.reworkStage(query.data, String((raw as { stageKey?: unknown }).stageKey ?? ''))
            : phase === 'stageReworkPreview'
              ? host.previewStageRework(
                  query.data,
                  String((raw as { stageKey?: unknown }).stageKey ?? '')
                )
              : phase === 'stageContextPreview'
              ? host.previewStageContext(
                  query.data,
                  String((raw as { stageKey?: unknown }).stageKey ?? ''),
                  (raw as { includeBody?: unknown }).includeBody === true
                )
              : phase === 'review'
                ? await review.run(raw)
                : phase === 'build'
                  ? await builder.handle(raw)
                  : phase === 'run'
                    ? (methodVersion===undefined ? await host.run(raw) : await coordinator.runMethodOnCanvas(raw,methodVersion))
                    : phase === 'cooperate'
                      ? await host.cooperate(raw)
                      : phase === 'collaboration'
                        ? host.collaboration(query.data)
                        : phase === 'stop'
                          ? (preflight ? null : host.stop(query.data))
                          : dispatch?.success
                            ? host.controlDispatch(dispatch.data)
                            : phase === 'inspect'
                              ? host.inspect(query.data)
                              : host.catalog(
                                  query.data,
                                  flowModelCapabilityMetadata(catalog.listModels())
                                )
        if (log)
          emitGatewayEvent('agent.desktop.completed', '画布 Agent 操作完成', context, {
            status: 'success',
            attributes: {
              phase,
              action,
              ...(phase === 'stop'
                ? { cancellation: preflight ? 'preflight' : !data ? 'no-owner' : 'host' }
                : {})
            }
          })
        return { ok: true, data }
      } catch (error) {
        const code =
          error instanceof AgentRuntimeError ||
          error instanceof FlowCommandError ||
          error instanceof FlowAssetError
            ? error.code
            : 'AGENT_DESKTOP_FAILED'
        if (!log && code === 'AGENT_DESKTOP_FAILED') {
          const key = query.success ? JSON.stringify(query.data) : 'invalid'
          if (Date.now() - (inspectFailures.get(key) ?? 0) >= 30000) {
            if (inspectFailures.size >= 128) inspectFailures.clear()
            inspectFailures.set(key, Date.now())
            emitGatewayEvent('agent.desktop.inspect_failed', 'Agent 任务状态读取失败', context, {
              attributes: { phase, code }
            })
          }
        }
        if (log)
          emitGatewayEvent('agent.desktop.failed', '画布 Agent 操作失败', context, {
            status: 'failed',
            attributes: { phase, code, action }
          })
        return {
          ok: false,
          error: {
            code,
            message: flowAgentFailureMessage(code)
          }
        }
      }
    })
  }
  const planCleanup = new Map<string, {lease:string; cleanup:() => void}>()
  // P5：外部 FlowGraph 建图预览（list/preview/authorize/confirm/discard）。与外部 op
  // 同一 FlowBuilderHost 实例（source=graph）；落画布 authorize/confirm 走渲染器权威。
  ipcMain.handle(IPC.flowAgents.graph, async (event, raw): Promise<IpcEnvelope<unknown>> => {
    const context = { traceId: newTraceId(), spanId: newSpanId() }
    const input = (raw ?? {}) as { action?: unknown; projectId?: unknown; buildId?: unknown; expectedRevision?: unknown; lease?: unknown; plan?: {projectId?:unknown} }
    const action = typeof input.action === 'string' ? input.action : ''
    const projectId = typeof input.projectId === 'string' ? input.projectId : ''
    if (projectId) Object.assign(context, { projectId })
    const log = action !== 'list' && action !== 'preview'
    if (log)
      emitGatewayEvent('agent.desktop.started', '外部建图预览操作开始', context, {
        attributes: { phase: 'graph', action }
      })
    try {
      const active = window()
      if (
        !active ||
        active.isDestroyed() ||
        event.sender !== active.webContents ||
        event.senderFrame !== event.sender.mainFrame
      )
        throw new AgentRuntimeError('FLOW_SENDER_REJECTED', 'authorize')
      if (!projectId) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
      const buildId = typeof input.buildId === 'string' ? input.buildId : ''
      let data: unknown
      if (action === 'suggest-plan') {
        if (input.plan?.projectId!==projectId) throw new AgentRuntimeError('AGENT_INPUT_INVALID','validation')
        data=await suggestPlan(input.plan,'desktop')
      } else if (action === 'list')
        data = [...builder.listGraphPreviews(projectId), ...listGraphPatchPreviews(getDb(), projectId)]
      else if (action === 'preview')
        data = await builder.previewGraph({ projectId, ...(buildId ? { buildId } : {}) })
      else if (action === 'restore-preview') data = builder.restorationPreview({ projectId, buildId })
      else if (action === 'export-preview') data = builder.exportGraphPreview({ projectId, buildId })
      else if (action === 'export-publish') {
        if (typeof input.expectedRevision !== 'string')
          throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
        data = builder.publishCanvasGraph({ projectId, buildId, expectedRevision: input.expectedRevision })
      }
      else if (action === 'restore-verify') data = builder.verifyRestoredGraph({ projectId, buildId })
      else if (action === 'plan-claim' || action === 'plan-release') {
        const lease = input.lease
        if (typeof lease !== 'string' || !/^[0-9a-f-]{36}$/u.test(lease))
          throw new AgentRuntimeError('AGENT_INPUT_INVALID','validation')
        if (action === 'plan-release') {
          const old = planCleanup.get(buildId)
          if (old?.lease === lease) old.cleanup()
          data = null
        } else {
          data = builder.claimPlanApply(projectId,buildId,lease)
          const sender = event.sender
          const cleanup = (): void => {
            builder.releasePlanClaim(buildId,lease)
            sender.removeListener('destroyed',cleanup)
            sender.removeListener('render-process-gone',cleanup)
            sender.removeListener('did-navigate',cleanup)
            if (planCleanup.get(buildId)?.lease === lease) planCleanup.delete(buildId)
          }
          planCleanup.set(buildId,{lease,cleanup})
          sender.once('destroyed',cleanup)
          sender.once('render-process-gone',cleanup)
          sender.once('did-navigate',cleanup)
        }
      }
      else if (action === 'authorize') data = await builder.authorizeGraph({ projectId, buildId })
      else if (action === 'confirm') data = await builder.confirmGraph({ projectId, buildId })
      else if (action === 'prepare-patch') {
        const patchPreview = getGraphPatchPreview(getDb(), projectId, buildId)
        if (!patchPreview || patchPreview.state !== 'preview')
          throw new AgentRuntimeError('FLOW_BUILD_MISSING', 'graph')
        const current = openProject(projectId)
        if (!current || current.meta.graphVersion !== patchPreview.expectedGraphVersion)
          throw new AgentRuntimeError('FLOW_GRAPH_PATCH_PREVIEW_STALE', 'graph')
        const mediaAssets = listMedia(projectId)
        const mediaResolutions: Record<
          string,
          { mediaId: string; mediaPath: string; mediaMime: string; name?: string }
        > = {}
        const compositeResolutions: Record<string, { manifest: unknown; contentHash: string }> = {}
        for (const [opIndex, op] of patchPreview.ops.entries()) {
          if (op.action === 'node.create' || op.action === 'node.update') {
            if (op.media && !mediaResolutions[op.media.mediaId]) {
              const asset = mediaAssets.find((candidate) => candidate.id === op.media!.mediaId)
              if (asset) {
                mediaResolutions[asset.id] = {
                  mediaId: asset.id,
                  mediaPath: asset.path,
                  mediaMime: asset.mime,
                  ...(asset.name ? { name: asset.name.slice(0, 200) } : {})
                }
              }
            }
            const cfg = op.config as Record<string, unknown> | undefined
            if (cfg && !cfg.manifest && typeof cfg.capabilityId === 'string' && typeof cfg.version === 'string') {
              const record = getCompositeVersion(cfg.capabilityId, cfg.version)
              if (record) {
                const key =
                  op.action === 'node.create'
                    ? op.ref
                      ? `ref:${op.ref}`
                      : `index:${opIndex}`
                    : `node:${op.nodeId}`
                compositeResolutions[key] = {
                  manifest: record.manifest,
                  contentHash: record.contentHash
                }
              }
            }
          }
        }
        data = {
          preview: patchPreview,
          mediaResolutions,
          compositeResolutions
        }
      } else if (action === 'mark-patch-committed') {
        data = updateGraphPatchPreviewState(getDb(), projectId, buildId, 'committed')
      } else if (action === 'discard') {
        data = buildId.startsWith('patch:')
          ? updateGraphPatchPreviewState(getDb(), projectId, buildId, 'discarded')
          : await builder.discardGraph({ projectId, buildId })
      } else throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
      if (log)
        emitGatewayEvent('agent.desktop.completed', '外部建图预览操作完成', context, {
          status: 'success',
          attributes: { phase: 'graph', action }
        })
      return { ok: true, data }
    } catch (error) {
      const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_DESKTOP_FAILED'
      if (log)
        emitGatewayEvent('agent.desktop.failed', '外部建图预览操作失败', context, {
          status: 'failed',
          attributes: { phase: 'graph', code, action }
        })
      return { ok: false, error: { code, message: flowAgentFailureMessage(code) } }
    }
  })
  // AF-06：流程定义版本（与运行分离）。读已保存配置/定义快照，不经运行宿主；
  // 与外部 flowDefinition.* 同一 FlowDefinitionStore 实现。
  const definitionStore = new FlowDefinitionStore(getDb(), openProject)
  const definitionHandle = (
    channel: string,
    run: (raw: Record<string, unknown>) => unknown
  ): void => {
    ipcMain.handle(channel, async (event, raw): Promise<IpcEnvelope<unknown>> => {
      try {
        const active = window()
        if (
          !active ||
          active.isDestroyed() ||
          event.sender !== active.webContents ||
          event.senderFrame !== event.sender.mainFrame
        )
          throw new AgentRuntimeError('FLOW_SENDER_REJECTED', 'authorize')
        return { ok: true, data: run((raw ?? {}) as Record<string, unknown>) }
      } catch (error) {
        const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_DESKTOP_FAILED'
        return { ok: false, error: { code, message: flowAgentFailureMessage(code) } }
      }
    })
  }
  definitionHandle(IPC.flowAgents.definitionPublish, (raw) => ({
    projectId: raw.projectId,
    definition: definitionStore.publish({
      projectId: String(raw.projectId),
      definitionId: String(raw.definitionId),
      name: String(raw.name),
      coordinatorNodeId: String(raw.coordinatorNodeId),
      expectedContentHash: raw.expectedContentHash === undefined ? undefined : String(raw.expectedContentHash)
    })
  }))
  definitionHandle(IPC.flowAgents.definitionList, (raw) => ({
    projectId: raw.projectId,
    definitions: definitionStore.list(String(raw.projectId))
  }))
  definitionHandle(IPC.flowAgents.definitionGet, (raw) => ({
    projectId: raw.projectId,
    definition: definitionStore.get(
      String(raw.projectId),
      String(raw.definitionId),
      typeof raw.version === 'number' ? raw.version : undefined
    )
  }))
  definitionHandle(IPC.flowAgents.definitionDiff, (raw) => ({
    projectId: raw.projectId,
    definitionId: raw.definitionId,
    diff: definitionStore.diff(
      String(raw.projectId),
      String(raw.definitionId),
      Number(raw.versionA),
      Number(raw.versionB)
    )
  }))
  // 流程总览（只读投影）：GUI 入口，与外部 flowRun.overview 同一 CoordinationStore.overview。
  // 不写任何状态；诊断走 definitionHandle 的发送者校验，读取本身不重复记业务终态。
  definitionHandle(IPC.flowAgents.overview, (raw) => {
    const projectId = String(raw.projectId ?? '')
    const nodeId = String(raw.nodeId ?? '')
    if (!projectId || !nodeId) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'validation')
    const file = openProject(projectId)
    const store = new CoordinationStore(getDb())
    const strictRefreshFile = store.latest(projectId,nodeId)?.stageRefresh?.state==='awaiting_human'
      && desktop.isActive(projectId) ? readStageRevisionProject(projectId) : null
    return {
      projectId,
      overview: store.overview(projectId, nodeId, file, strictRefreshFile),
      ...(file ? { canvasVersion: graphCanvasVersion(getDb(), file, nodeId) } : {})
    }
  })
  // F8：把**同一个**宿主实例以窄接口发布给本地外部接入（CLI/MCP）。
  // 外部 run/pause/stop/build/review 一律经由它调用；另建实例会出现两个权威并互相覆盖事实。
  const runWithPublication = (raw:unknown,method?:MethodSelection): ReturnType<typeof runWithRootReadback> => runWithRootReadback(FlowAgentRunSchema.parse(raw), {
      run: (query) => method ? coordinator.runMethodOnCanvas(query,method) : host.run(query), inspect: (query) => host.inspect(query),
      active: (id) => desktop.isActive(id), file: method ? readStageRevisionProject : openProject,
      revisionStamp: (id) => {
        try { const s = statSync(projectJsonPath(id)); return [s.ino, s.size, s.mtimeMs].join('|') }
        catch { return undefined }
      },
      send: (grant) => {
        const active = window()
        if (!active || active.isDestroyed()) throw new AgentRuntimeError('FLOW_PUBLICATION_UNCONFIRMED','publication')
        active.webContents.send(IPC.flowAgents.publication, grant)
      }
    })
  publishFlowAgentAccessPort({
    suggestPlan,
    run: (raw)=>runWithPublication(raw),
    runMethod:(raw,selector)=>runWithPublication(raw,selector),
    exportMethod:(raw)=>methods.exportVersion(raw),
    importMethodPreview:(raw)=>methods.importPreview(raw),
    previewAdoption:(query)=>host.previewAdoption(query),
    continuationReceipt:(input)=>host.continuationReceipt(input),
    inspect: (query) => host.inspect(query),
    pause: (query) => host.pause(query),
    stop: (query) => host.stop(query),
    assertAgentScopeToolCalling: (projectId, nodeId) =>
      assertAgentScopeToolCalling(projectId, nodeId),
    build: (raw) => builder.handle(raw as BuildRequest),
    review: (raw) => review.run(raw as ReviewRequest),
    assertReviewToolCalling: (projectId, nodeId) => assertReviewToolCalling(projectId, nodeId),
    cooperate: (raw) => host.cooperate(raw),
    collaboration: (query) => host.collaboration(query),
    reworkStage: (query) =>
      host.reworkStage({ projectId: query.projectId, nodeId: query.nodeId }, query.stageKey),
    previewStageRework: (query) =>
      host.previewStageRework({ projectId: query.projectId, nodeId: query.nodeId }, query.stageKey),
    proposeGraph: (raw) =>
      builder.proposeGraph({
        projectId: raw.projectId,
        graph: raw.graph as Parameters<typeof builder.proposeGraph>[0]['graph'],
        sourceGraph: raw.sourceGraph,
        requestId: raw.requestId
      }),
    previewGraph: (query) => builder.previewGraph(query),
    discardGraph: (query) => builder.discardGraph(query),
    listGraphPreviews: (projectId) => builder.listGraphPreviews(projectId)
  })
  return host
}

function parseAdoptionReceipt(raw:unknown,context:{traceId:string;spanId:string}):import('../../shared/agent-flow/desktop-tasks').FlowAgentRun {
  const input=AdoptionQuerySchema.extend({eventId:z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/)}).strict().safeParse(raw)
  if(!input.success)throw new AgentRuntimeError('AGENT_INPUT_INVALID','validation')
  return {...input.data,...context,requestId:input.data.eventId,action:'continue'}
}

function parseAdoptionPreview(raw:unknown):import('../../shared/agent-flow/coordination').AdoptionQuery {
  const parsed=AdoptionQuerySchema.safeParse(raw)
  if(!parsed.success)throw new AgentRuntimeError('AGENT_INPUT_INVALID','validation')
  return parsed.data
}
