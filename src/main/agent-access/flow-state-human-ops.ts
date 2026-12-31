import {
  parseStateMachineInstance,
  parseStateMachinePending
} from '../../shared/engine/executors/agentFlow'
import {
  HumanTaskInstanceSchema,
  HumanTaskNodeConfigSchema,
  HumanTaskPendingSchema,
  HumanTaskValueSchema,
  type HumanTaskBinding
} from '../../shared/agent-flow/node-contracts'
import type { ProjectFile } from '../../shared/types'
import { humanTaskOwners, isCurrentHumanWait } from '../../shared/agent-flow/human-task-ownership'
import { hasBoundHumanSubmission, matchesHumanWait } from '../../shared/agent-flow/human-task-submission'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { CoordinationStore } from '../agent-flow/coordination-store'
import { getDb } from '../store/db'
import * as projects from '../store/projects.repo'
import { listMedia } from '../store/media.repo'
import { AccessFailure, type AccessDiagnosticsContext } from './access-failure'
import type { AccessDesktop } from './desktop'
import { previewValue, requestHumanDecision } from './human-decision'

export interface FlowStateHumanOpsContext {
  activeProjectId: () => string | null
  desktop?: AccessDesktop
}

export async function executeStateMachineEventOp(
  ctx: FlowStateHumanOpsContext,
  id: string,
  activeId: string | null | undefined,
  input: Record<string, unknown>,
  diagnostics: AccessDiagnosticsContext
): Promise<unknown> {
  if (id !== activeId)
    throw new AccessFailure(
      'ACTIVE_PROJECT_REQUIRED',
      'desktop-ownership',
      'project.open the target canvas first, then retry flowStateMachine.submitEvent'
    )
  const current = projects.openProject(id)
  if (!current) throw new AccessFailure('NOT_FOUND', 'read')
  const nodeId = input.nodeId as string
  const node = current.nodes.find((item) => item.id === nodeId)
  if (!node) throw new AccessFailure('NODE_NOT_FOUND', 'precheck', nodeId.slice(0, 60))
  if (node.type !== 'state-machine')
    throw new AccessFailure('INVALID_INPUT', 'precheck', 'state-machine-node-required')
  const decision = await requestHumanDecision({
    operation: 'flowStateMachine.submitEvent',
    desktop: ctx.desktop,
    projectId: id,
    activeProjectId: activeId ?? null,
    prompt: {
      title: '外部 Agent 请求代你提交状态机事件',
      message: `外部 Agent 想向状态机节点「${node.title}」提交人工事件「${String(input.event ?? '')}」。只有你点「允许提交」才会写入待处理事件。`,
      confirmText: '允许提交'
    },
    diagnostics
  })
  if (!decision.ok) throw new AccessFailure(decision.code, 'human-decision', decision.detail)
  if (!ctx.desktop)
    throw new AccessFailure('DESKTOP_UNAVAILABLE', 'human-decision', 'desktop host is not available')
  const reply = await ctx.desktop.run(
    {
      action: 'state-machine-event',
      projectId: id,
      nodeId,
      stateMachineEvent: input.event as string,
      stateMachineExpectedRevision: input.expectedRevision as number,
      stateMachineEventSource: 'human',
      ...(typeof input.eventId === 'string' ? { stateMachineEventId: input.eventId } : {})
    },
    (version) => {
      if (ctx.activeProjectId() !== id)
        throw new AccessFailure('RESOURCE_BUSY', 'desktop-ownership')
      const admitted = projects.openProject(id)
      if (!admitted || admitted.meta.graphVersion !== version)
        throw new AccessFailure('REVISION_CONFLICT', 'event-admission')
      return admitted.meta
    },
    30000
  )
  const saved = projects.openProject(id)
  if (!saved) throw new AccessFailure('REVISION_CONFLICT', 'event-verify')
  const payload = (reply.result ?? {}) as {
    revision?: number
    eventId?: string
    event?: string
  }
  const shape = (
    saved.tldrawSnapshot as { store: Record<string, { meta?: Record<string, unknown> }> }
  ).store[nodeId]
  const pendingRaw = shape?.meta?.stateMachinePending
  const pending =
    typeof pendingRaw === 'string'
      ? (JSON.parse(pendingRaw) as {
          eventId?: string
          event?: string
          expectedRevision?: number
        })
      : null
  if (
    !pending ||
    pending.event !== (input.event as string) ||
    pending.expectedRevision !== (input.expectedRevision as number) ||
    (payload.eventId !== undefined && pending.eventId !== payload.eventId)
  )
    throw new AccessFailure('STORAGE_INCONSISTENT', 'event-verify')
  return {
    projectId: id,
    nodeId,
    graphVersion: saved.meta.graphVersion,
    revision: payload.revision ?? (input.expectedRevision as number),
    eventId: pending.eventId ?? '',
    event: pending.event ?? (input.event as string),
    pending: true
  }
}

