import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowReviewHost } from '../src/main/agent-flow/review-host'
import { FlowReviewStore, reviewBinding, reviewDigest } from '../src/main/agent-flow/review-store'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import type { ProjectFile } from '../src/shared/types'
import type { AgentModelPort } from '../src/main/agent-flow/runtime'
import type { ReviewModelVerdict } from '../src/shared/agent-flow/review'
import { agentReplyOutputProjection } from '../src/shared/agent-flow/agent-outputs'
import { projectReviewOutputs } from '../src/shared/agent-flow/review'
const databases: Database.Database[] = []
afterEach(() => {
  vi.useRealTimers()
  databases.splice(0).forEach((db) => db.close())
})
const request = {
  projectId: 'p',
  nodeId: 'review',
  requestId: 'first',
  traceId: 'trace',
  spanId: 'span'
}
function fixture(
  options: {
    verdict?: ReviewModelVerdict
    maxReworks?: number
    stop?: boolean
    error?: boolean
    review?: AgentModelPort['review']
  } = {}
) {
  const db = new Database(':memory:')
  databases.push(db)
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    'p',
    'isolated'
  )
  const shape = (id: string, type: string, text = '', config: object = {}) => ({
    id,
    type: 'node-card',
    props: {
      nodeType: type,
      title: id,
      text,
      config: JSON.stringify(config),
      mediaId: '',
      mediaPath: '',
      mediaMime: ''
    },
    meta: {} as Record<string, unknown>
  })
  const store = {
    text: shape('text', 'text', 'private-review-material'),
    target: shape('target', 'processor'),
    review: shape('review', 'ai-review', '必须包含完整交付标题', {
      schemaVersion: 1,
      modelDefinitionId: 'fixture',
      rulesVersion: 'rules-1',
      rejectPolicy: options.stop ? 'stop' : 'rework',
      maxReworks: options.maxReworks ?? 3,
      responsibleNodeId: 'text',
      subjectSources: [{ nodeId: 'text', portId: 'out-text' }],
      gatedNodeIds: ['target'],
      relations: []
    })
  }
  const file: ProjectFile = {
    version: 1,
    meta: { id: 'p', name: 'test', createdAt: 0, updatedAt: 0, graphVersion: 0 },
    nodes: Object.values(store).map((s) => ({
      id: s.id,
      type: s.props.nodeType,
      contractVersion: s.id === 'text' ? 3 : 1,
      ports:
        s.id === 'text'
          ? [{ id: 'out-text', dir: 'out', type: 'text', required: true, cardinality: 'one' }]
          : [],
      params: { config: s.props.config },
      content: { kind: 'text', text: s.props.text }
    })) as ProjectFile['nodes'],
    edges: [
      {
        id: 'edge',
        from: { nodeId: 'text', portId: 'out-text' },
        to: { nodeId: 'review', portId: 'in-text' }
      }
    ],
    groups: [],
    tldrawSnapshot: { store }
  }
  let calls = 0,
    during = () => {}
  const model: AgentModelPort = {
    decide: async () => ({ kind: 'wait' }),
    review:
      options.review ??
      (async (context) => {
        calls++
        expect(context.subjects).toEqual([{ kind: 'text', text: store.text.props.text }])
        during()
        if (options.error) throw new Error('private-review-model-failure')
        return options.verdict ?? { passed: true, feedback: '标准完整，允许交付', issues: [] }
      })
  }
  const host = new FlowReviewHost(
      db,
      () => file,
      () => true,
      async () => model
    ),
    ledger = new FlowCommandLedger(db, () => file)
  return {
    db,
    store,
    file,
    host,
    ledger,
    calls: () => calls,
    during: (fn: () => void) => {
      during = fn
    },
    publish: (decision: unknown) => {
      store.review.meta.nodeResult = JSON.stringify(decision)
      store.review.meta.nodeRun = { runId: 'r', status: 'success', startedAt: 0, inputs: {} }
    }
  }
}
describe('fixed-version AI review and bounded manual rework', () => {
  it.each([[0, 0], [1, 1], [10, 3]])('REV-07 configured limit %i enforces %i reworks without duplicate charges', async (savedLimit, maxReworks) => {
    const f = fixture({ maxReworks: savedLimit, verdict: { passed: false, feedback: 'fixed negative fixture', issues: [] } })
    const records: string[] = []
    for (let round = 0; round <= maxReworks; round++) {
      f.store.text.props.text = 'isolated review version ' + round
      const decision = await f.host.run({ ...request, requestId: 'review-round-' + round })
      f.publish(decision)
      expect(decision.reviewRevision).toBe(round)
      expect(decision.passed).toBe(false)
      expect(f.calls()).toBe(round + 1)
      const count = f.db.prepare('SELECT COUNT(*) AS n FROM flow_reviews').get()
      expect(await f.host.run({ ...request, requestId: 'duplicate-round-' + round })).toEqual(decision)
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_reviews').get()).toEqual(count)
      expect(f.calls()).toBe(round + 1)
      expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow('FLOW_REVIEW_NOT_READY')
      records.push(decision.subjects[0].versionId)
    }
    expect(new Set(records).size).toBe(maxReworks + 1)
    f.store.text.props.text = 'one beyond the allowed rework bound'
    await expect(f.host.run({ ...request, requestId: 'beyond-limit' })).rejects.toMatchObject({ code: 'FLOW_REVIEW_BUDGET_EXHAUSTED' })
    expect(f.calls()).toBe(maxReworks + 1)
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_reviews').get()).toEqual({ n: maxReworks + 1 })
  })
  it.each(['rules-version', 'criteria', 'source-port', 'source-node', 'asset-version'])('REV-03 invalidates authoritative approval after %s changes before a second model request', async (variant) => {
    const f = fixture()
    const decision = await f.host.run(request)
    f.publish(decision)
    expect(new FlowReviewStore(f.db).approval(f.file, 'review')).not.toBeNull()
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).not.toThrow()
    const config = JSON.parse(f.store.review.props.config)
    if (variant === 'rules-version') config.rulesVersion = 'rules-2'
    if (variant === 'criteria') f.store.review.props.text = 'different required criteria'
    if (variant === 'source-port') config.subjectSources[0].portId = 'out-json'
    if (variant === 'source-node') config.subjectSources[0].nodeId = 'missing-source'
    if (variant === 'asset-version') f.store.text.props.text = 'revised material v2'
    f.store.review.props.config = JSON.stringify(config)
    expect(new FlowReviewStore(f.db).approval(f.file, 'review')).toBeNull()
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow()
    expect(f.calls()).toBe(1)
    expect(new FlowReviewStore(f.db).latest('p', 'review')?.decision).toEqual(decision)
  })
  it('only cancels the matching review request and never commits a late verdict', async () => {
    let modelSignal!: AbortSignal
    let resolve!: (value: ReviewModelVerdict) => void
    let started!: () => void
    const ready = new Promise<void>((done) => {
      started = done
    })
    const f = fixture({
      review: async (_context, signal) => {
        modelSignal = signal
        started()
        return new Promise<ReviewModelVerdict>((done) => {
          resolve = done
        })
      }
    })
    const running = f.host.run(request)
    const rejected = expect(running).rejects.toMatchObject({ code: 'AGENT_CANCELLED_OR_TIMED_OUT' })
    await ready
    f.host.cancel('p', 'review', 'previous-coordination-request')
    expect(modelSignal.aborted).toBe(false)
    f.host.cancel('p', 'review', request.requestId)
    expect(modelSignal.aborted).toBe(true)
    await rejected
    resolve({ passed: true, feedback: 'late', issues: [] })
    await Promise.resolve()
    expect(new FlowReviewStore(f.db).latest('p', 'review')).toBeNull()
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow(
      'FLOW_REVIEW_NOT_READY'
    )
  })
  it('REV-05 times out an unresponsive review without persisting a verdict or releasing its gate', async () => {
    vi.useFakeTimers()
    let resolveLate!: (value: ReviewModelVerdict) => void
    let markStarted!: () => void
    let modelCalls = 0
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    const f = fixture({
      review: async () => {
        modelCalls++
        markStarted()
        return new Promise<ReviewModelVerdict>((resolve) => { resolveLate = resolve })
      }
    })
    const running = f.host.run({ ...request, requestId: 'review-timeout' })
    const rejected = expect(running).rejects.toMatchObject({ code: 'AGENT_CANCELLED_OR_TIMED_OUT' })

    await started
    await vi.advanceTimersByTimeAsync(30000)
    await rejected
    resolveLate({ passed: true, feedback: 'late timeout verdict', issues: [] })
    await Promise.resolve()

    expect(modelCalls).toBe(1)
    expect(new FlowReviewStore(f.db).latest('p', 'review')).toBeNull()
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_reviews').get()).toEqual({ n: 0 })
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow(
      'FLOW_REVIEW_NOT_READY'
    )
  })
  it.each(['current','uncommitted','changed-body','substituted-ref','wrong-task'] as const)(
    'reviews a specialist projection by the exact originating asset, never by a same-value alias: %s',
    async (scenario) => {
      const f = fixture()
      const assets = new FlowAssetStore(f.db, () => f.file)
      const original = assets.submit({ projectId: 'p', nodeId: 'text', portId: 'out-text',
        submissionId: 'producer', expectedGraphVersion: 0, traceId: 't', spanId: 's' })
      const sameTextDifferentVersion = assets.submit({ projectId: 'p', nodeId: 'text', portId: 'out-text',
        submissionId: 'producer-other', expectedGraphVersion: 0, traceId: 't', spanId: 's' })
      expect(sameTextDifferentVersion.ref.versionId).not.toBe(original.ref.versionId)
      const card = f.store.target
      card.props.nodeType = 'agent'
      card.meta.nodeRun = {runId:scenario==='wrong-task'?'older-task':'specialist-task',status:'success',inputs:{},startedAt:1}
      const delivered = scenario === 'changed-body' ? {kind:'text',text:'not the receipt'} : original.value
      card.meta.nodeResult = JSON.stringify({schemaVersion:1,taskId:'specialist-task',
        outputs:{'out-text':delivered},refs:[scenario==='substituted-ref'?sameTextDifferentVersion.ref:original.ref]})
      const n = f.file.nodes.find(node => node.id === 'target')!
      n.type = 'agent'; n.ports = [{id:'out-text',dir:'out',type:'text',required:false,cardinality:'one'}]
      f.file.edges[0].from.nodeId = 'target'
      const config = JSON.parse(f.store.review.props.config)
      config.subjectSources = [{nodeId:'target',portId:'out-text'}]
      config.responsibleNodeId = 'target'; config.gatedNodeIds = ['text']
      f.store.review.props.config = JSON.stringify(config)
      if(scenario !== 'uncommitted') f.db.prepare(
        'INSERT INTO flow_agent_tasks(thread,project_id,task_id,agent_node_id,snapshot_json,skills_json,state,output_refs_json) VALUES(?,?,?,?,?,?,?,?)'
      ).run('test-thread','p','specialist-task','target','{}','[]','completed',JSON.stringify([original.ref]))
      if(scenario !== 'current') {
        await expect(f.host.run(request)).rejects.toThrow()
        expect(f.calls()).toBe(0)
        return
      }
      const decision = await f.host.run(request)
      expect(decision.subjects).toEqual([original.ref])
      expect(f.calls()).toBe(1)
      expect(assets.list('p','target','out-text')).toHaveLength(0)
    }
  )

  it.each(['markdown', 'ambiguous', 'distinct-ports'] as const)(
    'binds an Agent review port only to identifiable originals without silently aliasing: %s',
    async scenario => {
      const observed: unknown[] = []
      const f = fixture({ review: async context => {
        observed.push(...context.subjects)
        return { passed: true, feedback: 'verified fixture', issues: [] }
      } })
      const assets = new FlowAssetStore(f.db, () => f.file)
      const input = {projectId:'p', expectedGraphVersion:0, traceId:'t',spanId:'s'}
      const first = assets.submit({...input,nodeId:'text',portId:'out-text',submissionId:'source-a'})
      // Publish an actual processor result through the normal immutable asset API.
      f.store.target.meta.nodeRun = {runId:'processor-run',status:'success',inputs:{},startedAt:1}
      f.store.target.meta.nodeResult = JSON.stringify(scenario === 'distinct-ports'
        ? {kind:'json',data:{ok:true}} : {kind:'markdown',text:'# Header'})
      const second = assets.submit({...input,nodeId:'target',portId:'out-value',submissionId:'source-b'})
      const versions = scenario === 'markdown' ? [second] : [first,second]
      const refs = versions.map(v=>v.ref)
      const portId = scenario === 'markdown' ? 'out-text' : 'out-json'
      const card = f.store.target
      card.props.nodeType = 'agent'
      card.meta.nodeRun = {runId:'specialist-task',status:'success',inputs:{},startedAt:2}
      card.meta.nodeResult = JSON.stringify({schemaVersion:1,taskId:'specialist-task',refs,
        outputs:agentReplyOutputProjection(refs, versions.map(v=>v.value))})
      const node=f.file.nodes.find(n=>n.id==='target')!
      node.type='agent';node.ports=[{id:portId,dir:'out',type:portId==='out-text'?'text':'json',required:false,cardinality:'one'}]
      f.file.edges[0].from={nodeId:'target',portId}
      f.file.edges[0].to.portId=portId==='out-text'?'in-text':'in-json'
      const config=JSON.parse(f.store.review.props.config)
      config.subjectSources=[{nodeId:'target',portId}];config.responsibleNodeId='target';config.gatedNodeIds=['text']
      f.store.review.props.config=JSON.stringify(config)
      f.db.prepare('INSERT INTO flow_agent_tasks(thread,project_id,task_id,agent_node_id,snapshot_json,skills_json,state,output_refs_json) VALUES(?,?,?,?,?,?,?,?)')
        .run('test-thread','p','specialist-task','target','{}','[]','completed',JSON.stringify(refs))
      if (scenario === 'ambiguous') {
        await expect(f.host.run(request)).rejects.toMatchObject({code:'FLOW_REVIEW_SUBJECT_SELECTION_REQUIRED'})
        expect(observed).toEqual([])
        expect(new FlowReviewStore(f.db).latest('p','review')).toBeNull()
      } else {
        const decision = await f.host.run(request)
        expect(decision.subjects).toEqual([second.ref])
        expect(observed).toEqual([second.value])
      }
      expect(assets.list('p','target',portId)).toEqual([])
    }
  )

  it('reviews materialized fixed assets through their actual canvas port while retaining original provenance', async () => {
    const f = fixture()
    f.store.target.meta.nodeResult = JSON.stringify({
      kind: 'text',
      text: 'private-review-material'
    })
    f.store.target.meta.nodeRun = { runId: 'producer', status: 'success', startedAt: 0, inputs: {} }
    const version = new FlowAssetStore(f.db, () => f.file).submit({
      projectId: 'p',
      nodeId: 'target',
      portId: 'out-value',
      submissionId: 'producer',
      expectedGraphVersion: 0,
      traceId: 'trace',
      spanId: 'span'
    })
    f.store.text.meta.flowAssetRef = JSON.stringify(version.ref)
    f.store.text.meta.pinnedOutput = JSON.stringify({
      version: 1,
      outputs: { 'out-text': version.value }
    })
    const decision = await f.host.run(request)
    expect(decision.subjects).toEqual([version.ref])
    f.publish(decision)
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).not.toThrow()
  })
  it('only releases a saved authoritative approval; projects and submits one report and feedback', async () => {
    const f = fixture()
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow(
      'FLOW_REVIEW_NOT_READY'
    )
    const decision = await f.host.run(request)
    expect(decision.passed).toBe(true)
    expect(decision.subjects).toHaveLength(1)
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow(
      'FLOW_REVIEW_NOT_READY'
    )
    f.publish(decision)
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).not.toThrow()
    expect(projectReviewOutputs(f.store.review)['out-feedback']).toEqual({
      kind: 'text',
      text: decision.feedback
    })
    const asset = new FlowAssetStore(f.db, () => f.file).submit({
      projectId: 'p',
      nodeId: 'review',
      portId: 'out-review',
      submissionId: 'report',
      expectedGraphVersion: 0,
      traceId: 'trace',
      spanId: 'span'
    })
    expect(asset.value).toEqual({ kind: 'json', data: decision })
    expect(await f.host.run({ ...request, requestId: 'same-version' })).toEqual(decision)
    expect(f.calls()).toBe(1)
  })
  it('rejects forged reports, changed versions, criteria, bindings and technical failure', async () => {
    const f = fixture(),
      decision = await f.host.run(request)
    f.publish(decision)
    f.store.review.meta.nodeResult = JSON.stringify({ ...decision, feedback: 'forged' })
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow(
      'FLOW_REVIEW_NOT_READY'
    )
    f.publish(decision)
    f.store.text.props.text = 'v2'
    expect(new FlowReviewStore(f.db).approval(f.file, 'review')).toBeNull()
    f.store.text.props.text = 'private-review-material'
    f.store.review.props.text += ' changed'
    expect(new FlowReviewStore(f.db).approval(f.file, 'review')).toBeNull()
    const bad = fixture({ error: true })
    await expect(bad.host.run(request)).rejects.toThrow()
    expect(new FlowReviewStore(bad.db).latest('p', 'review')).toBeNull()
  })
  it.each(['reviewId', 'cycleId', 'reviewNodeId'] as const)(
    'REV-04 rejects a public report with a foreign %s',
    async (field) => {
      const f = fixture(),
        decision = await f.host.run(request)
      f.publish(decision)
      f.store.review.meta.nodeResult = JSON.stringify({
        ...decision,
        [field]: 'foreign-review-identity'
      })

      expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow(
        'FLOW_REVIEW_NOT_READY'
      )
    }
  )
  it('binds negative quality to success and limits initial review plus configured reworks without duplicate consumption', async () => {
    const f = fixture({
      maxReworks: 1,
      verdict: {
        passed: false,
        feedback: '缺交付标题，请提交新版本',
        issues: [{ subjectIndex: 0, feedback: '补标题' }]
      }
    })
    const first = await f.host.run(request)
    f.publish(first)
    expect(first.passed).toBe(false)
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow(
      'FLOW_REVIEW_NOT_READY'
    )
    expect(await f.host.run({ ...request, requestId: 'duplicate' })).toEqual(first)
    expect(f.calls()).toBe(1)
    f.store.text.props.text = 'v2'
    const second = await f.host.run({ ...request, requestId: 'second' })
    expect(second.reviewRevision).toBe(1)
    expect(second.subjects[0].versionId).not.toBe(first.subjects[0].versionId)
    f.store.text.props.text = 'v3'
    await expect(f.host.run({ ...request, requestId: 'third' })).rejects.toMatchObject({
      code: 'FLOW_REVIEW_BUDGET_EXHAUSTED'
    })
    expect(f.calls()).toBe(2)
  })
  it('stop policy prevents an implicit new round; input edits during model response and invalid issue identities fail closed', async () => {
    const f = fixture({ stop: true, verdict: { passed: false, feedback: '拒绝', issues: [] } })
    await f.host.run(request)
    f.store.text.props.text = 'v2'
    await expect(f.host.run({ ...request, requestId: 'second' })).rejects.toMatchObject({
      code: 'FLOW_REVIEW_STOPPED'
    })
    const edited = fixture()
    edited.during(() => {
      edited.store.text.props.text = 'during-model'
    })
    await expect(edited.host.run(request)).rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
    expect(new FlowReviewStore(edited.db).latest('p', 'review')).toBeNull()
    const invalid = fixture({
      verdict: {
        passed: false,
        feedback: '拒绝',
        issues: [{ subjectIndex: 9, feedback: 'unknown' }]
      }
    })
    await expect(invalid.host.run(request)).rejects.toMatchObject({
      code: 'AGENT_MODEL_ACTION_INVALID'
    })
  })
})

