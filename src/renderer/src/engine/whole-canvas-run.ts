// A GUI-owned whole-canvas grant: no enumeration by the client, no truncated target list.
import type { Editor, TLShapeId } from 'tldraw'
import type { ProviderSummary } from '@shared/types'
import { canonicalFlowJson } from '@shared/agent-flow/semantic-revision'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { deriveGraph } from '../canvas/graph'
import { runWorkflow, withoutAgentFlowControlledNodes } from './executor'
import { compileIterationGraph } from './topology'
import { guiWorkflowInputOptions } from '../stores/workflowInput'

function capture(
  editor: Editor,
  projectId: string
): {
  graph: ReturnType<typeof deriveGraph>
  intent: string
} {
  const full = deriveGraph(editor)
  const graph = withoutAgentFlowControlledNodes(full)
  // Keep order (many-input order and scheduling are semantic). Pin graph-owned
  // children as well: changing their parameters changes their parent's work.
  // Shape positions, selection, timestamps and normal progress are not inputs.
  const intent = canonicalFlowJson({
    version: 1,
    projectId,
    nodes: full.nodes.map((node) => {
      const shape = editor.getShape<NodeCardShape>(node.id as TLShapeId)
      if (!shape) throw new Error('REVISION_CONFLICT')
      return {
        id: node.id,
        type: node.type,
        contractVersion: node.contractVersion,
        ports: node.ports,
        title: node.title,
        config: shape.props.config,
        text: shape.props.text,
        mediaId: shape.props.mediaId,
        mediaPath: shape.props.mediaPath,
        mediaMime: shape.props.mediaMime,
        // Variable cards can source frozen output/manifest rather than their display text.
        pinnedOutput: shape.meta?.pinnedOutput,
        storyboardFrameRefs: shape.meta?.storyboardFrameRefs,
        storyboardFrameTakes: shape.meta?.storyboardFrameTakes,
        flowAssetRef: shape.meta?.flowAssetRef,
        compositeManifest: shape.meta?.compositeManifest,
        compositeVersion: shape.meta?.compositeVersion,
        humanTask: shape.meta?.humanTask,
        humanTaskPending: shape.meta?.humanTaskPending,
        humanTaskView: shape.meta?.humanTaskView,
        humanTaskDraft: shape.meta?.humanTaskDraft,
        stateMachine: shape.meta?.stateMachine,
        stateMachinePending: shape.meta?.stateMachinePending
      }
    }),
    edges: full.edges,
    ownedCanvasIds: graph.nodes.map((n) => n.id)
  })
  return { graph, intent }
}

export interface WholeCanvasPlan {
  graph: ReturnType<typeof deriveGraph>
  nodeCount: number
  edgeCount: number
  scopeHash: string
  /** Never send to main, CLI or MCP. Recheck synchronously after any awaited consent. */
  assertCurrent: () => void
}

export async function planWholeCanvas(editor: Editor, projectId: string): Promise<WholeCanvasPlan> {
  const { graph, intent } = capture(editor, projectId)
  const compiled = compileIterationGraph(graph)
  if (compiled.invalidScope) throw new Error('INVALID_WORKFLOW_SCOPE')
  if (!compiled.order) throw new Error('WORKFLOW_CYCLE')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(intent))
  const scopeHash = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join(
    ''
  )
  const assertCurrent = (): void => {
    if (capture(editor, projectId).intent !== intent) throw new Error('REVISION_CONFLICT')
  }
  // Hashing is asynchronous: an edit while hashing must not receive the old receipt.
  assertCurrent()
  return {
    graph,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    scopeHash,
    assertCurrent
  }
}

type WholeCanvasAdmission = {
  onExternalCommit?: import('@shared/agent-access/verify').RecordExternalCommit
  externalTaskId?: string
  expectedGraphVersion: number
  expectedScopeHash: string
  getGraphVersion: () => number
  abortSignal: AbortSignal
  /** 安全续跑：已成功步骤复用持久输出并跳过；出现即为续跑模式，不再弹 GUI 费用/输入确认。 */
  resumeCompletedNodeIds?: readonly string[]
}

export function assertWholeCanvasAdmission(
  plan: WholeCanvasPlan,
  args: Omit<WholeCanvasAdmission, 'abortSignal'>
): void {
  if (
    args.getGraphVersion() !== args.expectedGraphVersion ||
    args.expectedScopeHash !== plan.scopeHash
  )
    throw new Error('REVISION_CONFLICT')
  if (!plan.nodeCount) throw new Error('EMPTY_CANVAS')
  plan.assertCurrent()
}

export async function runAdmittedWholeCanvas(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  args: WholeCanvasAdmission,
  prepared?: WholeCanvasPlan
): ReturnType<typeof runWorkflow> {
  const plan = prepared ?? (await planWholeCanvas(editor, projectId))
  const assertCurrent = (): void => assertWholeCanvasAdmission(plan, args)
  if (args.abortSignal.aborted) return 'cancelled'
  const resumeMode = args.resumeCompletedNodeIds !== undefined
  // The GUI whole-run kernel is the sole execution authority: full fee consent,
  // input dialogs, human waits, previous unknown supplier receipts, and DAG scheduling.
  return runWorkflow(
    editor,
    projectId,
    providers,
    {
      ...(resumeMode ? {} : guiWorkflowInputOptions),
      ...(resumeMode ? { confirmPaidRerun: true, inputs: [] } : {}),
      abortSignal: args.abortSignal,
      onExternalCommit: args.onExternalCommit,
      ...(args.externalTaskId ? { externalTaskId: args.externalTaskId } : {}),
      ...(resumeMode ? { resumeCompletedNodeIds: args.resumeCompletedNodeIds } : {})
    },
    { graph: plan.graph, assertCurrent }
  )
}
