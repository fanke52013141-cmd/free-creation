// A plan has two distinct views: the nodes the top-level scheduler visits, and
// every potentially billable operation, including those owned by a loop.
import type { CanvasNode } from '@shared/types'
import { nodeCapabilityDescriptors } from '@shared/agent-flow/capability-catalog'
import { readCompositeInstanceManifest } from '@shared/composite/outputs'
import { parseIterate } from '@shared/engine/executors/iterate'
import { parseImageGen } from '@shared/engine/executors/imageGen'
import type { IterationGraphPlan } from './topology'

export interface RunPlanEntry {
  id: string
  title: string
  nodeType: string
  generates: boolean
  /** An upper bound on item visits, not a price or a promise of actual charges. */
  loop?: { id: string; itemLimit?: number; mode: string }
  imagesPerVisit?: number
}

export interface RunPlan {
  willRun: RunPlanEntry[]
  willGenerate: RunPlanEntry[]
}

const economics = new Map(
  nodeCapabilityDescriptors().map((entry) => [entry.capabilityRef.id, entry.cost])
)

function configOf(node: CanvasNode): string {
  return typeof node.params.config === 'string' ? node.params.config : ''
}

function mayCharge(type: string, config: string, meta?: unknown, depth = 0): boolean {
  if (type === 'composite') {
    // Missing or unresolved versions fail closed; a known fully local manifest stays silent.
    if (depth >= 8) return true
    const manifest = readCompositeInstanceManifest({ props: { config }, meta })
    return (
      !manifest ||
      manifest.graph.nodes.some((child) =>
        mayCharge(child.nodeType, child.config ?? '', undefined, depth + 1)
      )
    )
  }
  if (type === 'speech' || type === 'asr-subtitle') {
    try {
      const backend = JSON.parse(config || '{}')?.backend
      return type === 'speech' ? backend !== 'indextts' : backend === 'volc-flash'
    } catch {
      return type === 'speech'
    }
  }
  if (type === 'video-audio' || type === 'vocal-separate') return false
  return economics.get(type) !== 'none'
}

function loopEstimate(plan: IterationGraphPlan, id: string): RunPlanEntry['loop'] {
  const loop = plan.byId.get(id)
  if (!loop) return undefined
  const config = parseIterate(configOf(loop))
  let itemLimit = config.limit || undefined
  const upstream = (plan.incoming.get(id) ?? []).find((edge) => edge.to.portId === 'in-list')
  const source = upstream && plan.byId.get(upstream.from.nodeId)
  if (
    source?.content.kind === 'text' &&
    (source.type === 'json' || source.type === 'structured') &&
    !plan.incoming.has(source.id)
  ) {
    try {
      const data: unknown = JSON.parse(source.content.text)
      if (Array.isArray(data)) itemLimit = Math.min(data.length, itemLimit ?? data.length)
    } catch {
      // Dynamic input: never present an invented item count.
    }
  }
  return { id, itemLimit, mode: config.runMode }
}

/** targets is an optional, already resolved scope. The iteration plan belongs to that same graph. */
export function deriveRunPlan(
  nodes: CanvasNode[],
  targets?: ReadonlySet<string>,
  plan?: IterationGraphPlan
): RunPlan {
  const willRun: RunPlanEntry[] = []
  const willGenerate: RunPlanEntry[] = []
  const loopByNode = new Map<string, RunPlanEntry['loop']>()
  for (const [id, body] of plan?.bodies ?? []) {
    const loop = loopEstimate(plan!, id)
    for (const child of body.order) loopByNode.set(child, loop)
  }
  for (const node of nodes) {
    const loop = loopByNode.get(node.id)
    if (targets && !targets.has(node.id) && (!loop || !targets.has(loop.id))) continue
    const config = configOf(node)
    const entry: RunPlanEntry = {
      id: node.id,
      title: node.title || node.type,
      nodeType: node.type,
      generates: mayCharge(node.type, config, node.meta),
      ...(loop ? { loop } : {}),
      ...(node.type === 'image-gen' ? { imagesPerVisit: parseImageGen(config).count } : {})
    }
    if (!loop) willRun.push(entry)
    if (entry.generates) willGenerate.push(entry)
  }
  return { willRun, willGenerate }
}

/** A direct click explicitly selected the target, not its paid upstreams or loop members. */
export function paidReruns(plan: RunPlan, targets: ReadonlySet<string>): RunPlanEntry[] {
  return plan.willGenerate.filter((entry) => entry.loop || !targets.has(entry.id))
}

export function formatRunPlan(plan: RunPlan): string {
  const total = plan.willRun.length
  const count = plan.willGenerate.length
  if (!count) return `本次按依赖顺序逐个执行 ${total} 个节点；不涉及需要调用生成模型的节点。`
  const details = plan.willGenerate.slice(0, 6).map((entry) => {
    const loop = entry.loop
    const items = !loop
      ? ''
      : loop.itemLimit === undefined
        ? '，循环项数待定'
        : `，每轮最多 ${loop.itemLimit} 项`
    const images = entry.imagesPerVisit ? `，每次最多 ${entry.imagesPerVisit} 张` : ''
    const retry =
      loop?.mode === 'failed'
        ? '，仅重试匹配的失败项'
        : loop && loop.mode !== 'all'
          ? '，已完成的兼容项不重复提交'
          : ''
    return `「${entry.title}」${items}${images}${retry}`
  })
  const scope = total ? `本次按依赖顺序逐个执行 ${total} 个顶层节点；含循环体在内，` : '本次循环中，'
  return (
    scope +
    `最多 ${count} 个节点会调用生成模型（可能产生费用）。` +
    details.join('；') +
    (count > details.length ? '等。' : '。') +
    '实际调用次数取决于输入、模型配置、复用和重试。'
  )
}
