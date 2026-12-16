import { createHash } from 'node:crypto'
import type { FlowAssetValue } from '../../shared/agent-flow/assets'
import type { NodeExecuteCommand } from '../../shared/agent-flow/commands'
import {
  buildEffectiveInputPlan,
  effectiveInputPlanReceipt,
  effectiveInputScopeHash,
  projectEffectiveInputValue,
  type BuildEffectiveInputPlan,
  type EffectiveInputConsumer,
  type EffectiveInputDelivery,
  type EffectiveInputGrant,
  type EffectiveInputPlan,
  type EffectiveInputEntryReceipt,
  type EffectiveInputSelector
} from '../../shared/agent-flow/effective-input-plan'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import {
  HostedEffectiveInputPlanReceiptSchema,
  type HostedEffectiveInputPlanReceipt
} from '../../shared/agent-flow/host-effective-input-contract'
export type { HostedEffectiveInputPlanReceipt } from '../../shared/agent-flow/host-effective-input-contract'

type Endpoint = Readonly<{ nodeId: string; portId: string }>
export interface HostInputEdge {
  id: string
  from: Endpoint
  to: Endpoint
}

export type HostStageReceiver =
  | {
      kind: 'specialist'
      stageNodeId: string
      allowedToolNodeIds: readonly string[]
      ownedTools: readonly { nodeId: string; ownerNodeId: string }[]
      businessNodeIds: readonly string[]
    }
  | { kind: 'capability' | 'human'; stageNodeId: string }

function fail(code: string): never {
  throw new AgentRuntimeError(code, 'effective-input-plan')
}

function authorizedTargetIds(receiver: HostStageReceiver): string[] {
  if (receiver.kind !== 'specialist') return [receiver.stageNodeId]
  const allowed = [...new Set(receiver.allowedToolNodeIds)]
  const business = new Set(receiver.businessNodeIds)
  if (allowed.length !== receiver.allowedToolNodeIds.length || allowed.some((nodeId) => {
    const owners = receiver.ownedTools.filter((tool) => tool.nodeId === nodeId)
    return nodeId === receiver.stageNodeId || business.has(nodeId) ||
      owners.length !== 1 || owners[0].ownerNodeId !== receiver.stageNodeId
  })) fail('FLOW_INPUT_TOOL_SCOPE_INVALID')
  return allowed
}

function edgeKey(edge: Pick<HostInputEdge, 'from' | 'to'>): string {
  return canonicalFlowJson([edge.from.nodeId, edge.from.portId, edge.to.nodeId, edge.to.portId])
}

/**
 * Pair real canvas edges with already satisfied graph edges, separately by actual receiver.
 * An agent's direct-input selectors can narrow only its own edges, not its tools' edges.
 * Unknown canvas-only edges are never implicitly made active here.
 */
export function routedInputEdgeIdsByReceiver(input: {
  canvasEdges: readonly HostInputEdge[]
  satisfiedGraphEdges: readonly Pick<HostInputEdge, 'from' | 'to'>[]
  receiverNodeIds: readonly string[]
  receiverEdgeFilters?: ReadonlyMap<string, ReadonlySet<string>>
}): Map<string, string[]> {
  const result = new Map(input.receiverNodeIds.map((id) => [id, [] as string[]]))
  const allowed = new Set(input.satisfiedGraphEdges.map(edgeKey))
  const seen = new Set<string>()
  for (const edge of input.canvasEdges) {
    const ids = result.get(edge.to.nodeId)
    if (!ids || !allowed.has(edgeKey(edge))) continue
    const filter = input.receiverEdgeFilters?.get(edge.to.nodeId)
    if (!filter || filter.has(edge.id)) {
      const key = edgeKey(edge)
      if (seen.has(key)) fail('FLOW_INPUT_BINDING_AMBIGUOUS')
      seen.add(key)
      ids.push(edge.id)
    }
  }
  return result
}

