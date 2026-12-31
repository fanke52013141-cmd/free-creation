// @vitest-environment jsdom
// Future full-scope red targets: actual initial host workflows, D4 adopted change, and
// positive selective-refresh expectations. No assertion is signed by a human; QA native adapter only.
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { createSelectiveRefreshServices } from '../src/main/agent-flow/selective-refresh-services'
import { LocalAccessService } from '../src/main/agent-access/service'
import { publishStageTransportPort } from '../src/main/agent-access/stage-workspace-bridge'
import {
  isRefreshAction,
  RefreshDiscoverResultSchema,
  RefreshResultSchema,
  type RefreshAction
} from '../src/shared/agent-flow/selective-refresh-transport'
import type Database from 'better-sqlite3'
import { join } from 'node:path'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  FlowGraphSchema,
  FlowNodeSchema,
  validateFlowGraph
} from '../src/shared/agent-flow/flow-graph'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import {
  StageWorkspaceHost,
  stageWorkspaceFlagKey
} from '../src/main/agent-flow/stage-workspace-host'
import { StageRevisionHost } from '../src/main/agent-flow/stage-revision-host'

import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import {
  HumanTaskInstanceSchema,
  type HumanTaskBinding
} from '../src/shared/agent-flow/node-contracts'
import {
  pelicanGraph,
  QA_CARD,
  QA_BINDINGS
} from './harness/agent-flow/stage-workspace/pelican-graph'
import {
  mount,
  projectId,
  shapeId,
  sendTool,
  useNodeFetchAbortSignals
} from './helpers/agent-flow-minimum-input-fixture'

const scopedDb = vi.hoisted(() => ({
  db: null as Database.Database | null,
  dir: ''
}))
vi.mock('../src/main/store/db', async (orig) => {
  const source = await orig<typeof import('../src/main/store/db')>()
  const need = (): Database.Database => {
    if (!scopedDb.db) throw Error('isolated database not mounted')
    return scopedDb.db
  }
  return {
    ...source,
    getDb: need,
    getDataDir: () => scopedDb.dir,
    getSetting: (k: string) =>
      (need().prepare('SELECT value FROM settings WHERE key=?').pluck().get(k) as
        string | undefined) ?? null,
    setSetting: (k: string, v: string) => {
      need().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(k, v)
    }
  }
})
afterEach(() => {
  publishStageTransportPort(undefined)
  scopedDb.db = null
  scopedDb.dir = ''
})

