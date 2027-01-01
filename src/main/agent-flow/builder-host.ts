import { isStageWorkspaceEnabled } from './stage-workspace-host'
import { exportCanvasFlowGraph } from './graph-canvas-export'
import { FlowDefinitionStore } from './definition-store'
import { graphCanvasScopeHash } from './graph-canvas-version'
import { assertProfessionalGraphSkills } from './professional-skills'
import { FlowSkillStore } from './skill-store'
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import type { ProjectFile } from '../../shared/types'
import {
  BuildPlanSchema,
  BuildRequestSchema,
  FLOW_BUILDER_CAPABILITY_CATALOG,
  type BuildPreview,
  type BuildRequest,
  type BuildCapability
} from '../../shared/agent-flow/builder'
import {
  AgentNodeConfigSchema,
  ReviewNodeConfigSchema
} from '../../shared/agent-flow/node-contracts'
import { compileFlowGraph, FlowGraphCompileError, type FlowGraphPreview } from '../../shared/agent-flow/flow-graph-compiler'
import { nodeCapabilityDescriptors, buildCapabilityCatalog } from '../../shared/agent-flow/capability-catalog'
import { listAllCompositeVersions } from '../store/composite.repo'
import { FlowGraphSchema, type FlowGraph } from '../../shared/agent-flow/flow-graph'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { layoutGraph } from '../../shared/flow-layout'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { projectSemanticRevision } from './command-intent'
import type { ModelIdentity } from '../../shared/agent-flow/coordination'
import type { AgentModelPort } from './runtime'

type Shape = {
  x?: number
  y?: number
  props: { nodeType: string; config: string; text: string; title: string; w?: number; h?: number }
  meta?: Record<string, unknown>
}

/** Find one translation for the proposal, preserving every internal offset. */
function proposalOffset(file: ProjectFile, nodes: FlowGraphPreview['nodes']): number {
  const store = (file.tldrawSnapshot as { store?: Record<string, Shape & { type?: string }> } | undefined)?.store
  const obstacles = Object.values(store ?? {}).filter(shape => shape.type === 'node-card')
  let offset = 0
  for (const obstacle of obstacles.sort((a, b) => (a.x ?? 0) - (b.x ?? 0))) {
    const x = obstacle.x ?? 0
    const y = obstacle.y ?? 0
    const right = x + (obstacle.props.w ?? 340)
    const bottom = y + (obstacle.props.h ?? 300)
    if (nodes.some(node => node.x + offset < right + 32 && node.x + offset + 340 > x - 32 &&
      node.y < bottom + 32 && node.y + 300 > y - 32)) {
      offset = right + 120 - Math.min(...nodes.map(node => node.x))
    }
  }
  return offset
}

type BuildPreviewNode = BuildPreview['nodes'][number]
type BuildTarget = {
  type: BuildPreviewNode['type']
  contractVersion: BuildPreviewNode['contractVersion']
  inputPort: string
  outputPort: string
  config: (step: BuildPreview['plan']['steps'][number]) => string
  text: (step: BuildPreview['plan']['steps'][number]) => string
}

/**
 * 建图计划 → 画布节点的编译映射：从统一能力目录派生（BL-10 / NF-13.3），
 * 不再维护第二份 7 项映射表。步骤可变字段（template/instruction）由目录里的 builder 钩子合并。
 */
const TARGETS: Record<BuildCapability, BuildTarget> = Object.fromEntries(
  nodeCapabilityDescriptors()
    .filter((descriptor) => descriptor.plan && descriptor.carrier)
    .map((descriptor) => {
      const id = `${descriptor.capabilityRef.id}@${descriptor.capabilityRef.version}` as BuildCapability
      const carrier = descriptor.carrier!
      const target: BuildTarget = {
        type: carrier.type as BuildTarget['type'],
        contractVersion: carrier.contractVersion as BuildTarget['contractVersion'],
        inputPort: carrier.inputPort,
        outputPort: carrier.outputPort,
        config: (step) =>
          descriptor.builder?.configFromStep
            ? descriptor.builder.configFromStep(step)
            : carrier.config,
        text: (step) => descriptor.builder?.textFromStep?.(step) ?? ''
      }
      return [id, target]
    })
) as Record<BuildCapability, BuildTarget>
const EXECUTABLE_BUILD_CAPABILITIES = FLOW_BUILDER_CAPABILITY_CATALOG.filter(({ id }) =>
  Object.hasOwn(TARGETS, id)
)

/** Historical plans remain inspectable/discardable, but only current carriers may be authorized. */
function assertBuildCapabilities(plan: BuildPreview['plan']): void {
  if (plan.steps.some(({ capability }) => !Object.hasOwn(TARGETS, capability)))
    throw new AgentRuntimeError('CAPABILITY_NOT_SCHEDULABLE', 'builder')
}

