import type { FlowNode } from '../src/shared/agent-flow/flow-graph'
import type { CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { compileHostedGraphStage } from '../src/main/agent-flow/host-scoped-flow-stage'
import { hostedCommandInputs } from '../src/main/agent-flow/host-effective-input-plan'
import { scopedCommandInputs } from '../src/main/agent-flow/command-input-plan'
import { collectCompositeOutputs, planCompositeInputBindings } from '../src/shared/composite/runtime'
import { createLedgerToolPort } from '../src/main/agent-flow/ledger-tool'
import { textExecutor } from '../src/shared/engine/executors/text'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { NodeValue } from '../src/shared/engine/values'
import { commandInputMap } from '../src/shared/agent-flow/command-inputs'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { resolveCompositeTarget } from '../src/main/agent-flow/composite-target'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { computeInputFingerprint } from '../src/shared/engine/input-fingerprint'
import type { ProjectFile, CanvasNode } from '../src/shared/types'
import { canonicalCompositeJson, type CompositeManifest } from '../src/shared/composite/manifest'
import type { NodeExecuteCommand, FlowCommandGrant } from '../src/shared/agent-flow/commands'

const dbs: Database.Database[] = []
afterEach(() => dbs.splice(0).forEach((db) => db.close()))

const manifest: CompositeManifest = {
  schemaVersion: 1,
  runtimeVersion: 2,
  capabilityId: 'legacy-composite',
  version: '1.0',
  name: '历史组合',
  inputs: [{ id: 'text', label: '文本', type: 'text', required: true, cardinality: 'one', targets: [{ nodeId: 'n1', portId: 'in-text' }] }],
  outputs: [{ id: 'result', label: '结果', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'n1', portId: 'out-text' } }],
  graph: {
    nodes: [{
      id: 'n1', nodeType: 'text', contractVersion: 3, title: '文本', dx: 0, dy: 0, w: 340, h: 300,
      ports: [
        { id: 'in-text', name: '文本', dir: 'in', type: 'text', required: false, cardinality: 'many' },
        { id: 'out-text', name: '文本', dir: 'out', type: 'text', required: true, cardinality: 'one' }
      ]
    }],
    edges: []
  }
}

