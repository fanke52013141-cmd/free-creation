// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { deriveGraph } from '@renderer/canvas/graph'
import { executeFlowCommandGrant } from '@renderer/engine/flow-command-bridge'
import { cancelFlowCommandExecution } from '@renderer/engine/executor'
import {
  currentNodeFingerprint,
  successfulInputFingerprint
} from '@renderer/engine/resultFreshness'
import { readNodeRunRecord } from '@renderer/engine/runRecord'
import { getNodeType } from '@renderer/nodes/registry'
import { useAppStore } from '@renderer/stores/app'
import { useEditorStore } from '@renderer/stores/editor'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { createLedgerToolPort } from '../src/main/agent-flow/ledger-tool'
import * as storage from '../src/main/store/db'
import { getVideoTask, submitVideoTask } from '../src/main/gateway/video'
import { normalizeVideoGenParams, videoCapabilitiesFor } from '../src/shared/video-capabilities'
import { FlowTaskStore } from '../src/main/agent-flow/task-store'
import {
  buildContextManifest,
  type ContextManifest
} from '../src/shared/agent-flow/context-manifest'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import {
  buildHostedEffectiveInputPlan,
  hostedCommandInputs,
  hostEffectiveInputPlanHash,
  type HostedEffectiveInputPlanReceipt
} from '../src/main/agent-flow/host-effective-input-plan'
import { migrateDatabase } from '../src/main/store/db-migrations'
import type { FlowCommandGrant, NodeExecuteCommand } from '../src/shared/agent-flow/commands'
import { projectEffectiveInputValue } from '../src/shared/agent-flow/effective-input-plan'
import { computeInputFingerprint } from '../src/shared/engine/input-fingerprint'
import type { ProjectFile } from '../src/shared/types'
import { registerAllNodeTypes } from './helpers/registerNodes'

