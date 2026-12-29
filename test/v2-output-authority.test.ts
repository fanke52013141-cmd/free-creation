// @vitest-environment jsdom
import { afterEach, beforeEach, beforeAll, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDb, closeDb } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { LocalAccessService } from '../src/main/agent-access/service'
import { computeInputFingerprint } from '../src/shared/engine/input-fingerprint'
import { savedNodeOutputs } from '../src/shared/agent-access/saved-output'
import { currentCanvasOutputs, outputReadScope } from '@renderer/engine/resultFreshness'
import { deriveGraph } from '@renderer/canvas/graph'
import { runNodeManually } from '@renderer/engine/executor'
import { getNodeType } from '@renderer/nodes/registry'
import {
  buildFlowEditor,
  resetEnginePhase,
  installWindowApi,
  fullModelCatalogApi,
  stubProviders,
  mediaEnvelopeOk
} from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

let dir = '',
  old: string | undefined
beforeAll(() => registerAllNodeTypes())
beforeEach(() => {
  old = process.env.CANVAS_DATA_DIR
  dir = mkdtempSync(join(tmpdir(), 'fc-v2-output-'))
  process.env.CANVAS_DATA_DIR = dir
})
afterEach(() => {
  closeDb()
  resetEnginePhase()
  if (old === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = old
  rmSync(dir, { force: true, recursive: true })
})
function persist(id: string, h: ReturnType<typeof buildFlowEditor>) {
  expect(
    saveProject({
      id,
      graph: deriveGraph(h.editor),
      tldrawSnapshot: { store: Object.fromEntries(h.shapes) }
    })
  ).not.toBeNull()
  closeDb()
  return openProject(id)!
}
it.each(['failed', 'cancelled', 'running', 'skipped', 'partial', 'success', 'none'] as const)(
  'O01/O02/O07 persisted JSON: %s',
  async (state) => {
    const p = createProject('isolated output states')
    const passed = {
      runId: 'prior',
      status: 'success',
      startedAt: 1,
      inputs: {},
      outputValues: { 'out-json': { kind: 'json', data: { old: true } } }
    }
    const receipt =
      state === 'none'
        ? {}
        : {
            nodeRun:
              state === 'partial'
                ? { runId: 'now', status: 'success', startedAt: 2 }
                : { runId: 'now', status: state, startedAt: 2, inputs: {} }
          }
    const h = buildFlowEditor([
      {
        id: 'shape:j',
        nodeType: 'json',
        text: '{"body":1}',
        meta: { ...receipt, nodeRunHistory: [passed] }
      }
    ])
    const f = persist(p.id, h),
      s = new FlowAssetStore(getDb(), openProject),
      cmd = {
        projectId: p.id,
        nodeId: 'shape:j',
        portId: 'out-json',
        expectedGraphVersion: f.meta.graphVersion,
        submissionId: 'fresh',
        traceId: 'trace',
        spanId: 'span'
      }
    const app = new LocalAccessService({
      instanceId: 'check',
      appVersion: 'test',
      activeProjectId: () => null,
      exportDirectory: dir
    })
    const read = await app.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      operationId: 'output.get',
      expectedDataStoreId: app.dataStoreId,
      clientId: 'cli',
      requestId: 'read',
      input: { projectId: p.id, nodeId: cmd.nodeId }
    })
    expect(read.status).toBe('completed')
    const allowed = state === 'success' || state === 'none'
    expect((read.data as { outputs: unknown[] }).outputs).toHaveLength(allowed ? 1 : 0)
    expect(
      Object.keys(currentCanvasOutputs(h.editor, h.node(cmd.nodeId)!, outputReadScope(p.id)))
    ).toHaveLength(allowed ? 1 : 0)
    if (allowed) expect(s.submit(cmd).value).toEqual({ kind: 'json', data: { body: 1 } })
    else expect(() => s.submit(cmd)).toThrow('ASSET_OUTPUT_UNAVAILABLE')
    expect(
      (f.tldrawSnapshot as { store: Record<string, { meta: { nodeRunHistory: unknown[] } }> })
        .store[cmd.nodeId].meta.nodeRunHistory
    ).toEqual([passed])
  }
)
it('O03/O08 legacy scoped delivery is not a public canvas output: GUI and persisted public service agree; internal receipt remains usable', async () => {
  const p = createProject('isolated route'),
    source = 'shape:material',
    target = 'shape:process'
  const nodes = [
    { id: source, nodeType: 'text', text: 'unselected' },
    { id: target, nodeType: 'processor', config: { operation: 'pass' } }
  ]
  const h = buildFlowEditor(nodes),
    n = deriveGraph(h.editor).nodes.find((x) => x.id === target)!
  const run = {
    runId: 'r',
    status: 'success',
    startedAt: 1,
    inputs: {},
    commandId: 'cmd',
    commandLeaseId: 'lease',
    fixedInputs: [],
    nodeExecutionId: 'exec-1',
    outputPorts: ['out-value'],
    inputFingerprint: computeInputFingerprint({
      contractVersion: n.contractVersion!,
      text: '',
      config: h.node(target)!.props.config,
      sources: []
    })
  }
  const meta = { nodeRun: run, nodeResult: JSON.stringify({ kind: 'text', text: 'official' }) }
  Object.assign(h.node(target)!.meta, meta)
  const a = persist(p.id, h)
  const db = getDb(),
    store = new FlowAssetStore(db, openProject)
  const request = {
    projectId: p.id,
    nodeId: target,
    portId: 'out-value',
    expectedGraphVersion: a.meta.graphVersion,
    submissionId: 'seed',
    traceId: 'trace',
    spanId: 'span'
  }
  const original = store.submit(request)
  const current = buildFlowEditor(
    [nodes[0], { ...nodes[1], meta }],
    [{ id: 'shape:unused', from: source, fromPort: 'out-text', to: target, toPort: 'in-value' }]
  )
  saveProject({
    id: p.id,
    graph: deriveGraph(current.editor),
    tldrawSnapshot: { store: Object.fromEntries(current.shapes) }
  })
  const cmd = {
    ...request,
    expectedGraphVersion: openProject(p.id)!.meta.graphVersion,
    submissionId: 'next'
  }
  const c = {
    schemaVersion: 1,
    kind: 'node.execute',
    projectId: p.id,
    commandId: 'cmd',
    targetNodeId: target,
    agentNodeId: 'owner',
    taskId: 'task',
    expectedSemanticRevision: 'sha256:' + 'a'.repeat(64),
    contractVersion: n.contractVersion,
    inputs: [],
    routedInputEdgeIds: [],
    traceId: 'trace',
    spanId: 'span'
  }
  const proof = {
    projectId: p.id,
    commandId: 'cmd',
    targetNodeId: target,
    taskId: 'task',
    runId: 'r',
    nodeExecutionId: 'exec-1',
    state: 'committed',
    inputs: [],
    inputFingerprint: run.inputFingerprint,
    outputRefs: [original.ref]
  }
  expect(() => store.previewForFlow(cmd)).toThrow('ASSET_OUTPUT_UNAVAILABLE')
  db.prepare(
    'INSERT INTO flow_command_tasks(task_id,project_id,agent_node_id,max_steps) VALUES (?,?,?,?)'
  ).run('task', p.id, 'owner', 5)
  db.prepare(
    'INSERT INTO flow_commands(project_id,command_id,signature,command_json,target_node_id,task_id,lease_id,owner_session,run_id,state,receipt_json,created_at,admitted) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    p.id,
    'cmd',
    'test',
    JSON.stringify(c),
    target,
    'task',
    'lease',
    'test',
    'r',
    'committed',
    JSON.stringify(proof),
    1,
    1
  )
  expect(store.previewForFlow(cmd)).toEqual(original.value)
  expect(() => store.submit(cmd)).toThrow('ASSET_OUTPUT_UNAVAILABLE')
  expect(
    currentCanvasOutputs(current.editor, current.node(target)!, outputReadScope(p.id))
  ).toEqual({})
  const app = new LocalAccessService({
    instanceId: 'check',
    appVersion: 'test',
    activeProjectId: () => null,
    exportDirectory: dir
  })
  const r = await app.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId: 'output.get',
    expectedDataStoreId: app.dataStoreId,
    clientId: 'cli',
    requestId: 'public',
    input: { projectId: p.id, nodeId: target }
  })
  expect(r.status).toBe('completed')
  expect((r.data as { outputs: unknown[] }).outputs).toEqual([])
  for (const dirty of [
    { ...meta, nodeRun: { ...run, status: 'failed' } },
    { ...meta, nodeResult: JSON.stringify({ kind: 'text', text: 'substituted' }) },
    { ...meta, nodeRun: { ...run, commandLeaseId: 'fake' } }
  ]) {
    Object.assign(current.node(target)!.meta, dirty)
    saveProject({
      id: p.id,
      graph: deriveGraph(current.editor),
      tldrawSnapshot: { store: Object.fromEntries(current.shapes) }
    })
    expect(() =>
      store.previewForFlow({ ...cmd, expectedGraphVersion: openProject(p.id)!.meta.graphVersion })
    ).toThrow('ASSET_OUTPUT_UNAVAILABLE')
  }
  expect(db.prepare('SELECT COUNT(*) n FROM flow_asset_versions').get()).toEqual({ n: 1 })
})
it.each(['json', 'storyboard'])(
  'N06 %s rejected projection and concurrent human body edits are never committed',
  async (kind) => {
    const p = createProject('isolated body'),
      id = 'shape:doc'
    const h = buildFlowEditor([{ id, nodeType: kind, text: '{"initial":1}' }])
    const spec = getNodeType(kind)!,
      executor = spec.executor!
    try {
      spec.executor = async (ctx) => {
        ctx.updateProps({ text: '{"candidate":1}' })
        h.editor.updateShape({
          id: h.node(id)!.id,
          type: 'node-card',
          props: { text: '{"human":2}' }
        })
        return { status: 'done' }
      }
      expect((await runNodeManually(h.editor, p.id, [], h.node(id)!.id)).status).not.toBe('done')
      expect(h.node(id)!.props.text).toBe('{"human":2}')
      spec.executor = async (ctx) => {
        ctx.updateProps({ text: 'bad' })
        return { status: 'failed', reason: 'intentional invalid candidate' }
      }
      expect((await runNodeManually(h.editor, p.id, [], h.node(id)!.id)).status).toBe('failed')
      expect(h.node(id)!.props.text).toBe('{"human":2}')
    } finally {
      spec.executor = executor
    }
  }
)
it.each(['changed-mode', 'changed-schema', 'valid-absence'] as const)(
  'O03 individual downstream generation %s counts exact provider dispatches',
  async (mode) => {
    const p = createProject('isolated optional'),
      src = 'shape:source',
      dst = 'shape:gen'
    const config =
      mode === 'changed-schema'
        ? { mode: 'json', jsonSchema: { id: 'list.items', version: 1 } }
        : { mode: 'markdown' }
    const stored =
      mode === 'valid-absence'
        ? { kind: 'markdown', text: 'already completed' }
        : mode === 'changed-schema'
          ? { kind: 'json', data: { invalid: true } }
          : { kind: 'text', text: 'previous text' }
    const h = buildFlowEditor(
      [
        {
          id: src,
          nodeType: 'ai-process',
          config,
          meta: {
            nodeRun: { runId: 'r', startedAt: 1, status: 'success', inputs: {} },
            nodeResult: JSON.stringify(stored)
          }
        },
        {
          id: dst,
          nodeType: 'image-gen',
          text: 'local prompt',
          config: { modelKey: 'stub-image::m-image' }
        }
      ],
      [{ from: src, fromPort: 'out-text', to: dst, toPort: 'in-text' }]
    )
    let submitted = 0
    const restore = installWindowApi({
      ...fullModelCatalogApi(),
      gateway: {
        imageGenerate: async () => {
          submitted++
          return mediaEnvelopeOk('media', 'project.png', 'image/png')
        }
      }
    })
    try {
      await runNodeManually(h.editor, p.id, stubProviders(), h.node(dst)!.id)
      expect(submitted).toBe(mode === 'valid-absence' ? 1 : 0)
    } finally {
      restore()
    }
  }
)

