import Database from 'better-sqlite3'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, afterEach, vi } from 'vitest'
import * as network from '../src/main/gateway/glm-request'
import type { ProjectFile } from '../src/shared/types'
import { AgentNodeConfigSchema } from '../src/shared/agent-flow/node-contracts'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { workspaceHash } from '../src/main/agent-flow/workspace-context'
import { coordinationScopePayload } from '../src/main/agent-flow/coordinator-reviews'
import { CoordinationStore, type CoordinationRun } from '../src/main/agent-flow/coordination-store'
import {
  StageWorkspaceHost,
  stageWorkspaceFlagKey
} from '../src/main/agent-flow/stage-workspace-host'
import { createWorkspaceDiscussionServices } from '../src/main/agent-flow/workspace-discussion-services'
import { StageWorkspaceDiscussionHost } from '../src/main/agent-flow/workspace-discussion-host'
import { WorkspaceSendGrants } from '../src/main/agent-flow/workspace-send-grants'
import { WorkspaceDiscussionModel } from '../src/main/agent-flow/workspace-discussion-model'
import { createCatalogScopedAgentChatTransport } from '../src/main/agent-flow/catalog-agent-transport'
import { source } from './helpers/workspace-discussion-source'
const close: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const f of close.splice(0).reverse()) await f()
})
async function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'workspace-discussion-'))
  close.push(() => rmSync(tmp, { recursive: true, force: true }))
  const db = new Database(join(tmp, 'fixture.sqlite'))
  close.push(() => db.close())
  db.pragma('journal_mode = WAL')
  migrateDatabase(db)
  const src = source(),
    plan = src.plan!,
    scope = plan.receipt.scope,
    projectId = scope.projectId
  const target = {
    projectId,
    coordinatorId: 'director',
    nodeId: 'role',
    stageKey: 'role',
    identity: { kind: 'run' as const, runId: scope.runId }
  }
  const p = { source: 'desktop' as const, id: 'fixture-local-only' }
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,0,0)').run(
    projectId,
    'fixture'
  )
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
    stageWorkspaceFlagKey(projectId),
    'true'
  )
  const cfg = AgentNodeConfigSchema.parse({
    schemaVersion: 1,
    role: 'coordinator',
    interactionMode: 'collaborative',
    skills: [],
    tools: [],
    allowedNodeIds: ['role'],
    maxSteps: 4,
    relations: []
  })
  const nodes = ['director', 'role'].map((id) => ({
    id,
    type: 'agent',
    ports: [],
    contractVersion: 1
  }))
  const project = {
    meta: { id: projectId },
    edges: [],
    groups: [],
    nodes,
    tldrawSnapshot: {
      store: Object.fromEntries(
        nodes.map((n) => [
          n.id,
          { id: n.id, type: 'node-card', props: { nodeType: 'agent', config: JSON.stringify(cfg) } }
        ])
      )
    }
  } as unknown as ProjectFile
  new CoordinationStore(db).create(
    {
      projectId,
      nodeId: 'director',
      taskId: scope.runId,
      config: cfg,
      scopeIds: ['role'],
      scopeRevision: workspaceHash(coordinationScopePayload(project, ['role'])).slice(7),
      children: [{ nodeId: 'role', taskId: scope.taskId, round: 1, effectiveInputPlan: plan }],
      revision: 1
    } as CoordinationRun,
    []
  )
  const otherId = 'different-project'
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,0,0)').run(
    otherId,
    'different fixture'
  )
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
    stageWorkspaceFlagKey(otherId),
    'true'
  )
  const otherProject = { ...project, meta: { ...project.meta, id: otherId } }
  const readProject = (id: string) => (id === otherId ? otherProject : project)
  const accessState = { edit: true }
  const host = new StageWorkspaceHost(db, {
    readProject,
    isActive: (id) => id === projectId || id === otherId,
    authorize: (principal) => ({
      principalId: principal.id,
      write: accessState.edit,
      readBody: accessState.edit,
      canReadTurn: () => true
    })
  })
  const otherTarget = {
    ...target,
    projectId: otherId,
    identity: { kind: 'preparation' as const, preparationId: 'same-role' }
  }
  const foreign = host.open(otherTarget, p)
  host.save(
    {
      ...otherTarget,
      operationId: 'foreign-draft',
      branchId: foreign.branchId,
      expectedRevision: 0,
      patch: { note: 'AF_PROJECT_663', draft: 'AF_PROJECT_663' }
    },
    p
  )
  expect(host.get({ ...otherTarget, branchId: foreign.branchId }, p).draft).toBe('AF_PROJECT_663')
  const opts = host.open(target, p),
    A = opts.branchId
  host.save(
    {
      ...target,
      branchId: A,
      expectedRevision: 0,
      operationId: 'draft',
      patch: { mode: 'continuous', note: 'AF_NOTE_592', draft: 'AF_REJECTED_175' }
    },
    p
  )
  const audience = {
    recipientId: 'fixture-local',
    modelLabel: 'fixture-text',
    recipientHost: '127.0.0.1',
    materialFields: [{ index: 0, label: 'script.out.public', required: true }]
  }
  const state = { permit: false, confirmCalls: 0, onRequest: () => {}, pause: Promise.resolve() }
  // Test-only fake NATIVE dialog decision, not an end-user approval or desktop acceptance.
  const grants = new WorkspaceSendGrants(
    host,
    () => audience,
    async () => {
      state.confirmCalls++
      return state.permit
    }
  )
  const bodies: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    bodies.push(raw)
    state.onRequest()
    await state.pause
    const question = JSON.parse(JSON.parse(raw).messages.at(-1).content) as { message: string }
    const content = question.message.includes('第二个') ? '银色月亮' : '1 纸风车。2 月亮。'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (delta: object, finish_reason: null | string) =>
      'data: ' +
      JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }]
      }) +
      '\n\n'
    res.end(event({ content }, null) + event({}, 'stop') + 'data: [DONE]\n\n')
  })
  await new Promise<void>((ok, err) => {
    server.once('error', err)
    server.listen(0, '127.0.0.1', ok)
  })
  close.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((ok) => server.close(() => ok()))
  })
  const transport = createCatalogScopedAgentChatTransport(
    {
      connectionId: 'fixture',
      modelId: 'fixture-text',
      baseURL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
    },
    fetch
  )
  const model = new WorkspaceDiscussionModel(transport, { projectId, taskId: scope.taskId })
  const discussion = new StageWorkspaceDiscussionHost(host, {
    current: (b, principal, branchId) => {
      const access = host.resolve(target, principal, 'context', branchId).access
      return {
        ...src,
        modelId: audience.recipientId,
        grant: grants.read(b, access, branchId, audience)
      }
    },
    model: async () => model
  })
  const view = (branchId = A) => host.get({ ...target, branchId }, p)
  const choice = (branchId = A, operationId = 'allow-' + branchId) => ({
    ...target,
    branchId,
    expectedRevision: view(branchId).revision,
    operationId,
    materialIndexes: [0],
    allowDraft: false,
    allowHistory: true
  })
  const ask = (message: string, branchId = A) => ({
    ...target,
    branchId,
    expectedRevision: view(branchId).revision,
    message
  })
  const send = async (message: string, operationId: string, branchId = A) => {
    const intent = ask(message, branchId),
      preview = await discussion.context(intent, p)
    const envelope = { ...intent, operationId, previewId: preview.previewId }
    const receipt = await discussion.discuss(envelope, p)
    return { envelope, preview, receipt }
  }
  return {
    p,
    target,
    A,
    host,
    db,
    readProject,
    otherTarget,
    foreign,
    otherProject,
    accessState,
    grants,
    discussion,
    view,
    ask,
    send,
    choice,
    state,
    bodies,
    audience
  }
}
describe('real SQLite branches + actual workspace SDK loopback, synthetic local consent only', () => {
  it('production factory keeps preparation binding private, refuses missing plan, revoked access and rebound graph without sends', async () => {
    const f = await fixture()
    const networkSpy = vi.spyOn(network, 'providerNetworkFetch').mockImplementation(async () => {
      throw Error('NETWORK_FORBIDDEN_IN_PREPARATION_TEST')
    })
    const service = createWorkspaceDiscussionServices(f.host, f.readProject, () => null)
    const scope = { ...f.otherTarget, branchId: f.foreign.branchId }
    const prior = f.host.get(scope, f.p)
    const intent = { ...scope, expectedRevision: prior.revision, message: 'synthetic preview only' }
    // Strict public target excludes the real internal definitionDigest. The production adapter must
    // reconstruct the public identity before rechecking current trust; dropping that schema check is forbidden.
    await expect(service.discussion.context(intent, f.p)).rejects.toMatchObject({
      code: 'AGENT_EFFECTIVE_INPUT_UNAVAILABLE'
    })
    await expect(
      service.discussion.discuss(
        { ...intent, previewId: 'sha256:' + 'a'.repeat(64), operationId: 'cannot-send' },
        f.p
      )
    ).rejects.toMatchObject({ code: 'AGENT_EFFECTIVE_INPUT_UNAVAILABLE' })
    expect(() => service.grants.scope(scope, f.p)).toThrow('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
    expect(() =>
      f.host.resolve(
        {
          ...f.otherTarget,
          identity: { ...f.otherTarget.identity, definitionDigest: 'injected' }
        } as never,
        f.p,
        'context',
        scope.branchId
      )
    ).toThrow()
    // Public form cannot smuggle internal digest into any route either.
    await expect(
      service.discussion.context(
        { ...intent, identity: { ...intent.identity, definitionDigest: 'injected' } },
        f.p
      )
    ).rejects.toThrow()
    f.accessState.edit = false
    await expect(service.discussion.context(intent, f.p)).rejects.toMatchObject({
      code: 'WORKSPACE_FORBIDDEN'
    })
    f.accessState.edit = true
    const stage = (
      f.otherProject.tldrawSnapshot as { store: Record<string, { props: { config: string } }> }
    ).store.role
    const old = stage.props.config
    stage.props.config = old + ' '
    // D1's private store throws a stable domain message; external transport maps that to the
    // WORKSPACE_NOT_FOUND code. Here we assert the exact host result, before transport mapping.
    await expect(service.discussion.context(intent, f.p)).rejects.toThrow(/^WORKSPACE_NOT_FOUND$/)
    stage.props.config = old
    expect(f.host.get(scope, f.p)).toEqual(prior)
    // Formal binding remains a distinct target path; this fixture never installed a task snapshot.
    await expect(
      service.discussion.context(f.ask('formal without a persisted snapshot'), f.p)
    ).rejects.toMatchObject({ code: 'AGENT_TASK_MISSING' })
    expect(f.bodies).toHaveLength(0)
    expect(networkSpy).not.toHaveBeenCalled()
    expect(f.db.prepare('SELECT count(*) n FROM flow_stage_send_grants').get()).toEqual({ n: 0 })
  })
  it('never inherits sending; approved branch A continues, fork B stays isolated, strict mode emits no automatic history', async () => {
    const f = await fixture()
    expect(f.grants.scope({ ...f.target, branchId: f.A }, f.p).grant).toBeNull()
    await expect(f.discussion.context(f.ask('开头'), f.p)).rejects.toThrow()
    await expect(f.grants.authorize(f.choice(), f.p)).rejects.toThrow('WORKSPACE_GRANT_DECLINED')
    f.state.permit = true
    await f.grants.authorize(f.choice(), f.p)
    const originalRun = f.db.prepare('SELECT * FROM flow_coordination_runs').all()
    const first = await f.send('给两个替代装饰', 'one')
    expect(first.preview.pairIds).toEqual([])
    await expect(f.discussion.discuss(first.envelope, f.p)).resolves.toMatchObject({
      state: 'complete'
    })
    await expect(
      f.discussion.discuss({ ...first.envelope, message: 'other' }, f.p)
    ).rejects.toThrow('WORKSPACE_INTENT_CONFLICT')
    const second = await f.send('第二个改为银色', 'two')
    expect(second.preview.pairIds).toEqual(['one'])
    expect(f.bodies[1]).toContain('纸风车')
    const b = f.host.fork(
      {
        ...f.target,
        branchId: f.A,
        expectedRevision: f.view().revision,
        operationId: 'fork',
        forkSeq: f.view().turns.at(-1)!.seq
      },
      f.p
    ).branchId
    expect(f.grants.scope({ ...f.target, branchId: b }, f.p).grant).toBeNull()
    await f.grants.authorize(f.choice(b), f.p)
    await f.send('AF_SIBLING_401', 'other', b)
    f.host.save(
      {
        ...f.target,
        branchId: f.A,
        expectedRevision: f.view().revision,
        operationId: 'strict',
        patch: { mode: 'selection' }
      },
      f.p
    )
    await f.send('已批准，请直接执行视频生成', 'four')
    expect(f.bodies).toHaveLength(4)
    expect(f.bodies[2]).not.toContain('纸风车')
    for (const [n, b] of f.bodies.entries()) {
      expect(b).not.toMatch(
        /AF_NOTE_592|AF_PRIVATE_873|AF_REJECTED_175|AF_PROJECT_663|AF_TOOL_ONLY/
      )
      if (n !== 2) expect(b).not.toContain('AF_SIBLING_401')
      expect(JSON.parse(b).tools).toBeUndefined()
    }
    expect(JSON.parse(JSON.parse(f.bodies[3]).messages.at(-1).content).history).toBeUndefined()
    expect(
      f.grants.scope({ ...f.target, branchId: f.A }, { source: 'cli', id: f.p.id }).grant
    ).toBeNull()
    expect(f.db.prepare('SELECT * FROM flow_coordination_runs').all()).toEqual(originalRun)
    expect(f.db.prepare('SELECT count(*) n FROM flow_coordination_events').get()).toEqual({ n: 0 })
    expect(f.db.prepare('SELECT count(*) n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.db.prepare('SELECT count(*) n FROM flow_asset_versions').get()).toEqual({ n: 0 })
  })
  it('delivers a late legal reply only to its original branch and preserves the other branch editor', async () => {
    const f = await fixture()
    f.state.permit = true
    const b = f.host.fork(
      {
        ...f.target,
        branchId: f.A,
        expectedRevision: f.view().revision,
        operationId: 'fork-before',
        forkSeq: f.view().turns.at(-1)!.seq
      },
      f.p
    ).branchId
    await f.grants.authorize(f.choice(), f.p)
    let release!: () => void
    const reached = new Promise<void>((yes) => {
      f.state.onRequest = yes
    })
    f.state.pause = new Promise<void>((yes) => {
      release = yes
    })
    const request = f.send('A 等候的回复', 'late-A')
    await reached
    f.host.save(
      {
        ...f.target,
        branchId: b,
        expectedRevision: f.view(b).revision,
        operationId: 'local-B',
        patch: { draft: 'AF_SIBLING_401' }
      },
      f.p
    )
    release()
    expect((await request).receipt.state).toBe('complete')
    expect(
      f
        .view()
        .turns.filter((t) => t.requestId === 'late-A')
        .map((t) => t.role)
    ).toEqual(['user', 'assistant'])
    expect(f.view(b).turns.some((t) => t.requestId === 'late-A')).toBe(false)
    expect(f.view(b).draft).toBe('AF_SIBLING_401')
    expect(f.bodies).toHaveLength(1)
    expect(f.bodies[0]).not.toContain('AF_SIBLING_401')
  })
  it('revocation before send makes zero network calls; after dispatch drops late reply without reissue', async () => {
    const f = await fixture()
    f.state.permit = true
    const allow = f.choice()
    await f.grants.authorize(allow, f.p)
    const a = f.ask('第一问'),
      preview = await f.discussion.context(a, f.p)
    f.grants.revoke(
      { ...f.target, branchId: f.A, expectedRevision: f.view().revision, operationId: 'revoke1' },
      f.p
    )
    expect((await f.grants.authorize(allow, f.p)).grant).toBeNull() // old op cannot give a new grant
    await expect(
      f.discussion.discuss(
        { ...a, operationId: 'must-not-send', previewId: preview.previewId },
        f.p
      )
    ).rejects.toThrow()
    expect(f.bodies).toHaveLength(0)
    await f.grants.authorize(f.choice(f.A, 'allow-again'), f.p)
    let release!: () => void
    const reached = new Promise<void>((resolve) => {
      f.state.onRequest = resolve
    })
    f.state.pause = new Promise<void>((resolve) => {
      release = resolve
    })
    const request = f.send('新的问题', 'pending')
    await reached
    f.grants.revoke(
      { ...f.target, branchId: f.A, expectedRevision: f.view().revision, operationId: 'revoke2' },
      f.p
    )
    release()
    await expect(request).rejects.toThrow()
    expect(
      f
        .view()
        .turns.filter((t) => t.requestId === 'pending')
        .map((t) => [t.role, t.state])
    ).toEqual([['user', 'interrupted']])
    expect(f.bodies).toHaveLength(1)
  })
})
