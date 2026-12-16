import type { ContractInputInjection, ContractInputMap, NodeValuePacket } from '../engine/inputs'
import type { FlowCommandGrant, FlowCommandReceipt, NodeExecuteCommand } from './commands'
import { canonicalFlowJson } from './semantic-revision'

/** Diagnostics may change on retry; the plan, route, and within-port ordering may not. */
export function nodeCommandBusinessIntent(command: NodeExecuteCommand): object {
  const { traceId: _traceId, spanId: _spanId, ...intent } = command
  void _traceId
  void _spanId
  return {
    ...intent,
    inputs: [...command.inputs].sort((a, b) => a.targetPortId.localeCompare(b.targetPortId))
  }
}

/** A stripped plan must not turn the same lease into a legacy, raw-input command. */
export const SCOPED_LEASE_PREFIX = 'scoped:'

/**
 * This is the exact delivery, not the more permissive retry identity above. Include the
 * actual values as well as their asserted hashes, sizes, ordered routes and physical refs.
 * The host and renderer hash independently; this string never crosses IPC or enters logs.
 */
export function effectiveInputGrantPayload(grant: FlowCommandGrant, resumeDigest?: string): string {
  const { compositeResume: _resume, ...delivery } = grant
  void _resume
  return canonicalFlowJson({ protocol: 'scoped-v2', delivery, resumeDigest })
}

export function effectiveInputGrantMatches(
  receipt: FlowCommandReceipt,
  grant: FlowCommandGrant,
  digest: string,
  resumeDigest?: string,
  state: FlowCommandReceipt['state'] = 'pending'
): boolean {
  const { command } = grant
  return (
    grant.leaseId.startsWith(SCOPED_LEASE_PREFIX) &&
    !!command.effectiveInputPlanHash &&
    receipt.state === state &&
    receipt.projectId === command.projectId &&
    receipt.commandId === command.commandId &&
    receipt.taskId === command.taskId &&
    receipt.targetNodeId === command.targetNodeId &&
    receipt.runId === grant.runId &&
    receipt.effectiveInputPlanHash === command.effectiveInputPlanHash &&
    receipt.effectiveInputGrantDigest === digest &&
    receipt.effectiveInputResumeDigest === resumeDigest &&
    canonicalFlowJson(receipt.inputs) === canonicalFlowJson(command.inputs)
  )
}

/**
 * The executor and the ledger reconstruct the same packets. A physical asset ref identifies
 * the immutable bytes; source identifies the logical canvas edge. They need not be the same.
 * Never fall back to a physical carrier or an unprojected value for an opt-in scoped grant.
 */
export function commandInputInjections(
  { command, inputs, runId }: Pick<FlowCommandGrant, 'command' | 'inputs' | 'runId'>,
  materialCreatedAt = 0
): ContractInputInjection[] {
  const scoped = command.effectiveInputPlanHash !== undefined
  const material = command.contextMaterial
  const injections: ContractInputInjection[] = []
  const edgeIds = new Set<string>()
  const ports = new Set<string>()
  if (scoped && command.inputs.length !== inputs.length)
    throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
  for (const input of inputs) {
    const fixed = command.inputs.find((group) => group.targetPortId === input.targetPortId)
    if (
      scoped &&
      (!fixed ||
        ports.has(input.targetPortId) ||
        input.targetPortId === material?.targetPortId ||
        fixed.assets.length !== input.versions.length ||
        input.sources?.length !== input.versions.length)
    )
      throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    ports.add(input.targetPortId)
    for (const [index, version] of input.versions.entries()) {
      const source = input.sources?.[index]
      if (scoped) {
        if (
          !source ||
          !('projection' in version) ||
          !version.projection.edgeId ||
          canonicalFlowJson(version.ref) !== canonicalFlowJson(fixed!.assets[index])
        )
          throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
        edgeIds.add(version.projection.edgeId)
      } else if ('projection' in version) throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
      injections.push({
        portId: input.targetPortId,
        packet: {
          type: version.value.kind,
          value: version.value,
          ...(version.value.kind === 'json' ? { schema: { id: 'json.any', version: 1 } } : {}),
          source: {
            nodeId: source?.nodeId ?? version.ref.sourceNodeId,
            portId: source?.portId ?? version.ref.sourcePortId,
            runId,
            assetId: version.ref.assetId,
            versionId: version.ref.versionId
          },
          createdAt: version.createdAt
        }
      })
    }
  }
  if (
    scoped &&
    (!command.routedInputEdgeIds ||
      command.routedInputEdgeIds.length !== edgeIds.size ||
      new Set(command.routedInputEdgeIds).size !== edgeIds.size ||
      command.routedInputEdgeIds.some((edgeId) => !edgeIds.has(edgeId)))
  )
    throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
  if (material) {
    injections.push({
      portId: material.targetPortId,
      packet: {
        type: 'text',
        value: { kind: 'text', text: material.text },
        source: { nodeId: 'human:context', portId: 'out-text', runId },
        createdAt: materialCreatedAt
      }
    })
  }
  return injections
}

export function commandInputMap(
  grant: Pick<FlowCommandGrant, 'command' | 'inputs' | 'runId'>
): ContractInputMap {
  const map = new Map<string, NodeValuePacket[]>()
  for (const { portId, packet } of commandInputInjections(grant)) {
    const packets = map.get(portId) ?? []
    packets.push(packet)
    map.set(portId, packets)
  }
  return map
}

export function packetInputSources(
  inputs: ContractInputMap
): Record<string, Array<Omit<NodeValuePacket['source'], 'runId'>>> {
  return Object.fromEntries(
    Array.from(inputs.entries()).map(([portId, packets]) => [
      portId,
      packets.map(({ source }) => ({
        nodeId: source.nodeId,
        portId: source.portId,
        ...(source.assetId ? { assetId: source.assetId } : {}),
        ...(source.versionId ? { versionId: source.versionId } : {})
      }))
    ])
  )
}
