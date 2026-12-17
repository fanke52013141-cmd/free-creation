import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowReviewHost } from '../src/main/agent-flow/review-host'
import { FlowReviewStore } from '../src/main/agent-flow/review-store'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import type { ProjectFile } from '../src/shared/types'
import type { AgentModelPort } from '../src/main/agent-flow/runtime'
import type { ReviewModelVerdict } from '../src/shared/agent-flow/review'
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
      store.review.meta.nodeRun = { runId: 'r', status: 'success', startedAt: 0, inputs: [] }
    }
  }
}

import type { Editor } from 'tldraw'
import type { NodeCardShape } from '../src/renderer/src/canvas/NodeCardShape'
import { archiveAndClearDownstreamCanvasNodes, archivedHumanDraft, readArchivedDeliveries } from '../src/renderer/src/canvas/flow-rework-reset'
import { DETERMINISTIC_PROJECTIONS } from '../src/shared/engine/deterministic-projections'
import { readCurrentReviewDecision } from '../src/shared/agent-flow/review'
import { readHumanTaskDraft } from '../src/shared/agent-flow/human-task-view'

vi.mock('../src/renderer/src/canvas/graph', () => ({
  deriveGraph: () => ({ edges: [
    { from: { nodeId: 'before' }, to: { nodeId: 'text' } },
    { from: { nodeId: 'text' }, to: { nodeId: 'review' } }
  ] })
}))