it('N07 two materialized PNG outputs survive separate producer/result removal and SQLite/project reopen', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const { writeFileSync, readFileSync } = await import('node:fs')
  const { getMediaAsset, importMedia } = await import('../src/main/store/media.repo')
  const p = createProject('isolated results'),
    id = 'shape:gen'
  const h = buildFlowEditor([
    {
      id,
      nodeType: 'image-gen',
      text: 'synthetic test',
      config: { modelKey: 'stub-image::m-image' }
    }
  ])
  let calls = 0
  const files = new Map<string, Buffer>()
  const restore = installWindowApi({
    ...fullModelCatalogApi(),
    gateway: {
      imageGenerate: async () => {
        calls++
        const c = createCanvas(2, 2),
          g = c.getContext('2d')
        g.fillStyle = calls === 1 ? 'red' : 'blue'
        g.fillRect(0, 0, 2, 2)
        const bytes = c.toBuffer('image/png'),
          file = join(dir, calls + '.png')
        writeFileSync(file, bytes)
        const a = await importMedia(p.id, file, { allowedRoots: [dir] })
        if (!a.ok) throw Error(a.reason)
        files.set(a.asset.id, bytes)
        return mediaEnvelopeOk(a.asset.id, a.asset.path, a.asset.mime)
      }
    }
  })
  try {
    for (let i = 0; i < 2; i++)
      expect((await runNodeManually(h.editor, p.id, stubProviders(), h.node(id)!.id)).status).toBe(
        'done'
      )
    expect(calls).toBe(2)
    const assets = [...h.shapes.values()]
      .filter((n) => n.type === 'node-card' && 'props' in n && n.props.nodeType === 'image')
      .map((n) => h.node(n.id)!)
    expect(assets).toHaveLength(2)
    expect(new Set(assets.map((a) => a.meta.artifactRunId)).size).toBe(2)
    const f = persist(p.id, h)
    for (const deleted of [id, assets[0].id]) {
      const store = { ...(f.tldrawSnapshot as { store: Record<string, unknown> }).store }
      delete store[deleted]
      const nodes = f.nodes.filter((n) => n.id !== deleted)
      saveProject({ id: p.id, graph: { nodes, edges: [], groups: [] }, tldrawSnapshot: { store } })
      closeDb()
      const saved = openProject(p.id)!
      expect(saved.nodes.some((n) => n.id === deleted)).toBe(false)
      for (const a of assets.filter((n) => n.id !== deleted)) {
        const asset = getMediaAsset(a.props.mediaId)!
        expect(savedNodeOutputs(saved, a.id, () => undefined)['out-image']).toMatchObject({
          kind: 'image',
          mediaId: asset.id
        })
        expect(readFileSync(join(dir, asset.path))).toEqual(files.get(asset.id))
        expect(a.meta.artifactProducerId).toBe(id)
      }
    }
  } finally {
    restore()
  }
})

