import type { CanvasNode, CanvasEdge } from '@shared/types'
import type { CompositeSelectionRequest, CompositeSelectionResult } from '@shared/agent-access/composite-selection'
import { analyzeCompositeInputCandidates, defineCompositeInputs, inputPlanGraphFromCanvas } from '@shared/composite/input-plan'
import { buildCompositeManifestFromGraph } from './build-manifest'

/** Same live graph, input decisions and manifest builder as the GUI. Never mutates the editor. */
export function planAgentCompositeSelection(
  graph: { nodes: readonly CanvasNode[]; edges: readonly CanvasEdge[] },
  request: CompositeSelectionRequest,
  revision: { graphVersion: number; unsaved: boolean }
): CompositeSelectionResult {
  const selected = new Set(request.nodeIds)
  const issues: { path: string; message: string }[] = []
  if (selected.size !== request.nodeIds.length)
    issues.push({ path: 'nodeIds', message: '选区含重复节点' })
  const known = new Set(graph.nodes.map(node => node.id))
  for (const id of selected) if (!known.has(id))
    issues.push({ path: 'nodeIds', message: '选区含不存在的节点：' + id })
  const options = { ...graph, selectedNodeIds: request.nodeIds }
  const planGraph = inputPlanGraphFromCanvas(options)
  const { peelableSources, portCandidates } = analyzeCompositeInputCandidates(planGraph)
  const candidates = {
    sources: peelableSources.map(({nodeId,defaultDisposition,blockedReason}) => ({
      nodeId, recommended: defaultDisposition, ...(blockedReason ? { blockedReason } : {})
    })),
    ports: portCandidates.map(({key,portName,type,mustExpose,blockedByInternalEdge}) => ({
      key, label: portName, type, requiredExposure: mustExpose, blocked: blockedByInternalEdge
    }))
  }
  const choices = request.sources ?? []
  const dispositions = Object.fromEntries(choices.map(({nodeId,disposition}) => [nodeId,disposition]))
  if (Object.keys(dispositions).length !== choices.length)
    issues.push({ path: 'sources', message: '同一个源不能重复指定' })
  for (const choice of choices) {
    const src = peelableSources.find(source => source.nodeId === choice.nodeId)
    if (!src || (choice.disposition === 'expose-as-input' && src.blockedReason))
      issues.push({path: 'sources', message: src?.blockedReason ?? ('未找到可调整的源：' + choice.nodeId)})
  }
  for (const key of request.exposePorts ?? []) {
    const port = portCandidates.find(port => port.key === key)
    if (!port || port.blockedByInternalEdge)
      issues.push({path: 'exposePorts', message: '该端口不存在或已被内部连接占用：' + key})
  }
  const common = { ...revision, candidates }
  if (issues.length) return { ...common, ok: false as const, issues, warnings: [] }
  const inputPlan = defineCompositeInputs(planGraph, { dispositions, exposedPortKeys: request.exposePorts })
  const result = buildCompositeManifestFromGraph({
    ...options, capabilityId: request.capabilityId, name: request.name, version: request.version,
    ...(request.description !== undefined ? { description: request.description } : {}),
    ...(request.tags !== undefined ? { tags: request.tags } : {}), inputPlan
  })
  return result.ok
    ? { ...common, ...result, issues: [] }
    : { ...common, ok: false as const, warnings: result.warnings,
        issues: result.issues.map(({path,message}) => ({path,message})) }
}
