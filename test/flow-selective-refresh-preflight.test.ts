import { describe, expect, it } from 'vitest'
import {
  approvedRefreshWave,
  planSelectiveRefresh,
  selectiveRefreshImpact,
  type RefreshDefinition,
  type RefreshFacts
} from '../src/shared/agent-flow/selective-refresh-scope'
import {
  validateFlowGraph,
  type FlowNode,
  type FlowEdge
} from '../src/shared/agent-flow/flow-graph'
import type { StageDeliveryFact, FlowStage } from '../src/shared/agent-flow/stage-contracts'
import { pelicanGraph } from './harness/agent-flow/stage-workspace/pelican-graph'

const node = (nodeId: string, patch: Partial<FlowNode> = {}): FlowNode => ({
  nodeId,
  title: nodeId,
  kind: 'agent',
  participation: 'autonomous',
  goal: 'g',
  completion: 'd',
  ...patch
})
const edge = (src: string, dst: string, patch: Partial<FlowEdge> = {}): FlowEdge => ({
  kind: 'data',
  from: { nodeId: src, portId: 'out-text' },
  to: { nodeId: dst, portId: 'in-text' },
  ...patch
})
const graph = (nodes: FlowNode[], edges: FlowEdge[], exits: string[]): RefreshDefinition => ({
  kind: 'graph',
  graph: {
    schemaVersion: 1,
    graphId: 'selective-refresh-qa',
    name: 'qa',
    goal: 'qa',
    entry: nodes[0]!.nodeId,
    nodes,
    edges,
    exits,
    budgets: { maxSteps: 64, maxActiveMs: 600000, maxLoopIterations: 8 }
  }
})
const fact = (id: string, text = id, stageKey = id): StageDeliveryFact => ({
  nodeId: id,
  stageKey,
  outputs: [{ kind: 'text', text }],
  humanDecided: true
})
const facts = (
  deliveries: StageDeliveryFact[],
  extra: Partial<RefreshFacts> = {}
): RefreshFacts => ({
  stageFacts: { deliveries, reviews: [] },
  executionSkipped: new Set(),
  loopIterations: {},
  ...extra
})
const conditional = (n: string, expected: string): FlowEdge['condition'] => [
  { kind: 'output-field', stageKey: n, path: 'text', op: 'equals', value: expected }
]
const dual = () =>
  graph(
    ['root', 'role', 'part', 'left', 'right'].map((x) => node(x)),
    [edge('root', 'role'), edge('role', 'part'), edge('part', 'left'), edge('role', 'right')],
    ['left', 'right']
  )
const join = (policy: 'all' | 'any') =>
  graph(
    [node('root'), node('a'), node('b'), node('out', { joinPolicy: policy })],
    [edge('root', 'a'), edge('root', 'b'), edge('a', 'out'), edge('b', 'out')],
    ['out']
  )