function fixture(kind: 'inline' | 'meta' | 'flat' | 'ref') {
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run('p', 'fixture')
  const digest = createHash('sha256').update(canonicalCompositeJson(manifest)).digest('hex')
  if (kind === 'flat' || kind === 'ref') {
    db.prepare("INSERT INTO composite_capabilities (id,name,description,tags,latest_version,archived,created_at,updated_at) VALUES (?,?,?,'[]',?,0,0,0)")
      .run(manifest.capabilityId, manifest.name, '', manifest.version)
    db.prepare('INSERT INTO composite_versions (capability_id,version,manifest,content_hash,published_at,published_by) VALUES (?,?,?,?,0,\'test\')')
      .run(manifest.capabilityId, manifest.version, JSON.stringify(manifest), digest)
  }
  const shape = (id: string, type: string, text = '', config = '') => ({
    id, type: 'node-card',
    props: { nodeType: type, title: type, config, text, mediaId: '', mediaPath: '', mediaMime: '', exec: 'idle', w: 340, h: 260 },
    meta: {} as Record<string, unknown>
  })
  const source = shape('source', 'text', 'fixed source')
  const agent = shape('agent', 'agent', 'goal', JSON.stringify({
    schemaVersion: 1, role: 'specialist', interactionMode: 'autonomous', skills: [], tools: [],
    allowedNodeIds: ['target'], maxSteps: 3, relations: []
  }))
  const config = kind === 'inline'
    ? JSON.stringify({ manifest })
    : kind === 'flat'
      ? JSON.stringify({ capabilityId: manifest.capabilityId, version: manifest.version })
      : kind === 'ref'
        ? JSON.stringify({ ref: { capabilityId: manifest.capabilityId, version: manifest.version } })
        : '{}'
  const target = shape('target', 'composite', '', config)
  if (kind === 'meta') target.meta.compositeManifest = manifest
  const asNode = (record: typeof source): CanvasNode => ({
    id: record.id,
    type: record.props.nodeType as CanvasNode['type'],
    contractVersion: record === target ? 1 : record.props.nodeType === 'text' ? 3 : 1,
    title: record.props.title,
    x: 0, y: 0, w: 340, h: 260,
    ports: record === target
      ? [
          { id: 'in-text', name: '文本', dir: 'in', type: 'text', required: true, cardinality: 'one' },
          { id: 'out-result', name: '结果', dir: 'out', type: 'text', required: true, cardinality: 'one' }
        ]
      : record.props.nodeType === 'text'
        ? [{ id: 'out-text', name: '文本', dir: 'out', type: 'text', required: true, cardinality: 'one' }]
        : [],
    params: { config: record.props.config },
    content: record.props.text ? { kind: 'text', text: record.props.text } : { kind: 'empty' },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 0 }
  })
  const file: ProjectFile = {
    version: 1,
    meta: { id: 'p', name: 'fixture', createdAt: 0, updatedAt: 0, graphVersion: 1 },
    nodes: [source, agent, target].map(asNode),
    edges: [{ id: 'edge', from: { nodeId: 'source', portId: 'out-text' }, to: { nodeId: 'target', portId: 'in-text' } }],
    groups: [],
    tldrawSnapshot: { store: Object.fromEntries([source, agent, target].map((record) => [record.id, record])) }
  }
  const project = () => file
  const assets = new FlowAssetStore(db, project)
  const version = assets.submit({
    projectId: 'p', nodeId: 'source', portId: 'out-text', submissionId: 'source-v1',
    expectedGraphVersion: 1, traceId: 'trace', spanId: 'span'
  })
  const ledger = new FlowCommandLedger(db, project)
  const command: NodeExecuteCommand = {
    schemaVersion: 1, kind: 'node.execute', commandId: 'command', projectId: 'p', taskId: 'task',
    agentNodeId: 'agent', targetNodeId: 'target', contractVersion: 1,
    expectedSemanticRevision: projectSemanticRevision(file),
    inputs: [{ targetPortId: 'in-text', assets: [version.ref] }], traceId: 'trace', spanId: 'span'
  }
  const save = (grant: FlowCommandGrant) => {
    ledger.check({ projectId: 'p', commandId: 'command', leaseId: grant.leaseId })
    target.meta.nodeRun = {
      runId: grant.runId, status: 'success', startedAt: 0, finishedAt: 1,
      commandId: 'command', commandLeaseId: grant.leaseId, nodeExecutionId: 'execution',
      fixedInputs: command.inputs,
      inputs: {
        'in-text': [{ nodeId: 'source', portId: 'out-text', assetId: version.ref.assetId, versionId: version.ref.versionId }]
      },
      inputFingerprint: computeInputFingerprint({
        contractVersion: 1, config: target.props.config, text: target.props.text,
        sources: [{ portId: 'in-text', nodeId: 'source', sourcePortId: 'out-text', value: version.value }]
      }),
      outputPorts: ['out-result']
    }
    target.meta.nodeExtra = JSON.stringify({ 'out-result': { kind: 'text', text: 'committed output' } })
    file.meta.graphVersion++
  }
  return { db, file, target, ledger, command, save, manifest }
}

describe('composite target immutable shapes', () => {
  it.each(['inline', 'meta', 'flat', 'ref'] as const)('prepares and commits %s without replacing immutable input', (kind) => {
    const f = fixture(kind)
    const resolved = resolveCompositeTarget(f.db, f.target.props.config, f.target.meta)
    expect(resolved?.manifest).toEqual(manifest)
    const prepared = f.ledger.prepare(f.command)
    if (prepared.state !== 'ready') throw new Error('expected ready grant')
    f.save(prepared.grant)
    const committed = f.ledger.commit({ projectId: 'p', commandId: 'command' })
    expect(committed.state).toBe('committed')
    expect(committed.outputRefs).toHaveLength(1)
    const [ref] = committed.outputRefs
    expect(ref).toMatchObject({ sourceNodeId: 'target', sourcePortId: 'out-result' })
    f.target.meta.nodeExtra = JSON.stringify({ 'out-result': { kind: 'text', text: 'later edit' } })
    expect(new FlowAssetStore(f.db, () => f.file).read('p', ref.versionId).value)
      .toEqual({ kind: 'text', text: 'committed output' })
  })

  it('rejects a declared mismatched hash before prepare', () => {
    const f = fixture('ref')
    f.target.props.config = JSON.stringify({
      ref: { capabilityId: manifest.capabilityId, version: manifest.version, contentHash: 'b'.repeat(64) }
    })
    expect(resolveCompositeTarget(f.db, f.target.props.config, f.target.meta)).toBeNull()
    f.command.expectedSemanticRevision = projectSemanticRevision(f.file)
    expect(() => f.ledger.prepare(f.command)).toThrow('FLOW_TYPE_UNSUPPORTED')
  })
  it('拒绝同版本正文与数据库摘要不匹配，不使用旧 meta 替代', () => {
    const f = fixture('ref')
    f.target.meta.compositeManifest = manifest
    f.db.prepare('UPDATE composite_versions SET manifest=? WHERE capability_id=? AND version=?')
      .run(JSON.stringify({ ...manifest, name: '不在原快照内' }), manifest.capabilityId, manifest.version)
    expect(resolveCompositeTarget(f.db, f.target.props.config, f.target.meta)).toBeNull()
  })

})

