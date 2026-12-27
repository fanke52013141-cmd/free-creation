import { compositeDefaultInputValue } from '@shared/composite/public-values'
import { exclusiveInputErrors } from '@shared/engine/input-constraints'
import { readCompositeInstanceManifest } from '@shared/composite/outputs'
import type { CanvasEdge, CanvasNode, PortDecl, PortType } from '@shared/types'
import { nodeSchemasCompatible, validateNodeSchema } from '@shared/node-schemas'
import { getNodeType, portCompatible } from '../nodes/registry'
import type { NodeValue, RawNodeOutputs } from '../nodes/nodeValues'

import type {
  NodeValuePacket,
  ContractOutputs,
  ContractInputMap,
  ContractInputInjection,
  AbsentNodeValuePacket
} from '@shared/engine/inputs'
export type {
  NodeValuePacket,
  ContractOutputs,
  ContractInputMap,
  ContractInputInjection
} from '@shared/engine/inputs'
export { inputPackets, inputText, inputJson, inputMedia, inputValue } from '@shared/engine/inputs'

export interface ContractResult<T> {
  value: T
  errors: string[]
}

function valueType(value: NodeValue): PortType {
  return value.kind
}

function valueMatchesPort(value: NodeValue, port: PortDecl): boolean {
  return portCompatible(valueType(value), port.type)
}

function structuredValueData(value: NodeValue): unknown | undefined {
  return value.kind === 'json' || value.kind === 'camera' ? value.data : undefined
}

function describePort(port: PortDecl): string {
  return `${port.name}（${port.id}）`
}

/**
 * 从 CanvasNode 解析实际端口。优先使用 deriveGraph 已填充的 node.ports
 * （包含动态解析的端口），为空时回退到 spec 静态端口（兼容测试与旧数据）。
 */
export function portsOf(node: CanvasNode): { in: PortDecl[]; out: PortDecl[] } {
  if (node.ports.length > 0) {
    return {
      in: node.ports.filter((p) => p.dir === 'in'),
      out: node.ports.filter((p) => p.dir === 'out')
    }
  }
  const spec = getNodeType(node.type)
  return spec?.ports ?? { in: [], out: [] }
}

/** 成功执行后，把节点持久化结果封装成带来源的端口数据包，并验证输出契约。 */
export function buildOutputPackets(
  node: CanvasNode,
  rawOutputs: RawNodeOutputs,
  runId: string
): ContractResult<ContractOutputs> {
  const spec = getNodeType(node.type)
  if (!spec) return { value: {}, errors: [`未知节点类型：${node.type}`] }

  const errors: string[] = []
  const packets: ContractOutputs = {}
  const resolved = portsOf(node)
  const outputPorts = new Map(resolved.out.map((port) => [port.id, port]))

  for (const [portId, raw] of Object.entries(rawOutputs)) {
    if (!raw) continue
    const port = outputPorts.get(portId)
    if (!port) {
      errors.push(`产生了未声明的输出端口：${portId}`)
      continue
    }
    if (!valueMatchesPort(raw, port)) {
      errors.push(`${describePort(port)} 声明为 ${port.type}，实际输出为 ${valueType(raw)}`)
      continue
    }
    if ((port.type === 'json' || port.type === 'camera') && port.schema && raw.kind === port.type) {
      const result = validateNodeSchema(port.schema, structuredValueData(raw))
      if (!result.ok) {
        errors.push(
          `${describePort(port)} 不符合 ${port.schema.id}@${port.schema.version}：${result.errors.join('；')}`
        )
        continue
      }
    }
    packets[port.id] = {
      type: port.type === 'any' ? valueType(raw) : port.type,
      value: raw,
      ...(port.schema ? { schema: port.schema } : {}),
      source: { nodeId: node.id, portId: port.id, runId },
      createdAt: Date.now()
    }
  }

  for (const port of resolved.out) {
    if (port.required && !packets[port.id]) {
      errors.push(`缺少必需输出：${describePort(port)}`)
    }
  }
  return { value: packets, errors }
}

/**
 * 只按边的 target portId 填充输入；不再按节点类型或上游标题猜测数据含义。
 */
export interface CollectedContractInputs extends ContractResult<ContractInputMap> {
  absentInputs: ReadonlyMap<string, readonly AbsentNodeValuePacket[]>
  skippedRequiredPorts: readonly string[]
}

/** Both unwired-test UI and final contract validation must honor fixed composite defaults. */
export function defaultedInputPorts(
  type: string,
  shape: Parameters<typeof readCompositeInstanceManifest>[0]
): ReadonlySet<string> {
  const manifest = type === 'composite' ? readCompositeInstanceManifest(shape) : null
  return new Set(manifest?.inputs.filter(input => compositeDefaultInputValue(input) !== null).map(input => `in-${input.id}`))
}

