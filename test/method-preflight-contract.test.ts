import { describe, expect, it } from 'vitest'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { rekeyMethodGraph } from '../src/shared/agent-flow/method-reference-map'
import {
  preflightSuggestedPlan,
  type PlanAdmissionScope
} from '../src/shared/agent-flow/plan-proposal-preflight'
import { pelicanGraph } from './harness/agent-flow/stage-workspace/pelican-graph'
const graph = () =>
  pelicanGraph({ agent: 'selected-specialist', board: 'selected-provider::selected-model' })
const scope = (): PlanAdmissionScope => ({
  catalog: buildCapabilityCatalog().filter((c) =>
    ['text-pass', 'ai-process'].includes(c.capabilityRef.id)
  ),
  specialistBindings: new Set(['selected-specialist']),
  processingBindings: new Set(['selected-provider::selected-model']),
  maxSteps: 40,
  maxParallelTasks: 3,
  maxActiveMs: 600000
})
const pureCopy = <T>(v: T): T => JSON.parse(JSON.stringify(v))
describe('D6 constrained IR, no provider/writes/authorizations', () => {
  it('preflights the real D0 graph with the real validate and compile; emits source paths without reading any private data', () => {
    const g = graph(),
      before = JSON.stringify(g),
      d = preflightSuggestedPlan(g, scope())
    expect(d).toMatchObject({ ok: true })
    if (!d.ok) throw Error(JSON.stringify(d.issues))
    expect(d.steps.map((s) => s.nodeId)).toEqual(['script', 'role', 'scene', 'prop', 'board'])
    expect(d.steps.find((s) => s.nodeId === 'role')).toMatchObject({
      executor: 'mixed',
      decider: 'human',
      needsCostCheck: true,
      inputSources: [
        { sourceStageKey: 'script', field: 'proposal.role' },
        { sourceStageKey: 'script', field: 'proposal.role' }
      ]
    })
    expect(JSON.stringify(d.steps)).not.toContain('selected-provider')
    expect(JSON.stringify(g)).toBe(before)
  })
  it.each(['maxSteps', 'maxParallelTasks', 'maxActiveMs'] as const)(
    'rejects excess %s',
    (field) => {
      const s = scope()
      s[field] = 1
      expect(preflightSuggestedPlan(graph(), s)).toMatchObject({
        ok: false,
        issues: [{ code: 'FLOW_PLAN_BUDGET_EXCEEDED' }]
      })
    }
  )
  it('requires target-project specialist and processing bindings; does not insert default', () => {
    const s = scope()
    s.specialistBindings = new Set()
    s.processingBindings = new Set()
    expect(preflightSuggestedPlan(graph(), s)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        { code: 'FLOW_PLAN_MODEL_BINDING_REQUIRED', nodeId: 'role' },
        { code: 'FLOW_PLAN_PROCESSING_BINDING_REQUIRED', nodeId: 'board' }
      ])
    })
  })
  it('rejects disallowed capabilities, including private carriers not visible as business stages', () => {
    const s = scope()
    s.catalog = s.catalog.filter((c) => c.capabilityRef.id !== 'text-pass')
    expect(preflightSuggestedPlan(graph(), s)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        { code: 'FLOW_PLAN_CAPABILITY_NOT_ALLOWED', nodeId: 'role-tool' }
      ])
    })
  })
  it('rejects cross-stage selector and unmatched port through shared graph admission', () => {
    const g = graph()
    g.nodes.find((n) => n.nodeId === 'role')!.scopedInputs!.selectors[1]!.consumer = {
      kind: 'tool',
      nodeId: 'scene-tool',
      targetPortId: 'in-value'
    }
    expect(preflightSuggestedPlan(g, scope())).toMatchObject({ ok: false })
  })
  it('rejects unbounded loop', () => {
    const g = graph()
    g.edges.push({
      from: { nodeId: 'board', portId: 'out-json' },
      to: { nodeId: 'role', portId: 'in-json' },
      kind: 'data'
    })
    expect(preflightSuggestedPlan(g, scope())).toMatchObject({ ok: false })
  })
})
describe('D7 remap primitive (inputs are already sanitized, not a serializer)', () => {
  it('remaps identities, edges, selector carriers and owned allowlists; unchanged source; real recompile verifies the derived controls', () => {
    const g = graph(),
      before = pureCopy(g),
      ids = g.nodes.map((_, i) => 'local_' + i)
    const mapped = rekeyMethodGraph(g, 'newgraph', ids)
    expect(g).toEqual(before)
    expect(mapped.nodes.map((n) => n.nodeId)).toEqual(ids)
    expect(mapped.entry).toBe('local_0')
    expect(mapped.exits).toEqual(['local_7'])
    expect(mapped.nodes[2]!.toolOf).toBe('local_1')
    expect(mapped.nodes[1]!.allowedNodeIds).toEqual(['local_2'])
    expect(mapped.nodes[1]!.scopedInputs!.selectors[1]!.consumer).toEqual({
      kind: 'tool',
      nodeId: 'local_2',
      targetPortId: 'in-value'
    })
    expect(validateFlowGraph(mapped, { catalog: scope().catalog, requireRuntime: true }).ok).toBe(
      true
    )
    const c = compileFlowGraph(FlowGraphSchema.parse(mapped), { catalog: scope().catalog })
    expect(c.runnable).toBe(true)
    expect(new Set(c.nodes.map((n) => n.id)).size).toBe(g.nodes.length + 2)
  })
  it('preserves complete nested control references without rewriting arbitrary text that happens to equal an ID', () => {
    // Structural remap only. Mutually incompatible controller branches here exercise every field independently;
    // the preceding test performs actual admissibility + compile on an independent valid method graph.
    const g = graph(),
      n = g.nodes[1]!,
      ids = g.nodes.map((_, i) => 'n' + i)
    n.goal = 'script'
    n.decisions = { allowed: ['approve'], when: [{ kind: 'review-passed', reviewNodeId: 'scene' }] }
    n.loop = {
      maxIterations: 2,
      body: ['prop'],
      exitCondition: [{ kind: 'human-decision', stageKey: 'script' }]
    }
    n.scopedInputs!.observations = [
      { toolNodeId: 'role-tool', sourcePortId: 'out-value', path: 'text', required: true }
    ]
    n.responsibleNodeId = 'role'
    n.subjectSources = [{ nodeId: 'script', portId: 'out-json' }]
    n.gatedNodeIds = ['board']
    n.inputs = {
      selectors: [{ sourceStageKey: 'scene', path: 'text', required: true }],
      summarySelector: { sourceStageKey: 'prop', path: 'text', required: true },
      budgetBytes: 2048,
      overflow: 'summarize'
    }
    g.edges[0]!.condition = [
      { kind: 'output-field', stageKey: 'script', path: 'text', op: 'equals', value: 'script' }
    ]
    const mapped = rekeyMethodGraph(g, 'g2', ids),
      m = mapped.nodes[1]!
    expect(m.goal).toBe('script')
    expect(m.decisions?.when).toEqual([{ kind: 'review-passed', reviewNodeId: 'n3' }])
    expect(m.loop).toEqual({
      maxIterations: 2,
      body: ['n5'],
      exitCondition: [{ kind: 'human-decision', stageKey: 'n0' }]
    })
    expect(m.scopedInputs?.observations?.[0]?.toolNodeId).toBe('n2')
    expect(m.responsibleNodeId).toBe('n1')
    expect(m.gatedNodeIds).toEqual(['n7'])
    expect(m.subjectSources?.[0]?.nodeId).toBe('n0')
    expect(m.inputs?.selectors[0]?.sourceStageKey).toBe('n3')
    expect(m.inputs?.summarySelector?.sourceStageKey).toBe('n5')
    expect(mapped.edges[0]?.condition?.[0]).toMatchObject({ stageKey: 'n0', value: 'script' })
  })
  it('rejects repeated IDs, occupied target shapes and unknown origins', () => {
    const g = graph(),
      ids = g.nodes.map((_, i) => 'n' + i)
    expect(() =>
      rekeyMethodGraph(
        g,
        'g2',
        ids.map(() => 'n1')
      )
    ).toThrow('METHOD_ID_COLLISION')
    expect(() => rekeyMethodGraph(g, 'g2', ids, new Set(['shape:state-g2']))).toThrow(
      'METHOD_ID_COLLISION'
    )
    expect(() => rekeyMethodGraph(g, 'g2', ids, new Set(['shape:n2']))).toThrow(
      'METHOD_ID_COLLISION'
    )
    g.nodes[1]!.allowedNodeIds = ['missing-source-tool']
    expect(() => rekeyMethodGraph(g, 'g2', ids)).toThrow('METHOD_REFERENCE_UNBOUND')
  })
})

