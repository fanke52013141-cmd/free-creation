import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SkillCatalogPinSchema, type SkillCatalogPin } from '../src/shared/skill-catalog'
import { SkillCatalogStore } from '../src/main/skill-catalog'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import { PiCapabilityService } from '../src/main/pi-capabilities/service'
import { digest } from '../src/main/pi-capabilities/errors'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import { FlowTaskStore, agentThread } from '../src/main/agent-flow/task-store'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { migrateDatabase } from '../src/main/store/db-migrations'
import type { ProjectFile } from '../src/shared/types'
import { resolveProfessionalMethod } from '../src/main/agent-flow/professional-skills'
import type { SkillPackage } from '../src/shared/agent-flow/runtime-contracts'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'

const A = 'p1-project-a'
const B = 'p1-project-b'
const INACTIVE = 'p1-project-closed'
const tool = { id: 'node.execute', version: '1' }
const validHash = 'sha256:' + 'c'.repeat(64)
const emptyScope = { projectId: A, nodeId: 'shape:p1-test', kind: 'chat' } as const
const sentinel = {
  flow: 'QA_FLOW_BODY',
  a: 'QA_PI_A_BODY',
  b: 'QA_PI_B_BODY',
  resource: 'QA_LOCAL_RESOURCE'
}
const dbs: Database.Database[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const db of dbs.splice(0)) db.close()
})

function packageWith(id: string, instructions: string, version = '1'): SkillPackage {
  return {
    schemaVersion: 1,
    id,
    version,
    name: '分镜复核',
    description: 'P1 synthetic fixture',
    instructions,
    requiredTools: [],
    resources: { 'examples.md': sentinel.resource }
  }
}
const pinOf = (
  source: SkillCatalogPin['source'],
  { id, version, contentHash }: { id: string; version: string; contentHash: string }
): SkillCatalogPin => ({ source, id, version, contentHash })

function project(id: string): ProjectFile {
  return {
    version: 1,
    meta: { id, name: 'P1 QA', createdAt: 0, updatedAt: 0, graphVersion: 1 },
    nodes: [],
    groups: [],
    edges: [],
    tldrawSnapshot: { store: {} }
  }
}

function fixture() {
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  for (const id of [A, B, INACTIVE])
    db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
      id,
      'P1 QA'
    )
  const active = new Set([A, B])
  const isActive = vi.fn((id: string) => active.has(id))
  const catalogue = new SkillCatalogStore(db, isActive)
  const flow = new FlowSkillStore(db)
  const pi = new PiCapabilityStore(db)
  const confirm = vi.fn(async () => true)
  const broker = new PiCapabilityService(db, {
    isActive: (target) => isActive(target.projectId),
    confirm
  })
  const network = vi.fn(() => {
    throw new Error('This acceptance fixture must not access the network')
  })
  vi.stubGlobal('fetch', network)
  const installPi = (where: string, body: SkillPackage, trusted = false) => {
    pi.install(where, body, trusted)
    pi.changeSkill(where, body, true)
    return pi.skill(where, body)
  }
  const strictReadOnly = <T>(run: () => T): T => {
    const prior = db.serialize()
    const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
    const beforeChanges = changes()
    const beforeConfirm = confirm.mock.calls.length
    db.pragma('query_only = ON')
    try {
      return run()
    } finally {
      db.pragma('query_only = OFF')
      expect(changes()).toBe(beforeChanges)
      expect(db.serialize().equals(prior)).toBe(true)
      expect(network).not.toHaveBeenCalled()
      expect(confirm).toHaveBeenCalledTimes(beforeConfirm)
    }
  }
  return { db, active, catalogue, flow, pi, broker, installPi, confirm, network, strictReadOnly }
}

const expected = (pin: SkillCatalogPin, availability: 'ready' | 'disabled' | 'pending-install') =>
  expect.objectContaining({ pin, availability })