type SelectorAuthority = Pick<
  EffectiveInputSelector, 'consumer' | 'sourceStageKey' | 'sourcePortId' | 'path'
>

export interface HostedInputBinding extends SelectorAuthority {
  /** Logical canvas node publishing this stage output; a tool may physically own the version. */
  sourceNodeId: string
  targetNodeId: string
  targetPortId?: string
  /** Required for tools and humans. Only explicit fixed-order model context may be edge-less. */
  edgeId?: string
  deliveryId: string
  sourceRound: number
  ref: EffectiveInputGrant['ref']
}

export interface HostedInputDelivery extends EffectiveInputDelivery {
  sourceNodeId: string
}

export interface BuildHostedEffectiveInputPlan
  extends Omit<BuildEffectiveInputPlan, 'grants' | 'deliveries'> {
  mode: 'graph' | 'fixed-order' | 'standalone'
  receiver: HostStageReceiver
  canvasEdges: readonly HostInputEdge[]
  /** Main-computed exact satisfied edge IDs, not an IPC parameter. */
  admittedEdgeIds: readonly string[]
  /** Fixed inputs independently authorized by the saved graph/definition. */
  authorizedBindings: readonly HostedInputBinding[]
  /** Already verified accepted output versions for this exact run/stage/round. */
  deliveries: readonly HostedInputDelivery[]
}

export function hostEffectiveInputPlanHash(
  hosted: Omit<HostedEffectiveInputPlanReceipt, 'hash'>
): string {
  return 'sha256:' + createHash('sha256').update(canonicalFlowJson([
    hosted.receipt, hosted.bindings, hosted.targetNodeIds, hosted.material ?? null
  ])).digest('hex')
}

function authorityKey(binding: SelectorAuthority): string {
  return canonicalFlowJson([
    binding.consumer, binding.sourceStageKey, binding.sourcePortId, binding.path
  ])
}

function assertReceiver(
  receiver: HostStageReceiver,
  consumer: EffectiveInputConsumer,
  targets: readonly string[]
): void {
  const matches = consumer.kind === 'model'
    ? receiver.kind === 'specialist'
    : consumer.kind === 'human'
      ? receiver.kind === 'human' && consumer.nodeId === receiver.stageNodeId
      : receiver.kind !== 'human' && targets.includes(consumer.nodeId)
  if (!matches) fail('FLOW_INPUT_RECEIVER_SCOPE_INVALID')
}

/**
 * Main-only adapter. A selector requests a view; execution authority comes from both
 * the admitted receiver routes and a pinned/version-verified, adopted stage output.
 */
