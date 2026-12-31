import { rootIdentityMatches, savedRootMatches, terminalAgentResult, type ExternalRootProjection } from '@shared/agent-flow/external-root-projection'
import type { Editor, TLShapeId } from 'tldraw'
import {
  effectiveInputGrantMatches,
  effectiveInputGrantPayload,
  nodeCommandBusinessIntent,
  SCOPED_LEASE_PREFIX
} from '@shared/agent-flow/command-inputs'
import type { ProjectFile, ProviderSummary } from '@shared/types'
import type {
  NodeExecuteCommand,
  FlowCommandReceipt,
  FlowCommandGrant
} from '@shared/agent-flow/commands'
import { flowLocalMediaTarget, isFlowLocalMediaNode } from '@shared/agent-flow/local-media-contract'
import { canonicalFlowJson, semanticProjectPayload } from '@shared/agent-flow/semantic-revision'
import type { IpcEnvelope } from '@shared/contracts'
import { deriveGraph } from '../canvas/graph'
import { ensureCanvasSaved } from '../canvas/flow-asset-actions'
import { runNodeManually } from './executor'
import { readNodeRunRecord } from './runRecord'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { useEditorStore } from '../stores/editor'
import { useAppStore } from '../stores/app'
import { DiagnosticsProducer, newProducerId, newTraceId, newSpanId } from '@shared/observability'
import { emitDiagnosticsEvent } from './diagnosticsReporter'
import type { AgentPublication } from '@shared/agent-flow/coordination'
import { prepareRevisionProjection } from '@shared/agent-flow/stage-revision-projection'

const producer = new DiagnosticsProducer({
  process: 'renderer',
  producerId: newProducerId('renderer')
})
export function reportFlowCanvasBindingFailure(projectId: string, phase: string): void {
  emitDiagnosticsEvent(
    producer.build(
      'command.canvas_binding_failed',
      undefined,
      '画布执行桥绑定未确认',
      {
        traceId: newTraceId(),
        spanId: newSpanId(),
        projectId
      },
      { status: 'failed', attributes: { phase } }
    )
  )
}
export function reportFlowBridgeFailure(grant: FlowCommandGrant): void {
  const command = grant.command
  emitDiagnosticsEvent(
    producer.build(
      'command.bridge.failed',
      undefined,
      '执行桥结果未确认，请核对原命令',
      {
        traceId: command.traceId,
        spanId: command.spanId,
        projectId: command.projectId,
        nodeId: command.targetNodeId,
        taskId: command.taskId,
        runId: grant.runId
      },
      { status: 'failed', attributes: { commandId: command.commandId, phase: 'bridge' } }
    )
  )
}

