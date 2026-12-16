import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import type { FlowAssetValue, FlowAssetVersion } from '../../shared/agent-flow/assets'
import {
  FlowCommandError,
  type FlowCommandGrant,
  type FlowCommandProjection,
  type NodeExecuteCommand
} from '../../shared/agent-flow/commands'
import {
  projectEffectiveInputValue,
  type EffectiveInputValue
} from '../../shared/agent-flow/effective-input-plan'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { HostedEffectiveInputPlanReceiptSchema } from '../../shared/agent-flow/host-effective-input-contract'
import { portCompatible } from '../../shared/port-compatibility'
import { validateNodeSchema } from '../../shared/node-schemas'
import {
  hostedCommandInputs,
  reprojectHostedInputEntry,
  type HostedEffectiveInputPlanReceipt
} from './host-effective-input-plan'
import type { FlowAssetStore } from './asset-store'
import type { CoordinationRun } from './coordination-store'
import type { AgentTaskSnapshot } from '../../shared/agent-flow/runtime-contracts'

function reject(code = 'FLOW_INPUT_PLAN_INTEGRITY_INVALID'): never {
  throw new FlowCommandError(code, 'effective-input')
}

type WithPlan = { effectiveInputPlan?: HostedEffectiveInputPlanReceipt }
type StoredRun = Omit<CoordinationRun, 'children'> & {
  children: Array<CoordinationRun['children'][number] & WithPlan>
}

function groupsKey(groups: NodeExecuteCommand['inputs']): string {
  return canonicalFlowJson([...groups].sort((a, b) => a.targetPortId.localeCompare(b.targetPortId)))
}

/**
 * Resolve a host-only receipt by immutable task identity. Neither a client-provided hash nor
 * a current canvas value is a grant. An old unknown command settles against its own stored
 * task, never a newly active task or the latest delivery for a stage.
 */
