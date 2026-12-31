import { GENERATED_NODE_CONTRACTS } from '../agent-access/generated/node-contracts.generated'
import type { NodePortContract } from '../agent-access/node-contracts'
import { resolveCodePorts } from '../engine/code-ports'
import { speechPorts } from '../engine/speech-ports'
import { parseSpeechConfig } from '../speech'
import { parseStructuredDataConfig } from '../structured-data'
import type { PortDecl } from '../types'
import { COMPOSITE_NODE_CONTRACT_VERSION, type CompositeGraphNode, type CompositeManifest } from './manifest'
import { readCompositeInstanceRef, readCompositeManifest } from './outputs'

const contracts = new Map(GENERATED_NODE_CONTRACTS.map((contract) => [contract.typeId, contract]))

export interface CompositeSnapshotIssue {
  code: 'NODE_CONTRACT_VERSION_UNAVAILABLE' | 'PORT_SNAPSHOT_MISMATCH' | 'PORT_TYPE_UNSUPPORTED'
  path: string
  message: string
  portId?: string
}

export function compositeManifestPorts(manifest: CompositeManifest): { in: PortDecl[]; out: PortDecl[] } {
  const asPort = (
    port: CompositeManifest['inputs'][number] | CompositeManifest['outputs'][number],
    direction: PortDecl['dir']
  ): PortDecl => ({
    id: direction + '-' + port.id,
    dir: direction,
    name: port.label,
    description: port.description || port.label,
    type: port.type,
    required: port.required,
    cardinality: port.cardinality,
    ...(port.type === 'json' ? { schema: port.schemaRef ?? { id: 'json.any', version: 1 } } : {})
  })
  return {
    in: manifest.inputs.map((port) => asPort(port, 'in')),
    out: manifest.outputs.map((port) => asPort(port, 'out'))
  }
}

function asContract(port: PortDecl): NodePortContract {
  return {
    id: port.id,
    dir: port.dir,
    type: port.type,
    cardinality: port.cardinality,
    required: port.required,
    ...(port.dir === 'in' && port.exclusiveGroup ? { exclusiveGroup: port.exclusiveGroup } : {}),
    ...(port.schema ? { schema: port.schema.id + '@' + port.schema.version } : {})
  }
}

export function resolvedCompositeNodePorts(
  node: CompositeGraphNode,
  getCapability?: (id: string, version: string) => CompositeManifest | null
): NodePortContract[] | undefined {
  const config = node.config ?? ''
  if (node.nodeType === 'composite') {
    const ref = readCompositeInstanceRef(config)
    const nested = ref ? getCapability?.(ref.capabilityId, ref.version) : readCompositeManifest(config)
    if (!nested) return undefined // Reference/digest enforcement is the repository resolver's responsibility.
    const ports = compositeManifestPorts(nested)
    return [...ports.in, ...ports.out].map(asContract)
  }
  if (node.nodeType === 'speech' || node.nodeType === 'code') {
    const ports = node.nodeType === 'speech'
      ? speechPorts(parseSpeechConfig(config).backend)
      : resolveCodePorts(config)
    return [...ports.in, ...ports.out].map(asContract)
  }
  const spec = contracts.get(node.nodeType)
  if (!spec) return undefined
  const declared = [...spec.ports.in, ...spec.ports.out]
  if (node.nodeType === 'structured') {
    const schema = parseStructuredDataConfig(config).schema
    return declared.map((port) => port.id === 'out-json'
      ? { ...port, schema: schema.id + '@' + schema.version }
      : port)
  }
  return declared
}