const secret = 'UNSELECTED_PRIVATE_CANARY'
const selected = '经过许可的单个字段'
const projectId = 'projection-project'
const parentId = 'parent-run'
const taskId = 'child-2'
const lookup = { projectId, commandId: 'scoped-command' }
const dbs: Database.Database[] = []
beforeAll(() => registerAllNodeTypes())
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function fixture(
  mode: 'processor' | 'many' | 'human' | 'legacy-human' | 'specialist' | 'video' = 'processor'
) {
  const video = mode === 'video'
  const many = mode === 'many'
  const legacy = mode === 'legacy-human'
  const human = mode === 'human' || legacy
  const specialist = mode === 'specialist'
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  db.prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES (?, 'test',0,0)").run(
    projectId
  )
  vi.stubGlobal('crypto', webcrypto)
  const card = (id: string, nodeType: string, config = ''): NodeCardShape => ({
    id: id as never,
    typeName: 'shape',
    parentId: 'page:one' as never,
    opacity: 1,
    type: 'node-card',
    x: 0,
    y: 0,
    rotation: 0,
    index: 'a1' as never,
    isLocked: false,
    props: {
      nodeType,
      title: nodeType,
      config,
      text: '',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle',
      w: 340,
      h: 260
    },
    meta: {}
  })
  const target = card(
    'shape:target',
    human ? 'human-task' : many ? 'text' : video ? 'video' : 'processor',
    human
      ? JSON.stringify({ schemaVersion: 1, outputType: 'text' })
      : many
        ? ''
        : video
          ? JSON.stringify({ mode: 'text' })
          : JSON.stringify({ operation: 'template', template: '收到：{{value}}' })
  )
  const config = JSON.stringify({
    schemaVersion: 1,
    role: 'specialist',
    interactionMode: 'autonomous',
    skills: [],
    tools: [],
    allowedNodeIds: [target.id],
    maxSteps: 4,
    relations: []
  })
  const parent = card('shape:parent', 'agent', config)
  const logical = card('shape:author', 'agent', config)
  const physical = card('shape:processor', 'processor', '{"operation":"pass"}')
  physical.meta.nodeResult = JSON.stringify({
    kind: 'json',
    data: { approved: { title: selected, subtitle: '第二字段' }, private: secret }
  })
  const expert = card('shape:expert', 'agent', config)
  const stageNodeId = specialist ? expert.id : target.id
  const sourceNodeId = legacy ? physical.id : logical.id
  const sourcePortId = legacy ? 'out-value' : 'out-json'
  const arrow = {
    id: 'shape:arrow',
    type: 'arrow' as const,
    index: 'a2',
    meta: {
      fromPort: sourcePortId,
      toPort: human ? 'in-json' : many || video ? 'in-text' : 'in-value'
    }
  }
  const shapes = new Map<string, NodeCardShape | typeof arrow>([
    [target.id, target],
    [parent.id, parent],
    [logical.id, logical],
    [physical.id, physical],
    [arrow.id, arrow]
  ])
  if (specialist) shapes.set(expert.id, expert)
  const editor = {
    getCurrentPageShapes: () => [...shapes.values()],
    getShape: (id: string) => shapes.get(id),
    getBindingsFromShape: (id: string) =>
      id === arrow.id
        ? [
            { props: { terminal: 'start' }, toId: sourceNodeId },
            { props: { terminal: 'end' }, toId: target.id }
          ]
        : [],
    updateShape: (patch: { id: string; props?: object; meta?: object }) => {
      const current = shapes.get(patch.id)
      if (current?.type !== 'node-card') return
      Object.assign(current.props, patch.props)
      Object.assign(current.meta, patch.meta)
    },
    markHistoryStoppingPoint: () => {},
    store: { getStoreSnapshot: () => ({ store: Object.fromEntries(shapes) }) }
  } as unknown as Editor
  const meta = { id: projectId, name: 'test', createdAt: 0, updatedAt: 0, graphVersion: 1 }
  const file = (): ProjectFile => ({
    version: 1,
    meta,
    ...deriveGraph(editor),
    tldrawSnapshot: editor.store.getStoreSnapshot('document')
  })
  const assets = new FlowAssetStore(db, file)
  const original = assets.submit({
    projectId,
    nodeId: physical.id,
    portId: 'out-value',
    submissionId: 'frozen-v2',
    expectedGraphVersion: 1,
    traceId: 'trace',
    spanId: 'span'
  })
  const revision = projectSemanticRevision(file())
  const consumer = {
    kind: human ? 'human' : 'tool',
    nodeId: target.id,
    targetPortId: arrow.meta.toPort
  } as const
  const selector = {
    sourceStageKey: sourceNodeId,
    sourcePortId,
    consumer,
    path: 'approved.title',
    as: human ? 'json' : 'text',
    required: true
  } as const
  const scope = {
    projectId,
    runId: parentId,
    taskId,
    stageKey: stageNodeId,
    round: 2,
    definitionRevision: revision
  }
  const selectors = many
    ? [
        { ...selector, path: 'approved.subtitle' },
        { ...selector, path: 'private', required: false },
        selector
      ]
    : [selector]
  const { hosted } = buildHostedEffectiveInputPlan({
    mode: 'graph',
    scope,
    receiver: specialist
      ? {
          kind: 'specialist',
          stageNodeId,
          allowedToolNodeIds: [target.id],
          ownedTools: [{ nodeId: target.id, ownerNodeId: stageNodeId }],
          businessNodeIds: [logical.id, stageNodeId]
        }
      : { kind: human ? 'human' : 'capability', stageNodeId },
    canvasEdges: file().edges,
    admittedEdgeIds: [arrow.id],
    selectors,
    authorizedBindings: selectors.map((item) => ({
      ...item,
      sourceNodeId,
      targetNodeId: target.id,
      targetPortId: consumer.targetPortId,
      edgeId: arrow.id,
      deliveryId: 'delivery-2',
      sourceRound: 2,
      ref: original.ref
    })),
    deliveries: [
      {
        projectId,
        runId: parentId,
        sourceStageKey: sourceNodeId,
        sourceNodeId,
        sourcePortId,
        round: 2,
        deliveryId: 'delivery-2',
        ref: original.ref,
        value: original.value
      }
    ],
    slots: [
      {
        consumer,
        required: true,
        cardinality: many || human ? 'many' : 'one',
        kinds: [human ? 'json' : 'text']
      }
    ],
    budgetBytes: many ? 100 : 1024
  })
  const declaration = {
    selectors: [{ sourceStageKey: sourceNodeId, path: 'approved.title', required: true }],
    budgetBytes: 1024
  }
  const legacyManifest = (title = selected) =>
    buildContextManifest(target.id, declaration, [
      {
        stageKey: sourceNodeId,
        nodeId: sourceNodeId,
        humanDecided: true,
        outputs: [{ kind: 'json', data: { approved: { title }, private: secret } }]
      }
    ])
  const install = (
    plan: HostedEffectiveInputPlanReceipt,
    display?: { manifest?: ContextManifest; sideTable?: boolean; undeclared?: boolean }
  ) => {
    const body = {
      projectId,
      nodeId: parent.id,
      taskId: parentId,
      state: 'running',
      config: {
        executionMode: 'graph',
        graph: {
          nodes: [
            {
              nodeId: stageNodeId,
              kind: human ? 'human-task' : specialist ? 'agent' : 'capability',
              ...(legacy && !display?.undeclared ? { inputs: declaration } : {})
            }
          ]
        }
      },
      children: [
        {
          nodeId: stageNodeId,
          taskId,
          state: 'ready',
          round: 2,
          ...(legacy
            ? { contextManifest: display?.sideTable ? undefined : display?.manifest }
            : { effectiveInputPlan: plan })
        }
      ]
    }
    db.prepare(
      'INSERT INTO flow_coordination_runs VALUES (?,?,?,?) ON CONFLICT(project_id,task_id) DO UPDATE SET body_json=excluded.body_json'
    ).run(projectId, parent.id, parentId, JSON.stringify(body))
    if (display?.sideTable)
      db.prepare('INSERT INTO flow_coordination_contexts VALUES (?,?,?,?)').run(
        projectId,
        parentId,
        taskId,
        JSON.stringify(display.manifest)
      )
  }
  install(hosted, legacy ? { manifest: legacyManifest() } : undefined)
  for (const id of new Set([parent.id, target.id, stageNodeId]))
    db.prepare('INSERT INTO flow_coordination_scope VALUES (?,?,?)').run(projectId, id, parentId)
  const command = (plan = hosted): NodeExecuteCommand => ({
    ...lookup,
    schemaVersion: 1,
    kind: 'node.execute',
    taskId,
    agentNodeId: specialist ? expert.id : parent.id,
    ...(specialist ? {} : { parentCoordinatorTaskId: parentId }),
    ...(human ? { scopedHumanTask: true } : {}),
    targetNodeId: target.id,
    expectedSemanticRevision: revision,
    contractVersion: many ? 3 : video ? 7 : 1,
    ...(legacy ? {} : { effectiveInputPlanHash: plan.hash }),
    ...hostedCommandInputs(plan, target.id),
    traceId: 'trace',
    spanId: 'span'
  })
  if (specialist)
    new FlowTaskStore(db).create(
      {
        runtimeVersion: 1,
        projectId,
        agentNodeId: expert.id,
        taskId,
        coordinatorTaskId: parentId,
        semanticRevision: revision,
        config: JSON.parse(config),
        goal: '使用唯一授权字段',
        targets: [{ nodeId: target.id, contractVersion: 1, inputs: command().inputs }],
        effectiveInputPlan: hosted,
        scopedRequestBudgetBytes: 4096,
        traceId: 'trace',
        spanId: 'span'
      },
      []
    )
  const ledger = new FlowCommandLedger(db, file)
  const prepare = (input = command()): FlowCommandGrant => {
    const result = ledger.prepare(input)
    if (result.state !== 'ready') throw new Error('expected grant')
    return result.grant
  }
  useAppStore.getState().openProject(meta)
  useEditorStore.getState().setEditor(editor)
  const checkFlowCommand = vi.fn((lease: Parameters<FlowCommandLedger['check']>[0]) => {
    ledger.check(lease)
    return { ok: true, data: null }
  })
  const lookupFlowCommand = vi.fn(async (input: Parameters<FlowCommandLedger['lookup']>[0]) => ({
    ok: true as const,
    data: ledger.lookup(input)
  }))
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { checkFlowCommand, lookupFlowCommand }
  })
  const execute = (grant: FlowCommandGrant) =>
    executeFlowCommandGrant(editor, projectId, [], grant, file())
  const spy = vi.spyOn(getNodeType('processor')!, 'executor')
  return {
    db,
    file,
    assets,
    logical,
    physical,
    target,
    editor,
    arrow,
    original,
    command,
    ledger,
    prepare,
    execute,
    hosted,
    install,
    legacyManifest,
    consumer,
    spy,
    lookupFlowCommand,
    checkFlowCommand
  }
}