describe('BL-10 / NF-13.4 scoped input to published composite', () => {
  function setup() {
    const f = fixture('ref')
    const db = f.db
    const assets = new FlowAssetStore(db, () => f.file)
    const stage = {
      kind: 'capability', nodeId: 'target',
      capabilityRef: { kind: 'composite', id: manifest.capabilityId, version: manifest.version },
      scopedInputs: { budgetBytes: 256, selectors: [{
        sourceStageKey: 'source', sourcePortId: 'out-text', path: 'text', as: 'text',
        required: true, consumer: { kind: 'tool', nodeId: 'target', targetPortId: 'in-text' }
      }] }
    } as FlowNode
    const run = {
      projectId: 'p', taskId: 'run',
      config: { graph: { inputProtocol: 'scoped-v2', nodes: [{ nodeId: 'source', kind: 'capability' }, stage],
        edges: f.file.edges } },
      children: [{ nodeId: 'source', taskId: 'delivery-1', state: 'completed',
        outputs: f.command.inputs[0].assets }]
    } as unknown as CoordinationRun
    const plan = () => compileHostedGraphStage({
      db, run, file: f.file, stage, taskId: 'task', edgeSatisfied: () => true,
      requiredPort: () => true, assets
    })
    return { ...f, stage, run, plan, assets }
  }

  it('binds the exact approved ref only to its versioned public input and maps it to the internal target', () => {
    const f = setup()
    const plan = f.plan()
    const routed = hostedCommandInputs(plan, 'target')
    expect(routed).toEqual({ inputs: f.command.inputs, routedInputEdgeIds: ['edge'] })
    expect(JSON.stringify(plan)).not.toContain('fixed source')
    const command = { ...f.command, ...routed, effectiveInputPlanHash: plan.hash }
    const grant = scopedCommandInputs(f.assets, f.file, command, plan)
    const internal = planCompositeInputBindings(f.manifest, commandInputMap({ command, inputs: grant, runId: 'local' }))
    expect(internal.issues).toEqual([])
    expect(internal.bindings.map(({ target, value }) => ({ target, value }))).toEqual([
      { target: { nodeId: 'n1', portId: 'in-text' }, value: { kind: 'text', text: 'fixed source' } }
    ])
    expect(grant[0].versions[0].ref).toEqual(f.command.inputs[0].assets[0])
  })

  it.each(['cache', 'inline', 'wrong-version', 'wrong-kind'] as const)(
    'rejects %s as an authority for a scoped published capability; ordinary historical bindings remain supported',
    (kind) => {
      const f = setup()
      if (kind === 'cache') {
        f.target.props.config = '{}'
        f.target.meta.compositeManifest = manifest
      } else if (kind === 'inline') {
        f.target.props.config = JSON.stringify({ manifest })
      } else if (kind === 'wrong-version') {
        f.stage.capabilityRef!.version = '2.0'
      } else {
        f.stage.capabilityRef!.kind = 'node'
      }
      expect(f.plan).toThrow('FLOW_CONTRACT_MISMATCH')
    }
  )

  it('never uses cached public ports when the referenced published version hash is wrong', () => {
    const f = setup()
    f.target.props.config = JSON.stringify({ ref: { capabilityId: manifest.capabilityId, version: manifest.version, contentHash: 'b'.repeat(64) } })
    f.target.meta.compositeManifest = manifest
    expect(f.plan).toThrow('FLOW_CONTRACT_MISMATCH')
  })

  // Exercise the same immutable published version through scoped admission and the
  // real main command transport. The renderer boundary here is an isolated fixture
  // using the actual deterministic text executor and public output mapping.
  function publishedDefault(raw: unknown) {
    const f = setup()
    const version: CompositeManifest = { ...manifest,
      inputs: manifest.inputs.map(input => ({ ...input, defaultValue: raw })) }
    const digest = createHash('sha256').update(canonicalCompositeJson(version)).digest('hex')
    f.db.prepare('UPDATE composite_versions SET manifest=?, content_hash=? WHERE capability_id=? AND version=?').run(
      JSON.stringify(version), digest, manifest.capabilityId, manifest.version
    )
    f.target.props.config = JSON.stringify({ref:{capabilityId:manifest.capabilityId,version:manifest.version,contentHash:digest}})
    f.file.nodes.find(node=>node.id==='target')!.params.config=f.target.props.config
    expect(resolveCompositeTarget(f.db,f.target.props.config,f.target.meta)?.manifest).toEqual(version)
    f.stage.scopedInputs!.selectors=[]
    const count = () => (f.db.prepare('SELECT count(*) AS n FROM flow_commands WHERE project_id=?').get('p') as {n:number}).n
    const delivery = vi.fn(async (grant: FlowCommandGrant) => {
      const command = grant.command
      f.ledger.check({projectId:command.projectId,commandId:command.commandId,leaseId:grant.leaseId})
      const plan = planCompositeInputBindings(version, commandInputMap(grant))
      expect(plan.issues).toEqual([])
      expect(plan.bindings).toHaveLength(1)
      const binding=plan.bindings[0]
      expect(binding.target).toEqual({nodeId:'n1',portId:'in-text'})
      let rendered: Record<string,unknown>|undefined
      const execution=textExecutor({
        node:{id:'n1'},
        runId:grant.runId,
        shape:{props:{text:''}},
        inputs:new Map([[binding.target.portId,[{
          type:'text',value:binding.value,
          source:{nodeId:'virtual-fixed-default',portId:'out-text',runId:grant.runId},createdAt:0
        }]]]),
        updateMeta: (patch: Record<string,unknown>) => { rendered=JSON.parse(String(patch.nodeResult)) }
      } as unknown as NodeExecutionContext)
      expect(execution.status).toBe('done')
      const value={kind:'text',text:rendered?.text} as Extract<NodeValue,{kind:'text'}>
      expect(value).toEqual({kind:'text',text:'fixed default'})
      expect(rendered?.runId).toBe(grant.runId)
      const output=collectCompositeOutputs(version,(nodeId,portId)=>nodeId==='n1'&&portId==='out-text'?value:undefined)
      expect(output.issues).toEqual([])
      expect(output.outputs).toEqual({result:{kind:'text',text:'fixed default'}})
      f.target.meta.nodeRun={
        runId:grant.runId,status:'success',startedAt:0,finishedAt:1,commandId:command.commandId,
        commandLeaseId:grant.leaseId,nodeExecutionId:'default-execution',fixedInputs:command.inputs,
        inputs:{},inputFingerprint:computeInputFingerprint({contractVersion:command.contractVersion,
          config:f.target.props.config,text:f.target.props.text,sources:[]}),outputPorts:['out-result']
      }
      f.target.meta.nodeExtra=JSON.stringify(Object.fromEntries(Object.entries(output.outputs).map(([id,result])=>['out-'+id,result])))
      f.file.meta.graphVersion++
    })
    const execute = () => {
      // No drawn input edge or supplied asset substitutes for a public default.
      f.file.edges=[]
      const command={...f.command,inputs:[],expectedSemanticRevision:projectSemanticRevision(f.file)}
      return createLedgerToolPort(f.ledger,delivery).execute(command,new AbortController().signal)
    }
    return {...f,version,count,delivery,execute}
  }

  it('requires a grant for a mandatory public port; an immutable published default needs no grant', async () => {
    const f=publishedDefault('fixed default')
    const noDefault=setup()
    noDefault.stage.scopedInputs!.selectors=[]
    expect(noDefault.plan).toThrow('AGENT_EFFECTIVE_INPUT_BLOCKED')
    expect(hostedCommandInputs(f.plan(), 'target')).toEqual({inputs: [], routedInputEdgeIds: []})
    const internal=planCompositeInputBindings(f.version, new Map())
    expect(internal.issues).toEqual([])
    expect(internal.bindings.map(({target,value})=>({target,value}))).toEqual([
      {target:{nodeId:'n1',portId:'in-text'},value:{kind:'text',text:'fixed default'}}
    ])
    expect(f.count()).toBe(0)
    const receipt=await f.execute()
    expect(receipt.state).toBe('committed')
    expect(receipt.outputRefs).toHaveLength(1)
    expect(f.assets.read('p',receipt.outputRefs[0].versionId).value).toEqual({kind:'text',text:'fixed default'})
    expect(f.count()).toBe(1)
    expect(f.delivery).toHaveBeenCalledTimes(1)
    const replay=await f.execute()
    expect(replay.outputRefs).toEqual(receipt.outputRefs)
    expect(f.count()).toBe(1)
    expect(f.delivery).toHaveBeenCalledTimes(1)
  })

  it.each([
    {label:'former NodeValue-text default',value:{kind:'text',text:'fixed default'}},
    {label:'wrong JSON object',value:{kind:'json',data:{unexpected:true}}}
  ])('F14 rejects a malformed historical default as a substitute for a mandatory grant: $label', async ({value}) => {
    // Preserve the previous falsely positive NodeValue wrapper, now as a negative.
    const f=publishedDefault(value)
    expect(f.plan).toThrow('AGENT_EFFECTIVE_INPUT_BLOCKED')
    const internal=planCompositeInputBindings(f.version,new Map())
    expect(internal.issues).toEqual([expect.objectContaining({code:'INPUT_DEFAULT_INVALID',phase:'input',publicPortId:'text'})])
    expect(internal.bindings).toHaveLength(0)
    await expect(f.execute()).rejects.toMatchObject({code:'INPUT_DEFAULT_INVALID',phase:'input'})
    expect(f.count()).toBe(0)
    expect(f.delivery).not.toHaveBeenCalled()
  })

})