/** Proposals persist before any mutation. A saved graph, rather than renderer acknowledgement, proves commit. */
export class FlowBuilderHost {
  private readonly active = new Set<string>()
  // Held only during actual desktop materialization; independent plans can progress.
  private readonly applyingPlans = new Map<string, string>()
  releasePlanClaim(buildId: string, lease: string): void {
    if (this.applyingPlans.get(buildId) === lease) this.applyingPlans.delete(buildId)
  }
  planEnabled(projectId: string): boolean {
    return isStageWorkspaceEnabled(this.db, projectId)
  }
  private assertPlanEnabled(projectId: string): void {
    if (!this.planEnabled(projectId))
      throw new AgentRuntimeError('WORKSPACE_DISABLED', 'builder')
  }
  claimPlanApply(projectId: string, buildId: string, lease: string): FlowGraphPreview {
    this.activeFile(projectId)
    this.assertPlanEnabled(projectId)
    const preview = this.readGraph(projectId, buildId)
    if (!preview?.planRevision || preview.state !== 'preview' ||
        preview.planRevision.expiresAt <= Date.now() || this.applyingPlans.has(buildId))
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'builder')
    this.applyingPlans.set(buildId, lease)
    return preview
  }
  /** Only main constructs scope/digest; renderer never supplies identities or expiry. */
  proposePlanGraph(input: {
    projectId: string; graph: FlowGraph; intentId: string; principal: string; requestId: string
    expectedRevision: number; digest: string
  }): FlowGraphPreview {
    const hash = (v: unknown): string => createHash('sha256').update(canonicalFlowJson(v)).digest('hex')
    const scope = hash([input.projectId,input.principal,input.intentId])
    const request = hash(input.requestId)
    const digest = hash([input.digest, input.graph, input.expectedRevision])
    this.activeFile(input.projectId)
    return this.db.transaction(() => {
      this.assertPlanEnabled(input.projectId)
      const history = this.listGraphPreviews(input.projectId).filter(p => p.planRevision?.scope === scope)
      const latest = history.reduce<FlowGraphPreview|undefined>((a,b) =>
        !a || b.planRevision!.revision > a.planRevision!.revision ? b : a, undefined)
      const repeated = history.find(p => p.planRevision!.request === request)
      if (repeated) {
        if (repeated.planRevision!.digest !== digest) throw new AgentRuntimeError('REQUEST_ID_CONFLICT', 'builder')
        return repeated
      }
      if ((latest?.planRevision?.revision ?? 0) !== input.expectedRevision ||
          (latest && (this.applyingPlans.has(latest.buildId) || latest.state === 'committed' ||
            this.graphCommitState(latest,this.activeFile(input.projectId)) !== 'incomplete')))
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'builder')
      const next = this.proposeGraphNow({projectId:input.projectId, graph:input.graph, requestId:request}, {
        scope, revision:input.expectedRevision + 1, request, digest, expiresAt:Date.now()+15*60_000
      })
      if (latest?.state === 'preview') { latest.state='discarded'; this.saveGraph(latest) }
      return next
    }).immediate()
  }
  constructor(
    private readonly db: Database.Database,
    private readonly open: (id: string) => ProjectFile | null,
    private readonly isActive: (id: string) => boolean,
    private readonly model: (
      identity: ModelIdentity,
      signal: AbortSignal
    ) => Promise<AgentModelPort>
  ) {}
  private saved(input: BuildRequest): { file: ProjectFile; shape: Shape } {
    const file = this.open(input.projectId)
    if (!file || !this.isActive(input.projectId))
      throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'builder')
    const shape = (file.tldrawSnapshot as { store: Record<string, Shape> }).store[input.nodeId]
    if (
      shape?.props.nodeType !== 'agent' ||
      AgentNodeConfigSchema.parse(JSON.parse(shape.props.config)).role !== 'builder'
    )
      throw new AgentRuntimeError('FLOW_BUILD_CONFIG_INVALID', 'builder')
    return { file, shape }
  }
  private read(input: BuildRequest): BuildPreview | null {
    const row = input.buildId
      ? this.db
          .prepare(
            'SELECT body_json FROM flow_builds WHERE project_id=? AND node_id=? AND build_id=?'
          )
          .get(input.projectId, input.nodeId, input.buildId)
      : this.db
          .prepare(
            'SELECT body_json FROM flow_builds WHERE project_id=? AND node_id=? ORDER BY rowid DESC LIMIT 1'
          )
          .get(input.projectId, input.nodeId)
    if (!row) return null
    const raw = JSON.parse((row as { body_json: string }).body_json) as BuildPreview & {
      plan: {
        title: string
        topology?: 'sequential' | 'parallel-fork'
        steps: Array<Record<string, unknown>>
      }
      nodes: Array<
        Omit<BuildPreview['nodes'][number], 'contractVersion' | 'x' | 'y'> & {
          contractVersion?: number
          x?: number
          y?: number
        }
      >
    }
    // Persisted C3.3 previews predate the finite capability catalog and explicit node versions.
    // Their only build type was a sequential processor flow, so normalize them at the storage edge.
    const file = this.open(input.projectId)
    const anchor = (file?.tldrawSnapshot as { store: Record<string, Shape> } | undefined)?.store[
      input.nodeId
    ]
    return {
      ...raw,
      plan: BuildPlanSchema.parse({
        ...raw.plan,
        topology: raw.plan.topology ?? 'sequential',
        steps: raw.plan.steps.map((step) => ({
          ...step,
          capability: step.capability ?? 'text-template@1'
        }))
      }),
      nodes: raw.nodes.map((node, index) => ({
        ...node,
        contractVersion: node.contractVersion ?? 1,
        x:
          node.x ?? (anchor?.x ?? 0) + (anchor?.props.w ?? 340) + 100 + Math.floor(index / 2) * 440,
        y: node.y ?? (anchor?.y ?? 0) + (index % 2) * 360
      }))
    }
  }
  private save(preview: BuildPreview): void {
    this.db
      .prepare(
        'INSERT INTO flow_builds(project_id,node_id,build_id,body_json) VALUES (?,?,?,?) ON CONFLICT(project_id,build_id) DO UPDATE SET body_json=excluded.body_json'
      )
      .run(preview.projectId, preview.nodeId, preview.buildId, JSON.stringify(preview))
  }
  private committed(
    preview: {
      buildId: string
      nodes: ReadonlyArray<{ id: string; type: string; config: string; text: string; title: string; contractVersion: number }>
      edges: ReadonlyArray<{ from: { nodeId: string; portId: string }; to: { nodeId: string; portId: string } }>
    },
    file: ProjectFile
  ): boolean {
    const store = (file.tldrawSnapshot as { store?: Record<string, Shape> } | undefined)?.store ?? {}
    return (
      preview.nodes.every((n) => {
        const shape = store[n.id]
        return (
          shape?.meta?.flowBuildId === preview.buildId &&
          shape.props.nodeType === n.type &&
          (() => {
            try {
              return canonicalFlowJson(JSON.parse(shape.props.config)) === canonicalFlowJson(JSON.parse(n.config))
            } catch {
              return shape.props.config === n.config
            }
          })() &&
          shape.props.text === n.text &&
          shape.props.title === n.title &&
          file.nodes.some(
            (node) =>
              node.id === n.id && node.type === n.type && node.contractVersion === n.contractVersion
          )
        )
      }) &&
      preview.edges.every((e) =>
        file.edges.some(
          (edge) => canonicalFlowJson({ from: edge.from, to: edge.to }) === canonicalFlowJson(e)
        )
      )
    )
  }
  private hasExtraControlledInboundEdges(
    preview: {
      nodes: ReadonlyArray<{ id: string }>
      edges: ReadonlyArray<{ from: { nodeId: string; portId: string }; to: { nodeId: string; portId: string } }>
    },
    file: ProjectFile
  ): boolean {
    const expected = new Set(preview.edges.map((edge) =>
      canonicalFlowJson({ from: edge.from, to: edge.to })
    ))
    const controlledTargets = new Set(preview.nodes.map((node) => node.id))
    return file.edges.some((edge) =>
      controlledTargets.has(edge.to.nodeId) &&
      !expected.has(canonicalFlowJson({ from: edge.from, to: edge.to }))
    )
  }

  private graphCommitState(
    preview: FlowGraphPreview,
    file: ProjectFile
  ): 'incomplete' | 'diverged' | 'committed' {
    if (!this.committed(preview, file)) return 'incomplete'
    return this.hasExtraControlledInboundEdges(preview, file) ? 'diverged' : 'committed'
  }

  // ── P5：外部 FlowGraph 建图预览（source='graph'，复用 flow_builds/committed/CAS）──────
  // 与 builder 的本质区别：接收外部已生成的 FlowGraph，无 builder 节点、不调模型，
  // 纯校验+编译+持久化预览（不写画布）。锚点 nodeId=编译 coordinator id（D2）。
  private saveGraph(preview: FlowGraphPreview): void {
    this.db
      .prepare(
        'INSERT INTO flow_builds(project_id,node_id,build_id,body_json,source) VALUES (?,?,?,?,?) ON CONFLICT(project_id,build_id) DO UPDATE SET body_json=excluded.body_json, source=excluded.source'
      )
      .run(preview.projectId, preview.nodeId, preview.buildId, JSON.stringify(preview), 'graph')
  }
  private readGraph(projectId: string, buildId?: string): FlowGraphPreview | null {
    const row = buildId
      ? this.db
          .prepare('SELECT body_json FROM flow_builds WHERE project_id=? AND build_id=? AND source=?')
          .get(projectId, buildId, 'graph')
      : this.db
          .prepare('SELECT body_json FROM flow_builds WHERE project_id=? AND source=? ORDER BY rowid DESC LIMIT 1')
          .get(projectId, 'graph')
    if (!row) return null
    return JSON.parse((row as { body_json: string }).body_json) as FlowGraphPreview
  }
  listGraphPreviews(projectId: string): FlowGraphPreview[] {
    const rows = this.db
      .prepare('SELECT body_json FROM flow_builds WHERE project_id=? AND source=? ORDER BY rowid DESC')
      .all(projectId, 'graph') as Array<{ body_json: string }>
    return rows.map((row) => JSON.parse(row.body_json) as FlowGraphPreview)
  }
  private activeFile(projectId: string): ProjectFile {
    const file = this.open(projectId)
    if (!file || !this.isActive(projectId)) throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'builder')
    return file
  }
  async proposeGraph(input: {
    projectId: string
    graph: FlowGraph
    sourceGraph?: FlowGraphPreview['sourceGraph']
    methodPreview?:true
    requestId: string
  }): Promise<FlowGraphPreview> {
    return this.proposeGraphNow(input)
  }
  private proposeGraphNow(input: {
    projectId: string
    graph: FlowGraph
    sourceGraph?: FlowGraphPreview['sourceGraph']
    methodPreview?: true
    requestId: string
  }, planRevision?: FlowGraphPreview['planRevision']): FlowGraphPreview {
    const file = this.activeFile(input.projectId)
    if(input.methodPreview&&!isStageWorkspaceEnabled(this.db,input.projectId))throw new AgentRuntimeError('WORKSPACE_DISABLED','builder')
    const graph = FlowGraphSchema.parse(input.graph)
    // 校验+编译（非法图抛 FlowGraphCompileError，由 op 层转结构化错误）；不调模型。
    // BL-10：能力目录含已发布节点流，propose 与 validate/compile 同源，避免「校验过、提案拒」。
    const compiled = compileFlowGraph(graph, {
      catalog: buildCapabilityCatalog(listAllCompositeVersions())
    })
    if (!compiled.runnable) throw new FlowGraphCompileError(compiled.runtimeErrors)
    const anchor = compiled.coordinatorNodeId
    const buildId = `${planRevision ? 'plan' : 'graph'}-${createHash('sha256')
      .update(JSON.stringify([input.projectId, anchor, ...(planRevision ? [planRevision.scope] : []), input.requestId]))
      .digest('hex')
      .slice(0, 24)}`
    const replay = this.readGraph(input.projectId, buildId)
    if (replay) {
      if (
        canonicalFlowJson(replay.graph) !== canonicalFlowJson(graph) ||
        canonicalFlowJson(replay.sourceGraph ?? null) !== canonicalFlowJson(input.sourceGraph ?? null) ||
        Boolean(replay.methodPreview)!==Boolean(input.methodPreview)
      )
        throw new AgentRuntimeError('REQUEST_ID_CONFLICT', 'builder')
      return replay
    }
    assertProfessionalGraphSkills(new FlowSkillStore(this.db), graph)
    // 占用：编译产物节点不得已在协调占用中（沿用 builder 的 flow_coordination_scope 守卫）。
    const ids = compiled.nodes.map((node) => node.id)
    const placeholders = ids.map(() => '?').join(',')
    if (
      ids.length &&
      this.db
        .prepare(`SELECT 1 FROM flow_coordination_scope WHERE project_id=? AND node_id IN (${placeholders})`)
        .get(input.projectId, ...ids)
    )
      throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'builder')
    // 节点 id 冲突：预览节点不得已存在于画布（沿用 builder authorize 守卫）。
    // 新建项目尚无 tldrawSnapshot（createProject 不写快照），按空 store 处理。
    const store = (file.tldrawSnapshot as { store?: Record<string, unknown> } | undefined)?.store ?? {}
    if (compiled.nodes.some((node) => store[node.id]))
      throw new AgentRuntimeError('FLOW_BUILD_CONFLICT', 'builder')
    const offset = proposalOffset(file, compiled.nodes)
    for (const node of compiled.nodes) node.x += offset
    const preview: FlowGraphPreview = {
      source: 'graph',
      ...(input.methodPreview?{methodPreview:true as const}:{ }),
      buildId,
      projectId: input.projectId,
      nodeId: anchor,
      // 新建项目尚无快照：按空 store 计算语义修订（空态指纹），落画布 CAS 仍与渲染器一致。
      semanticRevision: projectSemanticRevision(
        file.tldrawSnapshot ? file : { ...file, tldrawSnapshot: { store: {} } }
      ),
      state: 'preview',
      ...(planRevision ? {planRevision} : {}),
      graph,
      ...(input.sourceGraph ? { sourceGraph: input.sourceGraph } : {}),
      nodes: compiled.nodes,
      edges: compiled.edges,
      coordinatorNodeId: compiled.coordinatorNodeId,
      stateNodeId: compiled.stateNodeId
    }
    this.saveGraph(preview)
    return preview
  }
  async previewGraph(input: { projectId: string; buildId?: string }): Promise<FlowGraphPreview | null> {
    const file = this.activeFile(input.projectId)
    const preview = this.readGraph(input.projectId, input.buildId)
    if (preview?.state === 'preview') {
      const commitState = this.graphCommitState(preview, file)
      if (commitState === 'diverged')
        throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'builder')
      if (commitState === 'committed') {
        preview.state = 'committed'
        preview.committedScopeHash ??= graphCanvasScopeHash(file, preview)
        this.saveGraph(preview)
      }
    }
    return preview
  }
  async discardGraph(input: { projectId: string; buildId: string }): Promise<FlowGraphPreview> {
    const file = this.activeFile(input.projectId)
    const preview = this.readGraph(input.projectId, input.buildId)
    if (!preview) throw new AgentRuntimeError('FLOW_BUILD_MISSING', 'builder')
    if (this.applyingPlans.has(input.buildId))
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT','builder')
    const commitState = this.graphCommitState(preview, file)
    if (commitState === 'diverged')
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'builder')
    if (commitState === 'committed') {
      preview.state = 'committed'
      preview.committedScopeHash ??= graphCanvasScopeHash(file, preview)
      this.saveGraph(preview)
      return preview
    }
    if (preview.state !== 'preview') return preview
    preview.state = 'discarded'
    this.saveGraph(preview)
    return preview
  }
  /** P5.3：落画布前的 CAS 闸门（与 builder authorize 同语义）；已 committed 幂等返回。 */
  async authorizeGraph(input: { projectId: string; buildId: string }): Promise<FlowGraphPreview> {
    const file = this.activeFile(input.projectId)
    const preview = this.readGraph(input.projectId, input.buildId)
    if (!preview) throw new AgentRuntimeError('FLOW_BUILD_MISSING', 'builder')
    if(preview.methodPreview&&preview.state==='preview'&&!isStageWorkspaceEnabled(this.db,input.projectId))throw new AgentRuntimeError('WORKSPACE_DISABLED','builder')
    const commitState = this.graphCommitState(preview, file)
    if (commitState === 'diverged')
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'builder')
    if (commitState === 'committed') {
      preview.state = 'committed'
      preview.committedScopeHash ??= graphCanvasScopeHash(file, preview)
      this.saveGraph(preview)
      return preview
    }
    if (preview.planRevision) this.assertPlanEnabled(input.projectId)
    if (preview.planRevision && (preview.state !== 'preview' || preview.planRevision.expiresAt <= Date.now()))
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT','builder')
    if (preview.state !== 'preview') return preview
    const revisionFile = file.tldrawSnapshot ? file : { ...file, tldrawSnapshot: { store: {} } }
    if (projectSemanticRevision(revisionFile) !== preview.semanticRevision)
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'builder')
    const store = (file.tldrawSnapshot as { store?: Record<string, unknown> } | undefined)?.store ?? {}
    assertProfessionalGraphSkills(new FlowSkillStore(this.db), preview.graph)
    if (preview.nodes.some((node) => store[node.id]))
      throw new AgentRuntimeError('FLOW_BUILD_CONFLICT', 'builder')
    if (proposalOffset(file, preview.nodes) !== 0)
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'builder')
    return preview
  }
  /** P5.3：核对已保存图含预览节点（committed）才置 committed；不把渲染器回执当成功。 */
  restorationPreview(input: { projectId: string; buildId: string }): FlowGraphPreview {
    const file = this.activeFile(input.projectId)
    const preview = this.readGraph(input.projectId, input.buildId)
    if (preview?.state !== 'committed' || !preview.committedScopeHash)
      throw new AgentRuntimeError('FLOW_BUILD_MISSING', 'definition')
    if (this.hasExtraControlledInboundEdges(preview, file))
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'definition')
    const ids = preview.nodes.map((node) => node.id)
    const occupied = this.db.prepare(
      `SELECT 1 FROM flow_coordination_scope WHERE project_id=? AND node_id IN (${ids.map(() => '?').join(',')})`
    ).get(input.projectId, ...ids)
    if (occupied) throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'definition')
    return { ...preview, semanticRevision: projectSemanticRevision(file) }
  }
  exportGraphPreview(input: { projectId: string; buildId: string }): FlowGraphPreview {
    const preview = this.restorationPreview(input)
    const file = this.activeFile(input.projectId)
    const { graph, compiled } = exportCanvasFlowGraph(
      file, preview, buildCapabilityCatalog(listAllCompositeVersions())
    )
    return { ...preview, graph, nodes: compiled.nodes, edges: compiled.edges }
  }
  publishCanvasGraph(input: { projectId: string; buildId: string; expectedRevision: string }): FlowGraphPreview {
    return this.db.transaction(() => {
      const current = this.restorationPreview(input)
      const file = this.activeFile(input.projectId)
      if (projectSemanticRevision(file) !== input.expectedRevision)
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'definition')
      const hash = graphCanvasScopeHash(file, current)
      if (current.sourceGraph && hash === current.committedScopeHash) return current

      const exported = this.exportGraphPreview(input)
      if (!this.committed(exported, file))
        throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'definition')
      const definition = new FlowDefinitionStore(this.db, this.open).publishGraph({
        projectId: input.projectId,
        definitionId: current.sourceGraph?.definitionId ?? exported.graph.graphId,
        name: exported.graph.name,
        graph: exported.graph
      })
      const published = {
        ...exported,
        committedScopeHash: hash,
        sourceGraph: {
          definitionId: definition.definitionId,
          version: definition.version,
          contentHash: definition.contentHash
        }
      }
      this.saveGraph(published)
      return published
    })()
  }
  verifyRestoredGraph(input: { projectId: string; buildId: string }): FlowGraphPreview {
    const file = this.activeFile(input.projectId)
    const preview = this.readGraph(input.projectId, input.buildId)
    if (preview?.state !== 'committed' || graphCanvasScopeHash(file, preview) !== preview.committedScopeHash)
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'definition')
    return preview
  }
  async confirmGraph(input: { projectId: string; buildId: string }): Promise<FlowGraphPreview> {
    const file = this.activeFile(input.projectId)
    const preview = this.readGraph(input.projectId, input.buildId)
    if (!preview) throw new AgentRuntimeError('FLOW_BUILD_MISSING', 'builder')
    if (
      preview.state === 'committed' &&
      preview.committedScopeHash &&
      graphCanvasScopeHash(file, preview) !== preview.committedScopeHash
    )
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'builder')
    const compiled = compileFlowGraph(preview.graph, {
      catalog: buildCapabilityCatalog(listAllCompositeVersions())
    })
    if (!compiled.runnable) throw new FlowGraphCompileError(compiled.runtimeErrors)
    const commitState = this.graphCommitState(preview, file)
    if (commitState === 'diverged')
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'builder')
    if (commitState !== 'committed')
      throw new AgentRuntimeError('FLOW_BUILD_UNCONFIRMED', 'builder')
    preview.state = 'committed'
    preview.committedScopeHash = graphCanvasScopeHash(file, preview)
    this.saveGraph(preview)
    return preview
  }
  async handle(raw: BuildRequest): Promise<BuildPreview | null> {
    const input = BuildRequestSchema.parse(raw),
      { file, shape } = this.saved(input)
    const old = this.read(input)
    if (input.action === 'inspect') {
      if (old?.state === 'preview' && this.committed(old, file)) {
        old.state = 'committed'
        this.save(old)
      }
      return old
    }
    if (input.action !== 'propose') {
      if (!old) throw new AgentRuntimeError('FLOW_BUILD_MISSING', 'builder')
      if (this.committed(old, file)) {
        old.state = 'committed'
        this.save(old)
      }
      if (input.action === 'confirm') {
        if (old.state !== 'committed')
          throw new AgentRuntimeError('FLOW_BUILD_UNCONFIRMED', 'builder')
        return old
      }
      if (old.state !== 'preview') return old
      if (input.action === 'discard') {
        old.state = 'discarded'
        this.save(old)
        return old
      }
      assertBuildCapabilities(old.plan)
      if (projectSemanticRevision(file) !== old.semanticRevision)
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'builder')
      if (
        old.nodes.some(
          (n) => (file.tldrawSnapshot as { store: Record<string, unknown> }).store[n.id]
        )
      )
        throw new AgentRuntimeError('FLOW_BUILD_CONFLICT', 'builder')
      return old
    }
    const buildId = `build-${createHash('sha256')
      .update(JSON.stringify([input.projectId, input.nodeId, input.requestId]))
      .digest('hex')
      .slice(0, 24)}`
    const replay = this.read({ ...input, buildId })
    if (replay) return replay
    const key = JSON.stringify([input.projectId, input.nodeId])
    if (this.active.has(key)) throw new AgentRuntimeError('AGENT_TASK_OCCUPIED', 'builder')
    const config = AgentNodeConfigSchema.parse(JSON.parse(shape.props.config))
    if (
      !config.modelDefinitionId ||
      !shape.props.text.trim() ||
      config.allowedNodeIds.length !== 1 ||
      config.tools.length !== 1 ||
      config.tools[0].id !== 'graph.preview' ||
      config.tools[0].version !== '1' ||
      config.skills.length
    )
      throw new AgentRuntimeError('FLOW_BUILD_CONFIG_INVALID', 'builder')
    const source = file.nodes.find((n) => n.id === config.allowedNodeIds[0])
    if (
      !source ||
      source.type !== 'text' ||
      source.contractVersion !== 3 ||
      !source.ports.some((p) => p.id === 'out-text' && p.type === 'text')
    )
      throw new AgentRuntimeError('FLOW_BUILD_SOURCE_INVALID', 'builder')
    // Do not modify or include an occupied flow in a new build.
    if (
      this.db
        .prepare('SELECT 1 FROM flow_coordination_scope WHERE project_id=? AND node_id IN (?,?)')
        .get(input.projectId, input.nodeId, source.id)
    )
      throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'builder')
    const semanticRevision = projectSemanticRevision(file)
    this.active.add(key)
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 30000)
    try {
      const model = await this.model(
        {
          projectId: input.projectId,
          agentNodeId: input.nodeId,
          taskId: buildId,
          config,
          traceId: input.traceId ?? buildId,
          spanId: input.spanId ?? `${buildId}-model`
        },
        controller.signal
      )
      if (!model.build) throw new AgentRuntimeError('AGENT_MODEL_TOOL_UNVERIFIED', 'builder')
      const plan = BuildPlanSchema.parse(
        await model.build(
          {
            goal: shape.props.text,
            capabilityCatalog: EXECUTABLE_BUILD_CAPABILITIES,
            topologies: ['sequential', 'parallel-fork']
          },
          controller.signal
        )
      )
      assertBuildCapabilities(plan)
      const boundedWork =
        plan.steps.length +
        plan.steps.reduce((total, step) => total + (step.review?.maxReworks ?? 0), 0)
      if (boundedWork > config.maxSteps)
        throw new AgentRuntimeError('FLOW_BUILD_BUDGET_INVALID', 'builder')
      if (controller.signal.aborted)
        throw new AgentRuntimeError('AGENT_CANCELLED_OR_TIMED_OUT', 'builder')
      const current = this.saved(input)
      if (projectSemanticRevision(current.file) !== semanticRevision)
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'builder')
      const nodeId = (suffix: string): string => `shape:${buildId}-${suffix}`
      const main = nodeId('main'),
        state = nodeId('state')
      const agentConfig = (
        role: 'coordinator' | 'specialist',
        ids: string[],
        mode: string = 'autonomous',
        relations: object[] = [],
        maxParallelTasks?: number,
        reviewEnabled = false
      ): string =>
        JSON.stringify({
          schemaVersion: 1,
          role,
          interactionMode: mode,
          modelDefinitionId: config.modelDefinitionId,
          skills: [],
          tools:
            role === 'coordinator'
              ? [
                  { id: 'agent.dispatch', version: '1' },
                  ...(reviewEnabled ? [{ id: 'review.execute', version: '1' }] : [])
                ]
              : [{ id: 'node.execute', version: '1' }],
          allowedNodeIds: ids,
          maxSteps: config.maxSteps,
          ...(maxParallelTasks ? { maxParallelTasks } : {}),
          relations
        })
      const children = plan.steps.map((_, i) => nodeId(`agent-${i}`))
      const reviews = plan.steps.flatMap((step, i) => (step.review ? [nodeId(`review-${i}`)] : []))
      const relation = (
        kind: string,
        from: string,
        to: string
      ): { relationId: string; kind: string; sourceNodeId: string; targetNodeId: string } => ({
        relationId: `${buildId}-${from.split('-').at(-1)}-${kind}-${to.split('-').at(-1)}`,
        kind,
        sourceNodeId: from,
        targetNodeId: to
      })
      const events = [
        'flow.started',
        'agent.dispatched',
        'agent.completed',
        'review.started',
        'review.passed',
        'review.completed',
        'review.rejected',
        'rework.created',
        'rework.started',
        'rework.completed',
        'human.wait',
        'human.continue',
        'flow.paused',
        'flow.completed'
      ]
      const preview: BuildPreview = {
        buildId,
        projectId: input.projectId,
        nodeId: input.nodeId,
        semanticRevision,
        state: 'preview',
        plan,
        edges: [],
        nodes: [
          {
            id: main,
            type: 'agent',
            title: plan.title,
            text:
              `${shape.props.text}\n` +
              (plan.topology === 'parallel-fork'
                ? '各分支互相独立，必须并行执行；完成后按目标选择成果交付，未选择的成果仍保留在分支节点。'
                : '按已连线的顺序依赖执行；只有真实成果可用于下一步。'),
            config: agentConfig(
              'coordinator',
              [...children, ...reviews],
              'autonomous',
              [
                relation('observes', main, state),
                ...[...children, ...reviews].map((id) => relation('controls', main, id))
              ],
              plan.topology === 'parallel-fork' ? plan.steps.length : 1,
              reviews.length > 0
            ),
            contractVersion: 1,
            x: 0,
            y: 0
          },
          {
            id: state,
            type: 'state-machine',
            title: '流程状态',
            text: '',
            config: JSON.stringify({
              schemaVersion: 1,
              initialState: 'idle',
              states: ['idle', 'active', 'waiting', 'completed'],
              transitions: [
                { from: 'idle', event: 'flow.started', to: 'active' },
                ...['active', 'waiting'].flatMap((from) =>
                  events
                    .filter((event) => event !== 'flow.started')
                    .map((event) => ({
                      from,
                      event,
                      to:
                        event === 'flow.completed'
                          ? 'completed'
                          : ['human.wait', 'flow.paused'].includes(event)
                            ? 'waiting'
                            : 'active'
                    }))
                )
              ],
              relations: []
            }),
            contractVersion: 1,
            x: 0,
            y: 0
          }
        ]
      }
      plan.steps.forEach((step, i) => {
        const target = nodeId(`target-${i}`),
          child = children[i],
          capability = TARGETS[step.capability]
        const inputFrom =
          plan.topology === 'parallel-fork' || i === 0
            ? { nodeId: source.id, portId: 'out-text' }
            : {
                nodeId: nodeId(`target-${i - 1}`),
                portId: TARGETS[plan.steps[i - 1].capability].outputPort
              }
        preview.nodes.push(
          {
            id: child,
            type: 'agent',
            title: step.title,
            text: step.goal,
            config: agentConfig('specialist', [target], step.mode, [
              relation('controls', child, target)
            ]),
            contractVersion: 1,
            x: 0,
            y: 0
          },
          {
            id: target,
            type: capability.type,
            title: `${step.title} · ${capability.type}`,
            text: capability.text(step),
            config: capability.config(step),
            contractVersion: capability.contractVersion,
            x: 0,
            y: 0
          }
        )
        preview.edges.push(
          {
            from: { nodeId: source.id, portId: 'out-text' },
            to: { nodeId: child, portId: 'in-text' }
          },
          { from: inputFrom, to: { nodeId: target, portId: capability.inputPort } }
        )
        if (step.review) {
          const review = nodeId(`review-${i}`),
            videoReview = step.capability === 'video@7',
            gatedNodeIds = plan.topology === 'sequential' ? children.slice(i + 1) : [],
            subject = videoReview
              ? { nodeId: target, portId: 'out-video' }
              : { nodeId: child, portId: 'out-text' },
            reviewInput = videoReview ? 'in-video' : 'in-text',
            reviewRelations = [
              ...gatedNodeIds.map((id) => relation('review-gate', review, id)),
              ...(step.review.rejectPolicy === 'rework' ? [relation('rework', review, child)] : [])
            ]
          const reviewConfig = ReviewNodeConfigSchema.parse({
            schemaVersion: 1,
            rulesVersion: 'builder-review-v1',
            reviewMode: videoReview ? 'sampled-video' : 'text-json',
            modelDefinitionId: config.modelDefinitionId,
            rejectPolicy: step.review.rejectPolicy,
            maxReworks: step.review.maxReworks,
            responsibleNodeId: child,
            subjectSources: [subject],
            gatedNodeIds,
            relations: reviewRelations
          })
          preview.nodes.push({
            id: review,
            type: 'ai-review',
            title: `${step.title} · 审核`,
            text: step.review.criteria,
            config: JSON.stringify(reviewConfig),
            contractVersion: 1,
            x: 0,
            y: 0
          })
          preview.edges.push({
            from: subject,
            to: { nodeId: review, portId: reviewInput }
          })
        }
      })
      this.assignPreviewPositions(preview, current.file, current.shape)
      this.save(preview)
      return preview
    } finally {
      clearTimeout(timer)
      this.active.delete(key)
    }
  }

  private assignPreviewPositions(preview: BuildPreview, file: ProjectFile, builder: Shape): void {
    // L2：相对坐标改由共享 layoutGraph（lanes）计算——与 GUI 智能整理/graph.layout
    // 同一算法（三入口 parity）。尺寸与 NODE_UI.width/height.default 一致（340×300；
    // main 不跨包 import renderer 令牌，真值见 node-ui-tokens.ts）。
    const width = 340,
      height = 300,
      horizontalGap = 100,
      verticalGap = 100
    const layoutNodes = preview.nodes.map((node) => {
      let role: 'builder' | 'coordinator' | 'specialist' | undefined
      let controls: string[] | undefined
      try {
        const config = JSON.parse(node.config) as {
          role?: unknown
          allowedNodeIds?: unknown
          gatedNodeIds?: unknown
        }
        if (config.role === 'builder' || config.role === 'coordinator' || config.role === 'specialist')
          role = config.role
        const targets = node.type === 'agent' ? config.allowedNodeIds : config.gatedNodeIds
        if (Array.isArray(targets))
          controls = targets.filter((id): id is string => typeof id === 'string')
      } catch {
        // 配置损坏按无角色处理，布局不报错。
      }
      return {
        id: node.id,
        type: node.type,
        x: 0,
        y: 0,
        w: width,
        h: height,
        title: node.title,
        ...(role ? { role } : {}),
        ...(controls ? { controls } : {})
      }
    })
    const layoutEdges = preview.edges.map((edge) => ({
      from: edge.from.nodeId,
      to: edge.to.nodeId
    }))
    const layout = layoutGraph(layoutNodes, layoutEdges, 'lanes', {
      origin: { x: 0, y: 0 },
      columnGap: horizontalGap,
      rowGap: verticalGap
    })
    const positionById = new Map(layout.positions.map((pos) => [pos.id, pos]))
    const relative = preview.nodes.map((node) => {
      const pos = positionById.get(node.id)
      if (!pos) throw new AgentRuntimeError('FLOW_BUILD_CONFIG_INVALID', 'builder')
      return { node, x: pos.x, y: pos.y }
    })
    const extentWidth = Math.max(...relative.map((item) => item.x + width), width)
    const extentHeight = Math.max(...relative.map((item) => item.y + height), height)
    const builderX = builder.x ?? 0,
      builderY = builder.y ?? 0,
      builderWidth = builder.props.w ?? width,
      builderHeight = builder.props.h ?? height
    const shapes = (file.tldrawSnapshot as { store: Record<string, Shape & { type?: string }> })
      .store
    const obstacles = Object.values(shapes).flatMap((shape) => {
      if (shape.type !== 'node-card' || !Number.isFinite(shape.x) || !Number.isFinite(shape.y))
        return []
      return [
        {
          x: shape.x!,
          y: shape.y!,
          width: shape.props.w ?? width,
          height: shape.props.h ?? height
        }
      ]
    })
    const candidates = [
      { x: builderX + builderWidth + 120, y: builderY },
      { x: builderX, y: builderY + builderHeight + 120 },
      { x: builderX, y: builderY - extentHeight - 120 }
    ]
    let placement: { x: number; y: number } | undefined
    for (const origin of candidates) {
      for (let attempt = 0; attempt < 40; attempt++) {
        const x = origin.x + attempt * (extentWidth + 120),
          y = origin.y
        const overlaps = relative.some((item) =>
          obstacles.some(
            (obstacle) =>
              x + item.x < obstacle.x + obstacle.width + 32 &&
              x + item.x + width + 32 > obstacle.x &&
              y + item.y < obstacle.y + obstacle.height + 32 &&
              y + item.y + height + 32 > obstacle.y
          )
        )
        if (!overlaps) {
          placement = { x, y }
          break
        }
      }
      if (placement) break
    }
    if (!placement) throw new AgentRuntimeError('FLOW_BUILD_SPACE_UNAVAILABLE', 'builder')
    for (const item of relative) {
      item.node.x = placement.x + item.x
      item.node.y = placement.y + item.y
    }
  }
}