const noPrivateCatalogFields = (value: unknown): void => {
  const json = JSON.stringify(value)
  for (const no of [
    ...Object.values(sentinel),
    'instructions',
    'bindings',
    'requiredTools',
    'package_json',
    'grant',
    'secret'
  ])
    expect(json).not.toContain(no)
}

function legacyDefinition(pin: { id: string; version: string; contentHash: string }) {
  const base = (nodeId: string) => ({
    nodeId,
    title: nodeId,
    goal: '整理镜头',
    completion: '交付说明'
  })
  const text = {
    kind: 'capability' as const,
    participation: 'autonomous' as const,
    capability: 'text-pass@1'
  }
  const selector = (nodeId: string, key: string) => ({
    sourceStageKey: key,
    sourcePortId: 'out-text',
    path: 'text',
    required: true,
    consumer: { kind: 'tool', nodeId, targetPortId: 'in-value' }
  })
  const edge = (from: string, to: string, portId = 'in-text') => ({
    from: { nodeId: from, portId: 'out-text' },
    to: { nodeId: to, portId },
    kind: 'data'
  })
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'p1-old-definition',
    name: '旧流程',
    goal: '按已固定的技能完成图',
    entry: 'brief',
    exits: ['sink'],
    nodes: [
      {
        ...base('brief'),
        kind: 'human-task',
        participation: 'human',
        scopedInputs: { budgetBytes: 0, selectors: [] }
      },
      {
        ...base('expert'),
        kind: 'agent',
        participation: 'collaborative',
        decisions: { allowed: ['approve', 'edit', 'reject'] },
        professional: {
          profile: 'professional-v1',
          method: { instructions: '固定旧版方法', skills: [{ ...pin, load: 'required-core' }] },
          outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }],
          approval: 'human'
        },
        tools: [tool],
        modelDefinitionId: 'local-test',
        allowedNodeIds: ['private-tool'],
        scopedInputs: {
          budgetBytes: 1024,
          requestBudgetBytes: 12288,
          selectors: [selector('private-tool', 'brief')]
        }
      },
      { ...base('private-tool'), ...text, toolOf: 'expert' },
      {
        ...base('sink'),
        ...text,
        scopedInputs: { budgetBytes: 1024, selectors: [selector('sink', 'expert')] }
      }
    ],
    edges: [
      edge('brief', 'expert'),
      edge('brief', 'private-tool', 'in-value'),
      edge('expert', 'sink', 'in-value')
    ]
  })
}