it.each(['json', 'storyboard'] as const)(
  'N06 %s late delivery after cancellation or canvas switch never overwrites either canvas',
  async (kind) => {
    const { invalidateNodeLifetimes } = await import('@renderer/engine/node-lifetime')
    const oldProject = createProject('isolated earlier project'),
      newProject = createProject('isolated later project')
    const id = 'shape:document',
      oldBody = kind === 'json' ? '{"original":"A"}' : '{"shots":[{"id":"S01","自定义":"A"}]}'
    const newBody = kind === 'json' ? '{"original":"C"}' : '{"shots":[{"id":"S01","自定义":"C"}]}'
    const spec = getNodeType(kind)!,
      original = spec.executor!
    try {
      for (const stop of ['abort', 'switch']) {
        const h = buildFlowEditor([{ id, nodeType: kind, text: oldBody }])
        const next = buildFlowEditor([{ id, nodeType: kind, text: newBody }])
        const controller = new AbortController()
        spec.executor = async (context) => {
          context.updateProps({ text: '{"attempt":"staged"}' })
          if (stop === 'abort') controller.abort()
          else invalidateNodeLifetimes(h.editor)
          context.updateProps({ text: '{"attempt":"late"}' })
          return { status: 'done' }
        }
        const r = await runNodeManually(
          h.editor,
          oldProject.id,
          [],
          h.node(id)!.id,
          undefined,
          undefined,
          undefined,
          { abortSignal: controller.signal }
        )
        expect(r.status).not.toBe('done')
        expect(h.node(id)!.props.text).toBe(oldBody)
        expect(next.node(id)!.props.text).toBe(newBody)
        expect(persist(oldProject.id, h).nodes[0]?.content).toMatchObject({ text: oldBody })
        expect(persist(newProject.id, next).nodes[0]?.content).toMatchObject({ text: newBody })
      }
    } finally {
      spec.executor = original
    }
  }
)