export function readCommandInputPlan(
  db: Database.Database,
  project: ProjectFile,
  command: NodeExecuteCommand,
  settlement = false
): HostedEffectiveInputPlanReceipt | undefined {
  try {
    const { projectId, taskId, agentNodeId, targetNodeId, effectiveInputPlanHash } = command
    const task = db
      .prepare(
        'SELECT agent_node_id, snapshot_json, state FROM flow_agent_tasks WHERE project_id=? AND task_id=?'
      )
      .get(projectId, taskId) as
      { agent_node_id: string; snapshot_json: string; state: string } | undefined
    const snapshot = task
      ? (JSON.parse(task.snapshot_json) as AgentTaskSnapshot & WithPlan)
      : undefined
    const owner = (node: string): string | undefined =>
      (
        db
          .prepare('SELECT task_id FROM flow_coordination_scope WHERE project_id=? AND node_id=?')
          .get(projectId, node) as { task_id: string } | undefined
      )?.task_id
    const currentOwner = settlement ? undefined : owner(agentNodeId)
    const parentId = snapshot?.coordinatorTaskId ?? command.parentCoordinatorTaskId ?? currentOwner
    const row =
      parentId &&
      (db
        .prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
        .get(projectId, parentId) as { body_json: string } | undefined)
    const run = row ? (JSON.parse(row.body_json) as StoredRun) : undefined
    const children = run?.children?.filter((child) => child.taskId === taskId) ?? []
    const child = children.length === 1 ? (children[0] as StoredRun['children'][number]) : undefined
    // A worker must have its own immutable receipt. A sibling's or a parent's plan cannot
    // upgrade/downgrade it. Direct graph capabilities and human stages have only a child row.
    const hosted = snapshot ? snapshot.effectiveInputPlan : child?.effectiveInputPlan
    if (!effectiveInputPlanHash && hosted === undefined) {
      if (children.some((entry: WithPlan) => entry.effectiveInputPlan !== undefined)) reject()
      if (
        !settlement &&
        currentOwner &&
        (parentId !== currentOwner ||
          run?.children?.some(
            (entry: StoredRun['children'][number]) =>
              (entry.nodeId === agentNodeId || entry.nodeId === targetNodeId) &&
              entry.effectiveInputPlan !== undefined
          ))
      )
        reject()
      if (
        !settlement &&
        !snapshot &&
        db
          .prepare(
            "SELECT 1 FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND state IN ('ready','running','waiting','blocked') AND json_type(snapshot_json,'$.effectiveInputPlan') IS NOT NULL"
          )
          .get(projectId, agentNodeId)
      )
        reject()
      return undefined
    }
    if (!hosted || !effectiveInputPlanHash || hosted.hash !== effectiveInputPlanHash) reject()
    const { scope, budget } = HostedEffectiveInputPlanReceiptSchema.parse(hosted).receipt
    if (
      hosted.receipt.schemaVersion !== 2 ||
      hosted.receipt.blocking ||
      budget.exceeded ||
      scope.projectId !== projectId ||
      scope.taskId !== taskId ||
      scope.runId !== (parentId ?? taskId) ||
      scope.definitionRevision !== command.expectedSemanticRevision
    )
      reject()
    if (snapshot) {
      const target = snapshot.targets.find((entry) => entry.nodeId === targetNodeId)
      if (
        task!.agent_node_id !== agentNodeId ||
        snapshot.projectId !== projectId ||
        snapshot.agentNodeId !== agentNodeId ||
        snapshot.taskId !== taskId ||
        snapshot.semanticRevision !== command.expectedSemanticRevision ||
        snapshot.coordinatorTaskId !== parentId ||
        (command.parentCoordinatorTaskId !== undefined &&
          command.parentCoordinatorTaskId !== parentId) ||
        !target ||
        target.contractVersion !== command.contractVersion ||
        groupsKey(target.inputs) !== groupsKey(command.inputs) ||
        (!settlement && ['completed', 'cancelled', 'failed'].includes(task!.state))
      )
        reject()
    } else if (
      !parentId ||
      !run ||
      command.parentCoordinatorTaskId !== parentId ||
      run.nodeId !== agentNodeId
    )
      reject()
    if (
      parentId &&
      (!run ||
        !child ||
        run.taskId !== parentId ||
        run.projectId !== projectId ||
        child.nodeId !== (snapshot ? agentNodeId : targetNodeId) ||
        (child.round !== undefined && child.round !== scope.round) ||
        (!settlement &&
          (currentOwner !== parentId ||
            owner(targetNodeId) !== parentId ||
            ['completed', 'cancelled', 'failed'].includes(run.state) ||
            ['completed', 'cancelled', 'failed'].includes(child.state))))
    )
      reject()

    if (child && run?.config?.executionMode === 'graph' && scope.stageKey !== child.nodeId)
      reject('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH')
    if (
      child &&
      run?.config?.executionMode === 'fixed-order' &&
      !run.config.stages?.some(
        (stage) => stage.nodeId === child.nodeId && stage.stageKey === scope.stageKey
      )
    )
      reject('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH')
    const expected = hostedCommandInputs(hosted, targetNodeId)
    if (
      groupsKey(command.inputs) !== groupsKey(expected.inputs) ||
      !command.routedInputEdgeIds ||
      canonicalFlowJson(command.routedInputEdgeIds) !==
        canonicalFlowJson(expected.routedInputEdgeIds)
    )
      reject()

    const target = project.nodes.find((node) => node.id === targetNodeId)
    const human = command.scopedHumanTask === true
    if (!target || (human && target.type !== 'human-task')) reject()
    for (const [index, entry] of hosted.receipt.entries.entries()) {
      if (entry.consumer.kind === 'model' || entry.consumer.nodeId !== targetNodeId) continue
      const binding = hosted.bindings[index]
      const matches = project.edges.filter((edge) => edge.id === binding.edgeId)
      if (
        matches.length !== 1 ||
        entry.consumer.kind !== (human ? 'human' : 'tool') ||
        matches[0].from.nodeId !== binding.sourceNodeId ||
        matches[0].from.portId !== entry.sourcePortId ||
        matches[0].to.nodeId !== targetNodeId ||
        matches[0].to.portId !== entry.consumer.targetPortId
      )
        reject('FLOW_INPUT_EDGE_BINDING_INVALID')
    }
    const material = hosted.material?.targetNodeId === targetNodeId ? hosted.material : undefined
    if (material || command.contextMaterial) {
      const provided = command.contextMaterial
      const port = target.ports.find(
        (port) => port.dir === 'in' && port.id === material?.targetPortId
      )
      if (
        !material ||
        !provided ||
        !port ||
        provided.targetPortId !== material.targetPortId ||
        !portCompatible('text', port.type)
      )
        reject()
      const retainedBytes = hosted.receipt.entries.reduce((total, entry) => {
        const receiver = entry.consumer
        return receiver.kind !== 'model' &&
          receiver.nodeId === targetNodeId &&
          receiver.targetPortId === port.id
          ? total
          : total + entry.bytes
      }, 0)
      if (retainedBytes + material.bytes > budget.limitBytes) reject()
      const projected = projectEffectiveInputValue(
        { kind: 'text', text: provided.text },
        {
          path: '',
          as: 'text',
          consumer: { kind: human ? 'human' : 'tool', nodeId: targetNodeId, targetPortId: port.id }
        }
      )
      if (
        'code' in projected ||
        projected.contentHash !== material.contentHash ||
        projected.bytes !== material.bytes
      )
        reject()
    }
    return hosted
  } catch (error) {
    if (error instanceof FlowCommandError) throw error
    return reject()
  }
}

