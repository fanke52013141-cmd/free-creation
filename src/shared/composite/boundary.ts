import { HumanTaskNodeConfigSchema } from '../agent-flow/node-contracts'
import type { CompositeManifest } from './manifest'

type ManifestNode = CompositeManifest['graph']['nodes'][number]
type NodePort = NonNullable<ManifestNode['ports']>[number]

export interface DerivedBoundary {
  inputs: CompositeManifest['inputs']
  outputs: CompositeManifest['outputs']
}

const OUTPUT_PRIORITY: readonly string[] = [
  'image',
  'video',
  'audio',
  'file',
  'text',
  'markdown',
  'json',
  'any'
]
const INPUT_PRIORITY = [
  'text',
  'markdown',
  'json',
  'image',
  'video',
  'audio',
  'file',
  'any'
] as const

function unique(base: string, used: Set<string>): string {
  let id = base
  let index = 2
  while (used.has(id)) id = `${base}-${index++}`
  used.add(id)
  return id
}

/**
 * 源节点的主输入端口（2026-11-13 用户裁决：节点流默认是单输入单输出黑盒）。
 * 必填端口优先（节点真正赖以运行的输入），其次按内容类型优先级（文本驱动优先），
 * 同级保持声明顺序。推导边界时每个源节点只建议这一个主输入；辅助可选端口
 * （如 ai-process 的 in-json 上下文）不自动建议。2026-11-30 起该结果只作候选建议，
 * 公开输入以封装/编辑期显式确认的 manifest.inputs 为真值。
 */
export function primaryInputPort<T extends { dir: string; type: string; required?: boolean }>(
  ports: readonly T[]
): T | undefined {
  const inputs = ports.filter((port) => port.dir === 'in')
  if (inputs.length === 0) return undefined
  const rank = (port: T): number => {
    const typeRank = INPUT_PRIORITY.indexOf(port.type as never)
    return (port.required ? 0 : 1) * 100 + (typeRank < 0 ? 99 : typeRank)
  }
  return [...inputs].sort((a, b) => rank(a) - rank(b))[0]
}

type BoundaryPort = { id: string; dir: string; type: string }

/** Static ports describe the capability, not every result a fixed configuration can produce. */
export function compositeOutputCandidates<T extends BoundaryPort>(
  nodeType: string,
  config: string | undefined,
  ports: readonly T[]
): T[] {
  const outputs = ports.filter((port) => port.dir === 'out' && OUTPUT_PRIORITY.includes(port.type))
  if (nodeType !== 'human-task') return outputs
  try {
    const parsed = HumanTaskNodeConfigSchema.safeParse(JSON.parse(config || '{}'))
    if (!parsed.success) return []
    return outputs.filter((port) => port.id === `out-${parsed.data.outputType}`)
  } catch {
    return []
  }
}

/** Media first; a genuine any output is a fallback, not an unknown type with rank -1. */
export function primaryCompositeOutputPort<T extends BoundaryPort>(
  nodeType: string,
  config: string | undefined,
  ports: readonly T[]
): T | undefined {
  return compositeOutputCandidates(nodeType, config, ports).sort(
    (a, b) => OUTPUT_PRIORITY.indexOf(a.type) - OUTPUT_PRIORITY.indexOf(b.type)
  )[0]
}

/**
 * 从固定版本内部图推导默认公开边界。
 *
 * 2026-11-30 用户裁决（NF-5.1，取代 2026-11-11/11-13 的「禁止挑选」）：
 * - 输出：没有内部下游的汇节点各取一个主输出（媒体优先），中间节点的多路
 *   text/markdown/json 不自动公开。输出边界仍由本函数推导。
 * - 输入：本函数只给出「候选建议」（每个没有内部上游的源节点一个主输入），不再附带
 *   默认正文，也不再在保存时覆盖编辑态的显式输入。公开输入的真值是封装/编辑期由
 *   `input-plan.ts` 推荐并经用户确认后固化的 `manifest.inputs`；留在内部图里的源节点
 *   是固定常量，不会被自动公开。
 * 该函数只做结构推导，不做类型/连线合法性校验；发布前仍走 validateCompositeManifest。
 */
export function deriveCompositeBoundary(manifest: CompositeManifest): DerivedBoundary {
  const nodes = manifest.graph.nodes
  const edges = manifest.graph.edges
  const incoming = new Set(edges.map((edge) => `${edge.to.nodeId}:${edge.to.portId}`))
  const hasIncoming = new Set(edges.map((edge) => edge.to.nodeId))
  const hasOutgoing = new Set(edges.map((edge) => edge.from.nodeId))
  const usedInputIds = new Set<string>()
  const usedOutputIds = new Set<string>()
  const inputs: CompositeManifest['inputs'] = []
  const outputs: CompositeManifest['outputs'] = []

  for (const node of nodes as ManifestNode[]) {
    if (hasIncoming.has(node.id)) continue
    const ports = (node.ports ?? []) as NodePort[]
    const primary = primaryInputPort(
      ports.filter((port) => port.dir === 'in' && !incoming.has(`${node.id}:${port.id}`))
    )
    if (primary) {
      inputs.push({
        id: unique(`${node.id}-${primary.id}`, usedInputIds),
        label: primary.name,
        type: primary.type as CompositeManifest['inputs'][number]['type'],
        required: true,
        cardinality: primary.cardinality,
        ...(primary.schemaRef ? { schemaRef: primary.schemaRef } : {}),
        targets: [{ nodeId: node.id, portId: primary.id }]
      })
    }
  }

  for (const node of nodes as ManifestNode[]) {
    if (hasOutgoing.has(node.id)) continue
    const primary = primaryCompositeOutputPort(node.nodeType, node.config, node.ports ?? [])
    if (!primary) continue
    outputs.push({
      id: unique(`${node.id}-${primary.id}`, usedOutputIds),
      label: primary.name || '输出',
      type: primary.type as CompositeManifest['inputs'][number]['type'],
      required: primary.required,
      cardinality: primary.cardinality,
      ...(primary.schemaRef ? { schemaRef: primary.schemaRef } : {}),
      source: { nodeId: node.id, portId: primary.id }
    })
  }

  return { inputs, outputs }
}
