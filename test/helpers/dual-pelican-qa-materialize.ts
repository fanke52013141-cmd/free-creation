// @vitest-environment jsdom
import { expect, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { Editor, createTLStore, defaultBindingUtils, defaultTools, defaultShapeUtils } from 'tldraw'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { NodeCardUtil } from '@renderer/canvas/NodeCardShape'
import { deriveGraph } from '@renderer/canvas/graph'
import { commitFlowGraph } from '@renderer/canvas/flow-build-actions'
import * as saveBarrier from '@renderer/canvas/flow-asset-actions'
import { useAppStore } from '@renderer/stores/app'
import { FlowBuilderHost } from '../../src/main/agent-flow/builder-host'
import { FlowDefinitionStore } from '../../src/main/agent-flow/definition-store'
import { getDb } from '../../src/main/store/db'
import { createProject, openProject, saveProject } from '../../src/main/store/projects.repo'
import { FlowGraphSchema, validateFlowGraph } from '../../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../../src/shared/agent-flow/flow-graph-compiler'
import { registerAllNodeTypes } from './registerNodes'
import { pelicanGraph, QA_STAGES } from '../harness/agent-flow/stage-workspace/pelican-graph'

/** Build and re-open one synthetic project through real public host + renderer paths. */
export function dualPelicanGraph() {
  const g = pelicanGraph()
  const board = g.nodes.find((n) => n.nodeId === 'board')!
  const alt = structuredClone(board)
  alt.nodeId = 'board-alt'
  alt.title = '未选择的备用汇总'
  for (const selector of alt.scopedInputs!.selectors) {
    if (selector.consumer.kind === 'tool') selector.consumer.nodeId = alt.nodeId
  }
  const fin = structuredClone(board)
  fin.nodeId = 'board-final'
  fin.title = '选定的成稿汇总'
  fin.scopedInputs!.selectors = [
    {
      sourceStageKey: 'board',
      sourcePortId: 'out-json',
      path: '',
      consumer: { kind: 'tool', nodeId: 'board-final', targetPortId: 'in-json' },
      as: 'json',
      required: true
    }
  ]
  g.nodes.push(alt, fin)
  g.edges.push(
    ...g.edges
      .filter((e) => e.to.nodeId === 'board')
      .map((e) => ({ ...e, to: { ...e.to, nodeId: 'board-alt' } }))
  )
  g.edges.push({
    kind: 'data',
    from: { nodeId: 'board', portId: 'out-json' },
    to: { nodeId: 'board-final', portId: 'in-json' }
  })
  g.exits = ['board-final', 'board-alt']
  g.graphId = 'pelican-two-outputs'
  return FlowGraphSchema.parse(g)
}
export async function materializeDualPelican(
  reservedId?: string,
  beforeReopen: () => void = () => {}
) {
  vi.stubGlobal('crypto', webcrypto)
  registerAllNodeTypes()
  const shapeUtils = [
    ...defaultShapeUtils.filter((x) => x.type !== 'arrow'),
    CarrierArrowUtil,
    NodeCardUtil
  ]
  const editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: 'select',
    getContainer: () => document.createElement('div')
  })
  try {
    const meta = createProject('隔离鹈鹕五阶段', undefined, reservedId),
      projectId = meta.id
    useAppStore.getState().openProject(meta)
    const save = () =>
      saveProject({
        id: projectId,
        tldrawSnapshot: editor.store.getStoreSnapshot('document'),
        graph: deriveGraph(editor)
      })
    save()
    const graph = dualPelicanGraph()
    const validation = validateFlowGraph(graph)
    expect(validation.ok, JSON.stringify(validation)).toBe(true)
    const compiled = compileFlowGraph(graph)
    expect(compiled.runtimeErrors).toEqual([])
    expect(compiled.runnable).toBe(true)
    const b = new FlowBuilderHost(
      getDb(),
      openProject,
      (id) => id === projectId,
      async () => {
        throw Error('model forbidden in graph construction')
      }
    )
    const defs = new FlowDefinitionStore(getDb(), openProject)
    const d = defs.publishGraph({ projectId, graph, name: graph.name, definitionId: graph.graphId })
    const proposal = {
      projectId,
      graph: d.graph,
      requestId: 'pelican-baseline',
      sourceGraph: { definitionId: d.definitionId, version: d.version, contentHash: d.contentHash }
    }
    const preview = await b.proposeGraph(proposal)
    expect((await b.proposeGraph(proposal)).buildId).toBe(preview.buildId)
    expect(preview.nodes).toHaveLength(12)
    expect(preview.edges).toHaveLength(13)
    expect(openProject(projectId)!.nodes).toHaveLength(0)
    const ticket = { projectId, buildId: preview.buildId }
    await expect(b.confirmGraph(ticket)).rejects.toMatchObject({ code: 'FLOW_BUILD_UNCONFIRMED' })
    // Explicit synthetic renderer transport in this engineering fixture only. No real human
    // decision or approval receipt is produced, and no product approval path is changed.
    vi.stubGlobal('api', {
      openProject: async (id: string) => ({ ok: true, data: openProject(id) }),
      graphFlowAgent: async (i: { action: string; projectId: string; buildId: string }) => ({
        ok: true,
        data: i.action === 'authorize' ? await b.authorizeGraph(i) : await b.confirmGraph(i)
      })
    })
    vi.spyOn(saveBarrier, 'ensureCanvasSaved').mockImplementation(async () => {
      expect(save()).not.toBeNull()
    })
    const committed = await commitFlowGraph(editor, preview)
    expect(committed.state).toBe('committed')
    beforeReopen()
    const saved = openProject(projectId)!
    expect(saved.nodes).toHaveLength(12)
    expect(saved.edges).toHaveLength(13)
    const names = new Set(saved.nodes.map((n) => n.id))
    for (const k of [
      ...QA_STAGES,
      'role-tool',
      'scene-tool',
      'prop-tool',
      'board-alt',
      'board-final'
    ])
      expect(names.has('shape:' + k)).toBe(true)
    const inputs = saved.edges.filter(
      (e) => e.to.nodeId === 'shape:board' && e.to.portId === 'in-text'
    )
    expect(inputs.map((e) => e.from.nodeId).sort()).toEqual([
      'shape:prop',
      'shape:role',
      'shape:scene'
    ])
    return { file: saved, preview: committed }
  } finally {
    editor.dispose()
  }
}
