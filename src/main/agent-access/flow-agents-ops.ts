import { isStageWorkspaceEnabled } from '../agent-flow/stage-workspace-host'
import { graphCanvasScopeHash, graphCanvasVersion } from '../agent-flow/graph-canvas-version'
// F8（一）flowAgents 族：把 GUI「Agent Flow 面板」的**观察**动作开放给外部 CLI/MCP。
//
// 设计口径（详见 docs/local-agent-access/28-flow-agents-delivery.md）：
// - 业务实现只有一份：复用 `FlowAgentDesktopHost`（GUI 面板调用的同一类）与
//   `FlowTaskStore` / `FlowCommandLedger` / 技能库；本模块不新增执行器，也不直写图或账本。
// - 外部主体必须可区分：本族只读。`inspect` 在"任务正在运行/待启动"这一状态下**不会**
//   调用会写账本的宿主方法——GUI 宿主在那里把任务判为 `AGENT_SESSION_LOST`，那是桌面
//   宿主本地运行上下文的事实；外部进程内的第二个宿主没有该上下文，判定必然是错的。
//   因此该状态只返回账本事实并标记 `ownership: 'ledger-only'`，绝不改写任务状态。
// - 依赖边界：本族需要"项目已在桌面画布打开"（与 GUI 同一前置条件）。模型端口与命令
//   交付通道属于桌面执行宿主，本模块不伪造：未登记的操作在需要它们时就不会走到这里。
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { CollaborationActor, FlowAgentView, FlowAgentCollaborationView } from '../../shared/agent-flow/desktop-tasks'
import { FlowAgentCollaborationSchema } from '../../shared/agent-flow/desktop-tasks'
import { flowAgentAccessPort, type FlowAgentAccessPort } from './flow-bridge'
import type { AccessOperationId } from '../../shared/agent-access/registry'
import { supportsSampledVideoReview } from '../../shared/agent-flow/video-review'
import { supportsReviewAudioInput } from '../../shared/agent-flow/media-review'
import { FlowAgentDesktopHost } from '../agent-flow/desktop-host'
import { FlowCommandLedger } from '../agent-flow/command-ledger'
import { CoordinationStore } from '../agent-flow/coordination-store'
import { coordinationWaitReason } from '../agent-flow/coordination-wait'
import { FlowGraphSchema, projectFlowGraphErrors, validateFlowGraph } from '../../shared/agent-flow/flow-graph'
import {
  buildCapabilityCatalog,
  capabilityCatalogDto
} from '../../shared/agent-flow/capability-catalog'
import { compileFlowGraph, FlowGraphCompileError, type FlowGraphPreview } from '../../shared/agent-flow/flow-graph-compiler'
import { FlowAssetStore } from '../agent-flow/asset-store'
import { FlowTaskStore, agentThread } from '../agent-flow/task-store'
import { FlowDefinitionStore } from '../agent-flow/definition-store'
import { assertProfessionalGraphSkills } from '../agent-flow/professional-skills'
import { FlowSkillStore } from '../agent-flow/skill-store'
import type { FlowGraph } from '../../shared/agent-flow/flow-graph'
import {
  buildContextManifest,
  contextManifestBlocking
} from '../../shared/agent-flow/context-manifest'
import type { StageDeliveryFact } from '../../shared/agent-flow/stage-contracts'
import { getDb } from '../store/db'
import { listAllCompositeVersions } from '../store/composite.repo'
import { openProject, readStageRevisionProject } from '../store/projects.repo'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { DesktopAccessError, type AccessDesktop } from './desktop'
import { cooperateIsHumanDecision, previewValue, requestHumanDecision } from './human-decision'

/** 本族已开放的操作；service.ts 只按这个集合做一次分组委托。 */
export const FLOW_AGENT_OPERATION_IDS: ReadonlySet<AccessOperationId> = new Set([
  'flowAgent.inspect',
  'flowAgent.catalog',
  'flowAgent.collaboration',
  'flowAgent.cooperate',
  'flowStage.context.preview',
  'flowStage.rework',
  'flowStage.reworkPreview',
  'flowDefinition.publish',
  'flowDefinition.list',
  'flowDefinition.get',
  'flowDefinition.diff',
  'flowRun.overview',
  'flowGraph.validate',
  'flowGraph.compile',
  'flowPlan.suggest',
  'flowMethod.export',
  'flowMethod.importPreview',
  'flowGraph.propose',
  'flowGraph.preview',
  'flowGraph.list',
  'flowGraph.discard',
  'flowGraph.confirm',
  'flowGraph.proposeFromDefinition',
  'flowGraphDefinition.publish',
  'flowGraphDefinition.list',
  'flowGraphDefinition.get',
  'flowGraphDefinition.diff'
] as AccessOperationId[])

export interface FlowAgentOperationContext {
  activeProjectId: () => string | null
  /** agent.access 的请求/诊断身份，供 dispatch 生命周期事件与后续核对关联。 */
  diagnostics: { requestId: string; traceId: string; spanId: string }
  /** P5.3：confirm 落画布经渲染器权威动作需要 desktop 通道（service 已注入）。 */
  desktop?: AccessDesktop | null
  /** 仅由 service 从受控传输请求注入，外部 input 不提供来源。 */
  clientId?: string
  /** Derived from the authenticated transport session, not the self-reported client name. */
  planPrincipal?: string
}

type HostDesktop = ConstructorParameters<typeof FlowAgentDesktopHost>[2]
type HostModel = ConstructorParameters<typeof FlowAgentDesktopHost>[3]

/** 生效前失败：明确报错、无副作用（service 映射为 failed + 稳定错误码）。 */
function refuse(code: string, detail?: string): never {
  throw new DesktopAccessError(code, false, detail)
}

/** D5 owns its selected stages until the active refresh admission is removed.
 * Ordinary external collaboration must not project, confirm or forward that work.
 * Select only existence; do not materialize a gate, task or artifact for this check. */