describe('host-authorized projection through SQLite ledger → real renderer → receipt', () => {
  it('projects a specialist command from the worker snapshot, not the parent or live canvas', async () => {
    const f = fixture('specialist')
    const grant = f.prepare()
    expect(grant.inputs[0].versions[0].value).toEqual({ kind: 'text', text: selected })
    expect(JSON.stringify(grant)).not.toContain(secret)
    await f.execute(grant)
    expect(f.spy).toHaveBeenCalledTimes(1)
    expect(f.ledger.commit(lookup)).toMatchObject({
      state: 'committed',
      effectiveInputPlanHash: f.hosted.hash
    })
  })
  it('rejects a legacy display grafted on a V2 human grant before check', async () => {
    const f = fixture('human')
    const grant = f.prepare()
    grant.humanTaskInputManifest = f.legacyManifest(secret)
    await expect(f.execute(grant)).rejects.toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    expect(f.checkFlowCommand).not.toHaveBeenCalled()
    expect(f.target.meta.humanTask).toBeUndefined()
  })
  it('V2 human gets only the authorized projection, waits for a person and never uses the V1 view', async () => {
    const f = fixture('human')
    const grant = f.prepare()
    expect(grant.humanTaskInputManifest).toBeUndefined()
    expect(grant.inputs[0].versions[0].value).toEqual({ kind: 'json', data: selected })
    expect(JSON.stringify(grant)).not.toContain(secret)
    await f.execute(grant)
    expect(JSON.parse(String(f.target.meta.humanTask))).toMatchObject({
      scope: taskId,
      status: 'pending'
    })
    expect(String(f.target.meta.nodeRun)).not.toContain(secret)
    expect(f.ledger.commit(lookup)).toMatchObject({
      state: 'skipped',
      effectiveInputPlanHash: f.hosted.hash,
      outputRefs: []
    })
  })
  it.each([false, true])(
    'V1 selector display is child-bound, never copied to history (side table: %s)',
    async (sideTable) => {
      const f = fixture('legacy-human')
      const manifest = f.legacyManifest()
      f.install(f.hosted, { manifest, sideTable })
      const grant = f.prepare()
      // V1 retains its fixed raw references for compatibility. The display is separately narrowed.
      expect(grant.inputs[0].versions[0].value).toEqual(f.original.value)
      expect(grant.humanTaskInputManifest).toEqual(manifest)
      expect(JSON.stringify(grant.humanTaskInputManifest)).not.toContain(secret)
      await f.execute(grant)
      const record = readNodeRunRecord(f.target.meta.nodeRun)!
      expect(record.status).toBe('skipped')
      expect(record.inputValues).toBeUndefined()
      expect(String(f.target.meta.nodeRun)).not.toContain(secret)
      const receipt = f.ledger.commit(lookup)
      expect(receipt).toMatchObject({
        state: 'skipped',
        humanTaskInputManifestHash: manifest.manifestHash,
        outputRefs: []
      })
      expect(JSON.stringify(receipt)).not.toContain(selected)
      expect(JSON.stringify(receipt)).not.toContain(secret)
    }
  )
  it('V1 undeclared human input retains its ordinary fixed-reference execution', async () => {
    const f = fixture('legacy-human')
    f.install(f.hosted, { undeclared: true })
    const grant = f.prepare()
    expect(grant.humanTaskInputManifest).toBeUndefined()
    await f.execute(grant)
    expect(f.ledger.commit(lookup).state).toBe('skipped')
    expect(f.lookupFlowCommand).not.toHaveBeenCalled()
    expect(f.ledger.lookup(lookup)).not.toHaveProperty('effectiveInputGrantDigest')
    expect(JSON.stringify(readNodeRunRecord(f.target.meta.nodeRun)?.inputValues)).toContain(
      selected
    )
  })
  it.each([
    'missing',
    'tampered',
    'over budget',
    'wrong consumer',
    'wrong child',
    'wrong declaration'
  ] as const)('V1 rejects %s before granting a human selector', (fault) => {
    const f = fixture('legacy-human')
    const manifest = f.legacyManifest(fault === 'over budget' ? '过'.repeat(500) : selected)
    if (fault === 'tampered') manifest.entries[0].value = secret
    if (fault === 'wrong declaration') manifest.entries[0].path = 'private'
    f.install(f.hosted, { manifest: fault === 'missing' ? undefined : manifest })
    const cmd = f.command()
    if (fault === 'wrong consumer') delete cmd.scopedHumanTask
    if (fault === 'wrong child') cmd.taskId = 'sibling'
    expect(() => f.prepare(cmd)).toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    expect(f.db.prepare('SELECT count(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
  })
  it('V1 rejects manifest replacement between the grant and admission', () => {
    const f = fixture('legacy-human')
    const grant = f.prepare()
    f.install(f.hosted, { manifest: f.legacyManifest('另一次交付') })
    expect(() => f.ledger.check({ ...lookup, leaseId: grant.leaseId })).toThrow(
      'FLOW_INPUT_PLAN_INTEGRITY_INVALID'
    )
    expect(f.db.prepare('SELECT admitted FROM flow_commands').get()).toEqual({ admitted: 0 })
  })
  it('keeps physical V2 and logical sourcePortId, commits after restart without a second execution', async () => {
    const f = fixture()
    const grant = f.prepare()
    expect(grant.inputs[0].versions[0]).toEqual({
      ref: f.original.ref,
      createdAt: f.original.createdAt,
      value: { kind: 'text', text: selected },
      projection: {
        edgeId: f.arrow.id,
        contentHash: f.hosted.receipt.entries[0].contentHash,
        bytes: f.hosted.receipt.entries[0].bytes
      }
    })
    expect(grant.inputs[0].sources).toEqual([{ nodeId: f.logical.id, portId: 'out-json' }])
    expect(JSON.stringify(grant)).not.toContain(secret)
    expect(JSON.stringify(grant)).not.toContain('approved.title')
    expect(f.ledger.lookup(lookup)).toMatchObject({
      state: 'pending',
      effectiveInputPlanHash: f.hosted.hash
    })
    await f.execute(grant)
    expect(f.spy).toHaveBeenCalledTimes(1)
    expect(f.checkFlowCommand).toHaveBeenCalledTimes(1)
    expect(f.lookupFlowCommand).toHaveBeenCalledExactlyOnceWith(lookup)
    expect(f.lookupFlowCommand.mock.invocationCallOrder[0]).toBeLessThan(
      f.checkFlowCommand.mock.invocationCallOrder[0]
    )
    const record = readNodeRunRecord(f.target.meta.nodeRun)!
    expect(record).toMatchObject({
      status: 'success',
      effectiveInputPlanHash: f.hosted.hash,
      fixedInputs: grant.command.inputs,
      inputs: {
        'in-value': [
          {
            nodeId: f.logical.id,
            portId: 'out-json',
            assetId: f.original.ref.assetId,
            versionId: f.original.ref.versionId
          }
        ]
      },
      inputValues: { 'in-value': [{ kind: 'text', text: selected }] }
    })
    expect(record.inputFingerprint).toBe(
      computeInputFingerprint({
        contractVersion: 1,
        config: f.target.props.config,
        text: f.target.props.text,
        sources: [
          {
            portId: 'in-value',
            nodeId: f.logical.id,
            sourcePortId: 'out-json',
            value: { kind: 'text', text: selected }
          }
        ]
      })
    )
    expect(JSON.stringify(record)).not.toContain(secret)
    expect(JSON.parse(String(f.target.meta.nodeResult))).toEqual({
      kind: 'text',
      text: '收到：' + selected
    })
    // Reconciliation must use stored task provenance even after releasing live occupancy.
    f.db.prepare('DELETE FROM flow_coordination_scope WHERE project_id=?').run(projectId)
    const recovered = new FlowCommandLedger(f.db, f.file)
    expect(recovered.recoverAbandoned()[0]).toMatchObject({
      state: 'unknown',
      effectiveInputPlanHash: f.hosted.hash
    })
    const receipt = recovered.commit(lookup)
    expect(receipt).toMatchObject({
      state: 'committed',
      effectiveInputPlanHash: f.hosted.hash,
      inputFingerprint: record.inputFingerprint
    })
    expect(JSON.stringify(receipt)).not.toContain(selected)
    expect(JSON.stringify(receipt)).not.toContain(secret)
    expect(f.assets.resolveInputs(projectId, [f.original.ref])[0].value).toEqual(f.original.value)
    expect(recovered.prepare({ ...grant.command, traceId: 'retry' })).toEqual({
      state: 'committed',
      receipt
    })
    expect(f.spy).toHaveBeenCalledTimes(1)
    expect(() =>
      recovered.prepare({ ...grant.command, effectiveInputPlanHash: 'sha256:' + '0'.repeat(64) })
    ).toThrow('FLOW_COMMAND_CONFLICT')
    expect(currentNodeFingerprint(f.editor, f.target)).toBe(successfulInputFingerprint(f.target))
    f.target.props.text = 'new settings'
    expect(currentNodeFingerprint(f.editor, f.target)).not.toBe(
      successfulInputFingerprint(f.target)
    )
  })
  it('keeps two authorized fields on one many-value edge in selector order and drops the optional third', async () => {
    const f = fixture('many')
    expect(f.hosted.receipt.issues.map((issue) => issue.code)).toContain('BUDGET_DROPPED')
    const grant = f.prepare()
    expect(grant.command.routedInputEdgeIds).toEqual([f.arrow.id])
    expect(grant.command.inputs).toEqual([
      { targetPortId: 'in-text', assets: [f.original.ref, f.original.ref] }
    ])
    expect(grant.inputs[0].versions.map((entry) => entry.value)).toEqual([
      { kind: 'text', text: '第二字段' },
      { kind: 'text', text: selected }
    ])
    expect(JSON.stringify(grant)).not.toContain(secret)
    await f.execute(grant)
    const record = readNodeRunRecord(f.target.meta.nodeRun)!
    expect(record.inputValues?.['in-text']).toEqual([
      { kind: 'text', text: '第二字段' },
      { kind: 'text', text: selected }
    ])
    expect(JSON.stringify(record)).not.toContain(secret)
    expect(f.ledger.commit(lookup)).toMatchObject({
      state: 'committed',
      effectiveInputPlanHash: f.hosted.hash
    })
  })
  it.each([
    'missing hash',
    'wrong receipt',
    'wrong ref port',
    'wrong parent',
    'wrong task',
    'missing edge',
    'extra material',
    'wrong consumer',
    'external principal'
  ] as const)('denies %s without pending reservation', (bad) => {
    const f = fixture(),
      cmd = f.command()
    if (bad === 'missing hash') delete cmd.effectiveInputPlanHash
    if (bad === 'wrong receipt') cmd.effectiveInputPlanHash = f.hosted.receipt.hash
    if (bad === 'wrong ref port')
      cmd.inputs[0].assets[0] = { ...f.original.ref, sourcePortId: 'out-json' }
    if (bad === 'wrong parent') cmd.parentCoordinatorTaskId = 'another'
    if (bad === 'wrong task') {
      cmd.taskId = 'sibling'
      delete cmd.effectiveInputPlanHash
    }
    if (bad === 'missing edge') cmd.routedInputEdgeIds = []
    if (bad === 'extra material') cmd.contextMaterial = { targetPortId: 'in-value', text: secret }
    if (bad === 'wrong consumer') cmd.scopedHumanTask = true
    expect(() =>
      f.ledger.prepare(cmd, bad === 'external principal' ? 'external' : 'internal')
    ).toThrow()
    expect(f.db.prepare('SELECT count(*) n FROM flow_commands').get()).toEqual({ n: 0 })
  })
  it('checks the approved projection and route again before an effect', () => {
    const f = fixture(),
      grant = f.prepare()
    const changed = structuredClone(f.hosted)
    changed.receipt.entries[0].path = 'private'
    f.install(changed)
    expect(() => f.ledger.check({ ...lookup, leaseId: grant.leaseId })).toThrow(
      'FLOW_INPUT_PLAN_INTEGRITY_INVALID'
    )
    expect(f.ledger.abortUnstarted({ ...lookup, leaseId: grant.leaseId })).toMatchObject({
      state: 'skipped',
      effectiveInputPlanHash: f.hosted.hash
    })
    expect(f.spy).not.toHaveBeenCalled()
  })
  it('never accepts a raw version as a scoped renderer view', async () => {
    const f = fixture(),
      grant = f.prepare()
    grant.inputs[0].versions[0] = f.original
    await expect(f.execute(grant)).rejects.toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    expect(f.spy).not.toHaveBeenCalled()
    expect(f.checkFlowCommand).not.toHaveBeenCalled()
    expect(f.target.meta.nodeRun).toBeUndefined()
  })
  it.each(['value', 'source', 'bytes'] as const)(
    'rejects altered renderer %s before admission',
    async (bad) => {
      const f = fixture(),
        grant = f.prepare()
      const version = grant.inputs[0].versions[0]
      if (!('projection' in version)) throw new Error('missing projection')
      if (bad === 'value') version.value = { kind: 'text', text: secret }
      if (bad === 'bytes') version.projection.bytes++
      if (bad === 'source') grant.inputs[0].sources![0].portId = 'out-value'
      await expect(f.execute(grant)).rejects.toThrow(
        /FLOW_INPUT_(PLAN_PROJECTION_MISMATCH|EDGE_BINDING_INVALID)/
      )
      expect(f.spy).not.toHaveBeenCalled()
      expect(f.checkFlowCommand).not.toHaveBeenCalled()
      expect(f.target.meta.nodeRun).toBeUndefined()
    }
  )
  it('replaces exactly one trusted human material slot and never revives its original', async () => {
    const f = fixture(),
      text = '手工补料'
    const value = projectEffectiveInputValue(
      { kind: 'text', text },
      { path: '', as: 'text', consumer: f.consumer }
    )
    if ('code' in value) throw new Error(value.code)
    const plan = {
      ...f.hosted,
      material: {
        targetNodeId: f.target.id,
        targetPortId: 'in-value',
        contentHash: value.contentHash,
        bytes: value.bytes
      }
    }
    plan.hash = hostEffectiveInputPlanHash(plan)
    f.install(plan)
    const cmd = f.command(plan)
    expect(cmd.inputs).toEqual([])
    expect(() =>
      f.prepare({ ...cmd, contextMaterial: { targetPortId: 'in-value', text: '未确认' } })
    ).toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    const grant = f.prepare({ ...cmd, contextMaterial: { targetPortId: 'in-value', text } })
    expect(grant.inputs).toEqual([])
    const forged = structuredClone(grant)
    forged.command.contextMaterial!.text = secret
    await expect(f.execute(forged)).rejects.toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    expect(f.target.meta.nodeRun).toBeUndefined()
    expect(f.checkFlowCommand).not.toHaveBeenCalled()
    expect(JSON.stringify(f.ledger.lookup(lookup))).not.toContain(text)
    await f.execute(grant)
    expect(readNodeRunRecord(f.target.meta.nodeRun)).toMatchObject({
      inputs: { 'in-value': [{ nodeId: 'human:context', portId: 'out-text' }] },
      inputValues: { 'in-value': [{ kind: 'text', text }] }
    })
    expect(JSON.stringify(f.target.meta.nodeRun)).not.toContain(selected)
    expect(f.ledger.commit(lookup)).toMatchObject({
      state: 'committed',
      effectiveInputPlanHash: plan.hash
    })
  })
  it.each(['scope', 'fingerprint', 'source'] as const)(
    'rejects a mismatched saved %s without publishing',
    async (bad) => {
      const f = fixture(),
        grant = f.prepare()
      await f.execute(grant)
      const record = readNodeRunRecord(f.target.meta.nodeRun)!
      if (bad === 'scope') delete record.effectiveInputPlanHash
      if (bad === 'fingerprint') record.inputFingerprint = 'wrong'
      if (bad === 'source') record.inputs['in-value'][0].portId = 'out-value'
      expect(() => f.ledger.commit(lookup)).toThrow(/FLOW_SAVED_(RUN|INPUT)_MISMATCH/)
      expect(f.ledger.lookup(lookup).outputRefs).toEqual([])
    }
  )
})

describe('scoped command grants are bound to independent ledger evidence', () => {
  it.each([true, false])(
    'renderer cancellation arriving before the grant is bound to its lease (current: %s)',
    async (current) => {
      const f = fixture()
      const grant = f.prepare()
      // Main may have sent this before rotation while renderer was busy. Only
      // the addressed lease, not a later grant with the same commandId, is stopped.
      const stop = { ...lookup, leaseId: current ? grant.leaseId : grant.leaseId + '-previous' }
      cancelFlowCommandExecution(stop)
      await f.execute(grant)
      if (current) {
        expect(f.checkFlowCommand).not.toHaveBeenCalled()
        expect(f.spy).not.toHaveBeenCalled()
      } else {
        expect(f.checkFlowCommand).toHaveBeenCalledTimes(1)
        expect(f.spy).toHaveBeenCalledTimes(1)
        expect(f.ledger.commit(lookup).state).toBe('committed')
      }
    }
  )

  it('keeps only a digest in the receipt and reuses it for a saved-run reconciliation', async () => {
    const f = fixture()
    const grant = f.prepare()
    const pending = f.ledger.lookup(lookup)
    expect(pending.effectiveInputGrantDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
    const serialized = JSON.stringify(pending)
    for (const value of [secret, selected, grant.leaseId, 'approved.title'])
      expect(serialized).not.toContain(value)
    await f.execute(grant)
    const restored = new FlowCommandLedger(f.db, f.file)
    restored.recoverAbandoned()
    expect(restored.commit(lookup)).toMatchObject({
      state: 'committed',
      effectiveInputGrantDigest: pending.effectiveInputGrantDigest
    })
    expect(f.spy).toHaveBeenCalledTimes(1)
  })

  it.each([
    'value with matching hash and bytes',
    'fixed and projected physical references together',
    'creation time',
    'run',
    'lease',
    'plan',
    'task',
    'extra resume payload',
    'scoped downgrade',
    'many-value order'
  ] as const)('rejects altered %s before the canvas or executor sees it', async (bad) => {
    const f = fixture(bad === 'many-value order' ? 'many' : 'processor')
    const grant = f.prepare()
    const first = grant.inputs[0].versions[0]
    if (!('projection' in first)) throw new Error('missing projection')
    if (bad === 'value with matching hash and bytes') {
      const value = { kind: 'text' as const, text: secret + '改写' }
      const forged = projectEffectiveInputValue(value, {
        path: '',
        as: 'text',
        consumer: f.consumer
      })
      if ('code' in forged) throw new Error(forged.code)
      first.value = value
      first.projection = {
        ...first.projection,
        contentHash: forged.contentHash,
        bytes: forged.bytes
      }
    }
    if (bad === 'fixed and projected physical references together') {
      first.ref = { ...first.ref, versionId: 'other-version' }
      grant.command.inputs[0].assets[0] = first.ref
    }
    if (bad === 'creation time') first.createdAt++
    if (bad === 'run') grant.runId += '-changed'
    if (bad === 'lease') grant.leaseId += '-changed'
    if (bad === 'plan') grant.command.effectiveInputPlanHash = f.hosted.receipt.hash
    if (bad === 'task') grant.command.taskId += '-changed'
    if (bad === 'extra resume payload')
      grant.compositeResume = {
        resumeRunId: 'wrong-run',
        completedSteps: [],
        stepOutputs: {},
        humanSubmissions: {}
      }
    if (bad === 'scoped downgrade') {
      delete grant.command.effectiveInputPlanHash
      grant.inputs[0].versions[0] = f.original
    }
    if (bad === 'many-value order') grant.inputs[0].versions.reverse()
    await expect(f.execute(grant)).rejects.toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    expect(f.checkFlowCommand).not.toHaveBeenCalled()
    expect(f.spy).not.toHaveBeenCalled()
    expect(f.target.meta.nodeRun).toBeUndefined()
    expect(f.db.prepare('SELECT admitted FROM flow_commands').get()).toEqual({ admitted: 0 })
  })

  it.each(['receipt digest', 'pending state', 'run', 'fixed refs'] as const)(
    'checks the lookup %s, not a self-consistent IPC payload',
    async (bad) => {
      const f = fixture()
      const grant = f.prepare()
      const receipt = f.ledger.lookup(lookup)
      if (bad === 'receipt digest') delete receipt.effectiveInputGrantDigest
      if (bad === 'pending state') receipt.state = 'unknown'
      if (bad === 'run') receipt.runId += '-other'
      if (bad === 'fixed refs') receipt.inputs = []
      f.lookupFlowCommand.mockResolvedValueOnce({ ok: true, data: receipt })
      await expect(f.execute(grant)).rejects.toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
      expect(f.spy).not.toHaveBeenCalled()
      expect(f.checkFlowCommand).not.toHaveBeenCalled()
      expect(f.target.meta.nodeRun).toBeUndefined()
    }
  )

  it.each(['admission', 'settlement'] as const)(
    'recomputes from SQLite and rejects changed digest at %s',
    async (phase) => {
      const f = fixture()
      const grant = f.prepare()
      if (phase === 'settlement') await f.execute(grant)
      f.db
        .prepare(
          "UPDATE flow_commands SET receipt_json=json_set(receipt_json,'$.effectiveInputGrantDigest',?)"
        )
        .run(f.hosted.hash)
      const run = () =>
        phase === 'admission'
          ? f.ledger.check({ ...lookup, leaseId: grant.leaseId })
          : f.ledger.commit(lookup)
      expect(run).toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
      expect(f.ledger.lookup(lookup).outputRefs).toEqual([])
      expect(f.db.prepare('SELECT admitted FROM flow_commands').get()).toEqual({
        admitted: phase === 'admission' ? 0 : 1
      })
    }
  )
})

function preparedVideo(admit = true) {
  const f = fixture('video')
  const command = f.command()
  const grant = f.prepare(command)
  const lease = { ...lookup, leaseId: grant.leaseId }
  if (admit) f.ledger.check(lease)
  f.ledger.unknown(lease)
  const bind = (status: string, id = 'supplier-task') =>
    f.db
      .prepare(
        "INSERT INTO tasks(id,provider_id,model_id,node_id,project_id,kind,status,input,created_at,updated_at) VALUES (?,'provider','model',?,?,'video',?,?,0,0)"
      )
      .run(id, f.target.id, projectId, status, JSON.stringify({ flowCommandId: lookup.commandId }))
  return { ...f, command, grant, lease, bind }
}

describe('scoped video recovery grants', () => {
  it('requires a single bound task and actual historical admission; never reissues pending work', () => {
    const f = preparedVideo()
    expect(f.ledger.resumeVideo(f.command)).toBeNull()
    f.bind('running')
    expect(f.ledger.resumeVideo(f.command)).toBeNull()
    f.db.prepare("UPDATE tasks SET status='unknown'").run()
    f.bind('success', 'ambiguous-task')
    expect(f.ledger.resumeVideo(f.command)).toBeNull()
    const never = preparedVideo(false)
    never.bind('unknown')
    expect(never.ledger.resumeVideo(never.command)).toBeNull()
  })

  it.each(['unknown', 'success', 'failed', 'cancelled'])(
    'rotates a lease for an admitted %s supplier task and fences the previous renderer',
    async (status) => {
      const f = preparedVideo()
      f.bind(status)
      const old = f.ledger.lookup(lookup)
      const restored = new FlowCommandLedger(f.db, f.file)
      const grant = restored.resumeVideo({ ...f.command, traceId: 'retry-trace' })!
      expect(grant.leaseId).not.toEqual(f.grant.leaseId)
      expect(grant.runId).toEqual(f.grant.runId)
      expect(grant.inputs).toEqual(f.grant.inputs)
      expect(restored.lookup(lookup)).toMatchObject({
        state: 'pending',
        effectiveInputGrantDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
      })
      expect(restored.lookup(lookup).effectiveInputGrantDigest).not.toBe(
        old.effectiveInputGrantDigest
      )
      expect(restored.resumeVideo(f.command)).toBeNull()
      await expect(f.execute(f.grant)).rejects.toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
      expect(f.target.meta.nodeRun).toBeUndefined()
      expect(() => f.ledger.check(f.lease)).toThrow('FLOW_LEASE_REJECTED')
      expect(() => f.ledger.unknown(f.lease)).toThrow('FLOW_LEASE_REJECTED')
      expect(() => f.ledger.abortUnstarted(f.lease)).toThrow('FLOW_LEASE_REJECTED')
      restored.check({ ...lookup, leaseId: grant.leaseId })
      expect(f.db.prepare('SELECT id, status FROM tasks').all()).toEqual([
        { id: 'supplier-task', status }
      ])
    }
  )

  it.each([false, true])(
    'recovers once through tool → renderer → gateway → SQLite (rebound before commit: %s)',
    async (rebound) => {
      const f = preparedVideo()
      f.bind('success')
      vi.spyOn(storage, 'getDb').mockReturnValue(f.db)
      const fetcher = vi.fn(async () => {
        throw new Error('POST_FORBIDDEN')
      })
      vi.stubGlobal('fetch', fetcher)
      const modelId = 'doubao-seedance-1-5-pro'
      const mediaId = 'video-asset'
      const params = normalizeVideoGenParams(
        videoCapabilitiesFor('seedance', modelId, { mode: 'text' }),
        {}
      )
      f.db
        .prepare('UPDATE tasks SET model_id=?, input=?, output=?')
        .run(
          modelId,
          JSON.stringify({
            flowCommandId: lookup.commandId,
            prompt: selected,
            mode: 'text',
            params
          }),
          JSON.stringify({ mediaId, videoMaterialization: { phase: 'committed' } })
        )
      f.db
        .prepare(
          "INSERT INTO media(id,kind,mime,path,size_bytes,created_at) VALUES (?,'video','video/mp4',?,1,0)"
        )
        .run(mediaId, 'projects/' + projectId + '/media/ready.mp4')
      const videoSubmit = vi.fn(async (input: Parameters<typeof submitVideoTask>[1]) => ({
        ok: true as const,
        data: await submitVideoTask(() => {}, input)
      }))
      Object.assign(window.api, {
        models: {
          resolveBinding: async () => ({
            ok: true,
            data: { providerId: 'provider', modelId, modelKey: 'provider::' + modelId }
          })
        },
        gateway: {
          videoSubmit,
          videoTask: async (id: string) => ({ ok: true, data: getVideoTask(id) })
        }
      })
      const signal = new AbortController().signal
      const deliver = vi.fn(async (grant: FlowCommandGrant) => {
        expect(grant.leaseId).not.toBe(f.grant.leaseId)
        // A second request for the original command while the new lease is in transit
        // must neither rotate it again nor submit another renderer operation.
        const duplicate = vi.fn()
        const concurrent = await createLedgerToolPort(f.ledger, duplicate).execute(
          f.command,
          signal
        )
        expect(concurrent.state).toBe('pending')
        expect(duplicate).not.toHaveBeenCalled()
        await executeFlowCommandGrant(
          f.editor,
          projectId,
          [
            {
              id: 'provider',
              name: 'local',
              specId: 'seedance',
              baseURL: 'https://example.invalid',
              models: [{ id: modelId, modality: 'video' }],
              hasApiKey: false,
              createdAt: 0
            }
          ],
          grant,
          f.file()
        )
        if (rebound) f.db.prepare("UPDATE tasks SET id='other-supplier-task'").run()
      })
      const port = createLedgerToolPort(f.ledger, deliver)
      const receipt = await port.execute(f.command, signal)
      expect(deliver).toHaveResolved()
      expect(videoSubmit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          flowCommand: { ...lookup, leaseId: deliver.mock.calls[0][0].leaseId },
          prompt: selected
        })
      )
      expect(videoSubmit).toHaveResolvedWith({ ok: true, data: { taskId: 'supplier-task' } })
      if (rebound) {
        expect(receipt).toMatchObject({
          state: 'unknown',
          runId: f.grant.runId,
          code: 'FLOW_VIDEO_OUTCOME_UNKNOWN',
          outputRefs: []
        })
      } else {
        expect(receipt).toMatchObject({ state: 'committed', runId: f.grant.runId })
        expect(receipt.outputRefs).toHaveLength(1)
        expect(f.assets.resolveInputs(projectId, receipt.outputRefs)[0].value).toMatchObject({
          kind: 'video',
          mediaId
        })
      }
      expect(await port.execute(f.command, signal)).toEqual(receipt)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(fetcher).not.toHaveBeenCalled()
      expect(f.db.prepare('SELECT count(*) n FROM tasks').get()).toEqual({ n: 1 })
      expect(f.db.prepare('SELECT count(*) n FROM flow_commands').get()).toEqual({ n: 1 })
      expect(JSON.stringify(f.target.meta)).not.toContain(secret)
    },
    15_000
  )

  it('does not retire prior effects when recovery delivery fails or a task is rebound', () => {
    const f = preparedVideo()
    f.bind('unknown')
    const grant = f.ledger.resumeVideo(f.command)!
    const lease = { ...lookup, leaseId: grant.leaseId }
    f.db.prepare("UPDATE tasks SET id='different-supplier-task'").run()
    expect(() => f.ledger.check(lease)).toThrow('FLOW_LEASE_REJECTED')
    expect(f.ledger.abortUnstarted(lease).state).toBe('unknown')
    expect(f.ledger.resumeVideo(f.command)).toBeNull()
    expect(f.db.prepare('SELECT admitted,ever_admitted FROM flow_commands').get()).toEqual({
      admitted: 0,
      ever_admitted: 1
    })
  })

  it('does not rotate an unverified previous receipt or unbind the original lease', () => {
    const f = preparedVideo()
    f.bind('unknown')
    f.db
      .prepare(
        "UPDATE flow_commands SET receipt_json=json_remove(receipt_json,'$.effectiveInputGrantDigest')"
      )
      .run()
    expect(() => f.ledger.resumeVideo(f.command)).toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    expect(f.db.prepare('SELECT lease_id,state FROM flow_commands').get()).toEqual({
      lease_id: f.grant.leaseId,
      state: 'unknown'
    })
  })
})
