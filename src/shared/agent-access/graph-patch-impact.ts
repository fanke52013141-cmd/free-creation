import type { CanvasEdge, ProjectFile } from '../types'
import type { GraphPatchOp } from './graph-ops'

export interface GraphPatchPreviewSummary {
  nodeCreated: number
  nodeUpdated: number
  nodeDeleted: number
  edgeCreated: number
  edgeDeleted: number
  timelineMarkers?: string[]
}

export interface GraphPatchDeletionImpact {
  nodes: Array<{ id: string; label: string }>
  edges: Array<CanvasEdge & { label: string }>
}

const clean = (label: string, limit: number): string =>
  label.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, (character) => {
    // Retain the exact previous filtering range: C0, DEL and direction overrides, but not C1.
    const code = character.charCodeAt(0)
    return code >= 0x80 && code <= 0x9f ? character : ' '
  }).trim().slice(0, limit)

export function graphPatchSummaryText(summary: GraphPatchPreviewSummary): string {
  const parts: string[] = []
  if (summary.nodeCreated) parts.push(`新增 ${summary.nodeCreated} 个节点`)
  if (summary.nodeUpdated) parts.push(`修改 ${summary.nodeUpdated} 个节点`)
  if (summary.nodeDeleted) parts.push(`删除 ${summary.nodeDeleted} 个节点`)
  if (summary.edgeCreated) parts.push(`新增 ${summary.edgeCreated} 条连线`)
  if (summary.edgeDeleted) parts.push(`删除 ${summary.edgeDeleted} 条连线`)
  if (summary.timelineMarkers?.length) parts.push(`轨道剪辑 ${summary.timelineMarkers.length} 项（手工轨道）`)
  return parts.join(' · ') || '无节点或连线的增删改'
}

/** An existing connection disappears when directly removed or when either endpoint is removed. */
export function getGraphPatchDeletionImpact(
  file: Pick<ProjectFile, 'nodes' | 'edges'>,
  ops: readonly GraphPatchOp[]
): GraphPatchDeletionImpact {
  const removedNodes = new Set(ops.flatMap((op) => op.action === 'node.delete' ? [op.nodeId] : []))
  const removedEdges = new Set(ops.flatMap((op) => op.action === 'edge.delete' ? [op.edgeId] : []))
  const byId = new Map(file.nodes.map((node) => [node.id, node]))
  const nodeLabel = (id: string): string => clean(byId.get(id)?.title ?? '', 64) || clean(id, 64)
  const endpoint = ({ nodeId, portId }: CanvasEdge['from']): string =>
    `${nodeLabel(nodeId)} / ${clean(byId.get(nodeId)?.ports.find((p) => p.id === portId)?.name ?? portId, 32)}`
  return {
    nodes: [...removedNodes].filter((id) => byId.has(id)).map((id) => ({ id, label: nodeLabel(id) })),
    edges: file.edges.filter((edge) =>
      removedEdges.has(edge.id) || removedNodes.has(edge.from.nodeId) || removedNodes.has(edge.to.nodeId)
    ).map((edge) => ({ ...edge, label: `${endpoint(edge.from)} → ${endpoint(edge.to)}` }))
  }
}

export function graphPatchConfirmationMessage(
  name: string,
  summary: GraphPatchPreviewSummary,
  impact: GraphPatchDeletionImpact
): string {
  const boundedNames = (targets: readonly { label: string }[]): string =>
    targets.slice(0, 2).map(({ label }) => clean(label, 90)).join('；') +
    (targets.length > 2 ? `；另有 ${targets.length - 2} 项，请先在画布预览核对` : '')
  const nodes = impact.nodes.length ? `\n删除节点：${boundedNames(impact.nodes)}。` : ''
  const edges = impact.edges.length ? `\n删除连线：${boundedNames(impact.edges)}。` : ''
  return `外部 Agent 请求将预览「${clean(name, 120)}」落到画布。\n${graphPatchSummaryText(summary)}。${nodes}${edges}${summary.timelineMarkers?.length ? `\n${summary.timelineMarkers.slice(0,3).join('；')}${summary.timelineMarkers.length>3 ? '；其余见画布预览' : ''}` : ''}`
}
