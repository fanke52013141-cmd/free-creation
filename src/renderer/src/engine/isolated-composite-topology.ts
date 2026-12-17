import type { Editor, TLShapeId } from 'tldraw'
import type { CanvasNode } from '@shared/types'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { deriveCanvasNode, deriveGraph } from '../canvas/graph'
import { getNodeType, type NodeTypeSpec } from '../nodes/registry'
import { compileIterationGraph, type IterationGraphPlan } from './topology'

// Only v2 private editors with static, single-step executors. No nested
// execution, iteration, dynamic port resolvers or Agent control graphs.
const STATIC_EXECUTORS = new Set<string>([
  'text',
  'json',
  'processor',
  'ai-process',
  'human-task',
  'image',
  'video',
  'audio',
  'file' // also used by virtual input sources
])

type Graph = ReturnType<typeof deriveGraph>
interface CachedGraph {
  graph: Graph
  plan: IterationGraphPlan
  ordinal: ReadonlyMap<string, number>
}
interface IsolatedTopology {
  projectId: string
  runId: string
  read: () => CachedGraph | undefined
}
interface PreparedStep {
  graph: Graph
  plan: IterationGraphPlan
  target: CanvasNode
  directSources: CanvasNode[]
}
const scopes = new WeakMap<Editor, IsolatedTopology>()

/** Attach after creating all bindings and replaying existing checkpoints. */
export function mountIsolatedCompositeTopology(
  editor: Editor,
  projectId: string,
  runId: string,
  types: readonly string[]
): (() => void) | undefined {
  const specs = new Map<string, NodeTypeSpec>()
  for (const type of new Set(types)) {
    const spec = getNodeType(type)
    if (!STATIC_EXECUTORS.has(type) || !spec?.executor || spec.resolvePorts) return undefined
    specs.set(type, spec)
  }

  let candidate: CachedGraph | null | undefined
  let pageId = editor.getCurrentPageId()
  const invalidate = (): void => {
    candidate = undefined
  }
  const effects = editor.sideEffects
  const dispose = [
    effects.registerAfterCreateHandler('shape', invalidate),
    effects.registerAfterDeleteHandler('shape', invalidate),
    effects.registerAfterChangeHandler('shape', (before, after) => {
      // Body/config/result changes are read live. Any change to an arrow,
      // node identity, page membership or ordering invalidates the plan.
      if (
        before.type !== 'node-card' ||
        after.type !== 'node-card' ||
        before.id !== after.id ||
        before.index !== after.index ||
        before.parentId !== after.parentId ||
        before.props.nodeType !== after.props.nodeType
      )
        invalidate()
    }),
    effects.registerAfterCreateHandler('binding', invalidate),
    effects.registerAfterDeleteHandler('binding', invalidate),
    effects.registerAfterChangeHandler('binding', invalidate)
  ]
  const scope: IsolatedTopology = {
    projectId,
    runId,
    read: () => {
      for (const [type, spec] of specs) {
        if (spec !== getNodeType(type) || spec.resolvePorts || !spec.executor) return undefined
      }
      const currentPage = editor.getCurrentPageId()
      if (pageId !== currentPage) {
        pageId = currentPage
        invalidate()
      }
      if (candidate === undefined) {
        const graph = deriveGraph(editor)
        candidate = null
        if (!graph.nodes.every((node) => specs.has(node.type))) return undefined
        const plan = compileIterationGraph(graph)
        if (!plan.order || plan.invalidScope) return undefined
        candidate = {
          graph,
          plan,
          ordinal: new Map(graph.nodes.map((node, i) => [node.id, i]))
        }
      }
      return candidate ?? undefined
    }
  }
  scopes.set(editor, scope)
  return () => {
    if (scopes.get(editor) === scope) scopes.delete(editor)
    dispose.forEach((off) => off())
    invalidate()
  }
}

export function prepareIsolatedCompositeStep(
  editor: Editor,
  projectId: string,
  runId: string | undefined,
  targetId: TLShapeId
): PreparedStep | undefined {
  const scope = scopes.get(editor)
  if (!scope || scope.projectId !== projectId || scope.runId !== runId || editor.isDisposed)
    return undefined
  const cached = scope.read()
  const current = editor.getShape<NodeCardShape>(targetId)
  if (
    !cached ||
    current?.type !== 'node-card' ||
    cached.plan.byId.get(targetId)?.type !== current.props.nodeType
  )
    return undefined

  // Iterate distinct producers in the same order as a full snapshot; input
  // fan-in itself still uses the untouched incoming edge list / connectOrder.
  const sourceIds = [...new Set(cached.plan.incoming.get(targetId)?.map((e) => e.from.nodeId))]
  sourceIds.sort((a, b) => cached.ordinal.get(a)! - cached.ordinal.get(b)!)
  const directSources: CanvasNode[] = []
  for (const id of sourceIds) {
    const shape = editor.getShape<NodeCardShape>(id as TLShapeId)
    if (shape?.type !== 'node-card' || cached.plan.byId.get(id)?.type !== shape.props.nodeType)
      return undefined
    directSources.push(deriveCanvasNode(shape))
  }
  // Only topology is reused. Every execution gets its own node snapshot,
  // live source projections, output packets, lifetime and fresh execution id.
  return {
    graph: cached.graph,
    plan: cached.plan,
    target: deriveCanvasNode(current),
    directSources
  }
}