describe('P1 independent read-only Skill catalogue acceptance', () => {
  it('source is mandatory, the pin is exact, and the caller cannot inject project or permission fields', () => {
    const valid = { source: 'flow', id: 'planning', version: '1', contentHash: validHash }
    expect(SkillCatalogPinSchema.parse(valid)).toEqual(valid)
    for (const bad of [
      { ...valid, source: undefined },
      { ...valid, source: 'auto' },
      { ...valid, contentHash: 'no-digest' },
      { ...valid, projectId: B },
      { ...valid, installed: true },
      { ...valid, authorized: true }
    ]) {
      expect(SkillCatalogPinSchema.safeParse(bad).success).toBe(false)
    }
  })

  it('separates same id/version in both sources and across projects; lists, resolves, and asserts active state read-only', () => {
    const f = fixture()
    const global = pinOf('flow', f.flow.import(packageWith('shot', sentinel.flow)))
    const a = pinOf('pi', f.installPi(A, packageWith('shot', sentinel.a)))
    const b = pinOf('pi', f.installPi(B, packageWith('shot', sentinel.b)))
    expect(new Set([global.contentHash, a.contentHash, b.contentHash]).size).toBe(3)
    const separate = pinOf('pi', f.installPi(A, packageWith('qa-a-only', sentinel.a)))
    f.installPi(INACTIVE, packageWith('qa-closed-only', sentinel.b))
    f.strictReadOnly(() => {
      const left = f.catalogue.list(A)
      const right = f.catalogue.list(B)
      expect(left.errors).toEqual([])
      expect(right.errors).toEqual([])
      expect(left.skills).toEqual(
        expect.arrayContaining([
          expected(global, 'ready'),
          expected(a, 'ready'),
          expected(separate, 'ready')
        ])
      )
      expect(right.skills).toEqual(
        expect.arrayContaining([expected(global, 'ready'), expected(b, 'ready')])
      )
      expect(left.skills.map((item) => item.pin)).not.toContainEqual(b)
      expect(right.skills.map((item) => item.pin)).not.toContainEqual(separate)
      expect(f.catalogue.resolvePin(A, a)).toMatchObject({
        pin: a,
        name: '分镜复核',
        resourceCount: 1
      })
      expect(f.catalogue.resolvePin(B, global)).toMatchObject({ pin: global })
      expect(() => f.catalogue.resolvePin(B, a)).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PIN_MISMATCH' })
      )
      expect(() => f.catalogue.resolvePin(B, separate)).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PIN_MISSING' })
      )
      expect(() => f.catalogue.resolvePin(INACTIVE, global)).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PROJECT_INACTIVE' })
      )
      expect(() => f.catalogue.list(INACTIVE)).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PROJECT_INACTIVE' })
      )
      f.active.delete(A)
      expect(() => f.catalogue.resolvePin(A, a)).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PROJECT_INACTIVE' })
      )
      noPrivateCatalogFields({ left, right, selected: f.catalogue.resolvePin(B, b) })
    })
  })

  it('identical digests do not collapse source identity or transfer the real Pi grant across node, project, or kind', async () => {
    const f = fixture()
    const body = packageWith('same-digest', sentinel.flow)
    const flow = pinOf('flow', f.flow.import(body))
    const a = pinOf('pi', f.installPi(A, body))
    const b = pinOf('pi', f.installPi(B, body))
    expect([a.contentHash, b.contentHash]).toEqual([flow.contentHash, flow.contentHash])
    const ref = { id: a.id, version: a.version, contentHash: a.contentHash }
    const binding = { skills: [ref], tools: [] }
    const run = { ...emptyScope, runId: 'p1-same-content', signal: new AbortController().signal }
    f.strictReadOnly(() => {
      const result = f.catalogue.list(A)
      expect(result.skills.filter((row) => row.pin.id === body.id).map((row) => row.pin)).toEqual(
        expect.arrayContaining([flow, a])
      )
      expect(result.skills.filter((row) => row.pin.id === body.id)).toHaveLength(2)
      expect(f.catalogue.resolvePin(A, a)).toMatchObject({ pin: a, installed: true })
      expect(f.catalogue.resolvePin(A, flow)).toMatchObject({ pin: flow })
      expect(f.pi.grant(emptyScope)).toBeUndefined()
      noPrivateCatalogFields(result)
    })
    await expect(f.broker.openNodeTools(run, binding)).rejects.toMatchObject({
      code: 'PI_NOT_GRANTED'
    })
    await f.broker.dispatch({ ...emptyScope, action: 'grant', binding })
    const revision = f.pi.grant(emptyScope)?.revision
    const explicit = await f.broker.openNodeTools(run, binding)
    expect(explicit.instructions).toContain(sentinel.flow)
    await explicit.close()
    await expect(f.broker.openNodeTools({ ...run, projectId: B }, binding)).rejects.toMatchObject({
      code: 'PI_NOT_GRANTED'
    })
    await expect(
      f.broker.openNodeTools({ ...run, nodeId: 'shape:second' }, binding)
    ).rejects.toMatchObject({ code: 'PI_NOT_GRANTED' })
    await expect(
      f.broker.openNodeTools({ ...run, kind: 'ai-process' }, binding)
    ).rejects.toMatchObject({ code: 'PI_NOT_GRANTED' })
    f.strictReadOnly(() => {
      noPrivateCatalogFields(f.catalogue.list(A))
      expect(f.pi.grant(emptyScope)?.revision).toBe(revision)
      expect(f.pi.grant({ ...emptyScope, projectId: B })).toBeUndefined()
    })
  })

  it('a genuinely trusted imported candidate remains not ready until install and still has zero use grants after install', async () => {
    const f = fixture()
    const added = await f.broker.dispatch({
      ...emptyScope,
      action: 'install-skill',
      trusted: true,
      entries: [
        { path: 'SKILL.md', content: '---\nname: P1 candidate\nversion: 1\n---\n' + sentinel.a },
        { path: 'references/setup.txt', content: sentinel.resource }
      ]
    })
    const { id, version, contentHash } = added.skills[0]
    await f.broker.dispatch({ ...emptyScope, action: 'enable-skill', id, version, enabled: true })
    const pin = pinOf('pi', { id, version, contentHash })
    const ref = { id, version, contentHash }
    f.strictReadOnly(() => {
      expect(f.catalogue.resolvePin(A, pin)).toMatchObject({
        pin,
        installed: false,
        enabled: true,
        availability: 'pending-install'
      })
      expect(f.catalogue.list(A).skills).toContainEqual(expected(pin, 'pending-install'))
      expect(f.pi.grant(emptyScope)).toBeUndefined()
      noPrivateCatalogFields(f.catalogue.list(A))
    })
    await f.broker.dispatch({ ...emptyScope, action: 'install-approved', id, version })
    f.strictReadOnly(() => {
      expect(f.catalogue.resolvePin(A, pin)).toMatchObject({
        pin,
        installed: true,
        availability: 'ready'
      })
      expect(f.pi.grant(emptyScope)).toBeUndefined()
    })
    await expect(
      f.broker.openNodeTools(
        {
          ...emptyScope,
          runId: 'p1-no-read-before-binding',
          signal: new AbortController().signal
        },
        { skills: [ref], tools: [] }
      )
    ).rejects.toMatchObject({ code: 'PI_NOT_GRANTED' })
  })

  it('disabled exact matches are not ready, wrong digest/version fails, and a same-hash sibling never substitutes', () => {
    const f = fixture()
    const same = packageWith('shared', sentinel.flow)
    const flow = pinOf('flow', f.flow.import(same))
    const pi = pinOf('pi', f.installPi(A, same))
    const second = pinOf('pi', f.installPi(A, packageWith('shared', sentinel.a, '2')))
    const flowOnly = pinOf('flow', f.flow.import(packageWith('flow-only', sentinel.flow)))
    const piOnly = pinOf('pi', f.installPi(A, packageWith('pi-only', sentinel.a)))
    f.flow.setEnabled(flow.id, flow.version, false)
    f.pi.changeSkill(A, pi, false)
    f.strictReadOnly(() => {
      expect(f.catalogue.resolvePin(A, flow)).toMatchObject({
        pin: flow,
        enabled: false,
        availability: 'disabled'
      })
      expect(f.catalogue.resolvePin(A, pi)).toMatchObject({
        pin: pi,
        enabled: false,
        availability: 'disabled'
      })
      expect(f.catalogue.resolvePin(A, second)).toMatchObject({
        pin: second,
        availability: 'ready'
      })
      expect(() => f.catalogue.resolvePin(A, { ...flowOnly, source: 'pi' })).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PIN_MISSING' })
      )
      expect(() => f.catalogue.resolvePin(A, { ...piOnly, source: 'flow' })).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PIN_MISSING' })
      )
      expect(() => f.catalogue.resolvePin(A, { ...pi, contentHash: second.contentHash })).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PIN_MISMATCH' })
      )
      expect(() => f.catalogue.resolvePin(A, { ...pi, version: '3' })).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_PIN_MISSING' })
      )
      expect(() =>
        f.catalogue.resolvePin(A, { ...pi, source: undefined } as unknown as SkillCatalogPin)
      ).toThrow(expect.objectContaining({ code: 'SKILL_CATALOG_INVALID' }))
    })
  })

  it.each(['flow', 'pi'] as const)(
    'quarantines only the corrupt %s source and refuses exact lookup without fallback',
    (bad) => {
      const f = fixture()
      const same = packageWith('same', sentinel.flow)
      const flow = pinOf('flow', f.flow.import(same))
      const pi = pinOf('pi', f.installPi(A, same))
      f.flow.import(packageWith('valid-flow', sentinel.flow))
      f.installPi(A, packageWith('valid-pi', sentinel.a))
      if (bad === 'flow')
        f.db
          .prepare('UPDATE flow_skill_versions SET body_json=? WHERE skill_id=?')
          .run('{"id":"damaged"}', flow.id)
      else
        f.db
          .prepare('UPDATE pi_skills SET package_json=? WHERE project_id=? AND id=?')
          .run('{"id":"damaged"}', A, pi.id)
      f.strictReadOnly(() => {
        const got = f.catalogue.list(A)
        expect(got.errors).toEqual([{ source: bad, errorCode: 'SKILL_CATALOG_SOURCE_CORRUPT' }])
        expect(got.skills.every((row) => row.pin.source !== bad)).toBe(true)
        expect(got.skills).toHaveLength(2)
        expect(f.catalogue.resolvePin(A, bad === 'flow' ? pi : flow)).toMatchObject({
          availability: 'ready'
        })
        expect(() => f.catalogue.resolvePin(A, bad === 'flow' ? flow : pi)).toThrow(
          expect.objectContaining({ code: 'SKILL_CATALOG_SOURCE_CORRUPT' })
        )
      })
    }
  )

  it('does not trust a body with matching recomputed digest but an invalid Skill shape', () => {
    const f = fixture()
    const pi = pinOf('pi', f.installPi(A, packageWith('recomputed', sentinel.a)))
    const malformed = {
      ...packageWith(pi.id, sentinel.a),
      name: '',
      resources: { 'examples.md': 123 }
    }
    const badHash = digest(malformed)
    f.db
      .prepare('UPDATE pi_skills SET package_json=?,content_hash=? WHERE project_id=? AND id=?')
      .run(canonicalFlowJson(malformed), badHash, A, pi.id)
    f.strictReadOnly(() => {
      expect(f.catalogue.list(A).errors).toContainEqual({
        source: 'pi',
        errorCode: 'SKILL_CATALOG_SOURCE_CORRUPT'
      })
      expect(() => f.catalogue.resolvePin(A, { ...pi, contentHash: badHash })).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_SOURCE_CORRUPT' })
      )
    })
  })

  it('an unreadable Pi table does not fabricate entries, crash the Flow source or change data', () => {
    const f = fixture()
    const flow = pinOf('flow', f.flow.import(packageWith('a', sentinel.flow)))
    const pi = pinOf('pi', f.installPi(A, packageWith('a', sentinel.a)))
    f.db.exec('DROP TABLE pi_skills')
    f.strictReadOnly(() => {
      expect(f.catalogue.list(A)).toMatchObject({
        skills: [expected(flow, 'ready')],
        errors: [{ source: 'pi', errorCode: 'SKILL_CATALOG_SOURCE_UNAVAILABLE' }]
      })
      expect(() => f.catalogue.resolvePin(A, pi)).toThrow(
        expect.objectContaining({ code: 'SKILL_CATALOG_SOURCE_UNAVAILABLE' })
      )
    })
  })

  it('aggregates a stable page with offset and limit without scanning another project into the total', () => {
    const f = fixture()
    for (let index = 1; index <= 4; index++)
      f.flow.import(packageWith('flow-page-' + index, sentinel.flow))
    for (let index = 1; index <= 2; index++)
      f.installPi(A, packageWith('pi-a-page-' + index, sentinel.a))
    for (let index = 1; index <= 3; index++)
      f.installPi(B, packageWith('pi-b-page-' + index, sentinel.b))
    f.strictReadOnly(() => {
      const all = f.catalogue.list(A)
      expect(all?.total).toBe(6)
      expect(f.catalogue.list(B)?.total).toBe(7)
      const pages = [0, 2, 4].map((offset) => f.catalogue.list(A, { offset, limit: 2 }))
      expect(pages.every(({ skills, total }) => skills.length === 2 && total === 6)).toBe(true)
      expect(pages.flatMap(({ skills }) => skills)).toEqual(all.skills)
      const end = f.catalogue.list(A, { offset: 6, limit: 2 })
      expect(end.skills).toEqual([])
      expect(end.total).toBe(6)
    })
  })

  it('leaves legacy method pins, immutable definition rows and retained task snapshots byte-for-byte unchanged', () => {
    const f = fixture()
    const original = f.flow.import(packageWith('legacy-shot', sentinel.flow))
    f.installPi(A, packageWith(original.id, sentinel.a))
    f.installPi(B, packageWith(original.id, sentinel.b))
    const exact = { id: original.id, version: original.version, contentHash: original.contentHash }
    const graph = legacyDefinition(exact)
    const defs = new FlowDefinitionStore(
      f.db,
      (id) => (id === A ? project(id) : null),
      () => buildCapabilityCatalog()
    )
    const def = defs.publishGraph({
      projectId: A,
      definitionId: 'p1-old-definition',
      name: '旧流程',
      graph
    })
    const tasks = new FlowTaskStore(f.db)
    const old = tasks.create(
      {
        runtimeVersion: 1,
        projectId: A,
        agentNodeId: 'shape:p1-expert',
        taskId: 'p1-legacy-wait',
        semanticRevision: validHash,
        config: {
          schemaVersion: 1,
          role: 'specialist',
          interactionMode: 'collaborative',
          modelDefinitionId: 'local-test',
          skills: [{ id: original.id, version: original.version }],
          tools: [tool],
          allowedNodeIds: ['shape:p1-tool'],
          maxSteps: 3,
          relations: []
        },
        goal: '继续已有任务',
        targets: [{ nodeId: 'shape:p1-tool', contractVersion: 1, inputs: [] }],
        traceId: 'p1-trace',
        spanId: 'p1-span'
      },
      [original]
    )
    const thread = agentThread(old.snapshot)
    tasks.wait(thread, 'human')
    const readRows = () => ({
      oldDefinition: f.db
        .prepare('SELECT body_json,content_hash FROM flow_definitions WHERE project_id=?')
        .get(A),
      snapshot: f.db
        .prepare(
          'SELECT snapshot_json,skills_json,wait_revision,state FROM flow_agent_tasks WHERE thread=?'
        )
        .get(thread),
      stored: f.db
        .prepare('SELECT body_json,content_hash FROM flow_skill_versions WHERE skill_id=?')
        .get(original.id)
    })
    const bytes = readRows()
    const oldPinBytes = JSON.stringify(
      graph.nodes.find((row) => row.nodeId === 'expert')!.professional!.method!.skills![0]
    )
    f.strictReadOnly(() => {
      expect(f.catalogue.resolvePin(A, pinOf('flow', exact))).toMatchObject({
        pin: pinOf('flow', exact)
      })
      noPrivateCatalogFields(f.catalogue.list(A))
      noPrivateCatalogFields(f.catalogue.list(B))
      const reopened = defs.getGraph(A, def.definitionId, def.version)
      expect(reopened?.contentHash).toBe(def.contentHash)
      const method = reopened?.graph.nodes.find((row) => row.nodeId === 'expert')?.professional
      expect(JSON.stringify(method?.method?.skills?.[0])).toBe(oldPinBytes)
      expect(resolveProfessionalMethod(f.flow, method, [tool]).methodInstructions).toContain(
        sentinel.flow
      )
      expect(resolveProfessionalMethod(f.flow, method, [tool]).methodInstructions).not.toContain(
        sentinel.a
      )
      expect(tasks.read(thread)).toMatchObject({
        snapshot: old.snapshot,
        skills: [original],
        state: 'waiting',
        waitRevision: 1
      })
      expect(readRows()).toEqual(bytes)
      expect(f.pi.grant(emptyScope)).toBeUndefined()
    })
  })
})
