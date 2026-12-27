// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi, onTestFinished } from 'vitest'
import { createShapeId, createTLStore, defaultBindingUtils, defaultTools, Editor } from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import * as graph from '@renderer/canvas/graph'
import * as values from '@renderer/nodes/nodeValues'
import { getNodeType, registerNodeType } from '@renderer/nodes/registry'
import {
  mountIsolatedCompositeTopology,
  prepareIsolatedCompositeStep
} from '@renderer/engine/isolated-composite-topology'
import { runNodeManually } from '@renderer/engine/executor'
import { readNodeRunRecord } from '@renderer/engine/runRecord'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { installWindowApi, resetEnginePhase, stubProviders } from './helpers/flowHarness'

const [a, b, target, other] = ['source-a', 'source-b', 'target', 'other'].map(createShapeId)
const projectId = 'private-test'
const runId = 'composite-1'
let editor: Editor
let dispose: (() => void) | undefined
const read = () => prepareIsolatedCompositeStep(editor, projectId, runId, target)
const mount = () => {
  dispose = mountIsolatedCompositeTopology(editor, projectId, runId, ['text'])
  expect(dispose).toBeTypeOf('function')
}
beforeAll(registerAllNodeTypes)
beforeEach(() => {
  resetEnginePhase()
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
  editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    getContainer: () => document.createElement('div')
  })
  for (const [index, id] of [a, b, target, other].entries()) {
    editor.createShape({
      id,
      type: 'node-card',
      x: index * 400,
      y: 0,
      props: { nodeType: 'text', title: id, text: ['A', 'B', 'END', 'MUST_NOT_LEAK'][index] }
    })
  }
  for (const [index, id] of [a, b].entries())
    expect(
      graph.createEdge(
        editor,
        { shapeId: id, portId: 'out-text' },
        { shapeId: target, portId: 'in-text' },
        false,
        2 - index
      )
    ).toBe(true)
  return installWindowApi({})
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  editor.dispose()
  vi.restoreAllMocks()
})

it('isolates the editor, project and execution; cleanup retires the cache', () => {
  expect(read()).toBeUndefined()
  mount()
  expect(read()?.directSources.map((n) => n.id)).toEqual([a, b])
  expect(prepareIsolatedCompositeStep(editor, 'other-project', runId, target)).toBeUndefined()
  expect(prepareIsolatedCompositeStep(editor, projectId, 'other-run', target)).toBeUndefined()
  expect(prepareIsolatedCompositeStep(editor, projectId, undefined, target)).toBeUndefined()
  dispose?.()
  dispose = undefined
  expect(read()).toBeUndefined()
})

it('reuses adjacency but reads the current target and producer body, config and status', () => {
  mount()
  const initial = read()!
  editor.updateShape({
    id: target,
    type: 'node-card',
    props: {
      text: 'V2',
      config: '{"key":2}',
      title: 'changed',
      exec: 'queued'
    }
  })
  editor.updateShape({
    id: a,
    type: 'node-card',
    props: { text: 'A2' },
    meta: { nodeResult: 'current' }
  })
  const next = read()!
  expect(next.plan).toBe(initial.plan)
  expect(next.target).toMatchObject({
    content: { text: 'V2' },
    params: { config: '{"key":2}' },
    title: 'changed',
    exec: { status: 'queued' }
  })
  expect(next.directSources[0].content).toEqual({ kind: 'text', text: 'A2' })
  expect(initial.directSources[0].content).toEqual({ kind: 'text', text: 'A' })
})

it('invalidates on arrow order, binding retarget, deletion, recreation and dynamic types', () => {
  mount()
  const plan = read()!.plan
  const edgeId = plan.incoming.get(target)!.find((edge) => edge.from.nodeId === a)!.id
  const arrow = editor.getCurrentPageShapes().find((shape) => shape.id === edgeId)!
  editor.updateShape({ id: arrow.id, type: 'arrow', meta: { ...arrow.meta, connectOrder: 17 } })
  const changed = read()!
  expect(changed.plan).not.toBe(plan)
  expect(
    changed.plan.incoming.get(target)!.find((edge) => edge.from.nodeId === a)?.connectOrder
  ).toBe(17)
  const start = editor
    .getBindingsFromShape(arrow.id, 'arrow')
    .find((b) => b.props.terminal === 'start')!
  editor.updateBinding({ id: start.id, type: 'arrow', toId: other })
  expect(read()!.directSources.map((n) => n.id)).toEqual([b, other])
  editor.deleteShape(arrow.id)
  expect(read()!.directSources.map((n) => n.id)).toEqual([b])
  editor.deleteShape(b)
  editor.createShape({ id: b, type: 'node-card', props: { nodeType: 'text', text: 'replacement' } })
  expect(read()!.directSources).toEqual([])
  editor.updateShape({ id: b, type: 'node-card', props: { nodeType: 'structured' } })
  expect(read()).toBeUndefined()
})