function assertGenericCollaborationAllowed(projectId: string, nodeId: string): void {
  let protectedStage: unknown
  try {
    protectedStage = getDb().prepare(`
      SELECT 1 FROM flow_coordination_scope AS scope
      JOIN flow_coordination_runs AS run
        ON run.project_id = scope.project_id AND run.task_id = scope.task_id
      WHERE scope.project_id = ? AND scope.node_id = ?
        AND json_type(run.body_json, '$.stageRefresh') = 'object'
        AND (json_extract(run.body_json, '$.stageRefresh.humanWait.nodeId') = scope.node_id
          OR EXISTS (SELECT 1 FROM json_each(run.body_json, '$.stageRefresh.approvedNodeIds') AS stage
                     WHERE stage.type = 'text' AND stage.value = scope.node_id))
      LIMIT 1`).get(projectId, nodeId)
  } catch {
    refuse('FLOW_REFRESH_SCOPE_CHANGED', 'selective-refresh')
  }
  if (protectedStage) refuse('FLOW_REFRESH_SCOPE_CHANGED', 'selective-refresh')
}

function fail(error: unknown): never {
  if (error instanceof DesktopAccessError) throw error
  if (error instanceof AgentRuntimeError)
    throw new DesktopAccessError(error.code, false, error.phase)
  throw error
}

interface TaskRow {
  task_id: string
  state: FlowAgentView['state']
  wait_kind: 'human' | 'reconcile' | null
  wait_reason: FlowAgentView['waitReason'] | null
  children_json: string | null
  wait_revision: number
  decisions: number
  tools: number
  code: string | null
  parent: string | null
  coordinator: string | null
}

/** 与 `FlowAgentDesktopHost.latest()` 同一查询，另取两个决定"会话存活判定"的字段。 */
function latestTask(projectId: string, nodeId: string): TaskRow | undefined {
  return getDb()
    .prepare(
      `SELECT task_id, state, wait_kind, wait_revision, decisions, tools, code,
              json_extract(snapshot_json,'$.waitReason') AS wait_reason,
              json_extract(snapshot_json,'$.children') AS children_json,
              json_extract(snapshot_json,'$.parentTaskId') AS parent,
              json_extract(snapshot_json,'$.coordinatorTaskId') AS coordinator
         FROM flow_agent_tasks
        WHERE project_id=? AND agent_node_id=?
        ORDER BY rowid DESC LIMIT 1`
    )
    .get(projectId, nodeId) as TaskRow | undefined
}

/**
 * 只读观察宿主。它是 GUI 面板同一个类，但只用于读取路径：
 * - `ledger` 是真实命令账本（读取路径不会调用；构造它不需要桌面通道）；
 * - `deliver` 明确不可用——本族没有任何派发命令的操作，绝不模拟桌面交付；
 * - 模型端口同样明确不可用——运行/审核属于桌面执行宿主，本族不登记。
 */
let cached: { db: Database.Database; host: FlowAgentDesktopHost } | undefined
let activeResolver: (projectId: string) => boolean = () => false
function flowHost(activeProjectId: () => string | null): FlowAgentDesktopHost {
  activeResolver = (projectId) => activeProjectId() === projectId
  const db = getDb()
  if (cached?.db === db) return cached.host
  const bridge: HostDesktop = {
    ledger: new FlowCommandLedger(db, openProject),
    isActive: (projectId) => activeResolver(projectId),
    deliver: async () => {
      throw new AgentRuntimeError('FLOW_DESKTOP_UNAVAILABLE', 'dispatch')
    }
  }
  const model: HostModel = async () => {
    throw new AgentRuntimeError('FLOW_MODEL_PORT_UNAVAILABLE', 'model-capability')
  }
  const host = new FlowAgentDesktopHost(db, openProject, bridge, model)
  cached = { db, host }
  return host
}

/** `FlowAgentView` → 严格输出 DTO（字段白名单，避免把内部对象直接外泄）。 */
function taskDto(view: FlowAgentView): Record<string, unknown> {
  return {
    taskId: view.taskId,
    state: view.state,
    waitKind: view.waitKind,
    ...(view.waitReason ? { waitReason: view.waitReason } : {}),
    ...(view.children
      ? {
          children: view.children.slice(0, 128).map((child) => ({
            nodeId: child.nodeId,
            taskId: child.taskId,
            state: child.state
          }))
        }
      : {}),
    waitRevision: view.waitRevision,
    ...(typeof view.paused === 'boolean' ? { paused: view.paused } : {}),
    ...(view.humanGate ? { humanGate: view.humanGate } : {}),
    ...(view.humanDecisionPending ? { humanDecisionPending: view.humanDecisionPending } : {}),
    decisions: view.decisions,
    tools: view.tools,
    ...(view.code ? { code: view.code } : {}),
    ...(view.prepared !== undefined ? { prepared: view.prepared } : {}),
    ...(view.phase ? { phase: view.phase } : {}),
    ...(view.recovery
      ? { recovery: { reasons: view.recovery.reasons, canRestore: view.recovery.canRestore } }
      : {}),
    ...(view.reviewFeedback
      ? {
          reviewFeedback: {
            reviewNodeId: view.reviewFeedback.reviewNodeId,
            reviewId: view.reviewFeedback.reviewId,
            feedback: view.reviewFeedback.feedback,
            round: view.reviewFeedback.round,
            state: view.reviewFeedback.state,
            subjects: view.reviewFeedback.subjects
          }
        }
      : {})
  }
}

function taskChildren(raw: string | null): FlowAgentView['children'] {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as unknown
    if (!Array.isArray(value)) return undefined
    return value
      .filter(
        (child): child is { nodeId: string; taskId: string; state: string } =>
          !!child &&
          typeof child === 'object' &&
          typeof (child as { nodeId?: unknown }).nodeId === 'string' &&
          typeof (child as { taskId?: unknown }).taskId === 'string' &&
          typeof (child as { state?: unknown }).state === 'string'
      )
      .slice(0, 128)
  } catch {
    return undefined
  }
}

function projectFile(projectId: string): NonNullable<ReturnType<typeof openProject>> {
  const file = openProject(projectId)
  if (!file) refuse('NOT_FOUND', 'read')
  return file
}

/**
 * 观察 Flow 任务。
 *
 * 关键：预检与宿主调用在**同一个同步块**内完成，中间没有 await——
 * 因此"预检看到的状态"与"宿主读取的状态"不会漂移，不会出现外部把运行中任务
 * 误判为丢失的竞态。预检命中宿主会写账本的分支时直接返回账本事实。
 */