import { inventoryMethodBindings } from '../src/shared/agent-flow/method-rebind-inventory'
describe('D7 sanitized pre-export inventory (not a full portable definition)', () => {
  it('never forwards source goal, draft, personal paths, model bindings, raw configs, identities, method prose or unknown method IDs', () => {
    const g = graph(),
      s = scope(),
      mark = 'SYNTHETIC_PRIVATE_MARKER'
    g.name = g.goal = mark
    for (const n of g.nodes) {
      n.title = n.goal = n.completion = mark
      if (n.modelDefinitionId) n.modelDefinitionId = mark
    }
    g.nodes[1]!.professional!.method = {
      instructions: mark + '/home/private',
      skills: [
        { id: mark, version: '1', contentHash: 'sha256:' + 'a'.repeat(64), load: 'required-core' }
      ]
    }
    g.nodes[1]!.humanRole = mark
    g.nodes[7]!.params = {
      expectedModelKey: mark,
      extra: mark,
      token: 'synthetic-token-00',
      history: 'synthetic-history-00',
      projectId: 'synthetic-project-00'
    }
    const localIds = g.nodes.map((_, i) => mark + '-' + i),
      renamed = rekeyMethodGraph(g, 'project-' + mark, localIds)
    const inventory = inventoryMethodBindings(renamed, {
      caps: s.catalog,
      publicCapabilityIds: new Set([JSON.stringify(['text-pass', '1'])]),
      publicSkillPins: new Set()
    })
    const encoded = JSON.stringify(inventory)
    expect(encoded).not.toContain(mark)
    for (const forbidden of ['synthetic-token-00', 'synthetic-history-00', 'synthetic-project-00'])
      expect(encoded).not.toContain(forbidden)
    for (const key of [
      'token',
      'sourceProjectId',
      'discussionHistory',
      'privateNote',
      'approvals'
    ]) {
      expect(() =>
        inventoryMethodBindings(
          { ...renamed, [key]: mark },
          { caps: s.catalog, publicCapabilityIds: new Set(), publicSkillPins: new Set() }
        )
      ).toThrow('METHOD_SOURCE_GRAPH_INVALID')
    }
    expect(encoded).not.toContain('/home')
    expect(encoded).not.toContain('sha256:')
    expect(inventory.required[1]).toMatchObject({
      role: 'r0',
      requiresSpecialistBinding: true,
      requiresMethodTextBinding: true,
      skills: [{ kind: 'rebind-method' }]
    })
    expect(inventory.required[2]).toMatchObject({
      owner: 'n1',
      capability: { kind: 'registered', id: 'text-pass', version: '1' }
    })
    expect(inventory.required[7]).toMatchObject({
      requiresConfigurationBinding: true,
      capability: { kind: 'rebind-capability' }
    })
  })
})

