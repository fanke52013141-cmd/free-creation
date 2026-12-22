// 节点库条目存储：经主进程 SQLite 保存为本机可复用节点/组合。
import { withoutChatAttachments } from '@shared/engine/chat-data'
import { storyboardTemplateText } from '@shared/engine/storyboard-template-text'
import { create } from 'zustand'
import { templateEdgeOrder } from '@shared/template-edge-order'
import type { CanvasEdge, CanvasNode } from '@shared/types'
import type { WorkflowTemplateRecord } from '@shared/contracts'
import type { NodeCardShape } from '../canvas/NodeCardShape'

export interface TemplateNode {
  nodeType: string
  title: string
  dx: number
  dy: number
  w: number
  h: number
  text?: string
  config?: string
}

export interface TemplateEdge {
  fromIdx: number
  toIdx: number
  fromPort?: string
  toPort?: string
  connectOrder?: number
}

export interface WorkflowTemplate extends Omit<WorkflowTemplateRecord, 'nodes' | 'edges'> {
  nodes: TemplateNode[]
  edges: TemplateEdge[]
}

export interface SavePayload {
  nodes: TemplateNode[]
  edges: TemplateEdge[]
}

/** 统一将模板节点还原为画布节点。模板是流程蓝图，不能携带项目媒体。 */
export function templateNodeProps(node: TemplateNode): Partial<NodeCardShape['props']> {
  return {
    nodeType: node.nodeType,
    title: node.title,
    w: node.w,
    h: node.h,
    text: withoutChatAttachments(node.nodeType, node.text ?? ''),
    config: node.config ?? '',
    mediaId: '',
    mediaPath: '',
    mediaMime: ''
  }
}

interface WorkflowState {
  templates: WorkflowTemplate[]
  loaded: boolean
  load: () => Promise<void>
  save: (name: string, data: SavePayload) => Promise<WorkflowTemplate>
  rename: (id: string, name: string) => Promise<WorkflowTemplate>
  /** 全屏编辑页「保存」：原位覆盖条目内容；名称与创建时间不变。 */
  update: (id: string, data: SavePayload) => Promise<WorkflowTemplate>
  remove: (id: string) => Promise<void>
}

function asTemplate(value: WorkflowTemplateRecord): WorkflowTemplate {
  return value as WorkflowTemplate
}

export const useWorkflowStore = create<WorkflowState>((set, get) => ({
  templates: [],
  loaded: false,

  load: async () => {
    const result = await window.api.workspace.listTemplates()
    if (!result.ok) throw new Error(result.error.message)
    set({ templates: result.data.map(asTemplate), loaded: true })
  },

  save: async (name, data) => {
    if (data.nodes.length === 0) throw new Error('模板至少需要一个节点')
    const result = await window.api.workspace.saveTemplate({
      name: name.trim() || `模板 ${get().templates.length + 1}`,
      nodes: data.nodes,
      edges: data.edges,
      nodeCount: data.nodes.length
    })
    if (!result.ok) throw new Error(result.error.message)
    const template = asTemplate(result.data)
    set({ templates: [template, ...get().templates] })
    return template
  },

  rename: async (id, name) => {
    const result = await window.api.workspace.renameTemplate(id, name)
    if (!result.ok) throw new Error(result.error.message)
    if (!result.data) throw new Error('节点流条目不存在或已被删除')
    const template = asTemplate(result.data)
    set({
      templates: get().templates.map((item) => (item.id === id ? template : item))
    })
    return template
  },

  update: async (id, data) => {
    if (data.nodes.length === 0) throw new Error('模板至少需要一个节点')
    const result = await window.api.workspace.updateTemplate(id, {
      nodes: data.nodes,
      edges: data.edges,
      nodeCount: data.nodes.length
    })
    if (!result.ok) throw new Error(result.error.message)
    if (!result.data) throw new Error('节点流条目不存在或已被删除')
    const template = asTemplate(result.data)
    set({
      templates: get().templates.map((item) => (item.id === id ? template : item))
    })
    return template
  },

  remove: async (id) => {
    const result = await window.api.workspace.deleteTemplate(id)
    if (!result.ok) throw new Error(result.error.message)
    set({ templates: get().templates.filter((template) => template.id !== id) })
  }
}))

/** 以节点的几何中心为原点：套用时整组按点击位置/视口中心居中铺开。 */
function centerOnCentroid<T extends { dx: number; dy: number }>(nodes: T[]): T[] {
  const cx = nodes.reduce((sum, node) => sum + node.dx, 0) / nodes.length
  const cy = nodes.reduce((sum, node) => sum + node.dy, 0) / nodes.length
  return nodes.map((node) => ({ ...node, dx: node.dx - cx, dy: node.dy - cy }))
}

// 工具函数：从编辑器选中形状提取可保存的模板数据
export function extractTemplateFromSelection(
  nodeShapes: NodeCardShape[],
  arrowMeta: TemplateEdge[]
): SavePayload {
  if (nodeShapes.length === 0) return { nodes: [], edges: [] }
  const nodes: TemplateNode[] = centerOnCentroid(
    nodeShapes.map((n) => ({
      nodeType: n.props.nodeType,
      title: n.props.title,
      dx: n.x,
      dy: n.y,
      w: n.props.w,
      h: n.props.h,
      text: n.props.nodeType === 'storyboard'
        ? storyboardTemplateText(n.props.text, n.meta.storyboardFrameRefs)
        : withoutChatAttachments(n.props.nodeType, n.props.text),
      config: n.props.config
    }))
  )
  return { nodes, edges: arrowMeta }
}

/**
 * 全屏编辑页的内部图 → 条目负载（条目「编辑节点」后的保存）。
 * 与画布「保存节点 → 流程模板」同一形状、同一规则：只留固定配置与用户正文，不携带项目媒体。
 */
export function templatePayloadFromGraph(graph: { nodes: CanvasNode[]; edges: CanvasEdge[] }): SavePayload {
  if (graph.nodes.length === 0) return { nodes: [], edges: [] }
  const nodes: TemplateNode[] = centerOnCentroid(
    graph.nodes.map((node) => ({
      nodeType: node.type,
      title: node.title,
      dx: node.x,
      dy: node.y,
      w: node.w,
      h: node.h,
      text: withoutChatAttachments(node.type, node.content.kind === 'text' ? node.content.text : ''),
      config: typeof node.params.config === 'string' ? node.params.config : ''
    }))
  )
  return { nodes, edges: templateEdgesForNodes(graph.nodes, graph.edges) }
}

/** Input edges come from deriveGraph, never from visual arrows or their bindings. */
export function templateEdgesForNodes(
  nodes: ReadonlyArray<{ id: string }>,
  edges: readonly CanvasEdge[]
): TemplateEdge[] {
  const indexByShape = new Map(nodes.map((node, index) => [node.id, index]))
  return templateEdgeOrder(edges.filter(edge => indexByShape.has(edge.from.nodeId) && indexByShape.has(edge.to.nodeId))).flatMap((edge) => {
    const fromIdx = indexByShape.get(edge.from.nodeId)
    const toIdx = indexByShape.get(edge.to.nodeId)
    if (fromIdx === undefined || toIdx === undefined) return []
    return [
      {
        fromIdx,
        toIdx,
        ...(edge.from.portId ? { fromPort: edge.from.portId } : {}),
        ...(edge.to.portId ? { toPort: edge.to.portId } : {}),
        ...(edge.connectOrder !== undefined ? { connectOrder: edge.connectOrder } : {})
      }
    ]
  })
}