/** C4：协调运行只读投影——与桌面 coordinator.view 同字段口径，但零写副作用。 */
function inspectCoordinationReadOnly(projectId: string, nodeId: string): FlowAgentView | null {
  const db = getDb()
  const run = new CoordinationStore(db).latest(projectId, nodeId)
  if (!run) return null
  const waitReason = coordinationWaitReason(run)
  return {
    taskId: run.taskId,
    state: run.state,
    waitKind: waitReason === 'human' ? 'human' : null,
    ...(waitReason ? { waitReason } : {}),
    waitRevision: run.waitRevision,
    paused: run.paused,
    decisions: run.decisions,
    tools: run.children.length,
    code: run.code,
    recovery: run.recovery,
    phase: run.phase,
    children: run.children.map((child) => {
      const live = db
        .prepare(
          'SELECT task_id, state FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? ORDER BY rowid DESC LIMIT 1'
        )
        .get(projectId, child.nodeId) as { task_id: string; state: string } | undefined
      return {
        nodeId: child.nodeId,
        taskId: child.taskId,
        state: live?.task_id === child.taskId ? live.state : child.state
      }
    })
  }
}

function inspectFlowAgent(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  const nodeId = input.nodeId as string
  const file = projectFile(projectId)
  if (context.activeProjectId() !== projectId)
    refuse(
      'FLOW_PROJECT_INACTIVE',
      'inspect: project.open the target canvas first (GUI admission requires the saved desktop canvas)'
    )
  // C4：主控/状态机节点的协调运行只读投影。桌面宿主的 coordinator.inspect 带
  // AGENT_SESSION_LOST 写副作用（running→blocked 落盘），那是桌面本地运行上下文的事实；
  // 外部读路径复用会把应用内正在运行的主控误判为会话丢失。这里直读协调台账，绝不改写。
  const node = file.nodes.find((item) => item.id === nodeId)
  let role: unknown
  try {
    role = (JSON.parse(String(node?.params.config || '{}')) as { role?: unknown }).role
  } catch {
    role = undefined
  }
  if (node?.type === 'state-machine' || (node?.type === 'agent' && role === 'coordinator')) {
    const view = inspectCoordinationReadOnly(projectId, nodeId)
    return {
      projectId,
      nodeId,
      graphVersion: file.meta.graphVersion,
      ownership: 'ledger-only',
      task: view ? taskDto(view) : null
    }
  }
  const latest = latestTask(projectId, nodeId)
  const liveOwned =
    !!latest &&
    (latest.state === 'running' ||
      (latest.state === 'ready' && !latest.parent && !latest.coordinator))
  if (liveOwned && latest) {
    // 不调用 host.inspect：见文件头的会话存活判定说明。
    return {
      projectId,
      nodeId,
      graphVersion: file.meta.graphVersion,
      ownership: 'ledger-only',
      task: {
        taskId: latest.task_id,
        state: latest.state,
        waitKind: latest.wait_kind,
        ...(latest.wait_reason ? { waitReason: latest.wait_reason } : {}),
        ...(taskChildren(latest.children_json)
          ? { children: taskChildren(latest.children_json) }
          : {}),
        waitRevision: latest.wait_revision,
        decisions: latest.decisions,
        tools: latest.tools,
        ...(latest.code ? { code: latest.code } : {}),
        prepared: latest.state === 'ready' && !!(latest.parent || latest.coordinator)
      }
    }
  }
  const view = flowHost(context.activeProjectId).inspect({ projectId, nodeId })
  return {
    projectId,
    nodeId,
    graphVersion: file.meta.graphVersion,
    ownership: 'desktop-host',
    task: view ? taskDto(view) : null
  }
}

/** 读取能力目录（模型/工具/技能摘要），与 GUI 目录同一投影、同一前置条件。 */
function catalogFlowAgent(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  const file = projectFile(projectId)
  const models = new SqliteModelHost(getDb())
    .listModels()
    .filter(
      (model) =>
        model.enabled &&
        model.capabilities.some((capability) => capability.operation === 'text.generate')
    )
    .map((model) => ({
      id: model.id,
      name: model.name,
      imageInput: supportsSampledVideoReview(model),
      audioInput: supportsReviewAudioInput(model)
    }))
  // nodeId 对目录投影无意义（宿主只按项目判定打开状态）；传空串保持与 GUI 同一调用形态。
  const catalog = flowHost(context.activeProjectId).catalog({ projectId, nodeId: '' }, models)
  return {
    projectId,
    graphVersion: file.meta.graphVersion,
    models: catalog.models,
    tools: catalog.tools,
    skills: catalog.skills,
    // BL-10：能力目录 = 节点注册表 + 已发布节点流（与编译器、MCP 目录同一份真值）。
    capabilities: capabilityCatalogDto(buildCapabilityCatalog(listAllCompositeVersions()))
  }
}

/** 读取协作记录：只读，不写人工意见/选择，不继续任务。 */
function collaborationFlowAgent(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  const nodeId = input.nodeId as string
  const file = projectFile(projectId)
  const scoped = input.discussionProtocol === 'scoped-v2'
  const port = scoped ? flowAgentAccessPort() : null
  if (scoped && !port) refuse('FLOW_AGENTS_UNAVAILABLE', 'flow discussion host is not running')
  const view = (port
    ? port.collaboration({ projectId, nodeId })
    : flowHost(context.activeProjectId).collaboration({ projectId, nodeId })) as FlowAgentCollaborationView | null
  if (!view) refuse('AGENT_TASK_MISSING', 'collaboration: the node has no persisted Agent task yet')
  return {
    projectId,
    nodeId,
    graphVersion: file.meta.graphVersion,
    task: taskDto(view.task),
    goal: view.goal,
    revision: view.revision,
    messages: view.messages.map((message) => ({
      eventId: message.eventId,
      kind: message.kind,
      text: message.text,
      ...(message.handoffNote ? { handoffNote: message.handoffNote } : {}),
      ...(message.actor ? { actor: message.actor } : {}),
      ...(message.reply !== undefined ? { reply: message.reply } : {})
    })),
    inputs: view.inputs,
    candidates: view.candidates,
    ...(view.effectiveInputs !== undefined ? { effectiveInputs: view.effectiveInputs } : {}),
    ...(input.discussionProtocol === 'scoped-v2' && view.discussionContext
      ? { discussionContext: view.discussionContext } : {}),
    ...(view.workingDraft !== undefined ? { workingDraft: view.workingDraft } : {})
  }
}

