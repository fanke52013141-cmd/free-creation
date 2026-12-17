import type { Editor } from 'tldraw'
import { AgentNodeConfigSchema } from '@shared/agent-flow/node-contracts'
import { parseJsonObj } from '@shared/engine/helpers'
import { processPolicy } from './ai-process-readiness'
import { FLOW_CHAT_UNAVAILABLE } from '@shared/agent-flow/failure-messages'
export { FLOW_CHAT_UNAVAILABLE } from '@shared/agent-flow/failure-messages'

interface CanvasCard {
  id: string
  type: string
  props?: { nodeType?: unknown; config?: unknown; title?: unknown }
  meta?: { agentTask?: unknown }
}

type Controller = Pick<
  ReturnType<typeof AgentNodeConfigSchema.parse>,
  'role' | 'executionMode' | 'allowedNodeIds'
>
export interface FlowPiIssue {
  nodeId: string
  nodeTitle: string
  message: string
}

export function flowPiTargetIssue(nodeType: string, rawConfig: string): string | undefined {
  if (nodeType === 'chat') return FLOW_CHAT_UNAVAILABLE
  if (nodeType === 'ai-process')
    return processPolicy(rawConfig ? parseJsonObj(rawConfig) : {}, 'flow').issue
  return undefined
}

function parseController(raw: string): Controller | null {
  const parsed = AgentNodeConfigSchema.safeParse(parseJsonObj(raw))
  return parsed.success && parsed.data.role !== 'builder' ? parsed.data : null
}

interface PageRead {
  shapes: Readonly<ReturnType<Editor['getCurrentPageShapes']>>
  cards: Map<string, CanvasCard>
  owners: Set<string>
  graphOwned: Set<string>
  controllers: Map<string, { raw: string; config: Controller | null }>
}
const pages = new WeakMap<Editor, PageRead>()

/** Presentation only: uses saved canvas declarations, not spotlight state, data
 * edges or review observations. Execution permission remains host-owned. */
function readPage(editor: Editor): PageRead {
  const shapes = editor.getCurrentPageShapes()
  const previous = pages.get(editor)
  if (previous?.shapes === shapes) return previous
  const cards: PageRead['cards'] = new Map()
  const owners: PageRead['owners'] = new Set()
  const graphOwned: PageRead['graphOwned'] = new Set()
  const controllers: PageRead['controllers'] = new Map()
  for (const card of shapes) {
    if (card.type !== 'node-card') continue
    cards.set(card.id, card)
    if (card.props.nodeType !== 'agent' || typeof card.props.config !== 'string') continue
    const raw = card.props.config
    const current = previous?.controllers.get(card.id)
    const entry = current?.raw === raw ? current : { raw, config: parseController(raw) }
    controllers.set(card.id, entry)
    if (!entry.config) continue
    for (const target of entry.config.allowedNodeIds) {
      if (target === card.id) continue
      owners.add(target)
      if (entry.config.executionMode === 'graph') graphOwned.add(target)
    }
  }
  const next = { shapes, cards, owners, graphOwned, controllers }
  pages.set(editor, next)
  return next
}

export function hasDeclaredFlowPiOwner(editor: Editor, nodeId: string): boolean {
  return readPage(editor).owners.has(nodeId)
}

/** Mirrors the existing direct-run restriction for graph-controlled chat/processing
 * cards, without restricting a standalone run just because a specialist lists it. */
export function graphControlledPiRunNotice(
  editor: Editor,
  nodeId: string,
  nodeType: string
): string | undefined {
  if (nodeType !== 'chat' && nodeType !== 'ai-process') return undefined
  const page = readPage(editor)
  if (!page.graphOwned.has(nodeId)) return undefined
  const raw = page.cards.get(nodeId)?.props?.config
  return (
    flowPiTargetIssue(nodeType, typeof raw === 'string' ? raw : '') ??
    '该节点由主 Agent 协调，请运行所属流程。'
  )
}

/** The lead and its explicitly selected experts can surface an incompatible capability
 * before dispatch; inspecting them never changes configuration or starts a request. */
export function declaredFlowPiIssues(editor: Editor, ownerId: string): FlowPiIssue[] {
  const { cards, controllers } = readPage(editor)
  const config = controllers.get(ownerId)?.config
  if (!config) return []
  const targets = new Set(config.allowedNodeIds)
  if (config.role === 'coordinator') {
    for (const id of config.allowedNodeIds) {
      const child = controllers.get(id)?.config
      if (child?.role === 'specialist')
        for (const target of child.allowedNodeIds) targets.add(target)
    }
  }
  const issues: FlowPiIssue[] = []
  for (const id of targets) {
    const card = cards.get(id)
    const type = card?.props?.nodeType
    if (typeof type !== 'string') continue
    const raw = card?.props?.config
    const message = flowPiTargetIssue(type, typeof raw === 'string' ? raw : '')
    if (message) {
      const title = card?.props?.title
      issues.push({
        nodeId: id,
        nodeTitle:
          typeof title === 'string' && title.trim()
            ? title
            : type === 'chat'
              ? 'AI 对话'
              : 'AI 处理',
        message
      })
    }
  }
  return issues
}

/** New-run hint only. The renderer's existing continue/reconcile path can still
 * operate on a frozen task and must always be checked by the host. */
export function declaredFlowPiStartIssue(editor: Editor, ownerId: string): FlowPiIssue | undefined {
  const task = readPage(editor).cards.get(ownerId)?.meta?.agentTask
  if (typeof task === 'string') {
    const state = parseJsonObj(task)?.state
    if (state === 'waiting' || state === 'blocked') return undefined
  }
  return declaredFlowPiIssues(editor, ownerId)[0]
}