describe('D5 scope calculation — isolated preflight, not an execution grant', () => {
  it('uses the validated D0 five-stage graph; exposes no private tool as business stage', () => {
    const g = pelicanGraph()
    expect(validateFlowGraph(g)).toEqual({ ok: true })
    const d: RefreshDefinition = { kind: 'graph', graph: g }
    expect(selectiveRefreshImpact(d, 'role')).toEqual(['role', 'board'])
    expect(selectiveRefreshImpact(d, 'script')).toEqual([
      'script',
      'role',
      'scene',
      'prop',
      'board'
    ])
    const f = facts([
      fact('script'),
      fact('role', 'V2'),
      fact('scene'),
      fact('prop'),
      fact('board', 'old V1')
    ])
    const plan = planSelectiveRefresh(d, ['board'], ['board'], f)
    expect(plan).toMatchObject({
      required: [],
      approvedCandidate: ['board'],
      retainedStale: [],
      ready: ['board'],
      blockers: []
    })
    expect(approvedRefreshWave(plan, ['board'])).toEqual(['board'])
    expect(f.stageFacts.deliveries.at(-1)?.outputs).toEqual([{ kind: 'text', text: 'old V1' }]) // no mutation
  })
  it('selects only left and its missing prerequisite, never the unselected right', () => {
    const f = facts([
      fact('root'),
      fact('role', 'new-role'),
      fact('part', 'obsolete'),
      fact('left', 'obsolete'),
      fact('right', 'obsolete')
    ])
    const first = planSelectiveRefresh(dual(), ['part', 'left', 'right'], ['left'], f)
    expect(first).toMatchObject({
      required: ['part'],
      approvedCandidate: ['part', 'left'],
      retainedStale: ['right'],
      ready: ['part'],
      blockers: []
    })
    expect(approvedRefreshWave(first, first.approvedCandidate)).toEqual(['part'])
    const next = planSelectiveRefresh(
      dual(),
      ['left', 'right'],
      ['left'],
      facts([
        fact('root'),
        fact('role', 'new-role'),
        fact('part', 'new-part'),
        fact('right', 'old')
      ])
    )
    expect(next).toMatchObject({
      required: [],
      approvedCandidate: ['left'],
      retainedStale: ['right'],
      ready: ['left'],
      blockers: []
    })
    expect(approvedRefreshWave(next, first.approvedCandidate)).toEqual(['left'])
  })
  it('refuses missing non-stale predecessor; never fabricates a missing current delivery', () => {
    const plan = planSelectiveRefresh(
      dual(),
      ['left', 'right'],
      ['left'],
      facts([fact('root'), fact('role')])
    )
    expect(plan.blockers).toEqual([{ nodeId: 'left', code: 'FLOW_REFRESH_REQUIRED_INPUT_MISSING' }])
    expect(() => approvedRefreshWave(plan, ['left'])).toThrow('FLOW_REFRESH_REQUIRED_INPUT_MISSING')
  })
  it('all join requires any stale non-dead input and does not expose old values', () => {
    const plan = planSelectiveRefresh(
      join('all'),
      ['b', 'out'],
      ['out'],
      facts([fact('root'), fact('a'), fact('b', 'old')])
    )
    expect(plan).toMatchObject({
      required: ['b'],
      ready: ['b'],
      approvedCandidate: ['b', 'out'],
      blockers: []
    })
  })
  it('any join with one already valid source does not rerun the other stale source', () => {
    const plan = planSelectiveRefresh(
      join('any'),
      ['b', 'out'],
      ['out'],
      facts([fact('root'), fact('a'), fact('b', 'old')])
    )
    expect(plan).toMatchObject({
      required: [],
      ready: ['out'],
      approvedCandidate: ['out'],
      retainedStale: ['b'],
      blockers: []
    })
  })
  it('any join with two missing branches asks which branch, not two silent model requests', () => {
    const f = facts([fact('root'), fact('a', 'stale'), fact('b', 'stale')])
    const plan = planSelectiveRefresh(join('any'), ['a', 'b', 'out'], ['out'], f)
    expect(plan.blockers).toEqual([
      { nodeId: 'out', code: 'FLOW_REFRESH_ANY_CHOICE_REQUIRED', alternatives: ['a', 'b'] }
    ])
    const chosen = planSelectiveRefresh(join('any'), ['a', 'b', 'out'], ['a', 'out'], f)
    expect(chosen).toMatchObject({
      selected: ['a', 'out'],
      required: [],
      ready: ['a'],
      approvedCandidate: ['a', 'out'],
      retainedStale: ['b'],
      blockers: []
    })
  })
  it('rejects a scope expanded by re-evaluation instead of starting an unapproved stage', () => {
    const plan = planSelectiveRefresh(
      join('all'),
      ['b', 'out'],
      ['out'],
      facts([fact('root'), fact('a')])
    )
    expect(() => approvedRefreshWave(plan, ['out'])).toThrow('FLOW_REFRESH_SCOPE_CHANGED')
  })
  it('conditions and otherwise sibling refs enlarge impact, but actual dead route never dispatches', () => {
    const d = graph(
      ['root', 'decision', 'left', 'right', 'out'].map((x) => node(x)),
      [
        edge('root', 'decision'),
        edge('decision', 'left', { condition: conditional('decision', 'L') }),
        edge('decision', 'right', { otherwise: true }),
        edge('left', 'out'),
        edge('right', 'out')
      ],
      ['out']
    )
    expect(selectiveRefreshImpact(d, 'decision')).toEqual(['decision', 'left', 'right', 'out'])
    const f = facts([fact('root'), fact('decision', 'L'), fact('right', 'obsolete')])
    const plan = planSelectiveRefresh(d, ['left', 'right', 'out'], ['out'], f)
    expect(plan).toMatchObject({
      required: ['left'],
      approvedCandidate: ['left', 'out'],
      ready: ['left'],
      retainedStale: ['right']
    })
    const dead = planSelectiveRefresh(d, ['left', 'right', 'out'], ['right'], f)
    expect(dead).toMatchObject({ skipped: ['right'], ready: [] })
  })
  it('a stale condition cannot be used to assert that a formerly dead otherwise branch is still dead', () => {
    const d = graph(
      ['root', 'decision', 'left', 'right'].map((x) => node(x)),
      [
        edge('root', 'decision'),
        edge('root', 'left', { condition: conditional('decision', 'L') }),
        edge('root', 'right', { otherwise: true })
      ],
      ['left', 'right']
    )
    const f = facts([fact('root'), fact('decision', 'L')])
    expect(selectiveRefreshImpact(d, 'decision')).toEqual(['decision', 'left', 'right'])
    const plan = planSelectiveRefresh(d, ['decision', 'left', 'right'], ['right'], f)
    expect(plan).toMatchObject({
      required: ['decision'],
      ready: ['decision'],
      approvedCandidate: ['decision', 'right'],
      retainedStale: ['left']
    })
  })
  it('does not use a stale verified execution skip to satisfy an any join', () => {
    const plan = planSelectiveRefresh(
      join('any'),
      ['a', 'b', 'out'],
      ['b', 'out'],
      facts([fact('root')], { executionSkipped: new Set(['a']) })
    )
    expect(plan).toMatchObject({
      ready: ['b'],
      approvedCandidate: ['b', 'out'],
      retainedStale: ['a'],
      blockers: []
    })
  })
  it('uses a review gate as explicit dependency; stale passed fact never authorizes downstream', () => {
    const review = node('review', {
      kind: 'review',
      responsibleNodeId: 'owner',
      subjectSources: [{ nodeId: 'owner', portId: 'out-text' }],
      gatedNodeIds: ['gated']
    })
    const d = graph(
      [node('root'), node('owner'), review, node('gated')],
      [edge('root', 'owner'), edge('owner', 'review'), edge('owner', 'gated')],
      ['gated']
    )
    expect(selectiveRefreshImpact(d, 'owner')).toEqual(['owner', 'review', 'gated'])
    const f = facts([], {
      stageFacts: {
        deliveries: [fact('root'), fact('owner', 'V2'), fact('review', 'old-v1-pass')],
        reviews: [{ nodeId: 'review', state: 'passed' }]
      }
    })
    const plan = planSelectiveRefresh(d, ['review', 'gated'], ['gated'], f)
    expect(plan).toMatchObject({
      required: ['review'],
      ready: ['review'],
      approvedCandidate: ['review', 'gated'],
      blockers: []
    })
    expect(plan.reasons).toContainEqual({ nodeId: 'review', neededBy: 'gated', reason: 'review' })
  })
  it('approves a loop as one bounded component without bypassing existing round routing', () => {
    const d = graph(
      [
        node('root'),
        node('a', {
          loop: {
            body: ['a', 'b', 'c'],
            maxIterations: 2,
            exitCondition: conditional('c', 'done')!
          }
        }),
        node('b'),
        node('c'),
        node('out')
      ],
      [edge('root', 'a'), edge('a', 'b'), edge('b', 'c'), edge('c', 'a'), edge('c', 'out')],
      ['out']
    )
    expect(selectiveRefreshImpact(d, 'b')).toEqual(['a', 'b', 'c', 'out'])
    const f = facts([fact('root'), fact('a'), fact('b'), fact('c', 'done')], {
      loopIterations: { a: 2 }
    })
    const plan = planSelectiveRefresh(d, ['a', 'b', 'c', 'out'], ['out'], f)
    expect(plan).toMatchObject({
      required: ['a', 'b', 'c'],
      ready: ['a'],
      approvedCandidate: ['a', 'b', 'c', 'out'],
      blockers: []
    })
    const partial = planSelectiveRefresh(d, ['a', 'out'], ['out'], f)
    expect(partial.blockers.some((b) => b.code === 'FLOW_REFRESH_LOOP_SCOPE_INCOMPLETE')).toBe(true)
  })
  it('fixed order preserves suffix semantics and uses physical IDs after mapping the stage key', () => {
    const stages: FlowStage[] = ['organize', 'write', 'review', 'finish'].map((key, i) => ({
      stageKey: key,
      nodeId: 'shape:' + i,
      goal: key,
      completion: key,
      requireHumanDecision: false,
      entry: []
    }))
    const d: RefreshDefinition = { kind: 'fixed-order', stages }
    expect(selectiveRefreshImpact(d, 'write')).toEqual(['shape:1', 'shape:2', 'shape:3'])
    const plan = planSelectiveRefresh(
      d,
      ['shape:2', 'shape:3'],
      ['shape:3'],
      facts([fact('shape:0', 'done', 'organize'), fact('shape:1', 'V2', 'write')])
    )
    expect(plan).toMatchObject({
      required: ['shape:2'],
      ready: ['shape:2'],
      approvedCandidate: ['shape:2', 'shape:3'],
      blockers: []
    })
  })
  it('rejects private, unknown, duplicated, empty and already-current selected IDs', () => {
    const d: RefreshDefinition = { kind: 'graph', graph: pelicanGraph() }
    const f = facts([])
    for (const selection of [[], ['role'], ['board', 'board'], ['role-tool'], ['unknown']])
      expect(() => planSelectiveRefresh(d, ['board'], selection, f)).toThrow(
        'FLOW_REFRESH_SCOPE_INVALID'
      )
    expect(() => planSelectiveRefresh(d, ['board', 'role-tool'], ['board'], f)).toThrow(
      'FLOW_REFRESH_SCOPE_INVALID'
    )
  })
})