export function readStateMachineOp(id: string, input: Record<string, unknown>): unknown {
  const file = projects.openProject(id)
  if (!file) throw new AccessFailure('NOT_FOUND', 'read')
  const nodeId = input.nodeId as string
  const node = file.nodes.find((item) => item.id === nodeId)
  if (!node) throw new AccessFailure('NODE_NOT_FOUND', 'read', nodeId.slice(0, 60))
  if (node.type !== 'state-machine')
    throw new AccessFailure('INVALID_INPUT', 'read', 'state-machine-node-required')
  const shape = (
    file.tldrawSnapshot as {
      store: Record<string, { props?: { config?: string }; meta?: Record<string, unknown> }>
    }
  ).store[nodeId]
  let config: {
    initialState?: string
    transitions?: Array<{ from: string; event: string; to: string }>
  }
  try {
    config = JSON.parse(shape?.props?.config || '{}')
  } catch {
    throw new AccessFailure('INVALID_INPUT', 'read', 'state-machine-config-invalid')
  }
  const instance = parseStateMachineInstance(shape?.meta?.stateMachine)
  const state = instance?.state ?? String(config.initialState ?? '')
  const revision = instance?.revision ?? 1
  const legalEvents = [
    ...new Set(
      (Array.isArray(config.transitions) ? config.transitions : [])
        .filter((transition) => transition.from === state)
        .map((transition) => transition.event)
    )
  ]
  const pending = parseStateMachinePending(shape?.meta?.stateMachinePending)
  return {
    projectId: id,
    nodeId,
    state,
    revision,
    legalEvents,
    pending: pending
      ? {
          eventId: pending.eventId,
          event: pending.event,
          expectedRevision: pending.expectedRevision
        }
      : null
  }
}

function currentHumanProject(id:string,nodeId:string):ProjectFile|null {
  const store=new CoordinationStore(getDb()),owner=store.owner(id,nodeId)
  const run=owner?store.byTask(id,owner):null
  return run?.stageRefresh?projects.readStageRevisionProject(id):projects.openProject(id)
}
/** Resolve only from trusted canvas state and the active owner, never from CLI/MCP arguments. */
function observedHumanBinding(
  file: ProjectFile, nodeId: string, expectedRevision: number
): HumanTaskBinding | undefined {
  const conflict = new AccessFailure('HUMAN_TASK_REVISION_CONFLICT', 'human-task-admission')
  const store=new CoordinationStore(getDb()),scopedOwner=store.owner(file.meta.id,nodeId)
  const scopedRun=scopedOwner?store.byTask(file.meta.id,scopedOwner):null
  if(scopedRun?.stageRefresh){
    const strict=projects.readStageRevisionProject(file.meta.id)
    if(!strict||strict.meta.graphVersion!==file.meta.graphVersion)throw conflict
    file=strict
  }
  const snapshot = file.tldrawSnapshot as {
    store?: Record<string, {
      props?: { nodeType?: string; config?: string }
      meta?: Record<string, unknown>
    }>
  } | undefined
  const cards = snapshot?.store ?? {}
  const owner = humanTaskOwners(Object.entries(cards).map(([id, item]) => ({
    id, props: item.props ?? {}
  }))).get(nodeId)
  const raw = cards[nodeId]?.meta?.humanTask
  let instance
  try {
    instance = typeof raw === 'string' && raw.trim() ? HumanTaskInstanceSchema.parse(JSON.parse(raw)) : null
  } catch {
    throw conflict
  }
  if ((instance?.revision ?? 1) !== expectedRevision) throw conflict
  if (!owner && !instance?.binding) {
    if(scopedRun?.stageRefresh)throw conflict
    return undefined
  }
  const binding = instance?.binding
  if (!binding || !owner || instance.status !== 'pending' || instance.nodeId !== nodeId ||
      binding.waitRevision !== expectedRevision || binding.taskId !== instance.scope) throw conflict
  const run = store.byTask(file.meta.id, binding.runId)
  const refreshWait=run?.stageRefresh?store.currentSelectiveRefreshHumanWait(run,nodeId,cards[nodeId]?.meta):null
  if (!run || run.nodeId !== owner || (scopedRun?.stageRefresh&&scopedRun.taskId!==run.taskId)||
      (run.stageRefresh&&!refreshWait)||
      !isCurrentHumanWait({...run,...(refreshWait?{selectiveRefreshHumanWait:refreshWait}:{})}, nodeId, binding) ||
      store.ownedHumanWait(run, nodeId, cards[nodeId]?.meta)?.taskId !== binding.taskId) throw conflict
  return binding
}