export function collectContractInputs(
  node: CanvasNode,
  edges: CanvasEdge[],
  outputs: ReadonlyMap<string, ContractOutputs>,
  options: {
    /** Same graph snapshot as edges; packet absence alone cannot identify a deleted port. */
    sourceNodes?: ReadonlyMap<string, CanvasNode>
    ignoreEdgeIds?: readonly string[]
    injections?: readonly ContractInputInjection[]
    skippedNodes?: ReadonlySet<string>
    deferRequiredInputs?: boolean
  } = {}
): CollectedContractInputs {
  const absentInputs = new Map<string, AbsentNodeValuePacket[]>()
  const skippedRequiredPorts: string[] = []
  const spec = getNodeType(node.type)
  if (!spec) {
    return { value: new Map(), errors: [`未知节点类型：${node.type}`], absentInputs, skippedRequiredPorts }
  }

  const errors: string[] = []
  const mutable = new Map<string, NodeValuePacket[]>()
  const seenConnections = new Set<string>()
  const resolved = portsOf(node)
  const inputPorts = new Map(resolved.in.map((port) => [port.id, port]))

  const appendPacket = (target: PortDecl | undefined, packet: NodeValuePacket): void => {
    if (!target) return
    if (!portCompatible(packet.type, target.type)) {
      errors.push(
        `${describePort(target)} 需要 ${target.type}，上游 ${packet.source.portId} 实际为 ${packet.type}`
      )
      return
    }
    if (
      packet.type === target.type &&
      (target.type === 'json' || target.type === 'camera') &&
      target.schema
    ) {
      if (packet.schema && !nodeSchemasCompatible(packet.schema, target.schema)) {
        errors.push(
          `${describePort(target)} 的 Schema ${target.schema.id}@${target.schema.version} 与上游 ${packet.schema.id}@${packet.schema.version} 不兼容`
        )
        return
      }
      if (packet.value.kind !== target.type) {
        errors.push(`${describePort(target)} 收到的数据包内容类型无效`)
        return
      }
      const result = validateNodeSchema(target.schema, structuredValueData(packet.value))
      if (!result.ok) {
        errors.push(`${describePort(target)} 校验失败：${result.errors.join('；')}`)
        return
      }
    }
    const values = mutable.get(target.id) ?? []
    values.push(packet)
    mutable.set(target.id, values)
  }

  // 多值端口（如图N）的顺序 = 批量接入顺序：带 connectOrder 的边排在前面按序取值，
  // 未标注的边（逐条手连）维持既有 z 序，且统一排在标注边之后。
  const orderedEdges = [...edges].sort((a, b) => {
    const ao = a.connectOrder ?? null
    const bo = b.connectOrder ?? null
    if (ao !== null && bo !== null) return ao - bo
    if (ao !== null) return -1
    if (bo !== null) return 1
    return 0
  })
  for (const edge of orderedEdges) {
    if (edge.to.nodeId !== node.id) continue
    if (options.ignoreEdgeIds?.includes(edge.id)) continue
    const connectionKey = `${edge.from.nodeId}:${edge.from.portId}->${edge.to.nodeId}:${edge.to.portId}`
    if (seenConnections.has(connectionKey)) continue
    seenConnections.add(connectionKey)
    const target = inputPorts.get(edge.to.portId)
    if (!target) {
      errors.push(`连线 ${edge.id} 指向不存在的输入端口：${edge.to.portId}`)
      continue
    }
    const source = options.sourceNodes?.get(edge.from.nodeId)
    if (source) {
      const declared = source.ports.length > 0 ? source.ports : getNodeType(source.type)?.ports.out
      if (!declared?.some((port) => port.dir === 'out' && port.id === edge.from.portId)) {
        errors.push(`连线 ${edge.id} 的上游输出端口不存在：${edge.from.portId}，请重新连接`)
        continue
      }
    }
    const upstream = outputs.get(edge.from.nodeId)
    const packet = upstream?.[edge.from.portId]
    if (!packet) {
      const reason = options.skippedNodes?.has(edge.from.nodeId)
        ? 'skipped'
        : upstream
          ? 'optional-not-produced'
          : 'not-run'
      const absent = absentInputs.get(target.id) ?? []
      absent.push({ source: edge.from, absent: { reason } })
      absentInputs.set(target.id, absent)
      if (reason === 'not-run') {
        errors.push(`连线 ${edge.id} 的上游尚未运行或产物已过期，请先运行上游`)
      }
      continue
    }
    appendPacket(target, packet)
  }

  for (const injection of options.injections ?? []) {
    const target = inputPorts.get(injection.portId)
    if (!target) {
      errors.push(`动态输入指向不存在的输入端口：${injection.portId}`)
      continue
    }
    appendPacket(target, injection.packet)
  }

  const fixedSatisfied = defaultedInputPorts(node.type, {
    props: { config: typeof node.params.config === 'string' ? node.params.config : undefined },
    meta: node.meta
  })
  for (const port of resolved.in) {
    const count = mutable.get(port.id)?.length ?? 0
    if (port.required && count === 0 && !fixedSatisfied.has(port.id)) {
      if (absentInputs.get(port.id)?.some((packet) => packet.absent.reason === 'skipped')) {
        skippedRequiredPorts.push(port.id)
      } else if (!options.deferRequiredInputs) {
        errors.push(`缺少必需输入：${describePort(port)}`)
      }
    }
    if (port.cardinality === 'one' && count > 1) {
      errors.push(`${describePort(port)} 是单值输入，但收到 ${count} 条连线`)
    }
  }

  errors.push(
    ...exclusiveInputErrors(
      resolved.in,
      new Map([...mutable].map(([id, packets]) => [id, packets.length]))
    )
  )
  return { value: mutable, errors, absentInputs, skippedRequiredPorts }
}
