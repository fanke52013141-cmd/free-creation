// QA graph definitions shared by the native launcher and its isolated host tests.
import { FlowGraphSchema } from '../../../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../../../src/shared/agent-flow/flow-graph-compiler'

export const extraScenarios = ['round-skip', 'rework-and-empty'] as const

export function roundGraph(key: string, reverse = false) {
  const id = (part: string): string => key + '-' + part
  const cap = (part: string, capability: string) => ({
    nodeId: id(part),
    title: part,
    kind: 'capability',
    participation: 'autonomous',
    capability,
    goal: 'isolated routing fixture',
    completion: 'fixed output'
  })
  const graph = FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: key,
    name: key,
    goal: 'Two rounds; only current valid deliveries',
    entry: id('a'),
    exits: reverse ? [id('image'), id('active')] : [id('image')],
    nodes: [
      cap('a', 'text-pass@1'),
      ...(reverse ? [cap('active', 'text-pass@1')] : []),
      {
        ...cap('image', 'image-gen@3'),
        loop: {
          body: [id('image')],
          maxIterations: 2,
          exitCondition: [
            { kind: 'output-count', stageKey: id('image'), op: 'gte', count: reverse ? 2 : 1 }
          ]
        }
      }
    ],
    edges: [
      {
        kind: 'data',
        from: { nodeId: id('a'), portId: 'out-value' },
        to: { nodeId: id('image'), portId: 'in-text' }
      },
      ...(reverse
        ? [
            {
              kind: 'data',
              from: { nodeId: id('a'), portId: 'out-value' },
              to: { nodeId: id('active'), portId: 'in-value' }
            }
          ]
        : [])
    ]
  })
  return { graph, compiled: compileFlowGraph(graph) }
}

export function reviewGraph(key: string) {
  const id = (part: string): string => key + '-' + part
  const stage = (part: string, kind: string, fields: object) => ({
    nodeId: id(part),
    title: part,
    kind,
    participation: 'autonomous',
    goal: 'isolated quality fixture',
    completion: 'fixed delivery',
    ...fields
  })
  const scope = (selectors: object[]) => ({
    budgetBytes: 2048,
    requestBudgetBytes: 32768,
    selectors
  })
  const source = {
    sourceStageKey: id('a'),
    sourcePortId: 'out-value',
    path: 'text',
    required: true,
    as: 'text'
  }
  const owner = { sourceStageKey: id('writer'), sourcePortId: 'out-text', required: true }
  const edge = (from: string, out: string, to: string, input: string) => ({
    kind: 'data',
    from: { nodeId: id(from), portId: out },
    to: { nodeId: id(to), portId: input }
  })
  const graph = FlowGraphSchema.parse({
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: key,
    name: key,
    goal: 'Current reviewed output only',
    entry: id('a'),
    exits: [id('review'), id('sink')],
    nodes: [
      stage('a', 'capability', { capability: 'text-pass@1', scopedInputs: scope([]) }),
      stage('writer', 'agent', {
        modelDefinitionId: 'agent-test-model',
        allowedNodeIds: [id('tool')],
        scopedInputs: scope([
          { ...source, consumer: { kind: 'model' } },
          { ...source, consumer: { kind: 'tool', nodeId: id('tool'), targetPortId: 'in-value' } }
        ]),
        professional: {
          profile: 'professional-v1',
          approval: 'ai-review',
          outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }]
        }
      }),
      stage('tool', 'capability', { capability: 'text-pass@1', toolOf: id('writer') }),
      stage('review', 'review', {
        modelDefinitionId: 'agent-test-model',
        gatedNodeIds: [id('sink')],
        review: {
          criteria: 'Two isolated fixture revisions; one rejection then acceptance',
          rejectPolicy: 'rework',
          maxReworks: 1
        },
        scopedInputs: scope([{ ...owner, path: '', consumer: { kind: 'model' } }])
      }),
      stage('sink', 'capability', {
        capability: 'text-pass@1',
        scopedInputs: scope([
          {
            ...owner,
            path: 'text',
            as: 'text',
            consumer: { kind: 'tool', nodeId: id('sink'), targetPortId: 'in-value' }
          }
        ])
      })
    ],
    edges: [
      edge('a', 'out-value', 'writer', 'in-text'),
      edge('a', 'out-value', 'tool', 'in-value'),
      edge('writer', 'out-text', 'review', 'in-text'),
      edge('writer', 'out-text', 'sink', 'in-value')
    ]
  })
  return { graph, compiled: compileFlowGraph(graph) }
}