/**
 * 写入一次协作事件（F8 收官）。与 GUI 面板同一宿主实例、同一任务表：
 * - 可信 envelope 单独携带 external origin/clientId，落在协作消息上，与人工输入区分；
 * - discuss/revise 会真实调用模型，先走与 IPC 入口同一的工具调用预检（付费路径第一道闸门）；
 * - revision/waitRevision 由宿主核对，外部不能自造。
 */
async function cooperateFlowAgent(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): Promise<unknown> {
  const port = flowAgentAccessPort()
  if (!port) refuse('FLOW_AGENTS_UNAVAILABLE', 'flow agent host is not running in this instance')
  const projectId = input.projectId as string
  const nodeId = input.nodeId as string
  const file = projectFile(projectId)
  // 用与 IPC 完全相同的 Schema 校验（含 refs 去重 superRefine）——外部不能绕过。
  const parsed = FlowAgentCollaborationSchema.safeParse({
    projectId,
    nodeId,
    taskId: input.taskId,
    waitRevision: input.waitRevision,
    revision: input.revision,
    eventId: input.eventId,
    action: input.action,
    text: input.text,
    ...(input.accepted !== undefined ? { accepted: input.accepted } : {}),
    ...(input.decision !== undefined ? { decision: input.decision } : {}),
    ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
    ...(input.editedOutput !== undefined ? { editedOutput: input.editedOutput } : {}),
    ...(input.handoffNote !== undefined ? { handoffNote: input.handoffNote } : {}),
    ...(input.selectedOutputs !== undefined ? { selectedOutputs: input.selectedOutputs } : {}),
    ...(input.selectedInputs !== undefined ? { selectedInputs: input.selectedInputs } : {}),
    ...(input.discussionSelection !== undefined ? { discussionSelection: input.discussionSelection } : {})
  })
  if (!parsed.success)
    refuse('AGENT_INPUT_INVALID', parsed.error.issues[0]?.path.join('.') ?? 'collaboration')
  let collaboration = parsed.data
  // 先确认该节点确实有持久化任务：否则宿主会抛非分类错误，最终被账本记成 unknown，
  // 调用方无法区分"没发生"和"不确定"。这里提前给稳定码 AGENT_TASK_MISSING。
  const existing = port.collaboration({ projectId, nodeId })
  if (!existing) refuse('AGENT_TASK_MISSING', 'cooperate: the node has no persisted Agent task yet')
  const gate = (existing as FlowAgentCollaborationView).task?.humanGate
  if (collaboration.action === 'submit' && gate && collaboration.decision === undefined) {
    if (collaboration.accepted === undefined) refuse('AGENT_INPUT_INVALID', 'submit requires a human decision')
    collaboration = { ...collaboration, gateId: gate.gateId, decision: collaboration.accepted ? 'approve' : 'reject' }
  }
  if (collaboration.action === 'discuss' || collaboration.action === 'revise')
    await port.assertAgentScopeToolCalling(collaboration.projectId, collaboration.nodeId)
  // BL-01：提交成果 / 采纳意见是人工决定——外部 Agent 只能请求，必须由人在 GUI 允许。
  if (cooperateIsHumanDecision(collaboration)) {
    assertGenericCollaborationAllowed(projectId, nodeId)
    const title = file.nodes.find((node) => node.id === nodeId)?.title ?? nodeId
    let confirmationMessage = `外部 Agent 想在节点「${title}」上${
      collaboration.action === 'submit' ? '提交选定成果并让流程继续' : '把下面这条意见记为「已采纳」'
    }。这是人工决定，只有你点「允许」才会生效。

内容：${previewValue(collaboration.text) || '（无文字）'}`
    if (collaboration.decision) {
      const view = existing as FlowAgentCollaborationView
      if (!gate || collaboration.gateId !== gate.gateId || collaboration.taskId !== gate.taskId ||
          collaboration.waitRevision !== gate.waitRevision || collaboration.revision !== view.revision ||
          view.task.state !== 'waiting' || !gate.allowed.includes(collaboration.decision))
        refuse('AGENT_INPUT_INVALID', 'human decision gate is stale or does not permit this action')
      const selected = collaboration.selectedOutputs?.length ? collaboration.selectedOutputs : gate.proposalRefs
      const decisionLabel = { approve: '采用本轮固定候选', edit: '修改并采用新版本', reject: '拒绝本轮交付', respond: '回复问题（不采用）' }[collaboration.decision]
      const details: string[] = [`节点「${title}」 · 角色 ${gate.roleId} · ${decisionLabel}`]
      if (collaboration.decision === 'approve' || collaboration.decision === 'edit') {
        if (!selected.length) refuse('AGENT_INPUT_INVALID', 'no fixed candidate to adopt')
        const assets = new FlowAssetStore(getDb(), openProject)
        for (const ref of selected) {
          if (!gate.candidates.some((item) => item.assetId === ref.assetId && item.versionId === ref.versionId &&
            item.sourceNodeId === ref.sourceNodeId && item.sourcePortId === ref.sourcePortId))
            refuse('AGENT_INPUT_INVALID', 'selected asset is outside the current human decision gate')
          let asset: ReturnType<FlowAssetStore['read']>
          try { asset = assets.read(projectId, ref.versionId) } catch {
            refuse('AGENT_INPUT_INVALID', 'fixed candidate cannot be verified; reopen the desktop collaboration workspace')
          }
          if (asset.ref.assetId !== ref.assetId || asset.ref.sourcePortId !== ref.sourcePortId || asset.ref.sourceNodeId !== ref.sourceNodeId)
            refuse('AGENT_INPUT_INVALID', 'fixed candidate reference mismatch')
          const value = asset.value
          if (value.kind !== 'text' && value.kind !== 'markdown' && value.kind !== 'json')
            refuse('AGENT_INPUT_INVALID', 'media candidate needs full visual review in the desktop collaboration workspace')
          details.push(`版本 ${ref.versionId}：${value.kind === 'json' ? JSON.stringify(value.data) : value.text}`)
        }
        if (collaboration.decision === 'edit') {
          const edit = collaboration.editedOutput
          if (!edit) refuse('AGENT_INPUT_INVALID', 'missing edited output')
          details.push('新版本：' + (edit.kind === 'json' ? JSON.stringify(edit.data) : edit.text))
        }
      }
      if (collaboration.text) details.push('意见：' + collaboration.text)
      if (collaboration.handoffNote) details.push('交接说明：' + collaboration.handoffNote)
      confirmationMessage = details.join('\n\n')
      // The existing desktop confirmation can show at most 1000 characters.
      // Never authorize a clipped new version, feedback or candidate body.
      if (confirmationMessage.length > 1000)
        refuse('AGENT_INPUT_INVALID', 'decision preview is too long; review and submit it in the desktop collaboration workspace')
    }
    const decision = await requestHumanDecision({
      operation: 'flowAgent.cooperate',
      desktop: context.desktop,
      diagnostics: context.diagnostics,
      projectId,
      activeProjectId: context.activeProjectId(),
      prompt: {
        title: '外部 Agent 请求代你做协作决定',
        message: confirmationMessage,
        confirmText: '允许'
      }
    })
    if (!decision.ok) refuse(decision.code, decision.detail)
  }
  // Ownership may change while a model check or an ordinary desktop prompt is pending.
  assertGenericCollaborationAllowed(projectId, nodeId)
  const view = (await port.cooperate({
    input: collaboration,
    origin: { kind: 'external', clientId: context.clientId ?? 'cli' }
  })) as {
    task: Parameters<typeof taskDto>[0]
    goal: string
    revision: number
    messages: Array<{ eventId: string; kind: string; text: string; reply?: string; handoffNote?: string; actor?: CollaborationActor }>
    inputs: unknown[]
    candidates: unknown[]
    workingDraft?: string
    effectiveInputs?: FlowAgentCollaborationView['effectiveInputs']
    discussionContext?: FlowAgentCollaborationView['discussionContext']
  }
  if (!view || !view.task) refuse('FLOW_AGENT_REPLY_INVALID', 'host reply missing task view')
  return {
    projectId,
    nodeId,
    graphVersion: file.meta.graphVersion,
    task: taskDto(view.task),
    goal: view.goal,
    revision: view.revision,
    messages: view.messages.map((message) => ({
      eventId: message.eventId,
      kind: message.kind,
      text: message.text,
      ...(message.handoffNote ? { handoffNote: message.handoffNote } : {}),
      ...(message.actor ? { actor: message.actor } : {}),
      ...(message.reply !== undefined ? { reply: message.reply } : {})
    })),
    inputs: view.inputs,
    candidates: view.candidates,
    ...(view.effectiveInputs !== undefined ? { effectiveInputs: view.effectiveInputs } : {}),
    ...(collaboration.discussionSelection && view.discussionContext
      ? { discussionContext: view.discussionContext } : {}),
    ...(view.workingDraft !== undefined ? { workingDraft: view.workingDraft } : {})
  }
}