/** One shared admission check for publishing and v2 execution; no renderer or business outputs are evaluated. */
export function verifyCompositeNodeSnapshot(
  node: CompositeGraphNode,
  path: string,
  getCapability?: (id: string, version: string) => CompositeManifest | null,
  options: { allowOmittedSnapshot?: boolean } = {}
): CompositeSnapshotIssue[] {
  const issues: CompositeSnapshotIssue[] = []
  const version = node.nodeType === 'composite'
    ? COMPOSITE_NODE_CONTRACT_VERSION
    : contracts.get(node.nodeType)?.contractVersion
  if (version === undefined || node.contractVersion !== version) {
    issues.push({
      code: 'NODE_CONTRACT_VERSION_UNAVAILABLE',
      path: path + '.contractVersion',
      message: '找不到固定版本的节点执行契约：' + node.nodeType + '@' + node.contractVersion + '；请迁移后重新发布或使用已保留的原版本'
    })
    return issues
  }
  const ports = resolvedCompositeNodePorts(node, getCapability)
  if (!ports) return issues
  const actual = new Map(ports.map((port) => [port.id, port]))
  for (const port of actual.values()) {
    if (port.type === 'iteration' || port.type === 'camera') {
      issues.push({
        code: 'PORT_TYPE_UNSUPPORTED',
        path: path + '.ports',
        message: '固定节点契约的端口暂不支持封装：' + port.id + '（' + port.type + '）',
        portId: port.id
      })
    }
  }
  // Some previously saved v2 instances did not persist any port snapshot. Execution
  // can use the exact resolved contract, not a more permissive/mutated snapshot.
  if (node.ports === undefined && options.allowOmittedSnapshot) return issues
  const seen = new Set<string>()
  for (const [index, port] of (node.ports ?? []).entries()) {
    const authority = actual.get(port.id)
    const schema = port.schemaRef ? port.schemaRef.id + '@' + port.schemaRef.version : undefined
    // Allow a snapshot to declare a narrower cardinality / stronger required guarantee,
    // but never to permit more values or omit a required input in the active contract.
    if (
      seen.has(port.id) || !authority || authority.dir !== port.dir || authority.type !== port.type ||
      authority.schema !== schema ||
      (port.cardinality === 'many' && authority.cardinality === 'one') ||
      (port.dir === 'in' && authority.required && !port.required)
    ) issues.push({
      code: 'PORT_SNAPSHOT_MISMATCH',
      path: path + '.ports[' + index + ']',
      message: '端口快照与固定节点契约不一致：' + port.id,
      portId: port.id
    })
    seen.add(port.id)
  }
  for (const port of actual.values()) {
    if (port.dir === 'in' && port.required && !seen.has(port.id)) issues.push({
      code: 'PORT_SNAPSHOT_MISMATCH',
      path: path + '.ports',
      message: '端口快照缺少固定节点契约的必填输入：' + port.id,
      portId: port.id
    })
  }
  return issues
}

export interface CompositeTreeSnapshotIssue extends CompositeSnapshotIssue {
  /** Outermost offending instance in the root graph, or the root's own node ID. */
  nodeId: string
}

/**
 * Check a frozen dependency closure after budget/reference admission and before the
 * root schedules any child. A broken deep contract must not race an independent job.
 * Legacy v1 is readable/runnable by its own rules; v2 snapshots are never reinterpreted.
 */
export function verifyCompositeSnapshotTree(
  manifest: CompositeManifest,
  resolve: (id: string, version: string) => CompositeManifest | null
): CompositeTreeSnapshotIssue | undefined {
  const visited = new Set<CompositeManifest>()
  const visit = (
    current: CompositeManifest,
    owner: string | undefined,
    path: string
  ): CompositeTreeSnapshotIssue | undefined => {
    if (visited.has(current)) return undefined
    visited.add(current)
    for (const [index, node] of current.graph.nodes.entries()) {
      const location = path + 'graph.nodes[' + index + ']'
      if (current.runtimeVersion === 2) {
        const issue = verifyCompositeNodeSnapshot(node, location, resolve, { allowOmittedSnapshot: true })[0]
        if (issue) return { ...issue, nodeId: owner ?? node.id }
      }
      if (node.nodeType !== 'composite') continue
      const ref = readCompositeInstanceRef(node.config)
      const child = ref ? resolve(ref.capabilityId, ref.version) : readCompositeManifest(node.config)
      if (!child) continue // The caller's reference gate reports unresolvable snapshots.
      const issue = visit(child, owner ?? node.id, location + '.')
      if (issue) return issue
    }
    return undefined
  }
  return visit(manifest, undefined, '')
}