it('O08 snapshot alias resolution is identical for freezing and reading, with no new assets on ambiguous snapshots', () => {
  const p = createProject('isolated aliases'),
    id = 'shape:doc',
    h = buildFlowEditor([{ id, nodeType: 'json', text: '{"good":1}' }])
  const shape = h.node(id)!,
    graph = deriveGraph(h.editor)
  const save = (store: Record<string, unknown>) => {
    saveProject({ id: p.id, graph, tldrawSnapshot: { store } })
    closeDb()
    return openProject(p.id)!
  }
  const clean = save({ doc: { ...shape, id: 'doc' } })
  const req = {
    projectId: p.id,
    nodeId: id,
    portId: 'out-json',
    expectedGraphVersion: clean.meta.graphVersion,
    submissionId: 'clean',
    traceId: 'trace',
    spanId: 'span'
  }
  const expected = { kind: 'json', data: { good: 1 } }
  expect(new FlowAssetStore(getDb(), openProject).submit(req).value).toEqual(expected)
  expect(savedNodeOutputs(clean, id, () => undefined)['out-json']).toEqual(expected)
  const bad = save({
    doc: { ...shape, id: 'doc' },
    [id]: { ...shape, props: { ...shape.props, text: '{"other":1}' } }
  })
  expect(savedNodeOutputs(bad, id, () => undefined)).toEqual({})
  expect(() =>
    new FlowAssetStore(getDb(), openProject).submit({
      ...req,
      submissionId: 'bad',
      expectedGraphVersion: bad.meta.graphVersion
    })
  ).toThrow('ASSET_OUTPUT_UNAVAILABLE')
  expect(getDb().prepare('SELECT COUNT(*) n FROM flow_asset_versions').get()).toEqual({ n: 1 })
})

it.each(['text', 'json'] as const)(
  'O05 owned immutable %s version stays fixed after an editable real canvas draft; missing version and other project cannot substitute it',
  async (kind) => {
    const { Editor, createTLStore, createShapeId, defaultBindingUtils, defaultTools } =
      await import('tldraw')
    const { NodeCardUtil } = await import('@renderer/canvas/NodeCardShape')
    const { CarrierArrowUtil } = await import('@renderer/canvas/CarrierArrowUtil')
    const { placeFlowAsset, createEditableAssetDraft } =
      await import('@renderer/canvas/flow-asset-actions')
    const shapeUtils = [NodeCardUtil, CarrierArrowUtil],
      editor = new Editor({
        store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
        shapeUtils,
        bindingUtils: defaultBindingUtils,
        tools: defaultTools,
        initialState: 'select',
        getContainer: () => document.createElement('div')
      })
    try {
      const p = createProject('isolated immutable ' + kind),
        other = createProject('unrelated'),
        id = createShapeId('source')
      editor.createShape({
        id,
        type: 'node-card',
        props: { nodeType: kind, text: kind === 'text' ? 'first' : '{"first":1}' }
      })
      const save = () => {
        saveProject({
          id: p.id,
          graph: deriveGraph(editor),
          tldrawSnapshot: editor.store.getStoreSnapshot('document')
        })
        return openProject(p.id)!
      }
      const first = save(),
        store = new FlowAssetStore(getDb(), openProject),
        port = kind === 'text' ? 'out-text' : 'out-json'
      const version = store.submit({
        projectId: p.id,
        nodeId: id,
        portId: port,
        expectedGraphVersion: first.meta.graphVersion,
        submissionId: 'v1',
        traceId: 't',
        spanId: 's'
      })
      const pinned = placeFlowAsset(editor, version, id)
      createEditableAssetDraft(
        editor,
        editor.getShape(pinned)! as import('@renderer/canvas/NodeCardShape').NodeCardShape,
        version.value
      )
      const draft = editor.getSelectedShapeIds()[0]
      expect(draft).not.toBe(pinned)
      editor.updateShape({
        id: draft,
        type: 'node-card',
        props: { text: kind === 'text' ? 'changed' : '{"changed":1}' }
      })
      const f = save()
      expect(store.readSavedOutputs(f, pinned)[port]).toEqual(version.value)
      expect(store.readSavedOutputs(f, draft)[port]).not.toEqual(version.value)
      expect(store.read(p.id, version.ref.versionId).value).toEqual(version.value)
      expect(store.readSavedOutputs({ ...f, meta: { ...f.meta, id: other.id } }, pinned)).toEqual(
        {}
      )
      const shape = editor.getShape(pinned)!
      editor.updateShape({
        id: pinned,
        type: 'node-card',
        meta: {
          ...shape.meta,
          flowAssetRef: JSON.stringify({ ...version.ref, versionId: 'missing-version' })
        }
      })
      const after = save()
      expect(store.readSavedOutputs(after, pinned)).toEqual({})
      expect(() =>
        store.submit({
          projectId: p.id,
          nodeId: pinned,
          portId: port,
          expectedGraphVersion: after.meta.graphVersion,
          submissionId: 'incorrect',
          traceId: 't',
          spanId: 's'
        })
      ).toThrow('ASSET_OUTPUT_UNAVAILABLE')
      expect(getDb().prepare('SELECT COUNT(*) n FROM flow_asset_versions').get()).toEqual({ n: 1 })
    } finally {
      editor.dispose()
    }
  }
)