import { resolveTemplateIntent, SHORT_FILM_GOAL } from '../src/shared/agent-flow/plan-recipe-intent'
describe('D6 deterministic intention, only the covered reusable recipes', () => {
  it('exact author goal -> five stable steps, no generated media; the script and role are genuinely collaborative', () => {
    const plan = resolveTemplateIntent({ goal: SHORT_FILM_GOAL })
    expect(plan).toMatchObject({ ok: true, generatesMedia: false })
    if (!plan.ok) throw Error('plan expected')
    expect(plan.steps.map((s) => s.id)).toEqual(['script', 'role', 'scene', 'prop', 'board'])
    expect(plan.steps.slice(0, 2).map((s) => [s.kind, s.decider])).toEqual([
      ['agent', 'human'],
      ['agent', 'human']
    ])
    expect(plan.steps[2]).toMatchObject({
      participation: 'autonomous',
      consumes: [{ stage: 'script', field: 'proposal.scene' }]
    })
    expect(plan.steps[4]!.consumes.map((i) => ('stage' in i ? i.stage : null))).toEqual([
      'role',
      'scene',
      'prop'
    ])
  })
  it('changing role to a human-authored output changes its kind, keeps labeled input and does not mutate prior intent', () => {
    const a = resolveTemplateIntent({ recipe: 'short-film-summary' }),
      b = resolveTemplateIntent({ recipe: 'short-film-summary', roleMode: 'human' })
    if (!a.ok || !b.ok) throw Error('plans expected')
    expect(a.steps[1]!.kind).toBe('agent')
    expect(b.steps[1]).toMatchObject({
      kind: 'human-task',
      participation: 'human',
      decider: 'none'
    })
    expect(a.steps[1]!.consumes).toEqual(b.steps[1]!.consumes)
  })
  it('declines ambiguous requests without swallowing new instructions or guessing a template', () => {
    for (const input of [
      { goal: SHORT_FILM_GOAL + '；然后生成视频' },
      { goal: '任意任务' },
      { goal: SHORT_FILM_GOAL, recipe: 'text-refinement' as const }
    ])
      expect(resolveTemplateIntent(input)).toEqual({ ok: false, code: 'PLAN_NEEDS_CLARIFICATION' })
  })
  it('also offers a two-step text-only recipe', () => {
    expect(resolveTemplateIntent({ recipe: 'text-refinement' })).toMatchObject({
      ok: true,
      generatesMedia: false,
      steps: [
        { id: 'source', kind: 'human-task' },
        { id: 'summary', kind: 'agent', decider: 'human' }
      ]
    })
  })
})
