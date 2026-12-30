import { FlowGraphSchema } from '../../../../src/shared/agent-flow/flow-graph'

/** Hand-constructed QA graph. The scenario file is a set of business requirements, not a graph. */
export const QA_STAGES = ['script', 'role', 'scene', 'prop', 'board'] as const
const fork = ['role', 'scene', 'prop'] as const
export const QA_CARD = {
  proposal: {
    brief: '鹈鹕在湖边给水豚戴上装饰。',
    role: '水豚戴橙色星标。',
    scene: '晴天的湖边。',
    prop: '蓝色篮子。'
  },
  privateNote: 'AF_PRIVATE_873'
}
export const QA_BINDINGS = { agent: 'fixture-local', board: 'pelican-local::fixture-text' }
type Consumer = { kind: 'model' } | { kind: 'tool'; nodeId: string; targetPortId: string }
function selector(sourceStageKey: string, sourcePortId: string, path: string, consumer: Consumer) {
  return { sourceStageKey, sourcePortId, path, consumer, as: 'text', required: true }
}
function dataEdge(from: string, port: string, to: string, target: string) {
  return { kind: 'data', from: { nodeId: from, portId: port }, to: { nodeId: to, portId: target } }
}
function stage(nodeId: string, title: string, kind: string, goal: string, extra: object) {
  return {
    nodeId,
    title,
    kind,
    goal,
    completion: '只交付当前阶段声明的一项成果。',
    participation: 'autonomous',
    ...extra
  }
}
export function pelicanGraph(bindings = QA_BINDINGS) {
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'pelican-01',
    name: '鹈鹕工作台 · 隔离验收',
    goal: '验证阶段试稿、人工采用与分镜汇总的边界；不生成付费媒体。',
    budgets: {
      maxSteps: 40,
      maxParallelTasks: 3,
      maxActiveMs: 600000,
      timePolicy: 'active-only-v1'
    },
    entry: 'script',
    exits: ['board'],
    nodes: [
      stage(
        'script',
        '剧本创作卡',
        'human-task',
        '按支路提供角色、场景与道具，私有笔记留在当前卡。',
        {
          participation: 'human',
          humanOutputType: 'json',
          scopedInputs: { selectors: [], budgetBytes: 2048, requestBudgetBytes: 32768 }
        }
      ),
      ...fork.flatMap((id) => {
        const tool = id + '-tool'
        const path = 'proposal.' + id
        const label = { role: '角色', scene: '场景', prop: '道具' }[id]
        return [
          stage(id, label, 'agent', '只处理' + label + '字段。', {
            participation: id === 'role' ? 'collaborative' : 'autonomous',
            ...(id === 'role'
              ? {
                  decisions: { allowed: ['approve', 'edit'] },
                  professional: {
                    profile: 'professional-v1',
                    outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }],
                    approval: 'human'
                  }
                }
              : {}),
            modelDefinitionId: bindings.agent,
            allowedNodeIds: [tool],
            tools: [{ id: 'node.execute', version: '1' }],
            scopedInputs: {
              selectors: [
                selector('script', 'out-json', path, { kind: 'model' }),
                selector('script', 'out-json', path, {
                  kind: 'tool',
                  nodeId: tool,
                  targetPortId: 'in-value'
                })
              ],
              budgetBytes: 2048,
              requestBudgetBytes: 32768
            }
          }),
          stage(tool, label + '专属文本工具', 'capability', '固化已声明的文字。', {
            capability: 'text-pass@1',
            toolOf: id
          })
        ]
      }),
      stage(
        'board',
        '分镜汇总',
        'capability',
        '根据完整的角色、场景、道具生成文字摘要，不生成图片。',
        {
          capability: 'ai-process@1',
          joinPolicy: 'all',
          params: {
            featureKey: 'text.process',
            expectedModelKey: bindings.board,
            requestBudgetBytes: 12288,
            jsonSchema: { id: 'prompt.bundle', version: 1 },
            mode: 'json',
            maxTokens: 1024
          },
          scopedInputs: {
            budgetBytes: 16384,
            selectors: fork.map((id) =>
              selector(id, 'out-text', 'text', {
                kind: 'tool',
                nodeId: 'board',
                targetPortId: 'in-text'
              })
            )
          }
        }
      )
    ],
    edges: fork.flatMap((id) => [
      dataEdge('script', 'out-json', id, 'in-json'),
      dataEdge('script', 'out-json', id + '-tool', 'in-value'),
      dataEdge(id, 'out-text', 'board', 'in-text')
    ])
  })
}