function assertActiveProject(editor: Editor, projectId: string): void {
  if (
    useEditorStore.getState().editor !== editor ||
    useAppStore.getState().currentProject?.id !== projectId
  )
    throw new Error('FLOW_PROJECT_CONFLICT')
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

const active = new Map<string, { intent: string; promise: Promise<FlowCommandReceipt> }>()
function data<T>(result: IpcEnvelope<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

/** Replays an authoritative child task through its public executor to publish saved outputs. */
export async function publishFlowAgent(editor: Editor, grant: AgentPublication | ExternalRootProjection): Promise<void> {
  try {
    assertActiveProject(editor, grant.projectId)
    const file = data(await window.api.openProject(grant.projectId))
    if (!file || (await canvasSemanticRevision(editor, file)) !== grant.semanticRevision)
      throw new Error('FLOW_REVISION_CONFLICT')
    if (grant.kind === 'external-root-receipt') {
      const current = data(await window.api.inspectFlowAgent({ projectId: grant.projectId, nodeId: grant.nodeId }))
      assertActiveProject(editor, grant.projectId)
      const shape = editor.getShape<NodeCardShape>(grant.nodeId as TLShapeId)
      const result = terminalAgentResult(grant.receipt)
      if (!shape || shape.props.nodeType !== 'agent' || !rootIdentityMatches(current, grant.receipt) ||
          !result || grant.taskId !== grant.receipt.task.taskId) throw new Error('FLOW_TASK_CONFLICT')
      if (!savedRootMatches(shape.meta, grant.receipt)) {
        const applied = await runNodeManually(editor, grant.projectId, [], shape.id, undefined, grant)
        if (applied.status !== 'done') throw new Error('FLOW_PUBLICATION_UNCONFIRMED')
        assertActiveProject(editor, grant.projectId)
      }
      // Normal output validation and materialization, with no second host or model admission.
      await ensureCanvasSaved(grant.projectId)
      return
    }
    if(grant.stageRevision){
      const task=data(await window.api.inspectFlowAgent({projectId:grant.projectId,nodeId:grant.nodeId}))
      // Recheck current canvas and scope after the asynchronous inspection. Then use the
      // exact live shape and CAS synchronously; never run the ordinary node executor.
      assertActiveProject(editor,grant.projectId)
      if(!task||task.taskId!==grant.taskId||currentIntent(editor,file)!==canonicalFlowJson(semanticProjectPayload(file)))throw Error('FLOW_REVISION_CONFLICT')
      const shape=editor.getShape<NodeCardShape>(grant.nodeId as TLShapeId)
      if(!shape||shape.props.nodeType!=='agent')throw Error('FLOW_NODE_MISSING')
      const prepared=prepareRevisionProjection(shape.meta,task,grant.stageRevision)
      if(prepared.state==='conflict')throw Error('FLOW_STAGE_REVISION_PROJECTION_CONFLICT')
      if(prepared.state==='apply')editor.updateShape({id:shape.id,type:'node-card',meta:{...shape.meta,...prepared.patch} as NodeCardShape['meta']})
      await ensureCanvasSaved(grant.projectId)
      return
    }
    if (grant.kind === 'review') {
      const shape = editor.getShape<NodeCardShape>(grant.nodeId as TLShapeId)
      if (!shape || shape.props.nodeType !== 'ai-review') throw new Error('FLOW_NODE_MISSING')
      const result = await runNodeManually(editor, grant.projectId, [], shape.id, undefined, grant)
      if (result.status !== 'done') throw new Error('FLOW_REVIEW_EXECUTION_FAILED')
      assertActiveProject(editor, grant.projectId)
      await ensureCanvasSaved()
      return
    }
    const task = data(
      await window.api.inspectFlowAgent({ projectId: grant.projectId, nodeId: grant.nodeId })
    )
    if (!task || task.taskId !== grant.taskId || !['completed', 'waiting'].includes(task.state))
      throw new Error('FLOW_TASK_CONFLICT')
    assertActiveProject(editor, grant.projectId)
    const shape = editor.getShape<NodeCardShape>(grant.nodeId as TLShapeId)
    if (!shape || shape.props.nodeType !== 'agent') throw new Error('FLOW_NODE_MISSING')
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      meta: { ...shape.meta, agentTask: JSON.stringify(task) }
    })
    await runNodeManually(editor, grant.projectId, [], shape.id, undefined, grant)
    assertActiveProject(editor, grant.projectId)
    await ensureCanvasSaved()
  } catch {
    emitDiagnosticsEvent(
      producer.build(
        'agent.publication.failed',
        undefined,
        '专业 Agent 成果呈现未确认',
        {
          projectId: grant.projectId,
          nodeId: grant.nodeId,
          taskId: grant.taskId,
          traceId: grant.traceId,
          spanId: grant.spanId
        },
        { status: 'failed', attributes: { phase: 'publication' } }
      )
    )
  }
}
function currentIntent(editor: Editor, file: ProjectFile): string {
  return canonicalFlowJson(
    semanticProjectPayload({
      ...file,
      ...deriveGraph(editor),
      tldrawSnapshot: editor.store.getStoreSnapshot('document')
    })
  )
}
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
export async function canvasSemanticRevision(editor: Editor, file: ProjectFile): Promise<string> {
  return sha256(currentIntent(editor, file))
}

/** Fail closed before the public executor can observe a stale or accidentally widened packet.
 * Main still owns authorization and revalidation of the immutable task receipt at admission. */