describe('explicit rework keeps the old review and draft as history, not current delivery', () => {
  it.each(['human-task', 'processor'] as const)('invalidates the %s approval until authorized evidence is renewed', async (kind) => {
    const human = kind === 'human-task'
    const result = { kind: 'text', text: '核对过的稿件。' }
    const f = fixture({ review: async ({ subjects }) => {
      expect(subjects).toEqual([result])
      return { passed: true, feedback: '本轮通过。', issues: [] }
    } })
    const { store, file } = f
    const source = file.nodes.find((node) => node.id === 'text')!
    const port = human ? 'out-text' : 'out-value'
    source.type = kind
    source.contractVersion = 1
    source.ports[0] = { ...source.ports[0], id: port, type: human ? 'text' : 'any' }
    file.edges[0].from.portId = port
    const rule = JSON.parse(store.review.props.config)
    rule.subjectSources[0].portId = port
    store.review.props.config = JSON.stringify(rule)
    source.params.config = store.text.props.config = JSON.stringify(human
      ? { schemaVersion: 1, outputType: 'text', instructions: '核对正文' }
      : { operation: 'template', template: '{{value}}' })
    store.text.props.nodeType = kind
    store.text.props.text = ''
    const shape = (id: keyof typeof store) => store[id] as unknown as NodeCardShape
    const run = (runId: string) => ({ runId, status: 'success', startedAt: 0, inputs: {} })
    const publishInput = (runId: string) => {
      Object.assign(store.text.props, { exec: 'success' })
      Object.assign(store.text.meta, { nodeResult: JSON.stringify(result), nodeRun: run(runId), nodeExtra: '{}',
        ...(human ? { humanTask: JSON.stringify({ schemaVersion: 1, nodeId: 'text', revision: 2, status: 'completed', result }) } : {}) })
    }
    publishInput('source-1')
    if (human) store.text.meta.humanTaskDraft = JSON.stringify({ afterTaskId: 'previous', value: { kind: 'text', text: '未提交草稿' } })
    const approval = new FlowReviewStore(f.db)
    const review = async (requestId: string) => {
      const ticket = await f.host.run({ ...request, requestId })
      Object.assign(store.review.props, { exec: 'success' })
      Object.assign(store.review.meta, { nodeResult: JSON.stringify(ticket), nodeRun: run(requestId) })
      return ticket
    }
    const before = await review('first-review')
    expect(approval.approval(file, 'review')?.decision).toEqual(before)
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).not.toThrow()
    const editor = {
      getShape: shape,
      run: (action: () => void) => action(),
      // The application's real editor merges props and meta independently.
      updateShapes: (patches: Array<{ id: keyof typeof store; props: object; meta: object }>) => {
        for (const patch of patches) {
          Object.assign(store[patch.id].props, patch.props)
          Object.assign(store[patch.id].meta, patch.meta)
        }
      }
    } as unknown as Editor
    expect(archiveAndClearDownstreamCanvasNodes(editor, 'before')).toEqual({ clearedIds: ['text', 'review'], archivedCount: 2 })
    expect(store.text.meta.nodeRun).toBeNull()
    expect(store.review.meta.nodeRun).toBeNull()
    expect(store.text.meta.nodeExtra).toBe('')
    expect(DETERMINISTIC_PROJECTIONS[kind](shape('text'))).toEqual({})
    expect(projectReviewOutputs(shape('review'))).toEqual({})
    expect(approval.approval(file, 'review')).toBeNull()
    expect(approval.latest('p', 'review')?.decision).toEqual(before)
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).toThrow('FLOW_REVIEW_NOT_READY')
    expect(store.review.meta.nodeRunHistory).toEqual([expect.objectContaining({ runId: 'first-review' })])
    expect(readArchivedDeliveries(shape('review'))[0].nodeResult).toBe(JSON.stringify(before))
    expect(archiveAndClearDownstreamCanvasNodes(editor, 'before').archivedCount).toBe(0)
    if (human) {
      expect(readHumanTaskDraft(store.text.meta.humanTaskDraft)).toEqual({ kind:'text', text:'未提交草稿' })
      expect(archivedHumanDraft(readArchivedDeliveries(shape('text'))[0])).toEqual(result)
    }

    publishInput('source-2')
    expect(approval.approval(file, 'review')).toBeNull()
    const after = await review('second-review')
    expect(after.reviewId).not.toBe(before.reviewId)
    expect(approval.approval(file, 'review')?.decision).toEqual(after)
    expect(projectReviewOutputs(shape('review'))['out-review']).toEqual({ kind: 'json', data: after })
    expect(() => f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'target' })).not.toThrow()
  })

  it('only retires the exact legacy archive match for idle cards', async () => {
    const f = fixture()
    const decision = await f.host.run(request)
    f.publish(decision)
    f.store.review.meta.archivedDeliveries = JSON.stringify([{ reason: 'upstream-rework', nodeResult: JSON.stringify(decision) }])
    const shape = f.store.review as unknown as NodeCardShape
    const store = new FlowReviewStore(f.db)
    shape.props.exec = 'success'
    expect(readCurrentReviewDecision(shape)).toEqual(decision)
    // Malformed cards cannot make old metadata usable, even when the JSON matches the review schema.
    for (const props of [undefined, null, {}, { ...shape.props, nodeType: 'processor' },
      { ...shape.props, exec: 9 }, { ...shape.props, exec: ' ' }, { ...shape.props, exec: ' idle ' },
      { ...shape.props, exec: 'unknown-review-state' }, { ...shape.props, exec: '__proto__' }]) {
      const incomplete = { ...shape, props } as unknown as typeof shape
      expect(readCurrentReviewDecision(incomplete)).toBeNull()
      expect(projectReviewOutputs(incomplete)).toEqual({})
    }
    const legacy = { ...shape, props: { ...shape.props, exec: undefined } } as unknown as typeof shape
    expect(projectReviewOutputs(legacy)).toEqual({})
    const retained = { ...legacy, meta: { ...shape.meta, archivedDeliveries: undefined } }
    expect(readCurrentReviewDecision(retained)).toEqual(decision)
    expect(projectReviewOutputs({ ...retained, meta: { ...retained.meta, nodeRun: undefined } })).toEqual({})
    expect(store.approval(f.file, 'review')?.decision).toEqual(decision)
    shape.props.exec = 'idle'
    expect(readCurrentReviewDecision(shape)).toBeNull()
    expect(projectReviewOutputs(shape)).toEqual({})
    expect(store.approval(f.file, 'review')).toBeNull()
    expect(store.latest('p', 'review')?.decision).toEqual(decision)
  })
})