export function buildHostedEffectiveInputPlan(input: BuildHostedEffectiveInputPlan): {
  plan: EffectiveInputPlan
  hosted: HostedEffectiveInputPlanReceipt
} {
  const targetNodeIds = authorizedTargetIds(input.receiver)
  const scopeHash = effectiveInputScopeHash(input.scope)
  const admitted = new Set(input.admittedEdgeIds)
  const canvas = new Map(input.canvasEdges.map((edge) => [edge.id, edge]))
  if (canvas.size !== input.canvasEdges.length) fail('FLOW_INPUT_EDGE_ID_CONFLICT')
  for (const id of admitted) if (!canvas.has(id)) fail('FLOW_INPUT_EDGE_BINDING_INVALID')

  const grants: EffectiveInputGrant[] = []
  const accepted: HostedInputDelivery[] = []
  const boundBySelector = new Map<string, HostedInputBinding>()
  for (const selector of input.selectors) {
    assertReceiver(input.receiver, selector.consumer, targetNodeIds)
    const key = authorityKey(selector)
    if (boundBySelector.has(key)) continue
    const matches = input.authorizedBindings.filter((item) => authorityKey(item) === key)
    if (matches.length > 1) fail('FLOW_INPUT_BINDING_AMBIGUOUS')
    const bound = matches[0]
    if (!bound) continue

    const expectedTarget = selector.consumer.kind === 'model'
      ? input.receiver.stageNodeId
      : selector.consumer.nodeId
    const expectedPort = selector.consumer.kind === 'model'
      ? bound.targetPortId
      : selector.consumer.targetPortId
    if (bound.targetNodeId !== expectedTarget || bound.targetPortId !== expectedPort)
      fail('FLOW_INPUT_RECEIVER_SCOPE_INVALID')
    if (bound.edgeId) {
      const edge = canvas.get(bound.edgeId)
      if (!edge || !expectedPort || edgeKey(edge) !== edgeKey({
        from: { nodeId: bound.sourceNodeId, portId: selector.sourcePortId },
        to: { nodeId: expectedTarget, portId: expectedPort }
      })) fail('FLOW_INPUT_EDGE_BINDING_INVALID')
      if (!admitted.has(bound.edgeId)) continue
    } else if (input.mode !== 'fixed-order' || selector.consumer.kind !== 'model' || bound.targetPortId) {
      fail('FLOW_INPUT_EDGE_BINDING_REQUIRED')
    }

    const current = input.deliveries.filter((delivery) =>
      delivery.projectId === input.scope.projectId &&
      delivery.runId === input.scope.runId &&
      delivery.sourceStageKey === selector.sourceStageKey &&
      delivery.sourcePortId === selector.sourcePortId &&
      delivery.sourceNodeId === bound.sourceNodeId &&
      delivery.deliveryId === bound.deliveryId &&
      delivery.round === bound.sourceRound &&
      canonicalFlowJson(delivery.ref) === canonicalFlowJson(bound.ref)
    )
    if (current.length > 1) fail('FLOW_INPUT_DELIVERY_AMBIGUOUS')
    if (!current.length) continue
    boundBySelector.set(key, bound)
    grants.push({
      scopeHash,
      consumer: selector.consumer,
      sourceStageKey: selector.sourceStageKey,
      sourcePortId: selector.sourcePortId,
      path: selector.path,
      deliveryId: bound.deliveryId,
      sourceRound: bound.sourceRound,
      ref: bound.ref
    })
    if (!accepted.includes(current[0])) accepted.push(current[0])
  }
  const plan = buildEffectiveInputPlan({
    scope: input.scope,
    selectors: input.selectors,
    grants,
    deliveries: accepted,
    slots: input.slots,
    budgetBytes: input.budgetBytes
  })
  const receipt = effectiveInputPlanReceipt(plan)
  const bindings = receipt.entries.map((entry, entryIndex) => {
    const bound = boundBySelector.get(authorityKey(entry))
    if (!bound) fail('FLOW_INPUT_EDGE_BINDING_INVALID')
    return {
      entryIndex,
      sourceNodeId: bound.sourceNodeId,
      targetNodeId: bound.targetNodeId,
      ...(bound.edgeId ? { edgeId: bound.edgeId } : {}),
      ...(bound.targetPortId ? { targetPortId: bound.targetPortId } : {})
    }
  })
  const unsigned = { receipt, bindings, targetNodeIds }
  return { plan, hosted: HostedEffectiveInputPlanReceiptSchema.parse({ ...unsigned, hash: hostEffectiveInputPlanHash(unsigned) }) }
}