it('independent: public canvas asset receipt cannot pre-claim the exact immutable specialist review origin', async()=>{
  const f=fixture(), assets=new FlowAssetStore(f.db,()=>f.file)
  const original=assets.submit({projectId:'p',nodeId:'text',portId:'out-text',submissionId:'real-source',expectedGraphVersion:0,traceId:'t',spanId:'s'})
  const card=f.store.target
  card.props.nodeType='agent'
  card.meta.nodeRun={runId:'specialist-task',status:'success',inputs:{},startedAt:1}
  card.meta.nodeResult=JSON.stringify({schemaVersion:1,taskId:'specialist-task',outputs:{'out-text':original.value},refs:[original.ref]})
  const node=f.file.nodes.find(n=>n.id==='target')!
  node.type='agent';node.ports=[{id:'out-text',dir:'out',type:'text',required:false,cardinality:'one'}]
  f.file.edges[0].from.nodeId='target'
  const config=JSON.parse(f.store.review.props.config)
  config.subjectSources=[{nodeId:'target',portId:'out-text'}]
  config.responsibleNodeId='target';config.gatedNodeIds=['text']
  f.store.review.props.config=JSON.stringify(config)
  f.db.prepare('INSERT INTO flow_agent_tasks(thread,project_id,task_id,agent_node_id,snapshot_json,skills_json,state,output_refs_json) VALUES(?,?,?,?,?,?,?,?)').run('thread','p','specialist-task','target','{}','[]','completed',JSON.stringify([original.ref]))
  const sig=reviewBinding(f.file,'review').signature
  const collided=assets.submit({projectId:'p',nodeId:'target',portId:'out-text',
     submissionId:'review-'+reviewDigest(['review',sig,0]).slice(0,32),expectedGraphVersion:0,traceId:'t',spanId:'s'})
  expect(collided.ref.versionId).not.toBe(original.ref.versionId)
  const decision=await f.host.run(request)
  expect(decision.subjects).toEqual([original.ref])
  // A historical alias with an ordinary/public receipt is preserved for inspection only.
  const store=new FlowReviewStore(f.db)
  const historic=store.forRequest('p',request.requestId)!
  historic.decision.subjects=[collided.ref]
  f.db.prepare('UPDATE flow_reviews SET body_json=? WHERE project_id=? AND request_id=?')
    .run(JSON.stringify(historic),'p',request.requestId)
  f.publish(historic.decision)
  f.store.review.meta.nodeRun={runId:'review-run',status:'success',startedAt:0,inputs:{}}
  expect(store.forRequest('p',request.requestId)!.decision.subjects).toEqual([collided.ref])
  expect(store.approval(f.file,'review')).toBeNull()
  await expect(f.host.run(request)).rejects.toMatchObject({code:'FLOW_REVIEW_RECHECK_REQUIRED'})
  const confirmed=await f.host.run({...request,requestId:'new-review'})
  expect(confirmed.subjects).toEqual([original.ref])
  expect(f.calls()).toBe(2)
})
