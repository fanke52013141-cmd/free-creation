import { createHash } from 'node:crypto'
import { ACTIVE_NODE_TYPE_IDS, type NodeTypeId, type ProjectFile } from '../src/shared/types'
import type { AgentFlowAssetRef } from '../src/shared/agent-flow/asset-ref'
import type { FlowAssetValue } from '../src/shared/agent-flow/assets'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import {
  AgentNodeConfigSchema,
  StateMachineNodeConfigSchema
} from '../src/shared/agent-flow/node-contracts'
import { EffectiveInputSelectorSchema } from '../src/shared/agent-flow/effective-input-contract'
import {
  FLOW_MCP_TOOL_REF,
  FlowMcpToolSchema,
  type FlowMcpTool
} from '../src/shared/agent-flow/flow-mcp-tool'
import { CoordinationStore, type CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { FlowTaskStore, agentThread } from '../src/main/agent-flow/task-store'
import {
  buildHostedEffectiveInputPlan,
  hostedCommandInputs
} from '../src/main/agent-flow/host-effective-input-plan'
import {
  collaborationScopeRevision,
  projectSemanticRevision
} from '../src/main/agent-flow/command-intent'
import { professionalContractHash } from '../src/main/agent-flow/professional-skills'
// Helpers for the approved, entirely synthetic P4b.2 QA harness. These fixtures
// do not start an external process, use credentials, or register executable tools.
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateDatabase } from '../src/main/store/db-migrations'

export const Project = 'qa-p4b2-current-project'
export const OtherProject = 'qa-p4b2-sibling-project'
export const Label = 'P4B2_PUBLIC_APPROVED_彩纸🎬'
export const ModelOnly = 'P4B2_MODEL_ONLY_STUDIO_NOTE'
export const ToolOther = 'P4B2_OTHER_TOOL_PLACEHOLDER'
export const Private = 'P4B2_TEST_UNSELECTED_BRANCH'
export const Credential = 'P4B2_SYNTHETIC_CREDENTIAL_DO_NOT_LOG'
export const Artifact = 'shape:qa-p4b2-private-recorder'
export const ToolName = 'qa_p4b2_record_label'

export const hash = (ch: string) => 'sha256:' + ch.repeat(64)

export function labelSource(hiddenSize = 1024) {
  return {
    allowed: { title: Label },
    forModelOnly: ModelOnly,
    siblingToolTitle: ToolOther,
    hidden: { title: Private, original: '噪'.repeat(Math.floor(hiddenSize / 3)) }
  }
}

export function waitPoint() {
  let entered!: () => void
  let resume!: () => void
  const reached = new Promise<void>((resolve) => {
    entered = resolve
  })
  const resumed = new Promise<void>((resolve) => {
    resume = resolve
  })
  return {
    reached,
    resume,
    async park() {
      entered()
      await resumed
    }
  }
}

export function confirmResult(response: 0 | 1 = 1) {
  return { response, checkboxChecked: false }
}

export function nativeWindow() {
  let destroyed = false
  const frame = {}
  const contents = { mainFrame: frame }
  const browserWindow = {
    isDestroyed: () => destroyed,
    webContents: contents
  } as unknown as BrowserWindow
  return {
    browserWindow,
    event: { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent,
    subframeEvent: { sender: contents, senderFrame: {} } as unknown as IpcMainInvokeEvent,
    destroy() {
      destroyed = true
    }
  }
}

export function diskFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'p4b2-independent-qa-'))
  const location = join(directory, 'tool-receipts.sqlite')
  const open: Database.Database[] = []
  const connect = () => {
    const handle = new Database(location, { timeout: 5000 })
    handle.pragma('foreign_keys = ON')
    open.push(handle)
    return handle
  }
  const db = connect()
  db.pragma('journal_mode = WAL')
  migrateDatabase(db)
  const insert = db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)')
  insert.run(Project, 'Synthetic approval test A')
  insert.run(OtherProject, 'Synthetic approval test B')
  return {
    db,
    connect,
    location,
    close() {
      for (const handle of open.reverse()) if (handle.open) handle.close()
      rmSync(directory, { force: true, recursive: true })
    }
  }
}

export function effectRecorder<Result = { title: string }[]>() {
  const observed: Array<{ tool: string; values: Record<string, unknown> }> = []
  return {
    observed,
    send(tool: string, values: Record<string, unknown>, result: Result): Result {
      observed.push({ tool, values: structuredClone(values) })
      return structuredClone(result)
    }
  }
}