function assertHostedInputIntegrity(hosted: HostedEffectiveInputPlanReceipt): void {
  if (hosted.hash !== hostEffectiveInputPlanHash(hosted) ||
      hosted.receipt.scopeHash !== effectiveInputScopeHash(hosted.receipt.scope) ||
      hosted.bindings.length !== hosted.receipt.entries.length ||
      hosted.bindings.some((binding, index) => binding.entryIndex !== index))
    fail('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
  if (hosted.receipt.blocking) fail('AGENT_EFFECTIVE_INPUT_BLOCKED')
}

export function reprojectHostedInputEntry(
  entry: EffectiveInputEntryReceipt,
  source: FlowAssetValue
): EffectiveInputPlan['entries'][number]['value'] {
  const projected = projectEffectiveInputValue(source, entry)
  if ('code' in projected || projected.contentHash !== entry.contentHash ||
      projected.bytes !== entry.bytes)
    fail('FLOW_INPUT_PLAN_PROJECTION_MISMATCH')
  return projected.value
}

/**
 * Rebuild only the previously authorized projections after a restart/continuation.
 * Load immutable versions by full reference, never by latest canvas output.
 */
export function readHostedInputProjections(
  hosted: HostedEffectiveInputPlanReceipt,
  expected: { projectId: string; runId: string; taskId: string; definitionRevision: string },
  resolve: (ref: EffectiveInputGrant['ref']) => FlowAssetValue,
  include: (entry: EffectiveInputEntryReceipt) => boolean = () => true
): Array<{ index: number; entry: EffectiveInputPlan['entries'][number] }> {
  assertHostedInputIntegrity(hosted)
  const scope = hosted.receipt.scope
  if (scope.projectId !== expected.projectId ||
      scope.runId !== expected.runId ||
      scope.taskId !== expected.taskId ||
      scope.definitionRevision !== expected.definitionRevision)
    fail('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH')
  const cached = new Map<string, FlowAssetValue>()
  return hosted.receipt.entries.flatMap((entry, index) => {
    if (!include(entry)) return []
    const key = canonicalFlowJson(entry.ref)
    let source = cached.get(key)
    if (!source) {
      source = resolve(entry.ref)
      cached.set(key, source)
    }
    return [{ index, entry: { ...entry, value: reprojectHostedInputEntry(entry, source) } }]
  })
}

export function restoreHostedEffectiveInputPlan(
  hosted: HostedEffectiveInputPlanReceipt,
  expected: { projectId: string; runId: string; taskId: string; definitionRevision: string },
  resolve: (ref: EffectiveInputGrant['ref']) => FlowAssetValue
): EffectiveInputPlan {
  const entries = readHostedInputProjections(hosted, expected, resolve).map((item) => item.entry)
  return { ...hosted.receipt, entries }
}

/** Build fixed command refs in exactly the order selected by the trusted compiler. */
export function hostedCommandInputs(
  hosted: HostedEffectiveInputPlanReceipt,
  targetNodeId: string
): { inputs: NodeExecuteCommand['inputs']; routedInputEdgeIds: string[] } {
  assertHostedInputIntegrity(hosted)
  if (!hosted.targetNodeIds.includes(targetNodeId)) fail('FLOW_INPUT_RECEIVER_SCOPE_INVALID')
  const inputs = new Map<string, EffectiveInputGrant['ref'][]>()
  const edgeIds = new Set<string>()
  for (const [index, entry] of hosted.receipt.entries.entries()) {
    const binding = hosted.bindings[index]
    if (!binding || binding.entryIndex !== index) fail('FLOW_INPUT_EDGE_BINDING_INVALID')
    const consumer = entry.consumer
    if (consumer.kind === 'model') continue
    if (!binding.edgeId || binding.targetNodeId !== consumer.nodeId ||
        binding.targetPortId !== consumer.targetPortId ||
        !hosted.targetNodeIds.includes(consumer.nodeId))
      fail('FLOW_INPUT_EDGE_BINDING_INVALID')
    if (consumer.nodeId !== targetNodeId ||
        (hosted.material?.targetNodeId === targetNodeId &&
         hosted.material.targetPortId === consumer.targetPortId)) continue
    const refs = inputs.get(consumer.targetPortId) ?? []
    refs.push(entry.ref)
    inputs.set(consumer.targetPortId, refs)
    edgeIds.add(binding.edgeId)
  }
  return {
    inputs: [...inputs.entries()].map(([targetPortId, assets]) => ({ targetPortId, assets })),
    routedInputEdgeIds: [...edgeIds]
  }
}