it('O05 a damaged Flow binding cannot silently expose the mutable document or an invented output; cleared composite markers are ordinary', async () => {
  const { visibleOutputs } = await import('../src/shared/engine/output-visibility')
  const h = buildFlowEditor([{ id:'shape:j', nodeType:'text', text:'mutable' }])
  const shape = h.node('shape:j')!
  const text = { 'out-text': { kind:'text' as const, text:'mutable' } }
  const ref = JSON.stringify({ assetId:'a',versionId:'v',sourceNodeId:'doc',sourcePortId:'out-value' })
  const pinned = JSON.stringify({version:1,outputs:text})
  const run = (meta:Record<string,unknown>) => visibleOutputs(
    { ...shape,meta } as never, 'document', () => text, {projectId:'p'}
  ).outputs
  for(const damaged of [
    {flowAssetRef:ref}, {flowAssetRef:{oops:true}}, {flowAssetProjectId:'p'},
    {flowAssetRef:ref,pinnedOutput:JSON.stringify({version:1,outputs:{'out-other':text['out-text']}})}
  ]) expect(run(damaged)).toEqual({})
  expect(run({flowAssetRef:'',pinnedOutput:''})).toEqual(text)
  expect(run({pinnedOutput:pinned})).toEqual(text)
  expect(run({flowAssetRef:ref,pinnedOutput:pinned})).toEqual(text)
})

it.each(['running','skipped','stale','failed','waiting','changed-mode','changed-schema','valid-absence'] as const)(
  'O03 consumer sees no stale packet: %s; history and predecessor asset remain intact', async (state) => {
    const p = createProject('isolated state replay')
    const src='shape:source', dst='shape:gen'
    const spec = state === 'changed-schema' ? {mode:'json',jsonSchema:{id:'list.items',version:1}} : {mode:state==='changed-mode'||state==='valid-absence'?'markdown':'text'}
    const value = state==='changed-schema'?{kind:'json',data:{invalid:true}}:state==='valid-absence'?{kind:'markdown',text:'current completed markdown'}:{kind:'text',text:'never-send-stale-text'}
    const old = {runId:'old',startedAt:1,status:'success',inputs:{},outputPorts:['out-text']}
    const meta = {nodeRun:{...old,runId:'now',status:state==='waiting'?'skipped':['failed','running','skipped'].includes(state)?state:'success', ...(state==='waiting'?{waitingForInput:true}:{}), ...(state==='stale'?{inputFingerprint:'v1:OLD'}:{})},nodeRunHistory:[old],nodeResult:JSON.stringify(value)}
    const h=buildFlowEditor([
      {id:src,nodeType:'ai-process',config:spec,meta},
      {id:dst,nodeType:'image-gen',text:'own prompt',config:{modelKey:'stub-image::m-image'}},
      {id:'shape:saved',nodeType:'image',mediaId:'old-image-id',mediaMime:'image/png',mediaPath:'media/old.png',meta:{artifactProducerId:src,artifactRunId:'old'}}
    ],[{id:'shape:e',from:src,fromPort:'out-text',to:dst,toPort:'in-text'}])
    const calls: string[]=[]
    const restore=installWindowApi({...fullModelCatalogApi(),gateway:{ imageGenerate:async(args:unknown)=>{
      calls.push(JSON.stringify(args));return mediaEnvelopeOk('new-image','new.png','image/png')
    }}})
    try {
      await runNodeManually(h.editor,p.id,stubProviders(),h.node(dst)!.id)
      expect(calls.join('')).not.toContain('never-send-stale-text')
      const expectedCalls = state==='valid-absence'||state==='skipped'?1:0
      expect(calls).toHaveLength(expectedCalls)
      const g=persist(p.id,h)
      expect(g.nodes.filter(x=>x.type==='image')).toHaveLength(1+expectedCalls)
      expect((g.tldrawSnapshot as {store:Record<string,{meta:Record<string,unknown>}>}).store[src].meta.nodeRunHistory).toEqual([old])
      expect(savedNodeOutputs(g,'shape:saved',()=>undefined)['out-image']).toMatchObject({kind:'image', mediaId:'old-image-id'})
      expect(savedNodeOutputs(g,src,()=>undefined)['out-text']).toBeUndefined()
    } finally {restore()}
  }
)

