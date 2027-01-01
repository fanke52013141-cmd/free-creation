import { createHash } from 'node:crypto'
import { localPlanIntent } from '../../shared/agent-flow/plan-language'
import { structuredPlanIssues } from '../../shared/agent-flow/structured-flow-plan'
import { admitFlowPlan } from '../../shared/agent-flow/flow-plan-admission'
import { FlowPlanRequest, type FlowPlanReply } from '../../shared/agent-flow/flow-plan'
import { resolveTemplateIntent } from '../../shared/agent-flow/plan-recipe-intent'
import { type PlanAdmissionScope } from '../../shared/agent-flow/plan-proposal-preflight'
import type { z } from 'zod'
import type { FlowGraph, FlowGraphSchema } from '../../shared/agent-flow/flow-graph'
import type { FlowBuilderHost } from './builder-host'

const digest = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex')
type KnownIntent = Extract<ReturnType<typeof resolveTemplateIntent>, { ok: true }>
type Stage = KnownIntent['steps'][number]
// Draft members are validated by admitFlowPlan before authorization or persistence.
type GraphDraft = Pick<z.input<typeof FlowGraphSchema>, 'schemaVersion' | 'inputProtocol' | 'graphId' | 'name' | 'goal' | 'budgets' | 'entry' | 'exits'> & {
  nodes: Record<string, unknown>[]
  edges: Record<string, unknown>[]
}
type Intent =
  | KnownIntent
  | {
      ok: true
      recipe: 'scoped-text-plan'
      steps: Stage[]
      name: string
      instructions: Record<string, string>
      extractors: Set<string>
    }