async function verifyProjectedGrant(grant: FlowCommandGrant, saved: ProjectFile): Promise<void> {
  for (const input of grant.inputs) {
    for (const [index, version] of input.versions.entries()) {
      const source = input.sources?.[index]
      if (!('projection' in version) || !source)
        throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
      const { edgeId, contentHash, bytes } = version.projection
      const edge = saved.edges.find((candidate) => candidate.id === edgeId)
      if (
        !edge ||
        edge.to.nodeId !== grant.command.targetNodeId ||
        edge.to.portId !== input.targetPortId ||
        edge.from.nodeId !== source.nodeId ||
        edge.from.portId !== source.portId
      )
        throw new Error('FLOW_INPUT_EDGE_BINDING_INVALID')
      if (
        new TextEncoder().encode(JSON.stringify(version.value)).byteLength !== bytes ||
        (await sha256(canonicalFlowJson(version.value))) !== contentHash
      )
        throw new Error('FLOW_INPUT_PLAN_PROJECTION_MISMATCH')
    }
  }
  // A forged value, hash and byte count can agree with each other. Only a separate
  // lookup of the persisted main-process receipt can bind them to this delivery.
  const resumeDigest = grant.compositeResume
    ? await sha256(canonicalFlowJson(grant.compositeResume))
    : undefined
  const digest = await sha256(effectiveInputGrantPayload(grant, resumeDigest))
  const { projectId, commandId } = grant.command
  const receipt = data(await window.api.lookupFlowCommand({ projectId, commandId }))
  if (!effectiveInputGrantMatches(receipt, grant, digest, resumeDigest))
    throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
}

/** Used by desktop Agent tools; ordinary node business behavior remains in executeNodeOnce. */
export function runFlowNodeCommand(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  command: NodeExecuteCommand
): Promise<FlowCommandReceipt> {
  const key = JSON.stringify([projectId, command.commandId])
  const intent = canonicalFlowJson(nodeCommandBusinessIntent(command))
  const previous = active.get(key)
  if (previous) {
    if (previous.intent !== intent) return Promise.reject(new Error('FLOW_COMMAND_CONFLICT'))
    return previous.promise
  }
  const promise = execute(editor, projectId, providers, command).finally(() => active.delete(key))
  active.set(key, { intent, promise })
  return promise
}
async function execute(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  command: NodeExecuteCommand
): Promise<FlowCommandReceipt> {
  if (command.projectId !== projectId) throw new Error('FLOW_PROJECT_CONFLICT')
  assertActiveProject(editor, projectId)
  await ensureCanvasSaved()
  // A lost prepare response is not retried; lookup/timeout/startup recovery retain the original intent.
  // Main deduplication precedes live revision checks: completed/unknown intents remain readable after edits.
  const prepared = data(await window.api.prepareFlowCommand(command))
  if (prepared.state !== 'ready') return prepared.receipt
  const { grant } = prepared
  return runPreparedFlowNodeCommand(editor, projectId, providers, grant)
}
export async function runPreparedFlowNodeCommand(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  grant: FlowCommandGrant
): Promise<FlowCommandReceipt> {
  let file: ProjectFile | null = null
  try {
    if (grant.command.projectId !== projectId) throw new Error('FLOW_PROJECT_CONFLICT')
    assertActiveProject(editor, projectId)
    file = data(await window.api.openProject(projectId))
    if (!file) throw new Error('FLOW_PROJECT_MISSING')
  } catch {
    const lease = {
      projectId: grant.command.projectId,
      commandId: grant.command.commandId,
      leaseId: grant.leaseId
    }
    const aborted = await window.api.abortUnstartedFlowCommand(lease).catch(() => null)
    if (aborted?.ok) return aborted.data
    return data(await window.api.markFlowCommandUnknown(lease))
  }
  return finishGrant(editor, projectId, providers, grant, file)
}
async function finishGrant(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  grant: FlowCommandGrant,
  file: ProjectFile
): Promise<FlowCommandReceipt> {
  const command = grant.command
  const lookup = { projectId, commandId: command.commandId }
  const lease = { ...lookup, leaseId: grant.leaseId }
  try {
    await executeFlowCommandGrant(editor, projectId, providers, grant, file)
    const record = readNodeRunRecord(
      editor.getShape<NodeCardShape>(command.targetNodeId as TLShapeId)?.meta.nodeRun
    )
    if (record?.runId !== grant.runId)
      return data(await window.api.abortUnstartedFlowCommand(lease))
    assertActiveProject(editor, projectId)
    await ensureCanvasSaved()
    return data(await window.api.commitFlowCommand(lookup))
  } catch {
    const aborted = await window.api.abortUnstartedFlowCommand(lease).catch(() => null)
    if (aborted?.ok) return aborted.data
    // Preserve pending/unknown. Even a successful commit can lose its transport response.
    return data(await window.api.markFlowCommandUnknown(lease))
  }
}