it('N05 JSON commits upstream B, then disconnect, rerun and SQLite reopen preserve B instead of inventing or restoring the old body A',async()=>{
  const p=createProject('isolated-json-disconnect'),src='shape:source',dst='shape:target'
  const h=buildFlowEditor([{id:src,nodeType:'json',text:'{"from":"B"}'},{id:dst,nodeType:'json',text:'{"from":"A"}'}],[{id:'shape:edge1',from:src,fromPort:'out-json',to:dst,toPort:'in-json'}])
  expect((await runNodeManually(h.editor,p.id,[],h.node(dst)!.id)).status).toBe('done')
  expect(JSON.parse(h.node(dst)!.props.text)).toEqual({from:'B'})
  h.editor.deleteShapes(['shape:edge1' as never])
  const current = persist(p.id,h)
  expect(current.edges).toHaveLength(0)
  expect(current.nodes.find(n=>n.id===dst)?.content).toMatchObject({kind:'text',text:h.node(dst)!.props.text})
  expect((await runNodeManually(h.editor,p.id,[],h.node(dst)!.id)).status).toBe('done')
  const f=persist(p.id,h)
  expect(savedNodeOutputs(f,dst,()=>undefined)).toEqual({'out-json':{kind:'json',data:{from:'B'}}})
})

it('O02 an unrun computation has no result while manual typed structured data enforces its schema in GUI projection and persisted reading',()=>{
  const p=createProject('isolated-typed-body')
  const cases=[
    {id:'shape:never',nodeType:'processor',text:'not computed',config:{operation:'pass'}},
    {id:'shape:valid',nodeType:'structured',text:'[{"id":"one"}]',config:{schema:{id:'list.items',version:1}}},
    {id:'shape:invalid',nodeType:'structured',text:'{"invalid":1}',config:{schema:{id:'list.items',version:1}}}
  ]
  const h=buildFlowEditor(cases), f=persist(p.id,h)
  for(const c of cases){
    const expected=c.id==='shape:valid'?{'out-json':{kind:'json',data:[{id:'one'}]}}:{}
    expect(savedNodeOutputs(f,c.id,()=>undefined)).toEqual(expected)
    expect(currentCanvasOutputs(h.editor,h.node(c.id)!,outputReadScope(p.id))).toEqual(expected)
  }
})
it('O07 isolated processor validation cannot reuse prior frozen output, creates zero versions and changes no original fields',async()=>{
  const {runNodeTest}=await import('@renderer/engine/executor')
  const p=createProject('scratch isolation'),id='shape:proc'
  const old={kind:'text',text:'old-frozen'}, originalRun={runId:'prior',status:'failed',startedAt:1,inputs:{}}
  const h=buildFlowEditor([{id,nodeType:'processor',text:'unchanged',config:{operation:'pass'},meta:{
    nodeResult:JSON.stringify(old),nodeRun:originalRun,nodeRunHistory:[originalRun],pinnedOutput:JSON.stringify({version:1,outputs:{'out-value':old}})
  }}])
  const before=structuredClone(h.node(id)!)
  const r=await runNodeTest(h.editor,p.id,[],h.node(id)!.id,{'in-value':[{kind:'text',text:'isolated-only'}]})
  expect(r.status).toBe('done')
  expect(r.outputs['out-value']?.value).toEqual({kind:'text',text:'isolated-only'})
  expect(h.node(id)).toEqual(before)
  expect(getDb().prepare('SELECT count(*) n FROM flow_asset_versions').get()).toEqual({n:0})
})
it('O05 expired upstream pin cannot leak through a persisted intermediate computation or a preview; valid immutable control still runs exactly once', async()=>{
  const p=createProject('isolated transitive pins')
  const source='shape:fixed', intermediate='shape:pass', sink='shape:generate'
  const ref={assetId:'asset',versionId:'version',sourceNodeId:'origin',sourcePortId:'out-text'}
  const value={kind:'text',text:'immutable input'} as const
  const pin=JSON.stringify({version:1,outputs:{'out-text':value}})
  const opts={operation:'pass'},cfg=JSON.stringify(opts)
  const h=buildFlowEditor([
    {id:source,nodeType:'text',text:'never substitute',meta:{flowAssetProjectId:p.id,flowAssetRef:JSON.stringify(ref),pinnedOutput:pin}},
    {id:intermediate,nodeType:'processor',config:cfg,meta:{nodeRun:{runId:'old',status:'success',startedAt:1,inputs:{},inputFingerprint:computeInputFingerprint({contractVersion:getNodeType('processor')!.contractVersion,config:cfg,text:'',sources:[{nodeId:source,sourcePortId:'out-text',portId:'in-value',value} ]})},nodeResult:JSON.stringify(value)}},
    {id:sink,nodeType:'image-gen',text:'no stale generation',config:{modelKey:'stub-image::m-image'}}
  ],[{id:'shape:e1',from:source,fromPort:'out-text',to:intermediate,toPort:'in-value'},{id:'shape:e2',from:intermediate,fromPort:'out-value',to:sink,toPort:'in-text'}])
  let valid=false,calls=0,reads=0
  const restore=installWindowApi({...fullModelCatalogApi(),readFlowAsset:async()=>{reads++;return valid?{ok:true,data:{projectId:p.id,ref,value}}:{ok:false,error:{code:'ASSET_VERSION_MISSING'}}},gateway:{imageGenerate:async()=>{calls++;return mediaEnvelopeOk('synthetic','media/synthetic.png','image/png')}}})
  try {
    expect(currentCanvasOutputs(h.editor,h.node(source)!,outputReadScope(p.id))).toEqual({})
    await runNodeManually(h.editor,p.id,stubProviders(),h.node(sink)!.id)
    expect(calls).toBe(0)
    expect(reads).toBeGreaterThan(0)
    expect(currentCanvasOutputs(h.editor,h.node(intermediate)!,outputReadScope(p.id))).toEqual({})
    valid=true
    expect((await runNodeManually(h.editor,p.id,stubProviders(),h.node(sink)!.id)).status).toBe('done')
    expect(calls).toBe(1)
  } finally{restore()}
})

