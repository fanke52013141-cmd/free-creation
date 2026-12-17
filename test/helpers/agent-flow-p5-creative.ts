import { createHash } from 'node:crypto'
import { FlowGraphSchema, FlowNodeSchema } from '../../src/shared/agent-flow/flow-graph'
import { canonicalFlowJson } from '../../src/shared/agent-flow/semantic-revision'
import { edge, field, manifest, node, tool } from './agent-flow-minimum-input-fixture'

export const assetStages = ['actor', 'set', 'prop'] as const
export type AssetStage = (typeof assetStages)[number]

export const assetBriefs = {
  actor: [
    'character.profile',
    'description',
    '角色检查：保留轮廓特征与朝向，避免引入未指定的新主角。'
  ],
  set: [
    'scene.definition',
    'description',
    '场景检查：先确定地平线和主光源，再给角色预留表演空间。'
  ],
  prop: ['prompt.bundle', 'prompt', '道具检查：突出单一符号，确保缩小后仍能辨认。']
} as const

export function pinnedAssetMethod(stage: AssetStage) {
  const body = {
    schemaVersion: 1,
    id: 'fixture-reference-' + stage,
    version: '1',
    name: '参考设计_' + stage,
    description: '仅处理当前参考项',
    instructions: assetBriefs[stage][2],
    requiredTools: [{ id: 'node.execute', version: '1' }],
    resources: { 'optional.md': 'UNSELECTED_ASSET_SKILL_RESOURCE' }
  }
  const ref = {
    id: body.id,
    version: body.version,
    contentHash: 'sha256:' + createHash('sha256').update(canonicalFlowJson(body)).digest('hex'),
    load: 'required-core' as const
  }
  return { body, ref }
}

/** Preserve each specialist's typed asset. Only its display field may reach the prompt join. */
export function professionalAd(raw: unknown, modelKey: string, featureKey: string) {
  const graph = FlowGraphSchema.parse(raw)
  graph.name = '复用双创意参考板'
  graph.goal = '每份独立创意按人工定稿、独立三路设计和逐板确认后交付。'
  graph.budgets = { ...graph.budgets, maxSteps: 64, maxParallelTasks: 3 }
  const get = (stage: string) => graph.nodes.find((item) => item.nodeId === stage)!
  for (const stage of assetStages) {
    const [schema, path] = assetBriefs[stage]
    const schemaRef = { id: schema, version: 1 }
    const target = stage + '-tool'
    const projection = stage + '-caption'
    const specialist = get(stage)
    specialist.professional = {
      profile: 'professional-v1',
      method: { skills: [pinnedAssetMethod(stage).ref] },
      outputs: [{ portId: 'out-json', kind: 'json', minCount: 1, maxCount: 1, schemaRef }]
    }
    specialist.tools = [{ id: 'node.execute', version: '1' }]
    specialist.scopedInputs = {
      budgetBytes: 8192,
      requestBudgetBytes: 65536,
      selectors: [
        field('art-direction', 'out-json', stage, { kind: 'model' }),
        {
          ...field('art-direction', 'out-json', stage, {
            kind: 'tool',
            nodeId: target,
            targetPortId: 'in-json'
          }),
          as: 'json'
        }
      ]
    }
    const carrier = get(target)
    carrier.capability = 'ai-process@1'
    carrier.params = {
      featureKey,
      expectedModelKey: modelKey,
      requestBudgetBytes: 12288,
      jsonSchema: schemaRef,
      mode: 'json',
      maxTokens: 512
    }
    graph.edges.find((e) => e.to.nodeId === target)!.to.portId = 'in-json'
    graph.nodes.push(
      FlowNodeSchema.parse(
        node(projection, 'capability', {
          capability: 'text-pass@1',
          scopedInputs: manifest([field(stage, 'out-json', path, tool(projection))])
        })
      )
    )
    graph.edges.push({ ...edge(stage, 'out-json', projection, 'in-value'), kind: 'data' })
    for (const i of [1, 2]) {
      const id = 'prompt' + i
      const oldEdge = graph.edges.find((e) => e.from.nodeId === stage && e.to.nodeId === id)!
      oldEdge.from = { nodeId: projection, portId: 'out-value' }
      const selector = get(id).scopedInputs!.selectors.find((s) => s.sourceStageKey === stage)!
      selector.sourceStageKey = projection
      selector.sourcePortId = 'out-value'
    }
  }
  // Distinct signed-in UI continuations: the two generated images are not implicit approval.
  for (const i of [1, 2]) get('art' + i).decider = 'human'
  return FlowGraphSchema.parse(graph)
}