/** Separate execution stage enables saved-run reconciliation without repeating business work. */
export async function executeFlowCommandGrant(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  grant: FlowCommandGrant,
  saved: ProjectFile
): Promise<void> {
  grant = freeze(structuredClone(grant))
  if (grant.command.projectId !== projectId) throw new Error('FLOW_PROJECT_CONFLICT')
  // Recheck the scoped adapter before handing any granted input to the regular canvas
  // executor. Its physical list input must never become a media-library read grant.
  const carrier = saved.nodes.find((node) => node.id === grant.command.targetNodeId)
  if (carrier && isFlowLocalMediaNode(carrier.type)) {
    const adapter = flowLocalMediaTarget(carrier)
    if (!adapter || carrier.contractVersion !== grant.command.contractVersion)
      throw new Error('FLOW_CONTRACT_MISMATCH')
    if ([...grant.command.inputs, ...grant.inputs].some((entry) => !adapter.inputs.includes(entry.targetPortId)))
      throw new Error('FLOW_INPUT_CONTRACT_INVALID')
  }
  if (grant.humanTaskInputManifest && (
    grant.command.effectiveInputPlanHash ||
    !grant.command.scopedHumanTask ||
    !grant.command.parentCoordinatorTaskId ||
    grant.humanTaskInputManifest.stageKey !== grant.command.targetNodeId
  )) throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
  if (
    grant.command.effectiveInputPlanHash ||
    grant.leaseId.startsWith(SCOPED_LEASE_PREFIX) ||
    grant.inputs.some((input) => input.versions.some((version) => 'projection' in version))
  ) {
    if (!grant.command.effectiveInputPlanHash) throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    await verifyProjectedGrant(grant, saved)
  }
  const expected = currentIntent(editor, saved)
  // Hash the exact string compared below; both live checks across admission remain mandatory.
  if ((await sha256(expected)) !== grant.command.expectedSemanticRevision)
    throw new Error('FLOW_REVISION_CONFLICT')
  await runNodeManually(editor, projectId, providers, grant.command.targetNodeId as TLShapeId, {
    grant,
    beforeExecutor: async () => {
      assertActiveProject(editor, projectId)
      if (currentIntent(editor, saved) !== expected) throw new Error('FLOW_REVISION_CONFLICT')
      data(
        await window.api.checkFlowCommand({
          projectId,
          commandId: grant.command.commandId,
          leaseId: grant.leaseId
        })
      )
      assertActiveProject(editor, projectId)
      // No await after this live check: the next executor receives exactly the admitted snapshot.
      if (currentIntent(editor, saved) !== expected) throw new Error('FLOW_REVISION_CONFLICT')
    }
  })
}

/** Read/commit an already saved run only. Never falls back to execute or prepare. */
export async function reconcileFlowNodeCommand(input: {
  projectId: string
  commandId: string
}): Promise<FlowCommandReceipt> {
  const receipt = data(await window.api.lookupFlowCommand(input))
  if (receipt.state !== 'pending' && receipt.state !== 'unknown') return receipt
  const committed = await window.api.commitFlowCommand(input)
  return committed.ok ? committed.data : receipt
}