/** AF-02：阶段输入编制预览（只读账本投影，零写副作用；与宿主 previewStageContext 同口径）。 */
function previewStageContext(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  const nodeId = input.nodeId as string
  const stageKey = input.stageKey as string
  const includeBody = input.includeBody === true
  projectFile(projectId)
  if (context.activeProjectId() !== projectId)
    refuse('FLOW_PROJECT_INACTIVE', 'preview: project.open the target canvas first')
  const db = getDb()
  const run = new CoordinationStore(db).latest(projectId, nodeId)
  const empty = { projectId, nodeId, preview: null }
  if (!run || !run.config.stages) return empty
  const stage = run.config.stages.find((item) => item.stageKey === stageKey)
  if (!stage || !stage.inputs) return empty
  const assets = new FlowAssetStore(db, openProject)
  const tasks = new FlowTaskStore(db)
  const stageByNode = new Map(run.config.stages.map((item) => [item.nodeId, item]))
  const deliveries: StageDeliveryFact[] = []
  for (const child of run.children) {
    const childStage = stageByNode.get(child.nodeId)
    if (!childStage || child.state !== 'completed') continue
    const versions = assets.resolveInputs(projectId, child.outputs)
    deliveries.push({
      stageKey: childStage.stageKey,
      nodeId: child.nodeId,
      outputs: versions.map((version) => version.value),
      humanDecided: tasks.humanAccepted(
        agentThread({ projectId, agentNodeId: child.nodeId, taskId: child.taskId })
      )
    })
  }
  const manifest = buildContextManifest(
    stageKey,
    stage.inputs,
    deliveries,
    run.projectContextSnapshot ? { projectContext: run.projectContextSnapshot } : {}
  )
  return {
    projectId,
    nodeId,
    preview: {
      stageKey,
      manifestHash: manifest.manifestHash,
      entries: manifest.entries.map((entry) => ({
        sourceStageKey: entry.sourceStageKey,
        path: entry.path,
        kind: entry.kind,
        bytes: entry.bytes,
        required: entry.required,
        ...(entry.purpose ? { purpose: entry.purpose } : {}),
        ...(includeBody ? { value: entry.value } : {})
      })),
      missing: manifest.missing,
      dropped: manifest.dropped,
      budget: manifest.budget,
      blocking: contextManifestBlocking(manifest)
    }
  }
}

/** AF-05：局部返工（写）——经由共享宿主端口调用同一 coordinator.reworkStage，不另建权威。 */
function reworkStage(input: Record<string, unknown>, context: FlowAgentOperationContext): unknown {
  const projectId = input.projectId as string
  const nodeId = input.nodeId as string
  const stageKey = input.stageKey as string
  projectFile(projectId)
  if (context.activeProjectId() !== projectId)
    refuse('FLOW_PROJECT_INACTIVE', 'rework: project.open the target canvas first')
  const port = flowAgentAccessPort()
  if (!port) refuse('FLOW_AGENTS_UNAVAILABLE', 'flow agent host is not running in this instance')
  const task = port.reworkStage({ projectId, nodeId, stageKey }) as
    Parameters<typeof taskDto>[0] | null
  return { projectId, nodeId, task: task ? taskDto(task) : null }
}