it.each(['running','failed'] as const)('O06 %s: frozen and automatic chat replies survive reopen; streaming text never escapes',async status=>{
  const {parseChat,activeChatConversation,changeChatOutput,serializeChat}=await import('../src/shared/engine/chat-data')
  const project=createProject('O6 isolated conversation')
  const original=parseChat(JSON.stringify({messages:[
    {role:'user',content:'first'},{role:'assistant',content:'complete-one'},
    {role:'user',content:'second'},{role:'assistant',content:'complete-two'},
    {role:'assistant',content:'streaming draft',completion:'streaming'}]}))
  const pinned=changeChatOutput(original,{action:'chat.output.freeze',sessionId:'legacy-current',index:1,expectedUpdatedAt:0,expectedVersion:null})!
  const released=changeChatOutput(pinned,{action:'chat.output.auto',sessionId:'legacy-current',expectedVersion:activeChatConversation(pinned).outputPolicy!.versionId})!
  for(const [chat,text] of [[pinned,'complete-one'],[released,'complete-two']] as const){
    const body=serializeChat(chat), id='shape:chat'
    const h=buildFlowEditor([{id,nodeType:'chat',text:body,meta:{nodeRun:{runId:'new',status,inputs:{},startedAt:2}}}])
    const f=persist(project.id,h)
    expect(currentCanvasOutputs(h.editor,h.node(id)!,outputReadScope(project.id))).toMatchObject({'out-text':{kind:'text',text},'out-markdown':{kind:'markdown',text}})
    expect(f.nodes[0]?.content?.text).toBe(body)
    expect(activeChatConversation(parseChat(f.nodes[0]!.content!.text!)).outputPolicy).toEqual(activeChatConversation(chat).outputPolicy)
    expect(activeChatConversation(chat).outputPolicy?.mode).toBe(chat===pinned?'frozen':'auto')
  }
})

it.each(['json','storyboard'] as const)('N06 %s: a done executor returning invalid staged output fails before replacing the document',async kind=>{
  const id='shape:doc',project=createProject('N06 staged candidate')
  const text=kind==='json'?'{"prior":"json"}':'{"shots":[{"id":"S01","extra":"preserve"}],"titles":{"extra":"自定义"}}'
  const h=buildFlowEditor([{id,nodeType:kind,text}]), spec=getNodeType(kind)!,saved=spec.executor!
  try{
    spec.executor=async ctx=>{ctx.updateProps({text:'not JSON'});return {status:'done'}}
    const out=await runNodeManually(h.editor,project.id,[],h.node(id)!.id)
    expect(out.status).toBe('failed')
    expect(h.node(id)!.props.text).toBe(text)
    expect(h.node(id)!.meta.nodeRun).toMatchObject({status:'failed',error:{phase:'output'}})
    expect(persist(project.id,h).nodes[0]?.content?.text).toBe(text)
    expect(getDb().prepare('SELECT count(*) n FROM flow_asset_versions').get()).toEqual({n:0})
  } finally{spec.executor=saved}
})