const InputSource = 'qa-p4b2-approved-source'
const MemoSource = 'qa-p4b2-model-source'
const Expert = 'qa-p4b2-scoped-expert'
const Recorder = 'qa-p4b2-private-recorder'
const OtherCarrier = 'qa-p4b2-sibling-carrier'
const Shape = (semantic: string) => 'shape:' + semantic
export const ToolAsset = 'p4b2-tool-source-version'
export const ModelAsset = 'p4b2-model-source-version'
const Run = 'qa-p4b2-parent-run'
const Task = 'qa-p4b2-expert-attempt'
const SourceTask = 'qa-p4b2-source-delivery'
const MemoTask = 'qa-p4b2-model-delivery'
const Trace = 'qa-p4b2-trace'
const Span = 'qa-p4b2-span'

export const fixedTool = FlowMcpToolSchema.parse({
  protocol: 'flow-mcp-tool-v1',
  adapter: { id: 'qa-inert-label', version: '1', contractHash: hash('1') },
  recipient: {
    connectionId: 'qa-fixed-local-receiver',
    toolName: ToolName,
    toolHash: hash('2'),
    recipientFingerprint: hash('3')
  },
  inputs: [{ key: 'label', kind: 'string' }],
  resultSchema: { id: 'list.items', version: 1 }
})
const graphEdge = (from: string, to: string, portId: string) => ({
  kind: 'data',
  from: { nodeId: from, portId: 'out-json' },
  to: { nodeId: to, portId }
})
const selector = (sourceStageKey: string, path: string, consumer: unknown, as: 'json' | 'text') =>
  EffectiveInputSelectorSchema.parse({
    sourceStageKey,
    sourcePortId: 'out-json',
    path,
    consumer,
    as,
    required: true
  })
const graphTool = (nodeId: string, targetPortId: string) => ({ kind: 'tool', nodeId, targetPortId })
const graphHuman = (nodeId: string, targetPortId: string) => ({
  kind: 'human',
  nodeId,
  targetPortId
})

function graph(tool: FlowMcpTool) {
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'qa-p4b2-work',
    name: 'Synthetic reviewed flow',
    goal: 'Record a single approved inert label',
    entry: InputSource,
    exits: [Expert],
    nodes: [
      {
        nodeId: InputSource,
        title: 'Approved material',
        kind: 'human-task',
        participation: 'human',
        goal: 'Submit a simple label',
        completion: 'Exact synthetic input is recorded',
        humanOutputType: 'json',
        scopedInputs: { selectors: [], budgetBytes: 0 }
      },
      {
        nodeId: MemoSource,
        title: 'Private model-only notes',
        kind: 'human-task',
        participation: 'human',
        goal: 'Submit a separate internal memo',
        completion: 'Memo stays in the professional model scope',
        humanOutputType: 'json',
        scopedInputs: {
          selectors: [
            selector(InputSource, 'allowed.title', graphHuman(MemoSource, 'in-json'), 'json')
          ],
          budgetBytes: 4096
        }
      },
      {
        nodeId: Expert,
        title: 'Professional label reviewer',
        kind: 'agent',
        participation: 'autonomous',
        goal: 'Prepare a local test label',
        completion: 'Fixed outputs only',
        modelDefinitionId: 'qa-model-never-called',
        allowedNodeIds: [Recorder, OtherCarrier],
        professional: {
          profile: 'professional-v1',
          method: { instructions: 'Keep private notes out of the recorder.' },
          outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }]
        },
        scopedInputs: {
          selectors: [
            selector(MemoSource, 'memo', { kind: 'model' }, 'text'),
            selector(InputSource, 'allowed.title', graphTool(Recorder, 'in-label'), 'json'),
            selector(InputSource, 'siblingToolTitle', graphTool(OtherCarrier, 'in-value'), 'text')
          ],
          budgetBytes: 4096,
          requestBudgetBytes: 16384
        }
      },
      {
        nodeId: Recorder,
        title: 'Inert label recorder',
        kind: 'capability',
        participation: 'autonomous',
        goal: 'Store the one fixed label, no additional input',
        completion: 'One validated result',
        capabilityRef: FLOW_MCP_TOOL_REF,
        toolOf: Expert,
        flowMcpTool: tool
      },
      {
        nodeId: OtherCarrier,
        title: 'Separate local passthrough',
        kind: 'capability',
        participation: 'autonomous',
        goal: 'Other private receiver',
        completion: 'Receives only its own synthetic fields',
        capability: 'text-pass@1',
        toolOf: Expert
      }
    ],
    edges: [
      graphEdge(InputSource, MemoSource, 'in-json'),
      graphEdge(MemoSource, Expert, 'in-json'),
      graphEdge(InputSource, Recorder, 'in-label'),
      graphEdge(InputSource, OtherCarrier, 'in-value')
    ]
  })
}