/** C 组：返工影响预览（只读）——与 GUI 弹窗同一事实来源，列出将作废的交付与将重跑的阶段。 */
function reworkPreview(input: Record<string, unknown>, context: FlowAgentOperationContext): unknown {
  const projectId = input.projectId as string
  const nodeId = input.nodeId as string
  const stageKey = input.stageKey as string
  projectFile(projectId)
  if (context.activeProjectId() !== projectId)
    refuse('FLOW_PROJECT_INACTIVE', 'rework-preview: project.open the target canvas first')
  const port = flowAgentAccessPort()
  if (!port) refuse('FLOW_AGENTS_UNAVAILABLE', 'flow agent host is not running in this instance')
  const impact = port.previewStageRework({ projectId, nodeId, stageKey })
  return { projectId, nodeId, impact: impact ?? null }
}

/** AF-06：流程定义版本（与运行分离；只读定义快照，publish 读已保存配置）。 */
function definitionStore(): FlowDefinitionStore {
  return new FlowDefinitionStore(getDb(), openProject)
}
function assertActive(projectId: string, context: FlowAgentOperationContext, action: string): void {
  projectFile(projectId)
  if (context.activeProjectId() !== projectId)
    refuse('FLOW_PROJECT_INACTIVE', `${action}: project.open the target canvas first`)
}
function publishDefinition(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'definition.publish')
  const definition = definitionStore().publish({
    projectId,
    definitionId: input.definitionId as string,
    name: input.name as string,
    coordinatorNodeId: input.coordinatorNodeId as string
  })
  return { projectId, definition }
}
function listDefinitions(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'definition.list')
  return { projectId, definitions: definitionStore().list(projectId) }
}
function getDefinition(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'definition.get')
  const definition = definitionStore().get(
    projectId,
    input.definitionId as string,
    input.version as number | undefined
  )
  return { projectId, definition }
}
function diffDefinitions(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'definition.diff')
  const diff = definitionStore().diff(
    projectId,
    input.definitionId as string,
    input.versionA as number,
    input.versionB as number
  )
  return { projectId, definitionId: input.definitionId, diff }
}
/** ④P6：发布 FlowGraph 定义版本（不可变快照，与运行分离）。 */
function publishGraphDefinition(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraphDefinition.publish')
  const definition = definitionStore().publishGraph({
    projectId,
    definitionId: input.definitionId as string,
    name: input.name as string,
    graph: input.graph as Parameters<FlowDefinitionStore['publishGraph']>[0]['graph']
  })
  return { projectId, definition }
}
function listGraphDefinitions(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraphDefinition.list')
  return { projectId, definitions: definitionStore().listGraph(projectId) }
}
function getGraphDefinition(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraphDefinition.get')
  const definition = definitionStore().getGraph(
    projectId,
    input.definitionId as string,
    input.version as number | undefined
  )
  return { projectId, definition }
}
function diffGraphDefinitions(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraphDefinition.diff')
  const diff = definitionStore().diffGraph(
    projectId,
    input.definitionId as string,
    input.versionA as number,
    input.versionB as number
  )
  return { projectId, definitionId: input.definitionId, diff }
}
/** ④P6：从图定义版本创建运行——读定义图→经建图提案管线（校验/编译/持久化预览），
 *  落画布仍须人工确认（flowGraph.confirm）。不改模板。 */
async function proposeFromGraphDefinition(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): Promise<unknown> {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraph.proposeFromDefinition')
  const definition = definitionStore().getGraph(
    projectId,
    input.definitionId as string,
    input.version as number | undefined
  )
  if (!definition) refuse('FLOW_DEFINITION_MISSING', 'graph definition not found')
  return proposeGraphOp(
    { projectId, graph: definition.graph, requestId: input.requestId },
    context,
    { definitionId: definition.definitionId, version: definition.version, contentHash: definition.contentHash }
  )
}
function overviewFlowRun(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): unknown {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowRun.overview')
  const file = openProject(projectId)
  const db = getDb()
  const nodeId = input.nodeId as string
  const store = new CoordinationStore(db)
  const strictRefreshFile = store.latest(projectId,nodeId)?.stageRefresh?.state==='awaiting_human'
    ?readStageRevisionProject(projectId):null
  const overview = store.overview(projectId,nodeId,file,strictRefreshFile)
  const canvasVersion = overview?.canvasVersion ?? (file ? graphCanvasVersion(db, file, nodeId) : undefined)
  return { projectId, overview, ...(canvasVersion ? { canvasVersion } : {}) }
}

/** Public read-only check: shared structure plus real host-owned dependencies. */
function graphProfessionalReadError(graph: FlowGraph): { code: string; message: string } | undefined {
  if (!graph.nodes.some((node) => node.professional?.method)) return undefined
  try {
    assertProfessionalGraphSkills(new FlowSkillStore(getDb()), graph)
    return undefined
  } catch (error) {
    if (!(error instanceof AgentRuntimeError)) throw error
    return { code: error.code, message: 'Professional method or fixed Skill is unavailable' }
  }
}

/** O4-P5：静态校验外部生成的 FlowGraph（只读；不写画布、不执行）。 */
function validateFlowGraphOp(input: Record<string, unknown>): unknown {
  const parsed = FlowGraphSchema.safeParse(input.graph)
  if (!parsed.success)
    return {
      ok: false,
      errors: [
        {
          code: 'FLOW_GRAPH_SCHEMA_INVALID',
          message: (parsed.error.issues[0]?.message ?? 'invalid graph').slice(0, 512)
        }
      ]
    }
  const result = validateFlowGraph(parsed.data, {
    catalog: buildCapabilityCatalog(listAllCompositeVersions())
  })
  if (!result.ok) return { ok: false, errors: projectFlowGraphErrors(result.errors) }
  const professional = graphProfessionalReadError(parsed.data)
  return professional ? { ok: false, errors: [professional] } : { ok: true, errors: [] }
}