export async function executeHumanTaskSubmitOp(
  ctx: FlowStateHumanOpsContext,
  id: string,
  activeId: string | null | undefined,
  input: Record<string, unknown>,
  diagnostics: AccessDiagnosticsContext
): Promise<unknown> {
  if (id !== activeId || !ctx.desktop)
    throw new AccessFailure(
      'ACTIVE_PROJECT_REQUIRED',
      'desktop-ownership',
      'project.open the target canvas first, then retry humanTask.submit'
    )
  const nodeId = input.nodeId as string
  const current = currentHumanProject(id,nodeId)
  if (!current) throw new AccessFailure('NOT_FOUND', 'read')
  const node = current.nodes.find((item) => item.id === nodeId)
  if (!node) throw new AccessFailure('NODE_NOT_FOUND', 'precheck', nodeId.slice(0, 60))
  if (node.type !== 'human-task')
    throw new AccessFailure('INVALID_INPUT', 'precheck', 'human-task-node-required')
  const binding = observedHumanBinding(current, nodeId, input.expectedRevision as number)
  const value = HumanTaskValueSchema.parse(input.value)
  const media =
    value.kind === 'image' || value.kind === 'video'
      ? listMedia(id).find((asset) => asset.id === value.mediaId)
      : null
  if ((value.kind === 'image' || value.kind === 'video') && (!media || media.kind !== value.kind))
    throw new AccessFailure('INVALID_INPUT', 'precheck', 'human-task-project-media-required')
  const decision = await requestHumanDecision({
    operation: 'humanTask.submit',
    desktop: ctx.desktop,
    diagnostics,
    projectId: id,
    activeProjectId: activeId ?? null,
    prompt: {
      title: '外部 Agent 请求代你提交人工任务',
      message: `外部 Agent 想替你提交人工任务「${node.title}」的结果。这是人工交付，只有你点「允许提交」才会生效。\n\n内容：${previewValue(
        value.kind === 'text' ? value.text : value.kind === 'json' ? value.data : media?.name
      )}${typeof input.handoffNote === 'string' ? `\n\n交接说明：${input.handoffNote}` : ''}`,
      confirmText: '允许提交'
    }
  })
  if (!decision.ok) throw new AccessFailure(decision.code, 'human-decision', decision.detail)
  const reply = await ctx.desktop.run(
    {
      action: 'human-task-submit',
      projectId: id,
      nodeId,
      humanTaskExpectedRevision: input.expectedRevision as number,
      humanTaskValue: value,
      ...(binding ? { humanTaskBinding: binding } : {}),
      ...(typeof input.handoffNote === 'string' ? { humanTaskHandoffNote: input.handoffNote } : {}),
      ...(typeof input.submissionId === 'string'
        ? { humanTaskSubmissionId: input.submissionId }
        : {})
    },
    (version) => {
      if (ctx.activeProjectId() !== id)
        throw new AccessFailure('RESOURCE_BUSY', 'desktop-ownership')
      const admitted = currentHumanProject(id,nodeId)
      if (!admitted || admitted.meta.graphVersion !== version)
        throw new AccessFailure('REVISION_CONFLICT', 'human-task-admission')
      const now = observedHumanBinding(admitted, nodeId, input.expectedRevision as number)
      if (canonicalFlowJson(now ?? null) !== canonicalFlowJson(binding ?? null))
        throw new AccessFailure('HUMAN_TASK_REVISION_CONFLICT', 'human-task-admission')
      return admitted.meta
    },
    30000
  )
  const saved = currentHumanProject(id,nodeId)
  if (!saved) throw new AccessFailure('REVISION_CONFLICT', 'human-task-verify')
  if(binding&&new CoordinationStore(getDb()).byTask(id,binding.runId)?.stageRefresh){
    const now=observedHumanBinding(saved,nodeId,input.expectedRevision as number)
    if(canonicalFlowJson(now??null)!==canonicalFlowJson(binding))
      throw new AccessFailure('HUMAN_TASK_REVISION_CONFLICT','human-task-verify')
  }
  const payload = (reply.result ?? {}) as { revision?: number; submissionId?: string }
  const shape = (
    saved.tldrawSnapshot as { store: Record<string, { meta?: Record<string, unknown> }> }
  ).store[nodeId]
  const pendingRaw = shape?.meta?.humanTaskPending
  const pending =
    typeof pendingRaw === 'string' && pendingRaw.trim()
      ? (JSON.parse(pendingRaw) as { submissionId?: string; expectedRevision?: number })
      : null
  if (
    !pending ||
    (binding && !hasBoundHumanSubmission(shape?.meta, binding)) ||
    pending.expectedRevision !== (input.expectedRevision as number) ||
    (payload.submissionId !== undefined && pending.submissionId !== payload.submissionId)
  )
    throw new AccessFailure('STORAGE_INCONSISTENT', 'human-task-verify')
  return {
    projectId: id,
    nodeId,
    graphVersion: saved.meta.graphVersion,
    revision: payload.revision ?? (input.expectedRevision as number),
    submissionId: pending.submissionId ?? '',
    pending: true
  }
}