function seedAsset(
  db: Database.Database,
  name: string,
  sourceNodeId: string,
  value: FlowAssetValue
) {
  const ref: AgentFlowAssetRef = {
    assetId: name + '-asset',
    versionId: name,
    sourceNodeId,
    sourcePortId: 'out-json'
  }
  const body = JSON.stringify(value)
  db.prepare(
    'INSERT INTO flow_asset_versions (version_id, asset_id, project_id, node_id, port_id, ordinal, graph_version, created_at, digest, value_json) VALUES (?,?,?,?,?,1,1,0,?,?)'
  ).run(
    ref.versionId,
    ref.assetId,
    Project,
    sourceNodeId,
    ref.sourcePortId,
    createHash('sha256').update(body).digest('hex'),
    body
  )
  return ref
}

export function mountedRecords(
  size = 1024,
  selectTool: (db: Database.Database) => FlowMcpTool = () => fixedTool
) {
  const fixture = diskFixture()
  try {
    const fixed = selectTool(fixture.db)
    const compiled = compileFlowGraph(graph(fixed))
    const shape = (id: string) => compiled.nodes.find((node) => node.id === id)!
    const coordinator = compiled.coordinatorNodeId
    const owner = Shape(Expert)
    const carrier = Shape(Recorder)
    const otherCarrier = Shape(OtherCarrier)
    const src = Shape(InputSource)
    const model = Shape(MemoSource)
    const config = AgentNodeConfigSchema.parse(JSON.parse(shape(coordinator).config))
    const savedScope = AgentNodeConfigSchema.parse(JSON.parse(shape(owner).config))
    const stateConfig = StateMachineNodeConfigSchema.parse(
      JSON.parse(shape(compiled.stateNodeId).config)
    )
    const edges = compiled.edges.map((edge, index) => ({ ...edge, id: 'qa-p4b2-edge-' + index }))
    const cards = Object.fromEntries(
      compiled.nodes.map((node) => [
        node.id,
        {
          type: 'node-card',
          id: node.id,
          props: { nodeType: node.type, title: node.title, text: node.text, config: node.config }
        }
      ])
    )
    // Only this inert, synthetic carrier is outside the public ProjectFile node union.
    // Guard its exact identity here; do not widen the production node registry for a fixture.
    if (compiled.nodes.filter((n) => n.type === FLOW_MCP_TOOL_REF.id).length !== 1)
      throw Error('Expected one private test carrier')
    const fixtureType = (node: (typeof compiled.nodes)[number]): NodeTypeId => {
      if (node.id === carrier && node.type === FLOW_MCP_TOOL_REF.id) {
        // @ts-expect-error Deliberate negative fixture: this carrier is not a public node.
        return node.type
      }
      const active = ACTIVE_NODE_TYPE_IDS.find((type) => type === node.type)
      if (!active || node.id === carrier) throw Error('Unexpected node in private host fixture')
      return active
    }
    const file: ProjectFile = {
      version: 1,
      meta: {
        id: Project,
        name: 'Synthetic P4b.2-project',
        createdAt: 0,
        updatedAt: 0,
        graphVersion: 1
      },
      nodes: compiled.nodes.map((node) => ({
        id: node.id,
        type: fixtureType(node),
        title: node.title,
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        contractVersion: node.contractVersion,
        params: {},
        ports: [],
        content: { kind: 'empty' },
        exec: { status: 'idle' },
        meta: { createdAt: 0, source: 'input' }
      })),
      edges,
      groups: [],
      tldrawSnapshot: { store: cards }
    }
    const revision = projectSemanticRevision(file)
    const toolSource: FlowAssetValue = { kind: 'json', data: labelSource(size) }
    const modelSource: FlowAssetValue = { kind: 'json', data: { memo: ModelOnly } }
    const toolRef = seedAsset(fixture.db, ToolAsset, src, toolSource)
    const modelRef = seedAsset(fixture.db, ModelAsset, model, modelSource)
    const stage = config.graph!.nodes.find((node) => node.nodeId === owner)!
    const selected = stage.scopedInputs!.selectors
    const { hosted, plan } = buildHostedEffectiveInputPlan({
      scope: {
        projectId: Project,
        runId: Run,
        taskId: Task,
        stageKey: owner,
        round: 1,
        definitionRevision: revision
      },
      mode: 'graph',
      receiver: {
        kind: 'specialist',
        stageNodeId: owner,
        allowedToolNodeIds: [carrier, otherCarrier],
        ownedTools: [
          { nodeId: carrier, ownerNodeId: owner },
          { nodeId: otherCarrier, ownerNodeId: owner }
        ],
        businessNodeIds: [src, model, owner]
      },
      canvasEdges: edges,
      admittedEdgeIds: edges.map((edge) => edge.id),
      selectors: selected,
      slots: selected.map(({ consumer }) => ({
        consumer,
        cardinality: 'one',
        required: true,
        kinds: [consumer.kind === 'tool' && consumer.nodeId === carrier ? 'json' : 'text']
      })),
      authorizedBindings: selected.map((item) => {
        const { consumer } = item
        const isModel = consumer.kind === 'model'
        const target = isModel ? owner : consumer.nodeId
        const targetPortId = isModel ? 'in-json' : consumer.targetPortId
        const edge = edges.find(({ to }) => to.nodeId === target && to.portId === targetPortId)!
        return {
          ...item,
          sourceNodeId: edge.from.nodeId,
          targetNodeId: target,
          targetPortId,
          edgeId: edge.id,
          deliveryId: isModel ? MemoTask : SourceTask,
          sourceRound: 1,
          ref: isModel ? modelRef : toolRef
        }
      }),
      deliveries: [
        {
          projectId: Project,
          runId: Run,
          sourceStageKey: src,
          sourceNodeId: src,
          sourcePortId: 'out-json',
          round: 1,
          deliveryId: SourceTask,
          ref: toolRef,
          value: toolSource
        },
        {
          projectId: Project,
          runId: Run,
          sourceStageKey: model,
          sourceNodeId: model,
          sourcePortId: 'out-json',
          round: 1,
          deliveryId: MemoTask,
          ref: modelRef,
          value: modelSource
        }
      ],
      budgetBytes: 4096
    })
    const threadKey = { projectId: Project, agentNodeId: owner, taskId: Task }
    const thread = agentThread(threadKey)
    const child = {
      nodeId: owner,
      taskId: Task,
      goal: stage.goal,
      completion: stage.completion,
      inputs: [modelRef],
      outputs: [],
      state: 'running',
      round: 1,
      effectiveInputPlan: hosted
    }
    const children: CoordinationRun['children'] = [
      {
        nodeId: src,
        taskId: SourceTask,
        goal: 'source ready',
        completion: 'version exists',
        inputs: [],
        outputs: [toolRef],
        state: 'completed',
        round: 1
      },
      {
        nodeId: model,
        taskId: MemoTask,
        goal: 'memo ready',
        completion: 'version exists',
        inputs: [toolRef],
        outputs: [modelRef],
        state: 'completed',
        round: 1
      },
      child
    ]
    const scopeIds = compiled.nodes.map((node) => node.id)
    const parent: CoordinationRun = {
      projectId: Project,
      nodeId: coordinator,
      taskId: Run,
      startDigest: hash('4'),
      goal: config.graph!.goal,
      config,
      stateNodeId: compiled.stateNodeId,
      stateConfig,
      scopeIds,
      scopeRevision: revision,
      childIds: children.map((c) => c.taskId),
      state: 'running',
      phase: 'running',
      revision: 0,
      waitRevision: 0,
      decisions: 0,
      paused: false,
      traceId: Trace,
      spanId: Span,
      children,
      outputs: []
    }
    const coordination = new CoordinationStore(fixture.db)
    coordination.create(parent, scopeIds)
    const taskStore = new FlowTaskStore(fixture.db)
    taskStore.create(
      {
        ...threadKey,
        runtimeVersion: 1,
        coordinatorTaskId: Run,
        semanticRevision: revision,
        scopeRevision: collaborationScopeRevision(file, owner),
        config: savedScope,
        goal: stage.goal,
        professionalContractHash: professionalContractHash(stage.professional),
        effectiveInputPlan: hosted,
        scopedRequestBudgetBytes: 16384,
        targets: [carrier, otherCarrier].map((nodeId) => ({
          nodeId,
          contractVersion: 1,
          inputs: hostedCommandInputs(hosted, nodeId).inputs
        })),
        traceId: Trace,
        spanId: Span
      },
      []
    )
    taskStore.setState(thread, 'running')
    return {
      ...fixture,
      file,
      fixed,
      coordinator,
      owner,
      carrier,
      otherCarrier,
      src,
      model,
      thread,
      taskStore,
      coordination,
      parent,
      child,
      cards,
      plan,
      hosted,
      scope: {
        projectId: Project,
        coordinatorNodeId: coordinator,
        ownerNodeId: owner,
        carrierNodeId: carrier,
        runId: Run,
        taskId: Task,
        round: 1,
        waitRevision: 0
      }
    }
  } catch (error) {
    fixture.close()
    throw error
  }
}