/** O4-P5：把 FlowGraph 编译为画布图预览（只读，纯函数；不写画布）。非法图返回 ok=false。 */
function compileFlowGraphOp(input: Record<string, unknown>): unknown {
  const parsed = FlowGraphSchema.safeParse(input.graph)
  if (!parsed.success)
    return {
      ok: false,
      compiled: null,
      errors: [
        {
          code: 'FLOW_GRAPH_SCHEMA_INVALID',
          message: (parsed.error.issues[0]?.message ?? 'invalid graph').slice(0, 512)
        }
      ]
    }
  try {
    const compiled = compileFlowGraph(parsed.data, {
      catalog: buildCapabilityCatalog(listAllCompositeVersions())
    })
    if (!compiled.runnable)
      return { ok: false, compiled: null, errors: projectFlowGraphErrors(compiled.runtimeErrors) }
    const professional = graphProfessionalReadError(parsed.data)
    if (professional) return { ok: false, compiled: null, errors: [professional] }
    return {
      ok: true,
      compiled: {
        nodes: compiled.nodes,
        edges: compiled.edges,
        coordinatorNodeId: compiled.coordinatorNodeId,
        stateNodeId: compiled.stateNodeId
      },
      errors: []
    }
  } catch (error) {
    if (error instanceof FlowGraphCompileError)
      return { ok: false, compiled: null, errors: projectFlowGraphErrors(error.errors) }
    throw error
  }
}

/** P5：外部建图预览 DTO（不含节点正文/配置；与 registry graphPreviewView 同口径）。 */
function graphPreviewDto(preview: FlowGraphPreview): Record<string, unknown> {
  return {
    buildId: preview.buildId,
    projectId: preview.projectId,
    nodeId: preview.nodeId,
    semanticRevision: preview.semanticRevision,
    state: preview.state,
    coordinatorNodeId: preview.coordinatorNodeId,
    stateNodeId: preview.stateNodeId,
    graph: { graphId: preview.graph.graphId, name: preview.graph.name },
    nodes: preview.nodes.slice(0, 128).map((node) => ({
      nodeId: node.id,
      type: node.type,
      title: node.title,
      contractVersion: node.contractVersion,
      x: node.x,
      y: node.y
    })),
    edges: preview.edges.slice(0, 256).map((edge) => ({ from: edge.from, to: edge.to }))
  }
}
function graphPort(): FlowAgentAccessPort {
  const port = flowAgentAccessPort()
  if (!port) refuse('FLOW_AGENTS_UNAVAILABLE', 'flow agent host is not running in this instance')
  return port
}
/** P5：外部 FlowGraph 建图提案——校验+编译+持久化预览；不调模型、不写画布。 */
async function proposeGraphOp(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext,
  sourceGraph?: FlowGraphPreview['sourceGraph']
): Promise<unknown> {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraph.propose')
  const parsed = FlowGraphSchema.safeParse(input.graph)
  if (!parsed.success)
    return {
      ok: false,
      preview: null,
      errors: [
        {
          code: 'FLOW_GRAPH_SCHEMA_INVALID',
          message: (parsed.error.issues[0]?.message ?? 'invalid graph').slice(0, 512)
        }
      ]
    }
  // 幂等键：外部 requestId 优先，否则 main 生成（外部不能自造 trace/span 运行身份）。
  const requestId =
    typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId : randomUUID()
  let preview: unknown
  try {
    preview = await graphPort().proposeGraph({ projectId, graph: parsed.data, requestId, ...(sourceGraph ? { sourceGraph } : {}) })
  } catch (error) {
    if (error instanceof FlowGraphCompileError)
      return { ok: false, preview: null, errors: error.errors }
    fail(error)
  }
  return { ok: true, preview: graphPreviewDto(preview as FlowGraphPreview), errors: [] }
}
async function previewGraphOp(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): Promise<unknown> {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraph.preview')
  const preview = await graphPort().previewGraph({
    projectId,
    ...(typeof input.buildId === 'string' ? { buildId: input.buildId } : {})
  })
  return { projectId, preview: preview ? graphPreviewDto(preview as FlowGraphPreview) : null }
}
async function listGraphOp(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): Promise<unknown> {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraph.list')
  const previews = graphPort().listGraphPreviews(projectId) as FlowGraphPreview[]
  return { projectId, previews: previews.slice(0, 64).map(graphPreviewDto) }
}
async function discardGraphOp(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): Promise<unknown> {
  const projectId = input.projectId as string
  assertActive(projectId, context, 'flowGraph.discard')
  const preview = await graphPort().discardGraph({ projectId, buildId: input.buildId as string })
  return { projectId, preview: graphPreviewDto(preview as FlowGraphPreview) }
}
/**
 * P5.3：外部确认落画布。与 GUI 预览面板同一渲染器权威 commitFlowGraph（经 desktop-request
 * 'flow-graph'）；main 只按 buildId 触发，不接收外部图内容；提交后从持久化预览 + 已保存图
 * 核对 committed 与节点真实存在，不把渲染器回执当成功。外部不能绕渲染器自确认。
 */