it('falls back for dynamic, nested and unknown nodes and changed node registrations', () => {
  for (const type of ['structured', 'code', 'composite', 'iterate', 'agent', 'unknown']) {
    expect(mountIsolatedCompositeTopology(editor, projectId, runId, ['text', type])).toBeUndefined()
  }
  mount()
  expect(read()).toBeDefined()
  const original = getNodeType('text')!
  try {
    registerNodeType({ ...original, resolvePorts: () => original.ports })
    expect(read()).toBeUndefined()
  } finally {
    registerNodeType(original)
  }
})

it('the executor projects only direct inputs in connection order and reads current pinned versions', async () => {
  mount()
  const derive = vi.spyOn(graph, 'deriveGraph')
  // The immutable version must be readable from the same project; the snapshot
  // alone is not a version receipt. Keep both prior revisions and every order assertion.
  const versions = new Map(['1','2'].map(revision=>['v'+revision,{
    projectId,ref:{assetId:'asset-a',versionId:'v'+revision,sourceNodeId:a,sourcePortId:'out-text'},
    value:{kind:'text',text:'A'+revision}
  }]))
  const lookups: string[] = []
  const restore = installWindowApi({readFlowAsset: async (q:{projectId:string;versionId:string})=>{
    lookups.push(q.projectId+':'+q.versionId)
    const item=q.projectId === projectId ? versions.get(q.versionId) : undefined
    return item ? {ok:true,data:item} : {ok:false,error:{code:'ASSET_VERSION_MISSING'}}
  }})
  onTestFinished(restore)
  const project = vi.spyOn(values, 'projectNodeVisibility')
  const run = () =>
    runNodeManually(editor, projectId, stubProviders(), target, undefined, undefined, {
      chain: [],
      compositeRunId: runId,
      headless: true
    })
  const record = () => readNodeRunRecord(editor.getShape<NodeCardShape>(target)?.meta.nodeRun)!
  let previousId: string | undefined
  for (const rev of ['1', '2']) {
    editor.updateShape({
      id: a,
      type: 'node-card',
      meta: {
        pinnedOutput: JSON.stringify({
          version: 1,
          outputs: { 'out-text': { kind: 'text', text: 'A' + rev } }
        }),
        flowAssetRef: JSON.stringify({
          assetId: 'asset-a',
          versionId: 'v' + rev,
          sourceNodeId: a,
          sourcePortId: 'out-text'
        }),
        nodeRun: { runId: 'previous', status: 'failed' }
      }
    })
    expect((await run()).status).toBe('done')
    const current = record()
    expect(current.nodeExecutionId).toBeTruthy()
    expect(current.nodeExecutionId).not.toBe(previousId)
    previousId = current.nodeExecutionId
    expect(current.inputs['in-text']).toEqual([
      { nodeId: b, portId: 'out-text' },
      { nodeId: a, portId: 'out-text', assetId: 'asset-a', versionId: 'v' + rev }
    ])
    expect(current.outputValues?.['out-text']).toEqual([
      { kind: 'text', text: ['B', 'A' + rev, 'END'].join('\n$$$\n') }
    ])
    expect(JSON.stringify(current)).not.toContain('MUST_NOT_LEAK')
  }
  expect(derive).toHaveBeenCalledTimes(1)
  expect(lookups).toEqual([projectId+':v1',projectId+':v2'])
  expect(project.mock.calls.map(([node]) => node.id)).toEqual(expect.arrayContaining([a,b]))
  expect(project.mock.calls.map(([node]) => node.id)).not.toContain(other)
})