it('O04 data-plane same-run text survives SQLite reopen, wrong/failed/cancelled/edit states expose only their own authored body',async()=>{
  const p=createProject('O04 isolated two text nodes'),a='shape:up',b='shape:body'
  const h=buildFlowEditor([{id:a,nodeType:'text',text:'A'},{id:b,nodeType:'text',text:'B'}],[{id:'shape:wire',from:a,fromPort:'out-text',to:b,toPort:'in-text'}])
  expect((await runNodeManually(h.editor,p.id,[],h.node(b)!.id)).status).toBe('done')
  const good=structuredClone(h.node(b)!.meta.nodeRun) as Record<string,unknown>
  expect(good.status).toBe('success')
  for(const state of ['success','wrong-run','failed','cancelled','edit','disconnected'] as const){
    const edited=state==='edit'?'B2':'B'
    if(state==='disconnected')h.editor.deleteShapes(['shape:wire' as never])
    h.editor.updateShape({id:h.node(b)!.id,type:'node-card',props:{text:edited},meta:{nodeRun:{...good,...(state==='wrong-run'?{runId:'different'}:{}),...(['failed','cancelled'].includes(state)?{status:state}:{})}}})
    const f=persist(p.id,h),app=new LocalAccessService({instanceId:'o04',appVersion:'test',activeProjectId:()=>null,exportDirectory:dir})
    const r=await app.dispatch({apiVersion:1,operationVersion:1,operationId:'output.get',expectedDataStoreId:app.dataStoreId,clientId:'cli',requestId:state,input:{projectId:p.id,nodeId:b}})
    const expected={kind:'text',text:state==='success'?'A\n$$$\nB':edited}
    expect(r.status).toBe('completed')
    expect((r.data as {outputs:unknown[]}).outputs).toEqual([{portId:'out-text',...expected}])
    expect(savedNodeOutputs(f,b,()=>undefined)['out-text']).toEqual(expected)
    expect(currentCanvasOutputs(h.editor,h.node(b)!,outputReadScope(p.id))['out-text']).toEqual(expected)
    expect(f.nodes.find(n=>n.id===b)?.content?.text).toBe(edited)
  }
})
it('O07 scoped canvas projections do not reuse a failed success or an identical node id in a different project',()=>{
  const a=createProject('O07 A'),b=createProject('O07 B'),id='shape:same'
  const receipt={runId:'previous',startedAt:1,inputs:{},status:'success'},body='{"ok":"A"}'
  const h=buildFlowEditor([{id,nodeType:'json',text:body,meta:{nodeRun:receipt}}])
  const x=buildFlowEditor([{id,nodeType:'json',text:'{"ok":"B"}'}])
  expect(currentCanvasOutputs(h.editor,h.node(id)!,outputReadScope(a.id))['out-json']).toEqual({kind:'json',data:{ok:'A'}})
  h.editor.updateShape({id:h.node(id)!.id,type:'node-card',meta:{nodeRun:{...receipt,status:'failed'}}})
  expect(currentCanvasOutputs(h.editor,h.node(id)!,outputReadScope(a.id))).toEqual({})
  expect(currentCanvasOutputs(x.editor,x.node(id)!,outputReadScope(b.id))['out-json']).toEqual({kind:'json',data:{ok:'B'}})
  expect(savedNodeOutputs(persist(a.id,h),id,()=>undefined)).toEqual({})
  expect(savedNodeOutputs(persist(b.id,x),id,()=>undefined)['out-json']).toEqual({kind:'json',data:{ok:'B'}})
})

it.each(['json','storyboard'] as const)('N06 %s: failed wired JSON source cannot enter the executor or overwrite the stored body',async kind=>{
  const source='shape:broken',id='shape:doc',p=createProject('N06 invalid upstream')
  const body=kind==='json'?'{"initial":"keep"}':'{"shots":[{"id":"S01","extra":"keep"}],"titles":{"extra":"原列名"}}'
  const h=buildFlowEditor([{id:source,nodeType:'json',text:'{"doNotPublish":true}',meta:{nodeRun:{runId:'broken',inputs:{},startedAt:1,status:'failed'}}},{id,nodeType:kind,text:body}],[{id:'shape:edge',from:source,fromPort:'out-json',to:id,toPort:'in-json'}])
  const spec=getNodeType(kind)!,original=spec.executor!
  let executions=0
  try{
    spec.executor=async ctx=>{executions++;return original(ctx)}
    const out=await runNodeManually(h.editor,p.id,[],h.node(id)!.id)
    expect(out.status).not.toBe('done');expect(executions).toBe(0)
    expect(h.node(id)!.props.text).toBe(body)
    expect(persist(p.id,h).nodes.find(n=>n.id===id)?.content?.text).toBe(body)
    expect(getDb().prepare('SELECT COUNT(*) n FROM flow_asset_versions').get()).toEqual({n:0})
  }finally{spec.executor=original}
})
it('N03 only the two declared timeline JSON input identities pass static and dynamic registration; swapped schemas, wrong names and a third port fail',async()=>{
  const {getNodePorts,registerNodeType}=await import('@renderer/nodes/registry')
  const original=getNodeType('timeline')!,h=buildFlowEditor([{id:'shape:t',nodeType:'timeline'}]),shape=h.node('shape:t')!
  const good=structuredClone(original.ports)
  // Keep the original spec registered when probing a negative clone.
  expect(getNodePorts(original,shape).in.filter(p=>p.type==='json').map(p=>p.id).sort()).toEqual(['in-items','in-subtitle'])
  const variants=[
    good.in.map(p=>p.id==='in-items'?{...p,id:'in-unrelated'}:p),
    good.in.map(p=>p.id==='in-items'?{...p,schema:{id:'voice.subtitle',version:1}}:p),
    [...good.in,{...good.in.find(p=>p.id==='in-items')!,id:'in-third'}],
    [...good.in,{...good.in.find(p=>p.id==='in-items')!}]
  ]
  for(const inputs of variants){
    const ports={in:inputs as typeof good.in,out:good.out}
    expect(()=>registerNodeType({...original,ports})).toThrow()
    expect(()=>getNodePorts({...original,resolvePorts:()=>ports},shape)).toThrow()
  }
  expect(getNodeType('timeline')).toBe(original)
})