function hasExecutorValue(value: EffectiveInputValue): value is FlowAssetValue {
  return (
    value.kind === 'text' ||
    value.kind === 'markdown' ||
    value.kind === 'json' ||
    'mediaPath' in value
  )
}

/** Reproject only this receiver's approved values. Do not send raw carrier records, other
 * consumers' entries, or even unselected JSON paths across the renderer grant boundary. */
export function scopedCommandInputs(
  assets: FlowAssetStore,
  project: ProjectFile,
  command: NodeExecuteCommand,
  hosted: HostedEffectiveInputPlanReceipt
): FlowCommandGrant['inputs'] {
  const target = project.nodes.find((node) => node.id === command.targetNodeId)
  if (!target) reject()
  const originals = new Map<string, FlowAssetVersion>()
  const groups = new Map<
    string,
    {
      targetPortId: string
      versions: FlowCommandProjection[]
      sources: Array<{ nodeId: string; portId: string }>
    }
  >()
  for (const [index, entry] of hosted.receipt.entries.entries()) {
    const receiver = entry.consumer
    if (
      receiver.kind === 'model' ||
      receiver.nodeId !== target.id ||
      receiver.targetPortId === command.contextMaterial?.targetPortId
    )
      continue
    const binding = hosted.bindings[index]
    const key = canonicalFlowJson(entry.ref)
    let version = originals.get(key)
    if (!version) {
      version = assets.resolveInputs(command.projectId, [entry.ref])[0]
      originals.set(key, version)
    }
    let value: EffectiveInputValue
    try {
      value = reprojectHostedInputEntry(entry, version.value)
    } catch {
      reject('FLOW_INPUT_PLAN_PROJECTION_MISMATCH')
    }
    if (!hasExecutorValue(value) || !binding.edgeId) reject()
    const port = target.ports.find((item) => item.dir === 'in' && item.id === receiver.targetPortId)
    if (
      !port ||
      !portCompatible(value.kind, port.type) ||
      (value.kind === 'json' &&
        port.type === 'json' &&
        port.schema &&
        !validateNodeSchema(port.schema, value.data).ok)
    )
      reject('FLOW_INPUT_CONTRACT_INVALID')
    if (!groups.has(port.id))
      groups.set(port.id, { targetPortId: port.id, versions: [], sources: [] })
    const group = groups.get(port.id)!
    group.versions.push({
      ref: version.ref,
      createdAt: version.createdAt,
      value,
      projection: {
        edgeId: binding.edgeId,
        contentHash: entry.contentHash,
        bytes: entry.bytes
      }
    })
    group.sources.push({ nodeId: binding.sourceNodeId, portId: entry.sourcePortId })
  }
  return command.inputs.map(({ targetPortId }) => groups.get(targetPortId) ?? reject())
}
