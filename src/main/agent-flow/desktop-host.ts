import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { ProjectFile } from '../../shared/types'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import {
  AgentTaskSnapshotSchema,
  AgentRuntimeError,
  type AgentTaskSnapshot
} from '../../shared/agent-flow/runtime-contracts'
import {
  FlowAgentRunSchema,
  type FlowAgentRun,
  type FlowAgentStop,
  type FlowAgentReply,
  type FlowAgentView,
  type FlowAgentCatalog,
  FlowAgentCollaborationSchema,
  FlowAgentCollaborationEnvelopeSchema,
  type FlowAgentCollaborationView
} from '../../shared/agent-flow/desktop-tasks'
import { FlowSkillStore, BUILTIN_FLOW_SKILLS } from './skill-store'
import { BUILTIN_CONTENT_SKILLS } from '../../shared/skill-agent'
import { FlowTaskStore, agentThread, type AgentTaskRecord } from './task-store'
import { FlowAssetStore } from './asset-store'
import { assertFlowMediaInputLimit } from './image-assets'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { createAgentRuntime, type AgentRuntime, type AgentModelPort } from './runtime'
import { createAgentTelemetry } from './runtime-diagnostics'
import { createLedgerToolPort } from './ledger-tool'
import { createSearchPort } from './search-tool'
import { getProvider } from '../gateway/providers.repo'
import { stopAgentVideos } from './video-tasks'
import { controlVideoTask } from '../gateway/video'
import {
  videoFlowInputsValid,
  videoFlowAssetValid,
  imageGenFlowInputsValid,
  imageGenFlowConfigValid,
  imageEditFlowInputsValid,
  imageEditFlowConfigValid,
  speechFlowInputsValid,
  speechFlowConfigValid,
  ttsFlowInputsValid,
  codeFlowInputsValid,
  cropFlowConfigValid,
  localImageFlowInputsValid,
  splitFlowConfigValid,
  ttsFlowConfigValid,
  textFlowInputsValid,
  aiProcessFlowConfigValid,
  aiProcessFlowInputsValid,
  humanTaskFlowConfigValid,
  humanTaskFlowInputsValid,
  flowTargetContract,
  flowTargetPorts
} from '../../shared/agent-flow/video-adapter'
import type { FlowCommandDesktop } from '../ipc/flow-commands.ipc'
import { projectSemanticRevision, collaborationScopeRevision } from './command-intent'
import { FlowCollaborationStore } from './collaboration-store'
import type { FlowCommandReceipt, NodeExecuteCommand } from '../../shared/agent-flow/commands'
import { readPinnedOutputs } from '../../shared/engine/deterministic-projections'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { z } from 'zod'
import { AgentFlowAssetRefSchema } from '../../shared/agent-flow/node-contracts'
import type { CoordinatorPort, ModelIdentity } from '../../shared/agent-flow/coordination'
import { CoordinationStore } from './coordination-store'
import { FlowReviewStore, reviewBinding } from './review-store'

type Identity = { projectId: string; nodeId: string }
/** Raw shape configs may predate a save; a broken draft must not crash reads with a bare JSON.parse. */
function agentRoleOf(config: string | undefined): string | undefined {
  try {
    return (JSON.parse(config ?? '{}') as { role?: string }).role
  } catch {
    return undefined
  }
}
const view = (record: AgentTaskRecord): FlowAgentView => ({
  taskId: record.snapshot.taskId,
  state: record.state,
  waitKind: record.waitKind,
  waitRevision: record.waitRevision,
  decisions: record.decisions,
  tools: record.tools,
  code: record.code,
  prepared:
    record.state === 'ready' &&
    !!(record.snapshot.parentTaskId || record.snapshot.coordinatorTaskId)
})

/** Trusted desktop admission derives all execution scope from the saved canvas. */
export class FlowAgentDesktopHost {
  private coordinator?: CoordinatorPort
  setCoordinator(port: CoordinatorPort): void {
    this.coordinator = port
  }
  private readonly store: FlowTaskStore
  private readonly skills: FlowSkillStore
  private readonly assets: FlowAssetStore
  private readonly active = new Map<string, AgentRuntime>()
  private readonly admission = new Set<string>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly activeRequests = new WeakMap<AbortController, string>()
  constructor(
    private readonly db: Database.Database,
    private readonly open: (projectId: string) => ProjectFile | null,
    private readonly desktop: FlowCommandDesktop,
    private readonly model: (
      snapshot: ModelIdentity,
      signal: AbortSignal
    ) => Promise<AgentModelPort>
  ) {
    this.store = new FlowTaskStore(db)
    this.skills = new FlowSkillStore(db)
    this.assets = new FlowAssetStore(db, open)
    for (const skill of [...BUILTIN_FLOW_SKILLS, ...BUILTIN_CONTENT_SKILLS])
      this.skills.import(skill)
  }