async function confirmGraphOp(
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): Promise<unknown> {
  const projectId = input.projectId as string
  const buildId = input.buildId as string
  assertActive(projectId, context, 'flowGraph.confirm')
  if (!context.desktop) refuse('DESKTOP_UNAVAILABLE', 'desktop host is not available')
  const port = graphPort()
  const graphVersion = (): number => openProject(projectId)?.meta.graphVersion ?? 0
  let before: unknown
  try {
    before = await port.previewGraph({ projectId, buildId })
  } catch (error) {
    fail(error)
  }
  if (!before) refuse('FLOW_BUILD_MISSING', 'no persisted graph preview for this buildId')
  const preview = before as FlowGraphPreview
  if (preview.state === 'committed') {
    const file = openProject(projectId)
    const missing = preview.nodes.filter((node) => !file?.nodes.some((item) => item.id === node.id))
    if (missing.length > 0) refuse('STORAGE_INCONSISTENT', missing[0].id)
    if (!file || !preview.committedScopeHash || graphCanvasScopeHash(file, preview) !== preview.committedScopeHash)
      refuse('FLOW_CANVAS_DIVERGED', 'committed graph scope has changed')
    return {
      projectId,
      graphVersion: graphVersion(),
      preview: graphPreviewDto(preview),
      committedNodeIds: preview.nodes.map((node) => node.id)
    }
  }
  if (preview.state !== 'preview')
    refuse('FLOW_BUILD_UNCONFIRMED', `graph preview state is ${preview.state}`)
  if (preview.planRevision && !isStageWorkspaceEnabled(getDb(),projectId)) refuse('WORKSPACE_DISABLED')
  // BL-01 / AF-5.3：落画布是人工决定——外部只能请求，人在 GUI 允许后才走同一 commitFlowGraph。
  const decision = await requestHumanDecision({
    operation: 'flowGraph.confirm',
    desktop: context.desktop,
    diagnostics: context.diagnostics,
    projectId,
    activeProjectId: context.activeProjectId(),
    prompt: {
      title: '外部 Agent 请求把流程图落到画布',
      message: `外部 Agent 想把流程图「${preview.graph.name}」落到当前画布：新建 ${preview.nodes.length} 个节点、${preview.edges.length} 条连线（含 ${preview.graph.nodes.filter((node) => node.participation !== 'autonomous').length} 个需要你参与的节点）。只有你点「允许落画布」才会写入，写入后可一步撤销。`,
      confirmText: '允许落画布'
    }
  })
  if (!decision.ok) refuse(decision.code, decision.detail)
  if (preview.planRevision && !isStageWorkspaceEnabled(getDb(),projectId)) refuse('WORKSPACE_DISABLED')
  let reply: { graphVersion: number; result?: unknown }
  try {
    reply = await context.desktop.run({ action: 'flow-graph', projectId, buildId }, undefined, 30000)
  } catch (error) {
    if (error instanceof DesktopAccessError && !error.unknownOutcome) throw error
    throw error
  }
  const payload = (reply.result ?? {}) as { buildId?: unknown }
  if (payload.buildId !== undefined && payload.buildId !== buildId)
    refuse('STORAGE_INCONSISTENT', 'desktop committed a different graph build')
  let after: unknown
  try {
    after = await port.previewGraph({ projectId, buildId })
  } catch (error) {
    fail(error)
  }
  const committed = after as FlowGraphPreview | null
  if (!committed || committed.state !== 'committed')
    refuse('STORAGE_INCONSISTENT', 'graph preview was not marked committed in the persisted preview')
  const file = openProject(projectId)
  const missing = committed.nodes.filter((node) => !file?.nodes.some((item) => item.id === node.id))
  if (missing.length > 0) refuse('STORAGE_INCONSISTENT', missing[0].id)
  return {
    projectId,
    graphVersion: graphVersion(),
    preview: graphPreviewDto(committed),
    committedNodeIds: committed.nodes.map((node) => node.id)
  }
}

/** dispatch 的分组委托入口：只分发本族操作，其余明确拒绝（防误接）。 */
export async function runFlowAgentOperation(
  operationId: AccessOperationId,
  input: Record<string, unknown>,
  context: FlowAgentOperationContext
): Promise<unknown> {
  try {
    if (operationId === 'flowAgent.inspect' || operationId === 'flowAgent.collaboration' || operationId === 'flowAgent.cooperate')
      assertGenericCollaborationAllowed(input.projectId as string, input.nodeId as string)
    switch (operationId) {
      case 'flowAgent.inspect':
        return inspectFlowAgent(input, context)
      case 'flowAgent.catalog':
        return catalogFlowAgent(input, context)
      case 'flowAgent.collaboration':
        return collaborationFlowAgent(input, context)
      case 'flowAgent.cooperate':
        return cooperateFlowAgent(input, context)
      case 'flowStage.context.preview':
        return previewStageContext(input, context)
      case 'flowStage.rework':
        return reworkStage(input, context)
      case 'flowStage.reworkPreview':
        return reworkPreview(input, context)
      case 'flowDefinition.publish':
        return publishDefinition(input, context)
      case 'flowDefinition.list':
        return listDefinitions(input, context)
      case 'flowDefinition.get':
        return getDefinition(input, context)
      case 'flowDefinition.diff':
        return diffDefinitions(input, context)
      case 'flowRun.overview':
        return overviewFlowRun(input, context)
      case 'flowGraph.validate':
        return validateFlowGraphOp(input)
      case 'flowGraph.compile':
        return compileFlowGraphOp(input)
      case 'flowPlan.suggest': {
        assertActive(input.projectId as string,context,'flowPlan.suggest')
        if (!context.planPrincipal) refuse('ACTOR_SCOPE_REQUIRED')
        const suggest = graphPort().suggestPlan
        if (!suggest) refuse('FLOW_AGENTS_UNAVAILABLE')
        return await suggest(input,'external:'+context.planPrincipal)
      }
      case 'flowMethod.export':
      case 'flowMethod.importPreview': {
        const projectId=input.projectId as string
        if (context.activeProjectId() !== projectId) refuse('FLOW_PROJECT_INACTIVE')
        const port=graphPort()
        try {
          if(operationId==='flowMethod.export'){
            if(!port.exportMethod)refuse('FLOW_AGENTS_UNAVAILABLE')
            return {projectId,methodPackage:port.exportMethod(input)}
          }
          if(!port.importMethodPreview)refuse('FLOW_AGENTS_UNAVAILABLE')
          return {projectId,preview:graphPreviewDto(await port.importMethodPreview(input))}
        } catch(e) {
          if(e instanceof Error && /^METHOD_[A-Z_]+(?:$|:)/.test(e.message))
            refuse(e.message.split(':')[0], 'method-package')
          throw e
        }
      }
      case 'flowGraph.propose':
        return await proposeGraphOp(input, context)
      case 'flowGraph.preview':
        return await previewGraphOp(input, context)
      case 'flowGraph.list':
        return await listGraphOp(input, context)
      case 'flowGraph.discard':
        return await discardGraphOp(input, context)
      case 'flowGraph.confirm':
        return await confirmGraphOp(input, context)
      case 'flowGraph.proposeFromDefinition':
        return await proposeFromGraphDefinition(input, context)
      case 'flowGraphDefinition.publish':
        return publishGraphDefinition(input, context)
      case 'flowGraphDefinition.list':
        return listGraphDefinitions(input, context)
      case 'flowGraphDefinition.get':
        return getGraphDefinition(input, context)
      case 'flowGraphDefinition.diff':
        return diffGraphDefinitions(input, context)
      default:
        refuse('UNSUPPORTED_OPERATION', 'flow-agents-dispatch')
    }
  } catch (error) {
    fail(error)
  }
}