function structured(req: FlowPlanRequest): Intent {
  const draft = req.outline!
  const steps: Stage[] = [
    {
      id: 'source',
      target: '提交本次文本',
      kind: 'human-task',
      participation: 'human',
      decider: 'none',
      consumes: [{ slot: 'textSource' }],
      output: 'out-text',
      complete: '用户提交本次输入后继续',
      cost: 'none'
    }
  ]
  const instructions: Record<string, string> = {},
    extractors = new Set<string>()
  for (const s of draft.steps) {
    const id = 's-' + s.key,
      particip =
        s.mode === 'human'
          ? 'human'
          : s.mode === 'ai-with-human-review'
            ? 'collaborative'
            : 'autonomous'
    const kind =
      s.mode === 'human' ? 'human-task' : s.mode === 'extract-text' ? 'capability' : 'agent'
    if (kind === 'capability') extractors.add(id)
    instructions[id] = s.instruction
    steps.push({
      id,
      target: s.title,
      kind,
      participation: particip,
      decider: particip === 'collaborative' ? 'human' : 'none',
      consumes: [
        { stage: s.input === 'source' ? 'source' : 's-' + s.input, port: 'out-text', field: 'text' }
      ],
      output: kind === 'capability' ? 'out-value' : 'out-text',
      complete: s.completion,
      cost: kind === 'agent' ? 'unknown' : 'none'
    })
  }
  return { ok: true, recipe: 'scoped-text-plan', steps, name: draft.name, instructions, extractors }
}
const blocked = (code: string): FlowPlanReply => ({ ok: false, issues: [{ code }] })
function build(
  req: FlowPlanRequest,
  intent: Intent,
  graphId: string,
  processingKey: string | undefined
): { raw: GraphDraft; all: Stage[] } {
  const nodes: Record<string, unknown>[] = [],
    edges: Record<string, unknown>[] = []
  const material = intent.recipe === 'short-film-summary' ? 'brief' : 'source'
  const planned: Stage[] =
    intent.recipe === 'short-film-summary'
      ? [
          {
            id: material,
            target: '提交本次创作要求',
            kind: 'human-task',
            participation: 'human',
            decider: 'none',
            consumes: [{ slot: 'creativeBrief' }],
            output: 'out-text',
            complete: '提交本轮创作文本，不读取项目历史',
            cost: 'none'
          },
          ...intent.steps
        ]
      : intent.steps
  const jsonParams = (schema: string): { featureKey: string; expectedModelKey: string | undefined; requestBudgetBytes: number; jsonSchema: { id: string; version: number }; mode: string; maxTokens: number } => ({
    featureKey: 'text.process',
    expectedModelKey: processingKey,
    requestBudgetBytes: 16384,
    jsonSchema: { id: schema, version: 1 },
    mode: 'json',
    maxTokens: 1536
  })
  const isExtract = (id: string): boolean =>
    intent.recipe === 'scoped-text-plan'
      ? intent.extractors.has(id)
      : intent.recipe === 'short-film-summary' && (id === 'scene' || id === 'prop')
  const all: Stage[] = planned.map((s) =>
    intent.recipe === 'short-film-summary' && isExtract(s.id)
      ? {
          ...s,
          kind: 'capability',
          target: s.id === 'scene' ? '提取剧本卡中的场景设定' : '提取剧本卡中的道具设定',
          output: 'out-value',
          completion: '只交付剧本卡中本阶段的文本字段',
          cost: 'none'
        }
      : s
  )
  // A specialist's private executor must actually create a deliverable; text-pass would
  // return the *input* verbatim while the UI advertised a new creative draft/summary.
  const outputFor = (id: string, original: string): string =>
    isExtract(id)
      ? 'out-value'
      : all.some((x) => x.id === id && x.kind === 'agent')
        ? 'out-json'
        : original
  const schemaFor = (id: string): 'flow.script-card' | 'flow.plan-text' => (id === 'script' ? 'flow.script-card' : 'flow.plan-text')
  for (const s of all) {
    const tool = s.id + '-tool'
    const sources = s.consumes.flatMap((input) =>
      'stage' in input
        ? [{ ...input, port: outputFor(input.stage, input.port) }]
        : s.id !== material
          ? [{ stage: material, port: 'out-text', field: 'text' }]
          : []
    )
    const selectors: Record<string, unknown>[] = []
    const targetPort = (port: string): 'in-json' | 'in-text' => (port === 'out-json' ? 'in-json' : 'in-text')
    const edge = (src: (typeof sources)[number], to: string, port: string): number =>
      edges.push({
        kind: 'data',
        from: { nodeId: src.stage, portId: src.port },
        to: { nodeId: to, portId: port }
      })
    const selector = (src: (typeof sources)[number], consumer: object): { sourceStageKey: string; sourcePortId: string; path: string; consumer: object; as: 'json' | 'text'; required: boolean } => ({
      sourceStageKey: src.stage,
      sourcePortId: src.port,
      path: src.field,
      consumer,
      as: 'targetPortId' in consumer && consumer.targetPortId === 'in-json' ? 'json' : 'text',
      required: true
    })
    const isScript = s.id === 'script'
    for (const src of sources) {
      // Model and private tool independently receive only the declared field.
      if (s.kind === 'agent') {
        selectors.push(selector(src, { kind: 'model' }))
        const port = targetPort(src.port)
        selectors.push(selector(src, { kind: 'tool', nodeId: tool, targetPortId: port }))
        edge(src, s.id, targetPort(src.port))
        edge(src, tool, port)
      } else {
        const port = isExtract(s.id) ? 'in-value' : targetPort(src.port)
        selectors.push(
          selector(
            src,
            s.kind === 'human-task'
              ? { kind: 'human', nodeId: s.id, targetPortId: port }
              : { kind: 'tool', nodeId: s.id, targetPortId: port }
          )
        )
        edge(src, s.id, port)
      }
    }
    const base = {
      nodeId: s.id,
      title: s.target,
      kind: s.kind,
      goal:
        intent.recipe === 'scoped-text-plan' ? (intent.instructions[s.id] ?? s.target) : s.target,
      completion: s.complete,
      participation: s.participation,
      scopedInputs: { selectors, budgetBytes: 12288, requestBudgetBytes: 32768 }
    }
    if (s.kind === 'agent') {
      const review = s.participation === 'collaborative'
      nodes.push({
        ...base,
        modelDefinitionId: req.specialistModel,
        allowedNodeIds: [tool],
        tools: [{ id: 'node.execute', version: '1' }],
        ...(review ? { decisions: { allowed: ['approve', 'edit'] } } : {}),
        professional: {
          profile: 'professional-v1',
          outputs: [
            {
              portId: outputFor(s.id, s.output),
              kind: 'json',
              minCount: 1,
              maxCount: 1,
              schemaRef: { id: schemaFor(s.id), version: 1 }
            }
          ],
          ...(review ? { approval: 'human' } : {})
        }
      })
      nodes.push({
        nodeId: tool,
        title: s.target + ' · 阶段工具',
        kind: 'capability',
        goal: isScript
          ? '完成十秒短片剧本方案，并给出 proposal.role、proposal.scene、proposal.prop 三个文本字段。scene 和 prop 须是可直接采用的场景/道具设定，role 是供讨论的角色草案。'
          : (intent.recipe === 'scoped-text-plan' ? intent.instructions[s.id] : s.target) +
            '。只依据本步骤选定的输入进行创作或整理；输出仅含 text 字段的 JSON 对象，不要复述全部输入。',
        completion: '交付阶段声明的输出。',
        participation: 'autonomous',
        capability: 'ai-process@1',
        toolOf: s.id,
        params: jsonParams(schemaFor(s.id))
      })
    } else if (s.kind === 'human-task') nodes.push({ ...base, humanOutputType: 'text' })
    else if (isExtract(s.id)) nodes.push({ ...base, capability: 'text-pass@1' })
    else
      nodes.push({
        ...base,
        capability: 'ai-process@1',
        joinPolicy: 'all',
        params: jsonParams('storyboard.shots')
      })
  }
  return {
    raw: {
      schemaVersion: 1,
      inputProtocol: 'scoped-v2',
      graphId,
      name:
        intent.recipe === 'scoped-text-plan'
          ? intent.name
          : intent.recipe === 'short-film-summary'
            ? '十秒短片分镜摘要'
            : '文本摘要',
      goal: all.at(-1)!.target,
      budgets: {
        maxSteps:
          intent.recipe === 'scoped-text-plan'
            ? Math.max(12, intent.steps.length * 6)
            : intent.recipe === 'short-film-summary'
              ? 40
              : 12,
        maxParallelTasks: intent.recipe === 'short-film-summary' ? 3 : 1,
        maxActiveMs: 600000,
        timePolicy: 'active-only-v1'
      },
      entry: material,
      exits: [all.at(-1)!.id],
      nodes,
      edges
    },
    all
  }
}
/** This planner has NO model, secret, history, project-content, or execution ports. */
export async function suggestFlowPlan(
  raw: unknown,
  principal: string,
  ports: {
    isActive: (id: string) => boolean
    bindings: (req: FlowPlanRequest) => Promise<
      Pick<PlanAdmissionScope, 'catalog' | 'specialistBindings' | 'processingBindings'> & {
        processingKey?: string
      }
    >
    builder: Pick<FlowBuilderHost, 'proposePlanGraph' | 'planEnabled'>
  }
): Promise<FlowPlanReply> {
  const parsed = FlowPlanRequest.safeParse(raw)
  if (!parsed.success) return blocked('FLOW_PLAN_SCHEMA')
  const req = parsed.data
  if (!principal || !ports.isActive(req.projectId)) return blocked('FLOW_PROJECT_INACTIVE')
  if (!ports.builder.planEnabled(req.projectId)) return blocked('WORKSPACE_DISABLED')
  if (req.outline) {
    if (!req.goal || req.recipe || req.roleMode) return blocked('FLOW_PLAN_OUTLINE_CONFLICT')
    const issues = structuredPlanIssues(req.outline)
    if (issues.length) return { ok: false, issues }
  }
  const intent = req.outline ? structured(req) : localPlanIntent(req)
  if (!intent.ok) return blocked(intent.code)
  const scope = await ports.bindings(req)
  if (!ports.builder.planEnabled(req.projectId)) return blocked('WORKSPACE_DISABLED')
  const { raw: graph, all } = build(
    req,
    intent,
    'plan-' + digest([req.projectId, principal, req.intentId]).slice(0, 24),
    scope.processingKey
  )
  const tested = admitFlowPlan(graph, {
    ...scope,
    maxSteps: req.maxSteps,
    maxActiveMs: req.maxActiveMs,
    maxParallelTasks: req.maxParallelTasks
  })
  if (!tested.ok) return { ok: false, issues: tested.issues.slice(0, 128) }
  if (!ports.isActive(req.projectId)) return blocked('FLOW_PROJECT_INACTIVE')
  const row = ports.builder.proposePlanGraph({
    projectId: req.projectId,
    graph: tested.graph as FlowGraph,
    intentId: req.intentId,
    principal,
    requestId: req.requestId,
    expectedRevision: req.expectedPlanRevision,
    digest: digest(req)
  })
  const plan = row.planRevision!
  return {
    ok: true,
    buildId: row.buildId,
    revision: plan.revision,
    expiresAt: plan.expiresAt,
    state: row.state,
    stages: all.map((s) => {
      const detail = tested.steps.find((step) => step.nodeId === s.id)!
      return {
        id: s.id,
        title: s.target,
        goal:
          intent.recipe === 'scoped-text-plan' ? (intent.instructions[s.id] ?? s.target) : s.target,
        completion: s.complete,
        executor: detail.executor,
        decider: detail.decider,
        inputs: [
          ...new Set(
            detail.inputSources.map((v) => v.sourceStageKey + ':' + v.sourcePortId + '.' + v.field)
          )
        ],
        output:
          tested.graph.nodes.find((n) => n.nodeId === s.id)?.professional?.outputs[0]?.portId ??
          s.output,
        cost: s.cost,
        waitsForHuman: s.participation !== 'autonomous'
      }
    })
  }
}