describe('V2 independent I x F: composite command admission checks actual internal defaults/exclusivity',()=>{
  function setup(candidate:CompositeManifest) {
    const f=fixture('inline');f.target.props.config=JSON.stringify({manifest:candidate})
    const node=f.file.nodes.find(n=>n.id==='target')!;node.params={...node.params,config:f.target.props.config}
    const resolved=resolveCompositeTarget(f.db,f.target.props.config,f.target.meta)
    if(resolved)node.ports=[...resolved.inputs,...resolved.outputs]
    f.file.edges=[];f.command.inputs=[];f.command.expectedSemanticRevision=projectSemanticRevision(f.file)
    return {...f,count:()=> (f.db.prepare('SELECT count(*) AS n FROM flow_commands').get() as {n:number}).n}
  }
  it('a no-input internally grouped clip is denied before a command grant is persisted',async()=>{
    const {nodeContract}=await import('../src/shared/agent-access/node-contracts');const record=nodeContract('video-clip')!
    const graphNode={...structuredClone(manifest.graph.nodes[0]),nodeType:'video-clip',contractVersion:record.contractVersion,
      ports:[...record.ports.in,...record.ports.out].map(p=>({id:p.id,name:p.name??p.id,dir:p.dir,type:p.type,required:p.required,cardinality:p.cardinality,...(p.schema?{schemaRef:{id:p.schema.split('@')[0],version:Number(p.schema.split('@')[1])}}:{})}))}
    const candidate={...structuredClone(manifest),inputs:['audio','video'].map(type=>({id:type,label:type,type,required:false,cardinality:'one',targets:[{nodeId:'n1',portId:'in-'+type}]})),outputs:[{id:'result',label:'result',type:'video',required:false,cardinality:'one',source:{nodeId:'n1',portId:'out-video'}}],graph:{nodes:[graphNode],edges:[]}} as CompositeManifest
    const f=setup(candidate)
    // Shared effective-input contract and runtime use INPUT_EXCLUSIVE_GROUP,
    // retaining the exact internal locator; no separate Agent-only code.
    expect(planCompositeInputBindings(candidate,new Map()).issues).toEqual([
      expect.objectContaining({code:'INPUT_EXCLUSIVE_GROUP',phase:'input',nodeId:'n1',portId:'in-video',message:expect.stringContaining('source-media')})
    ])
    const deliver=vi.fn(async()=>{})
    await expect(createLedgerToolPort(f.ledger,deliver).execute(f.command,new AbortController().signal))
      .rejects.toMatchObject({code:'INPUT_EXCLUSIVE_GROUP',phase:'input'})
    expect(f.count()).toBe(0)
    expect(deliver).not.toHaveBeenCalled()
  })
  it.each([{value:'stored literal',valid:true},{value:{kind:'text',text:'wrong default shape'},valid:false}])('literal/default value shape $valid: the real host issues exactly one/zero grants',({value,valid})=>{
    const candidate=structuredClone(manifest);candidate.inputs[0].defaultValue=value
    const f=setup(candidate)
    if(valid){expect(f.ledger.prepare(f.command).state).toBe('ready');expect(f.count()).toBe(1)}
    else{expect(()=>f.ledger.prepare(f.command)).toThrow();expect(f.count()).toBe(0)}
  })
})