beforeEach(useNodeFetchAbortSignals)
type Mode = 'human-task' | 'collaborative' | 'review' | 'loop'
export function controlRefreshGraph(mode: Mode) {
  const g = pelicanGraph()
  g.graphId = 'refresh-control-' + mode
  g.exits = [mode === 'review' ? 'board-review' : 'board', 'scene', 'prop']
  g.nodes = g.nodes.filter((n) => n.nodeId !== 'board')
  g.edges = g.edges.filter((e) => e.to.nodeId !== 'board')
  const selector = {
    sourceStageKey: 'role',
    sourcePortId: 'out-text',
    path: 'text',
    as: 'text',
    required: true
  }
  const edge = (from: string, port: string, to: string, target: string) => ({
    kind: 'data' as const,
    from: { nodeId: from, portId: port },
    to: { nodeId: to, portId: target }
  })
  const base = {
    nodeId: 'board',
    title: '选定更新控制阶段',
    goal: '仅依据当前角色的固定成果',
    completion: '仅交付当前角色内容',
    participation: 'autonomous'
  }
  if (mode === 'human-task') {
    g.nodes.push(
      FlowNodeSchema.parse({
        ...base,
        kind: 'human-task',
        participation: 'human',
        humanOutputType: 'text',
        humanRole: 'owner',
        scopedInputs: {
          budgetBytes: 4096,
          selectors: [
            {
              ...selector,
              consumer: {
                kind: 'human',
                nodeId: 'board',
                targetPortId: 'in-text'
              }
            }
          ]
        }
      })
    )
    g.edges.push(edge('role', 'out-text', 'board', 'in-text'))
  } else if (mode === 'loop') {
    g.nodes.push(
      FlowNodeSchema.parse({
        ...base,
        kind: 'capability',
        capability: 'text-pass@1',
        loop: {
          maxIterations: 2,
          exitCondition: [
            {
              kind: 'output-field',
              stageKey: 'board',
              path: 'text',
              op: 'equals',
              value: 'never-reached'
            }
          ]
        },
        scopedInputs: {
          budgetBytes: 4096,
          selectors: [
            {
              ...selector,
              consumer: {
                kind: 'tool',
                nodeId: 'board',
                targetPortId: 'in-value'
              }
            }
          ]
        }
      })
    )
    g.edges.push(edge('role', 'out-text', 'board', 'in-value'))
  } else {
    g.nodes.push(
      FlowNodeSchema.parse({
        ...base,
        kind: 'agent',
        participation: mode === 'collaborative' ? 'collaborative' : 'autonomous',
        modelDefinitionId: QA_BINDINGS.agent,
        allowedNodeIds: ['board-tool'],
        tools: [{ id: 'node.execute', version: '1' }],
        ...(mode === 'collaborative'
          ? {
              decisions: { allowed: ['approve', 'edit'] },
              professional: {
                profile: 'professional-v1',
                approval: 'human',
                outputs: [
                  {
                    portId: 'out-text',
                    kind: 'text',
                    minCount: 1,
                    maxCount: 1
                  }
                ]
              }
            }
          : {
              professional: {
                profile: 'professional-v1',
                approval: 'ai-review',
                outputs: [
                  {
                    portId: 'out-text',
                    kind: 'text',
                    minCount: 1,
                    maxCount: 1
                  }
                ]
              }
            }),
        scopedInputs: {
          budgetBytes: 4096,
          requestBudgetBytes: 32768,
          selectors: [
            { ...selector, consumer: { kind: 'model' } },
            {
              ...selector,
              consumer: {
                kind: 'tool',
                nodeId: 'board-tool',
                targetPortId: 'in-value'
              }
            }
          ]
        }
      })
    )
    g.nodes.push(
      FlowNodeSchema.parse({
        nodeId: 'board-tool',
        title: '固定文字',
        kind: 'capability',
        toolOf: 'board',
        capability: 'text-pass@1',
        goal: '只固定授权文字',
        completion: '只固定授权文字',
        participation: 'autonomous'
      })
    )
    g.edges.push(
      edge('role', 'out-text', 'board', 'in-text'),
      edge('role', 'out-text', 'board-tool', 'in-value')
    )
    if (mode === 'review') {
      g.nodes.push(
        FlowNodeSchema.parse({
          nodeId: 'board-review',
          title: '独立审核',
          kind: 'review',
          goal: '评审固定版本',
          completion: '核对固定成果',
          participation: 'autonomous',
          modelDefinitionId: QA_BINDINGS.agent,
          review: {
            criteria: '须核对当前角色',
            rejectPolicy: 'stop',
            maxReworks: 1
          },
          scopedInputs: {
            budgetBytes: 4096,
            requestBudgetBytes: 32768,
            selectors: [
              {
                sourceStageKey: 'board',
                sourcePortId: 'out-text',
                path: '',
                required: true,
                consumer: { kind: 'model' }
              }
            ]
          }
        })
      )
      g.edges.push(edge('board', 'out-text', 'board-review', 'in-text'))
    }
  }
  return FlowGraphSchema.parse(g)
}
it.each(['cli', 'mcp', 'desktop', 'reopen', 'chain'] as const)(
  'D5 actual C4 transport %s preserves new wait, native scope, fixed input and no resend',
  async (portal) => {
    const mode = 'human-task' as Mode
    const graph = controlRefreshGraph(mode)
    const validation = validateFlowGraph(graph)
    expect(validation.ok, JSON.stringify(validation)).toBe(true)
    let roleContent = QA_CARD.proposal.role,
      reviewCalls = 0
    const sdkCalls: string[] = []
    const f = await mount(graph, {
      scopedModel: (url, assets, taskId) => {
        const t = createScopedAgentFetchTransport(
          (fetch) =>
            createOpenAICompatible({
              name: 'control-fixture',
              baseURL: url,
              fetch
            }).chatModel('fixture'),
          fetch
        )
        return new AgentSdkModel(
          t.model,
          projectId,
          assets,
          { traceId: 'control-fixture', taskId },
          undefined,
          t
        )
      },
      respond: (raw, res, i) => {
        const frame = JSON.parse(raw)
        if (
          frame.tools?.some(
            (t: { function?: { name?: string } }) => t.function?.name === 'review_assets'
          )
        ) {
          reviewCalls++
          expect(raw).toContain(roleContent)
          return sendTool(
            res,
            'review_assets',
            { passed: true, feedback: '合成固定稿审核通过', issues: [] },
            i
          )
        }
        const packet = JSON.parse(
          frame.messages.find((m: { role: string }) => m.role === 'user').content
        )
        const target = packet.targets[0].nodeId
        const stage = ['role', 'scene', 'prop', 'board'].find(
          (k) => target === shapeId(k + '-tool')
        )
        if (!stage) throw Error('UNEXPECTED_MODEL_TARGET')
        expect(raw).toContain(
          stage === 'board' ? roleContent : QA_CARD.proposal[stage as 'role' | 'scene' | 'prop']
        )
        expect(raw).not.toContain(QA_CARD.privateNote)
        sdkCalls.push(stage)
        const receipt = packet.receipts?.at(-1)
        return receipt
          ? sendTool(res, 'finish_task', { outputs: receipt.outputRefs }, i)
          : sendTool(res, 'execute_node', { targetNodeId: target }, i)
      }
    })
    const submitHuman = (
      nodeName: string,
      submissionId: string,
      value: { kind: 'text'; text: string } | { kind: 'json'; data: unknown }
    ) => {
      const card = f.card(shapeId(nodeName)),
        inst = HumanTaskInstanceSchema.parse(JSON.parse(String(card.meta.humanTask)))
      const result = admitHumanTaskSubmission(card, {
        submissionId,
        expectedRevision: inst.revision,
        binding: inst.binding,
        value
      })
      if (!result.ok) throw Error(result.code)
      card.meta.humanTaskPending = JSON.stringify(result.pending)
      return inst
    }
    const submitGate = async (nodeName: string, id: string) => {
      const identity = { projectId, nodeId: shapeId(nodeName) },
        collab = f.host.collaboration(identity)!,
        gate = collab.task.humanGate!
      await f.host.cooperate({
        ...identity,
        action: 'submit',
        taskId: collab.task.taskId,
        waitRevision: collab.task.waitRevision,
        revision: collab.revision,
        eventId: id,
        gateId: gate.gateId,
        decision: 'approve',
        text: '',
        selectedOutputs: [gate.proposalRefs[0]]
      })
      return gate
    }
    const first = await f.start()
    expect(first.task.state).toBe('waiting')
    submitHuman('script', 'control-script', { kind: 'json', data: QA_CARD })
    const role = await f.advance(first.task)
    expect(role.task.state).toBe('waiting')
    await submitGate('role', 'control-initial-role')
    let finished = await f.advance(role.task),
      oldHumanTaskId: string | undefined,
      oldHumanBinding: HumanTaskBinding | undefined
    if (mode === 'human-task') {
      expect(finished.task.state).toBe('waiting')
      const old = submitHuman('board', 'control-initial-board', {
        kind: 'text',
        text: roleContent
      })
      oldHumanTaskId = old.binding?.taskId
      oldHumanBinding = old.binding
      finished = await f.advance(finished.task)
    } else if (mode === 'collaborative') {
      expect(finished.task.state).toBe('waiting')
      const old = await submitGate('board', 'control-initial-board')
      oldHumanTaskId = old.taskId
      finished = await f.advance(finished.task)
    }
    expect(finished.task.state).toBe('completed')
    const run = f.coordinator.store.latest(projectId, f.root)!
    const stage = (id: string) =>
      run.stageDeliveries!.findLast((d) => d.nodeId === shapeId(id) && !d.stale)!
    const oldRole = stage('role').outputRefs[0],
      oldBoard = stage('board').outputRefs[0]
    const oldReview = run.reviews?.find((x) => x.nodeId === shapeId('board-review'))
    if (mode === 'review') expect(oldReview?.state).toBe('passed')
    if (mode === 'loop')
      expect(
        run.children.filter((x) => x.nodeId === shapeId('board') && x.state === 'completed')
      ).toHaveLength(2)
    const calls = sdkCalls.length,
      commands = f.observed.length,
      reviews = reviewCalls
    const p = { id: 'control-fixture-owner', source: 'desktop' as const },
      reader = (id: string) => (id === projectId ? f.file() : null)
    f.db
      .prepare('INSERT INTO settings(key,value) VALUES (?,?)')
      .run(stageWorkspaceFlagKey(projectId), 'true')
    const ws = new StageWorkspaceHost(f.db, {
      readProject: reader,
      readRevisionProject: reader,
      isActive: () => true,
      authorize: (x) => ({
        principalId: x.id,
        readBody: true,
        write: true,
        canReadTurn: () => true
      })
    })
    const revisionHost = new StageRevisionHost(f.db, {
      workspace: ws,
      coordinator: f.coordinator,
      readProject: reader,
      confirm: async () => true
    })
    const target = {
      projectId,
      coordinatorId: f.root,
      nodeId: shapeId('role'),
      stageKey: shapeId('role'),
      identity: { kind: 'run' as const, runId: run.taskId }
    }
    const oldBranch = ws.open(target, p)
    let draft = '当前角色修订后固定正文。'
    const saved = ws.save(
      {
        ...target,
        branchId: oldBranch.branchId,
        expectedRevision: oldBranch.revision,
        operationId: 'control-save',
        patch: { draft }
      },
      p
    )
    let revision = { projectId, revisionId: 'control-adopt' }
    expect(
      revisionHost.preview(
        {
          ...target,
          branchId: oldBranch.branchId,
          expectedRevision: saved.revision,
          baseVersionId: oldRole.versionId,
          operationId: revision.revisionId
        },
        p
      ).state
    ).toBe('previewed')
    expect(await revisionHost.apply(revision, p)).toMatchObject({
      state: 'decision_saved'
    })
    expect((await revisionHost.recover(revision, p)).state).toBe('projected')
    expect(sdkCalls).toHaveLength(calls)
    expect(f.observed).toHaveLength(commands)
    expect(reviewCalls).toBe(reviews)
    if (portal === 'chain') {
      // Both edits use the real persisted D4 protocol (synthetic owner callback).
      // The board has not been refreshed; its fixed input remains the first tool ref.
      const intermediate=f.coordinator.store.latest(projectId,f.root)!
      const first=intermediate.stageDeliveries!.find(d=>d.nodeId===shapeId('role')&&!d.stale)!.outputRefs[0]
      expect(first.versionId).not.toBe(oldRole.versionId)
      expect(f.assets.read(projectId,first.versionId).ordinal).toBe(1)
      const branch=ws.open(target,p)
      expect(branch.branchId).not.toBe(oldBranch.branchId)
      draft='第二次正式采用的真实固定正文。'
      const next=ws.save({...target,branchId:branch.branchId,expectedRevision:branch.revision,
        operationId:'control-save-second',patch:{draft}},p)
      revision={projectId,revisionId:'control-adopt-second'}
      expect(revisionHost.preview({...target,branchId:branch.branchId,expectedRevision:next.revision,
        baseVersionId:first.versionId,operationId:revision.revisionId},p).state).toBe('previewed')
      expect(await revisionHost.apply(revision,p)).toMatchObject({state:'decision_saved'})
      expect((await revisionHost.recover(revision,p)).state).toBe('projected')
      expect(f.assets.read(projectId,oldRole.versionId).ref).toEqual(oldRole)
      expect(f.assets.read(projectId,first.versionId).ref).toEqual(first)
      expect(f.assets.read(projectId,oldBoard.versionId).ref).toEqual(oldBoard)
      expect(f.observed).toHaveLength(commands);expect(sdkCalls).toHaveLength(calls)
    }
    const changed = f.coordinator.store.latest(projectId, f.root)!
    const newRole = changed.stageDeliveries!.find((d) => d.nodeId === shapeId('role') && !d.stale)!
      .outputRefs[0]
    expect(newRole.versionId).not.toBe(oldRole.versionId)
    expect(f.assets.read(projectId, oldRole.versionId).ref).toEqual(oldRole)
    expect(f.assets.read(projectId, oldBoard.versionId).ref).toEqual(oldBoard)
    expect(changed.stageRefreshRequired).toContain(shapeId('board'))
    roleContent = draft
    const op = {
      projectId,
      coordinatorId: f.root,
      runId: run.taskId,
      operationId: 'control-refresh'
    }

    scopedDb.db = f.db
    scopedDb.dir = f.directory
    const url = 'file:///tmp/refresh-c4-fixture/index.html'
    const wc = Object.assign(new EventEmitter(), {
      mainFrame: { url, detached: false, isDestroyed: () => false },
      getURL: () => url,
      isDestroyed: () => false
    })
    const win = Object.assign(new EventEmitter(), {
      webContents: wc,
      isVisible: () => true,
      isDestroyed: () => false
    }) as unknown as BrowserWindow
    let epoch = 1,
      dialogs = 0,
      consents = 0
    const make = () =>
      createSelectiveRefreshServices(f.db, {
        coordinator: f.coordinator,
        readProject: reader,
        attachmentEpoch: () => epoch,
        active: (id) => id === projectId,
        getWindow: () => win,
        trustedPages: () => [url],
        trustedEntry: (s) => s === url,
        // This is a fixture for the native adapter, NOT an actual person's authorization.
        show: async (_w, options) => {
          dialogs++
          expect(options.defaultId).toBe(0)
          expect(options.cancelId).toBe(0)
          if (options.buttons?.[1] === '确认上述范围及费用上限') consents++
          return { response: 1 }
        }
      })
    let prod = make()
    const install = () =>
      publishStageTransportPort((action, raw, principal, flags) => {
        if (!isRefreshAction(action)) throw Error('UNEXPECTED_OPERATION')
        return prod.dispatch(action, raw, principal, !!flags?.replay)
      })
    install()
    const makeApi = () =>
      new LocalAccessService({
        instanceId: randomUUID(),
        appVersion: 'refresh-c4-fixture',
        exportDirectory: join(f.directory, 'refresh-exports'),
        activeProjectId: () => projectId
      })
    let api = makeApi()
    const key = () => Date.now() + ':' + randomUUID()
    const actor = 'a'.repeat(64)
    const client = portal === 'mcp' ? 'mcp' : 'cli'
    const request = (
      action: string,
      input: unknown,
      owner = actor,
      mutation?: string,
      entry = client
    ) =>
      api.dispatch(
        {
          apiVersion: 1,
          operationVersion: 1,
          operationId: 'flowStage.refresh.' + action,
          requestId: randomUUID(),
          expectedDataStoreId: api.dataStoreId,
          clientId: entry,
          input,
          ...(mutation ? { idempotencyKey: mutation } : {})
        },
        owner
      )
    const call = async (action: string, input: unknown, mutation?: string): Promise<unknown> => {
      if (portal === 'desktop') {
        const internal = ('refresh' + action[0].toUpperCase() + action.slice(1)) as RefreshAction
        return prod.dispatch(internal, input, { source: 'desktop', id: 'local-owner' }, false)
      }
      const r = await request(action, input, actor, mutation)
      if (r.status !== 'completed') throw Error(r.error?.code ?? 'UNEXPECTED_TRANSPORT_FAILURE')
      return r.data
    }
    const scope = { projectId, coordinatorId: f.root, runId: run.taskId }
    const discover = async () => RefreshDiscoverResultSchema.parse(await call('discover', scope))
    // The ordinary producer is the private tool; the reviewed D4 edit is a new
    // immutable asset on the Agent's public typed output, not a new old-tool version.
    expect(oldRole.sourceNodeId).toBe(shapeId('role-tool'))
    expect(oldRole.sourcePortId).toBe('out-value')
    expect(newRole.sourceNodeId).toBe(shapeId('role'))
    expect(newRole.sourcePortId).toBe('out-text')
    expect(f.assets.read(projectId,newRole.versionId).ordinal).toBe(portal==='chain'?2:1)
    const ticketBody=f.db.prepare('SELECT body_json FROM flow_stage_revisions WHERE project_id=? AND revision_id=?')
      .pluck().get(projectId,revision.revisionId) as string
    const ticket=JSON.parse(ticketBody)
    const replaceTicket=(body:string)=>f.db.prepare('UPDATE flow_stage_revisions SET body_json=? WHERE project_id=? AND revision_id=?')
      .run(body,projectId,revision.revisionId)
    const beforeDiscoveryAssets=Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())
    const beforeDiscoveryCommands=Number(f.db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())
    try {
      for (const bad of [
        {...ticket,baseDigest:'0'.repeat(64)},
        {...ticket,oldRef:{...oldRole,sourcePortId:'out-json'}},
        {...ticket,oldRef:oldBoard,input:{...ticket.input,baseVersionId:oldBoard.versionId}},
        {...ticket,oldTaskId:'unrelated-historical-task'}
      ]) {
        expect(replaceTicket(JSON.stringify(bad)).changes).toBe(1)
        const unproven=await discover()
        expect(unproven.selectiveRefreshNodeIds).toEqual([shapeId('board')])
        expect(unproven.staleStageBindings).toHaveLength(1)
        expect(unproven.staleStageBindings[0].inputs).toHaveLength(1)
        const entry=unproven.staleStageBindings[0].inputs[0]
        expect(entry).toMatchObject({previousVersionId:oldRole.versionId,sourceNodeId:oldRole.sourceNodeId,sourcePortId:oldRole.sourcePortId})
        expect(entry).not.toHaveProperty('currentVersionId')
        expect(entry).not.toHaveProperty('currentOrdinal')
      }
    } finally {
      expect(replaceTicket(ticketBody).changes).toBe(1)
    }
    if(portal==='chain') {
      // Explicitly corrupt *isolated* SQLite inside a rolled-back transaction.
      // These are impossible histories to reject, not adoption/proposal evidence.
      const rawRun=f.db.prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
        .pluck().get(projectId,run.taskId) as string
      const writeRun=(body:string)=>f.db.prepare('UPDATE flow_coordination_runs SET body_json=? WHERE project_id=? AND task_id=?').run(body,projectId,run.taskId)
      const firstBody=f.db.prepare('SELECT body_json FROM flow_stage_revisions WHERE project_id=? AND revision_id=?')
        .pluck().get(projectId,'control-adopt') as string
      const firstTicket=JSON.parse(firstBody)
      const stored=JSON.parse(rawRun)
      const current=stored.stageDeliveries.find((r: {nodeId:string;stale:boolean})=>r.nodeId===shapeId('role')&&!r.stale)
      const original=stored.reworkHistory.find((r: {taskId:string})=>r.taskId===firstTicket.oldTaskId)
      expect(original.outputRefs).toEqual([oldRole])
      const prior=stored.reworkHistory.find((r: {taskId:string})=>r.taskId===firstTicket.newTaskId)
      expect(prior.outputRefs).toEqual([ticket.oldRef])
      const verifyAbsent=async()=>{
        const v=await discover()
        expect(v.selectiveRefreshNodeIds).toEqual([shapeId('board')])
        expect(v.staleStageBindings[0].inputs).toHaveLength(1)
        expect(v.staleStageBindings[0].inputs[0]).toMatchObject({previousVersionId:oldRole.versionId})
        expect(v.staleStageBindings[0].inputs[0]).not.toHaveProperty('currentVersionId')
        expect(v.staleStageBindings[0].inputs[0]).not.toHaveProperty('currentOrdinal')
      }
      expect(f.db.inTransaction).toBe(false)
      f.db.exec('BEGIN IMMEDIATE')
      try {
        const revisited={...firstTicket,oldRef:newRole,oldTaskId:current.taskId,
          baseDigest:f.assets.read(projectId,newRole.versionId).digest,input:{...firstTicket.input,baseVersionId:newRole.versionId}}
        expect(f.db.prepare('UPDATE flow_stage_revisions SET body_json=? WHERE project_id=? AND revision_id=?')
          .run(JSON.stringify(revisited),projectId,'control-adopt').changes).toBe(1)
        // With these matching refs/tasks the chain revisits the current immutable
        // version and then its original ticket; a cycle never exposes current.
        prior.previousRefs=[newRole];stored.reworkHistory.push({...current,stale:true})
        expect(writeRun(JSON.stringify(stored)).changes).toBe(1)
        await verifyAbsent()
      } finally {f.db.exec('ROLLBACK')}
      expect(f.db.inTransaction).toBe(false)
      f.db.exec('BEGIN IMMEDIATE')
      try {
        const overlong=JSON.parse(rawRun)
        const latest=overlong.stageDeliveries.find((r: {nodeId:string;stale:boolean})=>r.nodeId===shapeId('role')&&!r.stale)
        // Eleven structurally connected links, each backed by a local immutable
        // snapshot in this *negative-only* transaction. The target is the genuine
        // oldRole only at hop 11, beyond the ten-hop ceiling.
        const fakeRefs=Array.from({length:10},(_,i)=>({...newRole,versionId:'qa-overlong-version-'+i}))
        for(const [i,ref] of fakeRefs.entries()){
          expect(f.db.prepare(`INSERT INTO flow_asset_versions(version_id,asset_id,project_id,node_id,port_id,ordinal,graph_version,created_at,digest,value_json)
            SELECT ?,asset_id,project_id,node_id,port_id,ordinal+100+?,graph_version,created_at,digest,value_json
            FROM flow_asset_versions WHERE project_id=? AND version_id=?`)
            .run(ref.versionId,i,projectId,newRole.versionId).changes).toBe(1)
        }
        const task=(i:number)=>'qa-overlong-task-'+i
        const rev=(i:number)=>'qa-overlong-revision-'+i
        const firstFake=fakeRefs[0]
        const forgedCurrent={...ticket,oldRef:firstFake,oldTaskId:task(0),baseDigest:f.assets.read(projectId,firstFake.versionId).digest,
          input:{...ticket.input,baseVersionId:firstFake.versionId}}
        expect(replaceTicket(JSON.stringify(forgedCurrent)).changes).toBe(1)
        latest.previousRefs=[firstFake]
        for(const [i,ref] of fakeRefs.entries()){
          const predecessor=fakeRefs[i+1]??oldRole
          const predecessorTask=i+1<fakeRefs.length?task(i+1):original.taskId
          const corrupt={...ticket,oldTaskId:predecessorTask,newTaskId:task(i),oldRef:predecessor,newRef:ref,
            baseDigest:f.assets.read(projectId,predecessor.versionId).digest,
            input:{...ticket.input,operationId:rev(i),baseVersionId:predecessor.versionId}}
          expect(f.db.prepare('INSERT INTO flow_stage_revisions(project_id,revision_id,run_id,stage_key,branch_id,phase,body_json) VALUES (?,?,?,?,?,?,?)')
            .run(projectId,rev(i),run.taskId,shapeId('role'),ticket.input.branchId,'projected',JSON.stringify(corrupt)).changes).toBe(1)
          overlong.reworkHistory.push({...prior,taskId:task(i),outputRefs:[ref],previousRefs:[predecessor],sourceRevisionId:rev(i),stale:true})
        }
        expect(writeRun(JSON.stringify(overlong)).changes).toBe(1)
        await verifyAbsent()
      } finally {f.db.exec('ROLLBACK')}
      expect(f.db.inTransaction).toBe(false)
      expect(f.db.prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
        .pluck().get(projectId,run.taskId)).toBe(rawRun)
    }
    expect(Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(beforeDiscoveryAssets)
    expect(Number(f.db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())).toBe(beforeDiscoveryCommands)
    expect(f.coordinator.store.latest(projectId,f.root)).toEqual(changed)
    expect(sdkCalls).toHaveLength(calls)
    expect(f.observed).toHaveLength(commands)
    const found = await discover()
    expect(found.selectiveRefreshNodeIds).toEqual([shapeId('board')])
    expect(found.staleStageBindings).toEqual([
      {
        nodeId: shapeId('board'),
        stageKey: shapeId('board'),
        oldOutputRefs: [oldBoard],
        inputs: [
          {
            sourceStageKey: stage('role').stageKey,
            sourceStageNodeId: shapeId('role'),
            previousOrdinal: f.assets.read(projectId, oldRole.versionId).ordinal,
            currentOrdinal: f.assets.read(projectId, newRole.versionId).ordinal,
            sourceNodeId: oldRole.sourceNodeId,
            sourcePortId: oldRole.sourcePortId,
            previousVersionId: oldRole.versionId,
            currentVersionId: newRole.versionId
          }
        ]
      }
    ])
    expect(found.receipt).toBeNull()
    expect(found.resumeAvailable).toBe(false)
    expect(f.coordinator.store.latest(projectId, f.root)).toEqual(changed)
    expect(JSON.stringify(found)).not.toContain(draft)
    expect(JSON.stringify(found)).not.toContain(QA_CARD.privateNote)
    expect(f.observed).toHaveLength(commands)
    expect(sdkCalls).toHaveLength(calls)
    expect((await request('discover', { ...scope, runId: 'other-run' })).status).toBe('failed')
    const preview = await call('preview', {
      ...op,
      selectedNodeIds: [shapeId('board')]
    })
    expect(preview).toMatchObject({
      plan: { approvedCandidate: [shapeId('board')] },
      quote: { kind: 'bounded', maxMinorUnits: 0 }
    })
    const applyKey = key()
    const waiting = RefreshResultSchema.parse(await call('apply', op, applyKey))
    expect(waiting.state).toBe('waiting')
    if (waiting.state !== 'waiting') throw Error('WAIT_REQUIRED')
    const wait = waiting.humanWait,
      exact = { ...op, ...wait }
    expect(wait.nodeId).toEqual(shapeId('board'))
    expect(wait.taskId).not.toEqual(oldHumanTaskId)
    expect(consents).toBe(1)
    expect(f.observed).toHaveLength(commands + 1)
    expect(sdkCalls).toHaveLength(calls)
    const priorDialogs = dialogs,
      priorAssets = Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())
    const before = () =>
      expect(Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(
        priorAssets
      )
    expect(await discover()).toMatchObject({
      selectiveRefreshNodeIds: [],
      receipt: waiting,
      resumeAvailable: true
    })
    // Stronger independent assertion: after the old routing child is removed, the
    // original formal result and both exact immutable source version IDs remain available.
    expect((await discover()).staleStageBindings).toEqual([
      {
        nodeId: shapeId('board'),
        stageKey: shapeId('board'),
        oldOutputRefs: [oldBoard],
        inputs: [
          {
            sourceStageKey: stage('role').stageKey,
            sourceStageNodeId: shapeId('role'),
            previousOrdinal: f.assets.read(projectId, oldRole.versionId).ordinal,
            currentOrdinal: f.assets.read(projectId, newRole.versionId).ordinal,
            sourceNodeId: oldRole.sourceNodeId,
            sourcePortId: oldRole.sourcePortId,
            previousVersionId: oldRole.versionId,
            currentVersionId: newRole.versionId
          }
        ]
      }
    ])
    const foreign = await request(
      'discover',
      scope,
      'b'.repeat(64),
      undefined,
      portal === 'mcp' ? 'cli' : 'mcp'
    )
    expect(foreign.status).toBe('completed')
    expect(RefreshDiscoverResultSchema.parse(foreign.data).receipt).toBeNull()
    await expect(call('resume', exact, key())).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
    await expect(call('resume', { ...exact, taskId: oldHumanTaskId! }, key())).rejects.toThrow(
      'HUMAN_TASK_REVISION_CONFLICT'
    )
    await expect(
      call('resume', { ...exact, waitRevision: wait.waitRevision + 1 }, key())
    ).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
    expect(
      (await request('resume', { ...exact, humanConfirmed: true, value: draft }, actor, key()))
        .error?.code
    ).toBe('INVALID_INPUT')
    expect((await request('resume', exact, 'b'.repeat(64), key(), 'mcp')).error?.code).toBe(
      'WORKSPACE_FORBIDDEN'
    )
    before()
    expect(f.observed).toHaveLength(commands + 1)
    expect(dialogs).toBe(priorDialogs)
    expect(
      admitHumanTaskSubmission(f.card(wait.nodeId), {
        submissionId: 'old-replay',
        expectedRevision: oldHumanBinding!.waitRevision,
        binding: oldHumanBinding,
        value: { kind: 'text', text: 'old' }
      })
    ).toMatchObject({ ok: false, code: 'HUMAN_TASK_REVISION_CONFLICT' })
    expect(
      submitHuman('board', 'control-fresh-board', { kind: 'text', text: draft }).binding?.taskId
    ).toBe(wait.taskId)
    if (portal === 'reopen') {
      // Old authoritative receipt is still discoverable by the original stable principal,
      // but a new service and document cannot reactivate the expired in-memory grant.
      epoch++
      prod = make()
      install()
      api = makeApi()
      expect(await discover()).toMatchObject({
        receipt: waiting,
        resumeAvailable: false
      })
      expect((await discover()).staleStageBindings).toEqual([
        {
          nodeId: shapeId('board'),
          stageKey: shapeId('board'),
          oldOutputRefs: [oldBoard],
          inputs: [
            {
              sourceStageKey: stage('role').stageKey,
              sourceStageNodeId: shapeId('role'),
              previousOrdinal: f.assets.read(projectId, oldRole.versionId).ordinal,
              currentOrdinal: f.assets.read(projectId, newRole.versionId).ordinal,
              sourceNodeId: oldRole.sourceNodeId,
              sourcePortId: oldRole.sourcePortId,
              previousVersionId: oldRole.versionId,
              currentVersionId: newRole.versionId
            }
          ]
        }
      ])
      expect(await call('recover', op, key())).toEqual(waiting)
      await expect(call('resume', exact, key())).rejects.toThrow('WORKSPACE_FORBIDDEN')
      before()
      expect(f.observed).toHaveLength(commands + 1)
      expect(dialogs).toBe(priorDialogs)
      expect(sdkCalls).toHaveLength(calls)
      return
    }
    const resumeKey = key()
    const result = RefreshResultSchema.parse(await call('resume', exact, resumeKey))
    expect(result.state).toBe('completed')
    expect(f.observed).toHaveLength(commands + 2)
    expect(sdkCalls).toHaveLength(calls)
    expect(dialogs).toBe(priorDialogs)
    expect(await discover()).toMatchObject({
      selectiveRefreshNodeIds: [],
      staleStageBindings: [],
      receipt: result,
      resumeAvailable: false
    })
    if (portal !== 'desktop') {
      expect(await call('resume', exact, resumeKey)).toEqual(result)
      expect(
        await request('resume', { ...exact, taskId: 'other-task' }, actor, resumeKey)
      ).toMatchObject({
        status: 'failed',
        error: { code: 'IDEMPOTENCY_CONFLICT' }
      })
      expect(await call('apply', op, applyKey)).toEqual(result)
    }
    epoch++
    prod = make()
    install()
    api = makeApi()
    expect(await discover()).toMatchObject({
      receipt: result,
      resumeAvailable: false
    })
    expect(await call('recover', op, key())).toEqual(result)
    expect(f.observed).toHaveLength(commands + 2)
    expect(sdkCalls).toHaveLength(calls)
    expect(dialogs).toBe(priorDialogs)
    expect(f.assets.read(projectId, result.completed[0].outputRefs[0].versionId).value).toEqual({
      kind: 'text',
      text: draft
    })
    const final = f.coordinator.store.latest(projectId, f.root)!
    expect(final.state).toBe('completed')
    expect(final.stageRefreshRequired).toBeUndefined()
    for (const k of ['scene', 'prop'])
      expect(final.stageDeliveries?.find((d) => d.nodeId === shapeId(k))?.outputRefs).toEqual(
        stage(k).outputRefs
      )
  },
  45000
)