export function readHumanTaskOp(id: string, input: Record<string, unknown>): unknown {
  const file = projects.openProject(id)
  if (!file) throw new AccessFailure('NOT_FOUND', 'read')
  const nodeId = input.nodeId as string
  const node = file.nodes.find((item) => item.id === nodeId)
  if (!node) throw new AccessFailure('NODE_NOT_FOUND', 'read', nodeId.slice(0, 60))
  if (node.type !== 'human-task')
    throw new AccessFailure('INVALID_INPUT', 'read', 'human-task-node-required')
  const shape = (
    file.tldrawSnapshot as {
      store: Record<string, { props?: { config?: string }; meta?: Record<string, unknown> }>
    }
  ).store[nodeId]
  const config = HumanTaskNodeConfigSchema.safeParse(
    (() => {
      try {
        return JSON.parse(shape?.props?.config || '{}')
      } catch {
        return null
      }
    })()
  )
  const outputType = config.success ? config.data.outputType : 'text'
  const instance = HumanTaskInstanceSchema.safeParse(
    (() => {
      try {
        return JSON.parse(String(shape?.meta?.humanTask ?? ''))
      } catch {
        return null
      }
    })()
  )
  const status = instance.success ? instance.data.status : 'pending'
  const revision = instance.success ? instance.data.revision : 1
  const result =
    instance.success && instance.data.status === 'completed'
      ? (instance.data.result ?? null)
      : null
  const pending = HumanTaskPendingSchema.safeParse(
    (() => {
      try {
        return JSON.parse(String(shape?.meta?.humanTaskPending ?? ''))
      } catch {
        return null
      }
    })()
  )
  return {
    projectId: id,
    nodeId,
    status,
    revision,
    outputType,
    result,
    ...(instance.success && instance.data.handoffNote ? { handoffNote: instance.data.handoffNote } : {}),
    pending: pending.success && matchesHumanWait(instance.success ? instance.data : undefined, pending.data)
      ? {
          submissionId: pending.data.submissionId,
          expectedRevision: pending.data.expectedRevision
        }
      : null
  }
}