  private key(input: Identity): string {
    return JSON.stringify([input.projectId, input.nodeId])
  }
  private saved(input: Identity): {
    file: ProjectFile
    shape: {
      id: string
      props: { nodeType: string; config: string; text: string }
      meta?: Record<string, unknown>
    }
  } {
    if (!this.desktop.isActive(input.projectId))
      throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'admission')
    const file = this.open(input.projectId)
    if (!file) throw new AgentRuntimeError('FLOW_PROJECT_MISSING', 'admission')
    const record = (file.tldrawSnapshot as { store?: Record<string, unknown> } | undefined)
      ?.store?.[input.nodeId] as ReturnType<FlowAgentDesktopHost['saved']>['shape'] | undefined
    if (!record || record.props.nodeType !== 'agent')
      throw new AgentRuntimeError('AGENT_NODE_MISSING', 'admission')
    return { file, shape: record }
  }

  private latest(input: Identity): AgentTaskRecord | null {
    const row = this.db
      .prepare(
        'SELECT thread FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? ORDER BY rowid DESC LIMIT 1'
      )
      .get(input.projectId, input.nodeId) as { thread: string } | undefined
    return row ? this.store.read(row.thread) : null
  }
  inspect(input: Identity): FlowAgentView | null {
    const file = this.open(input.projectId)
    const type = (
      file?.tldrawSnapshot as {
        store?: Record<string, { props: { nodeType: string; config: string } }>
      }
    )?.store?.[input.nodeId]?.props
    if (
      this.coordinator &&
      (type?.nodeType === 'state-machine' ||
        (type?.nodeType === 'agent' && agentRoleOf(type.config) === 'coordinator'))
    )
      return this.coordinator.inspect(input)
    const owner = new CoordinationStore(this.db).owner(input.projectId, input.nodeId)
    const controlled = owner
      ? (this.db
          .prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
          .get(input.projectId, owner) as { body_json: string } | undefined)
      : undefined
    const run = controlled
      ? (JSON.parse(controlled.body_json) as import('./coordination-store').CoordinationRun)
      : undefined
    const review = run?.reviews?.find(
      (cycle) => cycle.responsibleNodeId === input.nodeId && cycle.decision
    )
    const reviewFeedback = review?.decision
      ? {
          reviewNodeId: review.nodeId,
          reviewId: review.decision.reviewId,
          feedback: review.decision.feedback,
          round: review.round,
          state: review.state,
          subjects: review.decision.subjects
        }
      : undefined
    if (['text', 'json'].includes(type?.nodeType ?? '')) {
      if (!this.desktop.isActive(input.projectId))
        throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'inspect')
      return run && reviewFeedback
        ? {
            taskId: run.taskId,
            state: run.state,
            waitKind: 'human',
            waitRevision: run.waitRevision,
            decisions: run.decisions,
            tools: 0,
            reviewFeedback
          }
        : null
    }
    const saved = this.saved(input)
    const record = this.latest(input)
    if (!record) return null
    if (
      (record.state === 'running' ||
        (record.state === 'ready' &&
          !record.snapshot.parentTaskId &&
          !record.snapshot.coordinatorTaskId)) &&
      !this.active.has(this.key(input)) &&
      !this.admission.has(this.key(input))
    ) {
      this.store.setState(agentThread(record.snapshot), 'blocked', 'AGENT_SESSION_LOST')
      createAgentTelemetry(record.snapshot)('blocked', 'session-recovery', 'AGENT_SESSION_LOST')
      return view(this.store.read(agentThread(record.snapshot)))
    }
    if (record.state === 'blocked' && record.code === 'FLOW_ASSET_PROJECTION_MISSING') {
      const canRestore =
        projectSemanticRevision(saved.file) === record.snapshot.semanticRevision &&
        !!this.restorableCommittedReceipt(record, this.receipts(record), saved.shape.meta)
      return {
        ...view(record),
        recovery: {
          reasons: [
            canRestore ? 'FLOW_ASSET_PROJECTION_MISSING' : 'FLOW_TASK_CHECKPOINT_UNCONFIRMED'
          ],
          canRestore
        }
      }
    }
    return { ...view(record), reviewFeedback }
  }
  stop(input: FlowAgentStop): FlowAgentView | null {
    if (this.coordinator && agentRoleOf(this.saved(input).shape.props.config) === 'coordinator')
      return this.coordinator.stop(input)
    this.saved(input)
    const controller = this.controllers.get(this.key(input))
    if (
      input.expectedRequestId !== undefined &&
      (!controller || this.activeRequests.get(controller) !== input.expectedRequestId)
    ) return null
    controller?.abort()
    const videoOwner = this.latest(input)
    if (videoOwner) stopAgentVideos(this.db, input.projectId, videoOwner.snapshot.taskId)
    const runtime = this.active.get(this.key(input))
    if (runtime) return view(runtime.cancel())
    const record = this.latest(input)
    if (!record) return null
    if (!['completed', 'cancelled', 'failed'].includes(record.state)) {
      this.store.setState(agentThread(record.snapshot), 'cancelled', 'AGENT_CANCELLED')
      createAgentTelemetry(record.snapshot)('cancelled', 'stop')
    }
    return view(this.store.read(agentThread(record.snapshot)))
  }
  catalog(input: Identity, models: FlowAgentCatalog['models']): FlowAgentCatalog {
    // A new node can open settings before its first autosave. This is a read-only
    // catalog; task admission still requires the complete saved node and graph.
    if (!this.desktop.isActive(input.projectId) || !this.open(input.projectId))
      throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'catalog')
    return {
      models,
      tools: [
        { id: 'node.execute', version: '1', name: '执行画布数据处理或视频节点' },
        { id: 'graph.preview', version: '1', name: '文本模板流程预览' },
        { id: 'agent.dispatch', version: '1', name: '分派专业 Agent 任务' },
        { id: 'review.execute', version: '1', name: '执行范围内的固定版本审核' },
        { id: 'web.search', version: '1', name: '受控联网搜索（豆包搜索，需显式启用）' }
      ],
      skills: this.skills.list().map(({ id, version, name, description }) => ({
        id,
        version,
        name,
        description
      }))
    }
  }

  private bind(raw: FlowAgentRun, reusePriorSubmissions = false): AgentTaskSnapshot {
    const { file, shape } = this.saved(raw)
    const config = AgentNodeConfigSchema.parse(JSON.parse(shape.props.config))
    if (config.role !== 'specialist')
      throw new AgentRuntimeError('AGENT_ROLE_NOT_READY', 'admission')
    if (!shape.props.text.trim()) throw new AgentRuntimeError('AGENT_GOAL_REQUIRED', 'admission')
    if (!config.modelDefinitionId) throw new AgentRuntimeError('AGENT_MODEL_REQUIRED', 'admission')
    if (!config.tools.some((tool) => tool.id === 'node.execute' && tool.version === '1'))
      throw new AgentRuntimeError('AGENT_TOOL_REQUIRED', 'admission')
    // C2：specialist 必选 node.execute@1，可选受控联网 web.search@1；其余工具仍拒绝。
    if (
      config.tools.some(
        (tool) =>
          !((tool.id === 'node.execute' || tool.id === 'web.search') && tool.version === '1')
      )
    )
      throw new AgentRuntimeError('AGENT_TOOL_UNSUPPORTED', 'admission')
    const routedInputEdgeIds = raw.routedInputEdgeIds
      ? new Set(raw.routedInputEdgeIds)
      : undefined
    const edgesTo = (nodeId: string): ProjectFile['edges'] =>
      file.edges.filter(
        (edge) =>
          edge.to.nodeId === nodeId &&
          (!routedInputEdgeIds || routedInputEdgeIds.has(edge.id))
      )
    const versions = new Map<string, z.infer<typeof AgentFlowAssetRefSchema>>()
    const freeze = (
      from: { nodeId: string; portId: string },
      submissionId: string
    ): z.infer<typeof AgentFlowAssetRefSchema> => {
      const key = JSON.stringify(from)
      const prior = versions.get(key)
      if (prior) return prior
      if (reusePriorSubmissions) {
        const receipt = this.assets.readSubmission(raw.projectId, submissionId)
        if (receipt) {
          const ref = AgentFlowAssetRefSchema.parse(receipt.ref)
          if (ref.sourceNodeId !== from.nodeId || ref.sourcePortId !== from.portId)
            throw new AgentRuntimeError('ASSET_SUBMISSION_CONFLICT', 'admission')
          this.assets.resolveInputs(raw.projectId, [ref])
          versions.set(key, ref)
          return ref
        }
      }
      for (const review of file.nodes.filter((node) => node.type === 'ai-review')) {
        const approval = new FlowReviewStore(this.db).approval(file, review.id)
        if (!approval) continue
        const binding = reviewBinding(file, review.id)
        if (
          !binding.config.gatedNodeIds.some(
            (id) => config.allowedNodeIds.includes(id) || id === raw.nodeId
          )
        )
          continue
        const index = binding.config.subjectSources.findIndex(
          (source) => source.nodeId === from.nodeId && source.portId === from.portId
        )
        if (index >= 0) {
          const ref = approval.decision.subjects[index]
          versions.set(key, ref)
          return ref
        }
      }
      const source = (
        file.tldrawSnapshot as { store: Record<string, { meta?: Record<string, unknown> }> }
      ).store[from.nodeId]
      const stored = source?.meta?.flowAssetRef
      let ref: z.infer<typeof AgentFlowAssetRefSchema>
      if (typeof stored === 'string') {
        ref = AgentFlowAssetRefSchema.parse(JSON.parse(stored))
        const value = this.assets.resolveInputs(raw.projectId, [ref])[0].value
        const pinned = readPinnedOutputs(source.meta?.pinnedOutput)?.[from.portId]
        if (!pinned || canonicalFlowJson(pinned) !== canonicalFlowJson(value))
          throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'admission')
      } else {
        ref = this.assets.submit({
          projectId: raw.projectId,
          nodeId: from.nodeId,
          portId: from.portId,
          submissionId,
          expectedGraphVersion: file.meta.graphVersion,
          traceId: raw.traceId,
          spanId: raw.spanId
        }).ref
      }
      versions.set(key, ref)
      return ref
    }
    const targets = config.allowedNodeIds.map((nodeId) => {
      const node = file.nodes.find((item) => item.id === nodeId)
      const adapter = node && flowTargetContract(node)
      if (!node || !adapter) throw new AgentRuntimeError('AGENT_TARGET_UNSUPPORTED', 'admission')
      const edges = edgesTo(nodeId)
      if (
        edges.some((edge) => !adapter.inputs.includes(edge.to.portId)) ||
        edges.some((edge) => {
          const port = flowTargetPorts(node).find((item) => item.id === edge.to.portId)
          return (
            !port ||
            (port.cardinality === 'one' &&
              edges.filter((item) => item.to.portId === edge.to.portId).length > 1)
          )
        })
      )
        throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'admission')
      const inputs = [...new Set(edges.map((edge) => edge.to.portId))].map((targetPortId) => ({
        targetPortId,
        assets: edges
          .filter((edge) => edge.to.portId === targetPortId)
          .map((edge) => freeze(edge.from, `task:${raw.requestId}:${versions.size}`))
      }))
      let targetConfig: unknown = {}
      try {
        targetConfig = JSON.parse(
          String(
            (file.tldrawSnapshot as { store: Record<string, { props: { config: string } }> }).store[
              nodeId
            ].props.config || '{}'
          )
        )
      } catch {
        throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'admission')
      }
      if (
        node.type === 'video' &&
        !videoFlowInputsValid(
          JSON.parse(
            String(
              (file.tldrawSnapshot as { store: Record<string, { props: { config: string } }> })
                .store[nodeId].props.config || '{}'
            )
          ).mode,
          inputs.map((input) => ({
            targetPortId: input.targetPortId,
            kinds: this.assets.resolveInputs(raw.projectId, input.assets).map((version) => {
              if (!videoFlowAssetValid(input.targetPortId, version.value))
                throw new AgentRuntimeError('AGENT_INPUT_TYPE_INVALID', 'admission')
              if (
                ['in-reference-video', 'in-reference-audio'].includes(input.targetPortId) &&
                (!['video', 'audio'].includes(version.value.kind) ||
                  !('contentSha256' in version.value) ||
                  !version.value.contentSha256)
              )
                throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'admission')
              if (
                ['in-reference-video', 'in-reference-audio'].includes(input.targetPortId) &&
                (version.value.kind === 'video' || version.value.kind === 'audio')
              )
                assertFlowMediaInputLimit(this.db, version.value)
              return version.value.kind
            })
          }))
        )
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'image-gen' &&
        (!imageGenFlowConfigValid(targetConfig) ||
          !imageGenFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: this.assets
                .resolveInputs(raw.projectId, input.assets)
                .map((version) => version.value)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'image-edit' &&
        (!imageEditFlowConfigValid(targetConfig) ||
          !imageEditFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: this.assets
                .resolveInputs(raw.projectId, input.assets)
                .map((version) => version.value)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'speech' &&
        (!speechFlowConfigValid(targetConfig) ||
          !speechFlowInputsValid(
            targetConfig,
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: this.assets
                .resolveInputs(raw.projectId, input.assets)
                .map((version) => version.value)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'tts' &&
        (!ttsFlowConfigValid(targetConfig) ||
          !ttsFlowInputsValid(
            targetConfig,
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: this.assets
                .resolveInputs(raw.projectId, input.assets)
                .map((version) => version.value)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        (node.type === 'image-crop' || node.type === 'image-split') &&
        (!(node.type === 'image-crop'
          ? cropFlowConfigValid(targetConfig)
          : splitFlowConfigValid(targetConfig)) ||
          !localImageFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: this.assets
                .resolveInputs(raw.projectId, input.assets)
                .map((version) => version.value)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'code' &&
        !codeFlowInputsValid(
          targetConfig,
          inputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: this.assets
              .resolveInputs(raw.projectId, input.assets)
              .map((version) => version.value)
          }))
        )
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      // C1：文本/AI 处理目标——输入类型校验与适配器同包；AF-01 输出端口由配置 mode 派生。
      if (
        node.type === 'text' &&
        !textFlowInputsValid(
          inputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: this.assets
              .resolveInputs(raw.projectId, input.assets)
              .map((version) => version.value)
          }))
        )
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'ai-process' &&
        (!aiProcessFlowConfigValid(targetConfig) ||
          !aiProcessFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: this.assets
                .resolveInputs(raw.projectId, input.assets)
                .map((version) => version.value)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      // C4：人工任务目标——输入为参考上下文（类型校验同适配器）；AF-01 输出端口由 outputType 派生。
      if (
        node.type === 'human-task' &&
        (!humanTaskFlowConfigValid(targetConfig) ||
          !humanTaskFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: this.assets
                .resolveInputs(raw.projectId, input.assets)
                .map((version) => version.value)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      return { nodeId, contractVersion: node.contractVersion as 1 | 2 | 3 | 4 | 7, inputs }
    })
    const directInputs = edgesTo(raw.nodeId)
      .map((edge, index) => {
        if (!['in-text', 'in-json'].includes(edge.to.portId))
          throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
        const ref = freeze(edge.from, `task:${raw.requestId}:context:${index}`)
        const input = this.assets.resolveInputs(raw.projectId, [ref])[0]
        if (
          (edge.to.portId === 'in-json' && input.value.kind !== 'json') ||
          (edge.to.portId === 'in-text' &&
            input.value.kind !== 'text' &&
            input.value.kind !== 'markdown')
        )
          throw new AgentRuntimeError('AGENT_INPUT_TYPE_INVALID', 'admission')
        return ref
      })
    const routedInputEdgeIdsByTarget = raw.routedInputEdgeIds
      ? Object.fromEntries(
          targets.map((target) => [
            target.nodeId,
            edgesTo(target.nodeId).map((edge) => edge.id)
          ])
        )
      : undefined
    return AgentTaskSnapshotSchema.parse({
      runtimeVersion: 1,
      projectId: raw.projectId,
      agentNodeId: raw.nodeId,
      taskId: raw.requestId,
      semanticRevision: projectSemanticRevision(file),
      config,
      goal: shape.props.text,
      scopeRevision: collaborationScopeRevision(file, raw.nodeId),
      directInputs,
      ...(raw.routedInputEdgeIds ? { routedInputEdgeIds: raw.routedInputEdgeIds } : {}),
      ...(routedInputEdgeIdsByTarget ? { routedInputEdgeIdsByTarget } : {}),
      maxDecisions: config.maxSteps,
      targets,
      traceId: raw.traceId,
      spanId: raw.spanId
    })
  }

  pause(input: Identity): FlowAgentView | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      throw new AgentRuntimeError('FLOW_COORDINATOR_CONFIG_INVALID', 'pause')
    return this.coordinator.pause(input)
  }
  describeAssignment(input: FlowAgentRun, reusePriorSubmissions = false): AgentTaskSnapshot {
    return this.bind(input, reusePriorSubmissions)
  }
  assignment(input: Identity, coordinatorTaskId: string): AgentTaskRecord | null {
    this.saved(input)
    if (new CoordinationStore(this.db).owner(input.projectId, input.nodeId) !== coordinatorTaskId)
      throw new AgentRuntimeError('FLOW_SCOPE_REJECTED', 'assignment')
    const record = this.latest(input)
    if (record && record.snapshot.coordinatorTaskId !== coordinatorTaskId)
      throw new AgentRuntimeError('FLOW_SCOPE_REJECTED', 'assignment')
    return record
  }
  /**
   * AF-01：指定子任务是否存在显式人工采用（accepted=true 的 human 续接）。
   * 仅读取已持久化续接事实；任务身份/范围不符时返回 false，不推断同意。
   */
  humanDecision(input: Identity, coordinatorTaskId: string, taskId: string): boolean {
    const record = this.assignment(input, coordinatorTaskId)
    if (!record || record.snapshot.taskId !== taskId) return false
    return this.store.humanAccepted(
      agentThread({ projectId: input.projectId, agentNodeId: input.nodeId, taskId })
    )
  }
  /** 显式协作提交即人工事实；不必等待子 Agent 运行时先消费并写 response。 */
  hasHumanSubmission(input: Identity, taskId: string, waitRevision: number): boolean {
    const record = this.latest(input)
    if (!record || record.snapshot.taskId !== taskId || record.waitRevision !== waitRevision)
      return false
    return new FlowCollaborationStore(this.db)
      .read(agentThread(record.snapshot))
      .some((event) => event.action === 'submit' && event.accepted === true && event.waitRevision === waitRevision)
  }
  deliveryHandoff(projectId: string, agentNodeId: string, taskId: string): string | undefined {
    const thread = agentThread({ projectId, agentNodeId, taskId })
    const submissions = new FlowCollaborationStore(this.db).read(thread)
      .filter((event) => event.action === 'submit')
    if (!submissions.length) return undefined
    const record = this.store.read(thread)
    if (!this.store.humanAccepted(thread)) return undefined
    const submission = submissions.findLast((event) => event.waitRevision === record.waitRevision)
    return submission?.accepted ? submission.handoffNote : undefined
  }
  /** AF-02：预览主控阶段输入编制（只读）；非主控/无声明返回 null。 */
  previewStageContext(
    input: Identity,
    stageKey: string,
    includeBody = false
  ): import('../../shared/agent-flow/coordination').StageContextPreview | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      return null
    return this.coordinator.previewStageContext?.(input, stageKey, includeBody) ?? null
  }
  /** C 组：返工影响预览（只读，固定顺序主控）；非主控/不支持返回 null。 */
  previewStageRework(
    input: Identity,
    stageKey: string
  ): import('../../shared/agent-flow/coordination').FlowStageReworkImpact | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      return null
    const coordinator = this.coordinator as CoordinatorPort & {
      previewStageRework?: (
        input: Identity,
        stageKey: string
      ) => import('../../shared/agent-flow/coordination').FlowStageReworkImpact | null
    }
    return coordinator.previewStageRework?.(input, stageKey) ?? null
  }
  /** AF-05：局部返工（固定顺序主控）；非主控/不支持返回 null。 */
  reworkStage(input: Identity, stageKey: string): FlowAgentView | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      return null
    const coordinator = this.coordinator as CoordinatorPort & {
      reworkStage?: (input: Identity, stageKey: string) => FlowAgentView
    }
    return coordinator.reworkStage?.(input, stageKey) ?? null
  }
  prepareRework(
    input: Identity,
    coordinatorTaskId: string,
    parentTaskId: string,
    taskId: string,
    rework: NonNullable<AgentTaskSnapshot['rework']>
  ): AgentTaskRecord {
    const record = this.assignment(input, coordinatorTaskId)
    if (record?.snapshot.taskId === taskId) return record
    if (!record || record.state !== 'completed' || record.snapshot.taskId !== parentTaskId)
      throw new AgentRuntimeError('RESUME_CONFLICT', 'rework')
    if (this.receipts(record).some((receipt) => ['pending', 'unknown'].includes(receipt.state)))
      throw new AgentRuntimeError('AGENT_NOT_WAITING', 'rework')
    this.assets.resolveInputs(input.projectId, rework.rejectedOutputs)
    const snapshot = AgentTaskSnapshotSchema.parse({
      ...record.snapshot,
      taskId,
      parentTaskId,
      semanticRevision: projectSemanticRevision(this.saved(input).file),
      rework
    })
    return this.store.create(snapshot, record.skills)
  }
  private assignmentSnapshot(
    input: FlowAgentRun,
    assignment: {
      goal: string
      completion: string
      inputs: FlowAgentReply['refs']
      contextManifest?: AgentTaskSnapshot['contextManifest']
      executionEnvelope?: AgentTaskSnapshot['executionEnvelope']
    },
    coordinatorTaskId: string,
    prepared?: AgentTaskSnapshot
  ): AgentTaskSnapshot {
    if (new CoordinationStore(this.db).owner(input.projectId, input.nodeId) !== coordinatorTaskId)
      throw new AgentRuntimeError('FLOW_SCOPE_REJECTED', 'assignment')
    if (prepared?.coordinatorTaskId === coordinatorTaskId) {
      const stored = this.assignment(input, coordinatorTaskId)
      if (
        !stored ||
        canonicalFlowJson(stored.snapshot) !== canonicalFlowJson(prepared) ||
        prepared.taskId !== input.requestId ||
        canonicalFlowJson(prepared.directInputs) !== canonicalFlowJson(assignment.inputs)
      )
        throw new AgentRuntimeError('TASK_INTENT_CONFLICT', 'assignment')
      return stored.snapshot
    }
    const snapshot = prepared ? AgentTaskSnapshotSchema.parse(prepared) : this.bind(input)
    if (
      snapshot.projectId !== input.projectId ||
      snapshot.agentNodeId !== input.nodeId ||
      snapshot.taskId !== input.requestId ||
      snapshot.semanticRevision !== projectSemanticRevision(this.saved(input).file)
    )
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'assignment')
    if (
      assignment.inputs.some(
        (ref) =>
          !snapshot.directInputs.some(
            (allowed) => canonicalFlowJson(allowed) === canonicalFlowJson(ref)
          )
      )
    )
      throw new AgentRuntimeError('FLOW_HANDOFF_INPUT_REJECTED', 'assignment')
    snapshot.goal = `${snapshot.goal}\n本次主控分派要求：${assignment.goal}\n完成条件：${assignment.completion}`
    snapshot.directInputs = assignment.inputs
    snapshot.coordinatorTaskId = coordinatorTaskId
    if (assignment.contextManifest) snapshot.contextManifest = assignment.contextManifest
    if (assignment.executionEnvelope) snapshot.executionEnvelope = assignment.executionEnvelope
    return AgentTaskSnapshotSchema.parse(snapshot)
  }
  prepareAssignment(
    input: FlowAgentRun,
    assignment: {
      goal: string
      completion: string
      inputs: FlowAgentReply['refs']
      contextManifest?: AgentTaskSnapshot['contextManifest']
      executionEnvelope?: AgentTaskSnapshot['executionEnvelope']
    },
    coordinatorTaskId: string,
    prepared?: AgentTaskSnapshot
  ): AgentTaskSnapshot {
    const snapshot = this.assignmentSnapshot(input, assignment, coordinatorTaskId, prepared)
    return this.store.create(
      snapshot,
      this.skills.bind(snapshot.config.skills, snapshot.config.tools)
    ).snapshot
  }
  async runAssignment(
    input: FlowAgentRun,
    assignment: {
      goal: string
      completion: string
      inputs: FlowAgentReply['refs']
      contextManifest?: AgentTaskSnapshot['contextManifest']
      executionEnvelope?: AgentTaskSnapshot['executionEnvelope']
    },
    coordinatorTaskId: string,
    prepared?: AgentTaskSnapshot
  ): Promise<FlowAgentReply> {
    const snapshot = this.assignmentSnapshot(input, assignment, coordinatorTaskId, prepared)
    return this.run({ ...input, expectedTaskId: snapshot.taskId }, snapshot)
  }
  /**
   * ②：graph 模式直接执行能力/人工节点——复用 agent node.execute 同一账本端口
   * （createLedgerToolPort + 同一 renderer deliver），不另建执行器。协调器按图路由
   * 构造 NodeExecuteCommand 后经此执行，回执 committed 才算交付。
   */
  async executeNodeCommand(
    command: NodeExecuteCommand,
    signal: AbortSignal
  ): Promise<FlowCommandReceipt> {
    return createLedgerToolPort(this.desktop.ledger, this.desktop.deliver).execute(command, signal)
  }
  private reply(record: AgentTaskRecord): FlowAgentReply {
    const versions =
      record.state === 'completed'
        ? this.assets.resolveInputs(record.snapshot.projectId, record.outputRefs)
        : []
    const outputs = agentReplyOutputProjection(
      record.outputRefs,
      versions.map((version) => version.value)
    )
    return {
      task: view(record),
      outputs,
      refs: record.state === 'completed' ? record.outputRefs : []
    }
  }

  collaboration(input: Identity): FlowAgentCollaborationView | null {
    this.saved(input)
    const record = this.latest(input)
    if (!record) return null
    const events = new FlowCollaborationStore(this.db).read(agentThread(record.snapshot))
    const candidates = this.receipts(record)
      .filter((item) => item.state === 'committed')
      .flatMap((item) => item.outputRefs)
    // AF-04：当前工作稿 = 最近一次已提交候选成果正文（讨论与 GUI 共用同一事实）。
    let workingDraft: string | undefined
    if (candidates.length) {
      const versions = this.assets.resolveInputs(input.projectId, candidates)
      const last = versions[versions.length - 1]?.value
      if (last && (last.kind === 'text' || last.kind === 'markdown')) workingDraft = last.text
      else if (last && last.kind === 'json') workingDraft = JSON.stringify(last.data)
    }
    return {
      task: view(record),
      goal: record.snapshot.goal,
      revision: events.length,
      messages: [
        ...(record.snapshot.parentTaskId
          ? (() => {
              const parent = this.db
                .prepare(
                  'SELECT thread FROM flow_agent_tasks WHERE project_id=? AND task_id=? AND agent_node_id=?'
                )
                .get(input.projectId, record.snapshot.parentTaskId, input.nodeId) as
                { thread: string } | undefined
              return parent ? new FlowCollaborationStore(this.db).read(parent.thread) : []
            })()
          : []),
        ...events
      ].map(({ eventId, action, text, reply, actor, handoffNote }) => ({
        eventId,
        kind: action,
        text,
        reply,
        ...(handoffNote ? { handoffNote } : {}),
        actor: actor ?? { kind: 'user', roleId: 'owner' }
      })),
      inputs: [
        ...record.snapshot.directInputs,
        ...record.snapshot.targets.flatMap((target) => target.inputs.flatMap((port) => port.assets))
      ],
      candidates,
      ...(workingDraft !== undefined ? { workingDraft } : {})
    }
  }
  private receipts(record: AgentTaskRecord): FlowCommandReceipt[] {
    return (
      this.db
        .prepare(
          'SELECT receipt_json FROM flow_commands WHERE project_id=? AND task_id=? ORDER BY created_at,command_id'
        )
        .all(record.snapshot.projectId, record.snapshot.taskId) as Array<{ receipt_json: string }>
    ).map((row) => JSON.parse(row.receipt_json))
  }
  private restorableCommittedReceipt(
    record: AgentTaskRecord,
    receipts: FlowCommandReceipt[],
    shapeMeta: Record<string, unknown> | undefined
  ): FlowCommandReceipt | null {
    if (record.snapshot.parentTaskId || record.snapshot.coordinatorTaskId || receipts.length !== 1)
      return null
    const [receipt] = receipts
    if (
      receipt.state !== 'committed' ||
      receipt.projectId !== record.snapshot.projectId ||
      receipt.taskId !== record.snapshot.taskId ||
      !record.snapshot.targets.some((target) => target.nodeId === receipt.targetNodeId) ||
      !receipt.outputRefs.length ||
      receipt.outputRefs.some((ref) => ref.sourceNodeId !== receipt.targetNodeId) ||
      (record.outputRefs.length > 0 &&
        canonicalFlowJson(record.outputRefs) !== canonicalFlowJson(receipt.outputRefs))
    )
      return null
    try {
      const versions = this.assets.resolveInputs(record.snapshot.projectId, receipt.outputRefs)
      const outputs = agentReplyOutputProjection(
        receipt.outputRefs,
        versions.map((version) => version.value)
      )
      const projected = shapeMeta?.nodeResult
      if (projected !== undefined && projected !== null) {
        const saved = typeof projected === 'string' ? JSON.parse(projected) : (projected as object)
        if (
          canonicalFlowJson(saved) !==
          canonicalFlowJson({
            schemaVersion: 1,
            taskId: record.snapshot.taskId,
            outputs,
            refs: receipt.outputRefs
          })
        )
          return null
      }
      return receipt
    } catch {
      return null
    }
  }
  async cooperate(raw: unknown): Promise<FlowAgentCollaborationView> {
    const envelope = FlowAgentCollaborationEnvelopeSchema.safeParse(raw)
    const input = envelope.success
      ? envelope.data.input
      : FlowAgentCollaborationSchema.parse(raw)
    const origin = envelope.success ? envelope.data.origin : null
    this.saved(input)
    // A saved note is inert and can coexist with an active task. It never changes
    // the model's fixed goal/inputs or supplies consent to an interrupt.
    if (input.action === 'note') {
      const record = this.latest(input)
      if (
        !record ||
        record.snapshot.taskId !== input.taskId ||
        record.waitRevision !== input.waitRevision
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'discussion')
      if (record.snapshot.config.interactionMode !== 'collaborative')
        throw new AgentRuntimeError('HUMAN_WAIT_DENIED', 'discussion')
      if (!input.text.trim()) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'discussion')
      new FlowCollaborationStore(this.db).append(agentThread(record.snapshot), input, {
        actor: origin ?? { kind: 'user', roleId: record.snapshot.config.humanRole ?? 'owner' }
      })
      return this.collaboration(input)!
    }
    const key = this.key(input)
    if (this.admission.has(key) || this.active.has(key))
      throw new AgentRuntimeError('AGENT_TASK_BUSY', 'collaboration')
    this.admission.add(key)
    try {
      const rows = this.db
        .prepare(
          'SELECT thread FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND task_id=?'
        )
        .get(input.projectId, input.nodeId, input.taskId) as { thread: string } | undefined
      if (!rows) throw new AgentRuntimeError('AGENT_TASK_MISSING', 'collaboration')
      const store = new FlowCollaborationStore(this.db)
      if (store.check(rows.thread, input)) return this.collaboration(input)!
      const record = this.latest(input)!
      if (record.snapshot.taskId !== input.taskId || record.waitRevision !== input.waitRevision)
        throw new AgentRuntimeError('RESUME_CONFLICT', 'collaboration')
      if (record.snapshot.config.interactionMode !== 'collaborative')
        throw new AgentRuntimeError('HUMAN_WAIT_DENIED', 'collaboration')
      if (
        !(record.state === 'waiting' && record.waitKind === 'human') &&
        !(
          input.action === 'revise' &&
          record.state === 'blocked' &&
          record.code === 'HUMAN_REJECTED'
        )
      )
        throw new AgentRuntimeError('AGENT_NOT_WAITING', 'collaboration')
      const { file, shape } = this.saved(input)
      if (
        input.action !== 'revise' &&
        projectSemanticRevision(file) !== record.snapshot.semanticRevision
      )
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'collaboration')
      const actor = origin ?? { kind: 'user' as const, roleId: record.snapshot.config.humanRole ?? 'owner' }
      if (input.action === 'revise') {
        if (
          !input.text.trim() ||
          shape.props.text !== input.text ||
          !record.snapshot.scopeRevision ||
          collaborationScopeRevision(file, input.nodeId) !== record.snapshot.scopeRevision
        )
          throw new AgentRuntimeError('COLLABORATION_SCOPE_CONFLICT', 'revision')
        if (this.receipts(record).some((receipt) => ['pending', 'unknown'].includes(receipt.state)))
          throw new AgentRuntimeError('AGENT_NOT_WAITING', 'revision')
        const child = this.bind({
          ...input,
          action: 'start',
          requestId: input.eventId,
          traceId: randomUUID(),
          spanId: randomUUID()
        })
        child.parentTaskId = record.snapshot.taskId
        child.coordinatorTaskId = record.snapshot.coordinatorTaskId
        child.rework = record.snapshot.rework
        if (record.snapshot.rework) {
          if (input.selectedInputs?.length)
            throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'rework-revision')
          child.directInputs = record.snapshot.directInputs
          child.targets = record.snapshot.targets
        }
        const submitted = store
          .read(rows.thread)
          .filter((event) => event.action === 'submit')
          .at(-1)
        child.humanFeedback = submitted?.text
        const choices = input.selectedInputs ?? []
        const originals = [
          ...child.directInputs,
          ...child.targets.flatMap((target) => target.inputs.flatMap((port) => port.assets))
        ]
        for (const choice of choices) {
          this.assets.resolveInputs(input.projectId, [choice])
          if (
            !originals.some(
              (ref) =>
                ref.sourceNodeId === choice.sourceNodeId && ref.sourcePortId === choice.sourcePortId
            )
          )
            throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'revision')
        }
        if (
          new Set(choices.map((ref) => JSON.stringify([ref.sourceNodeId, ref.sourcePortId])))
            .size !== choices.length
        )
          throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'revision')
        const select = (
          ref: AgentTaskRecord['outputRefs'][number]
        ): AgentTaskRecord['outputRefs'][number] =>
          choices.find(
            (choice) =>
              choice.sourceNodeId === ref.sourceNodeId && choice.sourcePortId === ref.sourcePortId
          ) ?? ref
        child.directInputs = child.directInputs.map(select)
        child.targets = child.targets.map((target) => ({
          ...target,
          inputs: target.inputs.map((port) => ({ ...port, assets: port.assets.map(select) }))
        }))
        const directEdges = file.edges.filter((edge) => edge.to.nodeId === input.nodeId)
        child.directInputs.forEach((ref, index) => {
          const value = this.assets.resolveInputs(input.projectId, [ref])[0].value
          if (
            (directEdges[index].to.portId === 'in-json' && value.kind !== 'json') ||
            (directEdges[index].to.portId === 'in-text' &&
              !['text', 'markdown'].includes(value.kind))
          )
            throw new AgentRuntimeError('AGENT_INPUT_TYPE_INVALID', 'revision')
        })
        this.db.transaction(() => {
          this.store.setState(rows.thread, 'cancelled', 'AGENT_SUPERSEDED')
          this.store.create(child, record.skills)
          store.append(rows.thread, input, { actor, childTaskId: child.taskId })
        })()
      } else if (input.action === 'submit') {
        if (typeof input.accepted !== 'boolean')
          throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'human')
        const candidates = this.collaboration(input)!.candidates
        this.assets.resolveInputs(input.projectId, input.selectedOutputs ?? [])
        if (
          new Set((input.selectedOutputs ?? []).map((ref) => canonicalFlowJson(ref))).size !==
          (input.selectedOutputs ?? []).length
        )
          throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'human-selection')
        if (
          input.selectedOutputs?.some(
            (ref) =>
              !candidates.some(
                (candidate) => canonicalFlowJson(candidate) === canonicalFlowJson(ref)
              )
          )
        )
          throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'human')
        store.append(rows.thread, input, { actor })
      } else {
        if (!input.text.trim()) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'discussion')
        let reply: string | undefined
        if (input.action === 'discuss') {
          const model = await this.model(record.snapshot, AbortSignal.timeout(30000))
          if (!model.discuss)
            throw new AgentRuntimeError('AGENT_DISCUSSION_UNAVAILABLE', 'discussion')
          // AF-04：讨论自动携带当前工作稿（最近一次已提交候选成果），模型针对实际稿件提意见。
          const candidates = this.collaboration(input)?.candidates ?? []
          let workingDraft: string | undefined
          if (candidates.length) {
            const versions = this.assets.resolveInputs(input.projectId, candidates)
            const last = versions[versions.length - 1]?.value
            if (last && (last.kind === 'text' || last.kind === 'markdown')) workingDraft = last.text
            else if (last && last.kind === 'json') workingDraft = JSON.stringify(last.data)
          }
          reply = await model.discuss(
            record.snapshot.goal,
            store.read(rows.thread).map(({ text, reply }) => ({ text, reply })),
            input.text,
            AbortSignal.timeout(30000),
            workingDraft
          )
          this.saved(input)
          if (
            this.latest(input)?.state !== 'waiting' ||
            projectSemanticRevision(this.saved(input).file) !== record.snapshot.semanticRevision
          )
            throw new AgentRuntimeError('RESUME_CONFLICT', 'discussion')
        }
        store.append(rows.thread, input, { actor, reply })
      }
      return this.collaboration(input)!
    } finally {
      this.admission.delete(key)
    }
  }

  private admitRun(
    key: string,
    requestId: string,
    phase: 'admission' | 'recovery'
  ): AbortController {
    if (this.admission.has(key) || this.active.has(key))
      throw new AgentRuntimeError('AGENT_TASK_BUSY', phase)
    const controller = new AbortController()
    this.admission.add(key)
    this.controllers.set(key, controller)
    this.activeRequests.set(controller, requestId)
    return controller
  }

  private releaseRun(key: string, controller: AbortController): void {
    if (this.controllers.get(key) !== controller) return
    this.controllers.delete(key)
    this.admission.delete(key)
  }

  private async recover(input: FlowAgentRun): Promise<FlowAgentReply> {
    const observed = (): AgentTaskRecord => {
      const record = this.latest(input)
      if (
        !record ||
        record.snapshot.taskId !== input.expectedTaskId ||
        record.waitRevision !== input.expectedWaitRevision
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'recovery')
      return record
    }
    let record = observed()
    const checkedCanvas = (): ReturnType<FlowAgentDesktopHost['saved']> => {
      const saved = this.saved(input)
      if (projectSemanticRevision(saved.file) !== record.snapshot.semanticRevision)
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'recovery')
      return saved
    }
    const key = this.key(input)
    const controller = this.admitRun(key, input.requestId, 'recovery')
    try {
      let saved = checkedCanvas()
      if (record.state === 'completed') {
        const reply = this.reply(record)
        reply.task.recovery = { reasons: [], canRestore: false }
        return reply
      }
      for (const receipt of this.receipts(record).filter((receipt) =>
        ['pending', 'unknown'].includes(receipt.state)
      )) {
        let video: { id: string } | undefined
        try {
          video = this.db
            .prepare(
              "SELECT id FROM tasks WHERE project_id=? AND node_id=? AND kind='video' AND json_extract(input,'$.flowCommandId')=?"
            )
            .get(input.projectId, receipt.targetNodeId, receipt.commandId) as
            { id: string } | undefined
        } catch {
          continue // Missing local facts remain uncertain.
        }
        if (video) {
          const checked = await controlVideoTask(video.id, false, input.traceId).then(
            () => true,
            () => false
          )
          // A stop, task replacement or canvas edit can arrive even when the query rejects.
          // Never settle the ledger or restore a projection against the pre-await snapshot.
          const current = observed()
          if (
            current.state === 'cancelled' &&
            (controller.signal.aborted || record.state !== 'cancelled')
          )
            return this.reply(current)
          if (controller.signal.aborted || this.controllers.get(key) !== controller)
            throw new AgentRuntimeError('AGENT_CANCELLED', 'recovery')
          if (
            current.state !== record.state ||
            current.waitKind !== record.waitKind ||
            current.code !== record.code ||
            current.snapshot.semanticRevision !== record.snapshot.semanticRevision
          )
            throw new AgentRuntimeError('RESUME_CONFLICT', 'recovery')
          record = current
          saved = checkedCanvas()
          if (!checked) continue
        }
        try {
          this.desktop.ledger.commit({ projectId: input.projectId, commandId: receipt.commandId })
        } catch {
          /* Missing saved facts remain uncertain. */
        }
      }
      const unresolved = this.receipts(record).filter((receipt) =>
        ['pending', 'unknown'].includes(receipt.state)
      )
      const uncertain = unresolved.length > 0
      const restorable =
        !uncertain &&
        record.state === 'blocked' &&
        ['AGENT_SESSION_LOST', 'FLOW_ASSET_PROJECTION_MISSING'].includes(record.code ?? '')
          ? this.restorableCommittedReceipt(record, this.receipts(record), saved.shape.meta)
          : null
      if (input.action === 'restore') {
        if (!restorable)
          throw new AgentRuntimeError(
            uncertain ? 'FLOW_COMMAND_OUTCOME_UNKNOWN' : 'FLOW_TASK_CHECKPOINT_UNCONFIRMED',
            'recovery'
          )
        this.store.setState(
          agentThread(record.snapshot),
          'completed',
          undefined,
          restorable.outputRefs
        )
        record = this.store.read(agentThread(record.snapshot))
        const telemetry = createAgentTelemetry(record.snapshot, {
          traceId: input.traceId,
          spanId: input.spanId
        })
        telemetry('resumed', 'session-recovery', 'FLOW_ASSET_PROJECTION_MISSING')
        telemetry('completed', 'session-recovery')
      } else if (restorable && record.code === 'AGENT_SESSION_LOST') {
        this.store.setState(
          agentThread(record.snapshot),
          'blocked',
          'FLOW_ASSET_PROJECTION_MISSING',
          record.outputRefs
        )
        record = this.store.read(agentThread(record.snapshot))
      }
      if (
        record.state === 'waiting' &&
        record.waitKind === 'reconcile' &&
        unresolved.length &&
        unresolved.every(
          (receipt) =>
            !!this.db
              .prepare(
                "SELECT 1 FROM tasks WHERE project_id=? AND node_id=? AND kind='video' AND json_extract(input,'$.flowCommandId')=? AND status NOT IN ('submitted','running')"
              )
              .get(input.projectId, receipt.targetNodeId, receipt.commandId)
        )
      ) {
        this.store.setState(
          agentThread(record.snapshot),
          'waiting',
          'FLOW_VIDEO_RECONCILE_READY',
          record.outputRefs
        )
        record.code = 'FLOW_VIDEO_RECONCILE_READY'
      }
      if (record.state === 'waiting' && record.waitKind === 'reconcile' && !uncertain) {
        this.store.setState(
          agentThread(record.snapshot),
          'waiting',
          'FLOW_COMMAND_FACTS_VERIFIED',
          record.outputRefs
        )
        record.code = 'FLOW_COMMAND_FACTS_VERIFIED'
      }
      const reply = this.reply(record)
      reply.task.recovery = {
        reasons: uncertain
          ? ['FLOW_COMMAND_OUTCOME_UNKNOWN']
          : restorable && record.state !== 'completed'
            ? ['FLOW_ASSET_PROJECTION_MISSING']
            : record.state === 'completed'
              ? []
              : ['FLOW_TASK_CHECKPOINT_UNCONFIRMED'],
        canRestore: !!restorable && record.state !== 'completed'
      }
      return reply
    } finally {
      this.releaseRun(key, controller)
    }
  }

  async run(raw: unknown, assigned?: AgentTaskSnapshot): Promise<FlowAgentReply> {
    const input = FlowAgentRunSchema.parse(raw)
    if (this.coordinator && agentRoleOf(this.saved(input).shape.props.config) === 'coordinator')
      return this.coordinator.run(raw)
    if (input.action === 'reconcile' || input.action === 'restore') return this.recover(input)
    const owner = new CoordinationStore(this.db).owner(input.projectId, input.nodeId)
    const prior = this.latest(input)
    if (
      owner &&
      !assigned &&
      !(
        prior?.snapshot.coordinatorTaskId === owner &&
        (input.action === 'continue' ||
          input.requestId === prior.snapshot.taskId ||
          (prior.state === 'ready' &&
            !!prior.snapshot.parentTaskId &&
            input.expectedTaskId === prior.snapshot.taskId))
      )
    )
      throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'admission')
    const key = this.key(input)
    const controller = this.admitRun(key, input.requestId, 'admission')
    let runtime: AgentRuntime | undefined
    let admittingTaskId: string | undefined
    try {
      this.saved(input)
      const old = this.latest(input)
      if (
        input.expectedTaskId &&
        (old?.snapshot.taskId !== input.expectedTaskId ||
          (input.expectedWaitRevision !== undefined &&
            old.waitRevision !== input.expectedWaitRevision))
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'resume')
      if (
        input.action === 'start' &&
        old &&
        old.snapshot.taskId === input.requestId &&
        !(
          old.state === 'ready' &&
          (old.snapshot.parentTaskId ||
            (old.snapshot.coordinatorTaskId &&
              assigned?.coordinatorTaskId === old.snapshot.coordinatorTaskId)) &&
          input.expectedTaskId === old.snapshot.taskId
        )
      )
        return this.reply(old)
      if (
        input.action === 'continue' &&
        old?.state === 'completed' &&
        input.eventId &&
        this.db
          .prepare('SELECT 1 FROM flow_agent_responses WHERE thread=? AND event_id=?')
          .get(agentThread(old.snapshot), input.eventId)
      )
        return this.reply(old)
      if (
        input.action === 'start' &&
        old &&
        !['completed', 'cancelled', 'failed'].includes(old.state) &&
        !(
          old.state === 'ready' &&
          (old.snapshot.parentTaskId ||
            (old.snapshot.coordinatorTaskId &&
              assigned?.coordinatorTaskId === old.snapshot.coordinatorTaskId)) &&
          input.expectedTaskId === old.snapshot.taskId
        )
      )
        throw new AgentRuntimeError('AGENT_TASK_OCCUPIED', 'admission')
      if (input.action === 'continue' && (!old || old.state !== 'waiting' || !input.eventId))
        throw new AgentRuntimeError('AGENT_NOT_WAITING', 'resume')
      const prepared =
        input.action === 'start' &&
        old?.state === 'ready' &&
        (!!old.snapshot.parentTaskId ||
          (!!old.snapshot.coordinatorTaskId &&
            assigned?.coordinatorTaskId === old.snapshot.coordinatorTaskId)) &&
        input.expectedTaskId === old.snapshot.taskId
      const snapshot =
        input.action === 'continue' || prepared ? old!.snapshot : (assigned ?? this.bind(input))
      const telemetry = createAgentTelemetry(snapshot, {
        traceId: input.traceId,
        spanId: input.spanId
      })
      if (input.action === 'start' && !prepared)
        this.store.create(snapshot, this.skills.bind(snapshot.config.skills, snapshot.config.tools))
      admittingTaskId = snapshot.taskId
      const model = await this.model(
        { ...snapshot, traceId: input.traceId, spanId: input.spanId },
        controller.signal
      )
      if (controller.signal.aborted) throw new AgentRuntimeError('AGENT_CANCELLED', 'admission')
      runtime = createAgentRuntime({
        snapshot,
        store: this.store,
        skills: this.skills,
        model,
        tools: {
          ...createLedgerToolPort(this.desktop.ledger, this.desktop.deliver),
          search: createSearchPort(this.assets, async (id) => (await getProvider(id))?.apiKey ?? '')
        },
        telemetry,
        diagnostics: { traceId: input.traceId, spanId: input.spanId },
        assertRevision: (fixed) => {
          const { file } = this.saved({ projectId: fixed.projectId, nodeId: fixed.agentNodeId })
          if (projectSemanticRevision(file) !== fixed.semanticRevision)
            throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'revision')
        }
      })
      this.active.set(key, runtime)
      if (input.action === 'continue' && old!.waitKind === 'reconcile') {
        const commands = this.db
          .prepare(
            "SELECT command_id FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('pending','unknown')"
          )
          .all(input.projectId, snapshot.taskId) as Array<{ command_id: string }>
        for (const command of commands) {
          try {
            this.desktop.ledger.commit({
              projectId: input.projectId,
              commandId: command.command_id
            })
          } catch {
            /* Still uncertain. */
          }
        }
      }
      const human = old
        ? new FlowCollaborationStore(this.db)
            .read(agentThread(old.snapshot))
            .filter((event) => event.action === 'submit' && event.waitRevision === old.waitRevision)
            .at(-1)
        : undefined
      // P0-2/P0-3：人工等待只能由①本等待修订的显式人工提交，或②可信入口携带的人工确认
      // （GUI 点击 / 外部经 desktop.ask 确认）满足。此前 `accepted: human?.accepted ?? true`
      // 会在两者都缺失时把"人已采用"伪造成 true，外部程序可凭空 continue 推进人工门。
      // 主控协调器的等待不是"本人已采用"：它的人工决定记录在每个专业子任务上，
      // 由固定顺序/图模式的阶段门禁再次校验，所以这里只对专业 Agent 任务强制证据。
      // 只有 continue 才是"人决定继续/采纳"；reconcile/restore 是系统恢复与 unknown 核对，
      // 不是人工决定，不能因为它们没有确认证据就判成伪造（否则重开恢复会直接失败）。
      const role = agentRoleOf(this.saved(input).shape.props.config)
      const humanEvidenceRequired = input.action === 'continue'
      if (
        old &&
        old.waitKind === 'human' &&
        humanEvidenceRequired &&
        role !== 'coordinator' &&
        !human &&
        !input.humanConfirmed
      )
        throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'admission')
      const acceptedHuman =
        human !== undefined
          ? human.accepted !== false
          : humanEvidenceRequired
            ? input.humanConfirmed !== undefined
            : true
      const record =
        input.action === 'start'
          ? await runtime.start()
          : await runtime.resume({
              taskId: snapshot.taskId,
              semanticRevision: snapshot.semanticRevision,
              waitRevision: old!.waitRevision,
              eventId: input.eventId ?? randomUUID(),
              kind: old!.waitKind,
              ...(old!.waitKind === 'human'
                ? {
                    accepted: acceptedHuman,
                    feedback: human?.text,
                    selectedOutputs: human?.selectedOutputs
                  }
                : {})
            })
      return this.reply(record)
    } catch (error) {
      const record = this.latest(input)
      if (record?.state === 'cancelled') return this.reply(record)
      if (record && record.state === 'ready' && record.snapshot.taskId === admittingTaskId) {
        const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_ADMISSION_FAILED'
        this.store.setState(
          agentThread(record.snapshot),
          controller.signal.aborted ? 'cancelled' : 'blocked',
          code
        )
        createAgentTelemetry(record.snapshot)(
          controller.signal.aborted ? 'cancelled' : 'blocked',
          'admission',
          code
        )
      }
      throw error
    } finally {
      if (runtime) this.active.delete(key)
      this.releaseRun(key, controller)
    }
  }
}
