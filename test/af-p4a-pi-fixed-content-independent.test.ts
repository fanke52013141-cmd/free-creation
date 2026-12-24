// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerResponse } from 'node:http'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import {
  FlowPiSkillMethodSchema,
  type FlowPiSkillGrantScope,
  type FlowPiSkillMethod
} from '../src/shared/agent-flow/flow-pi-skill'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'
import type { SkillPackage } from '../src/shared/agent-flow/runtime-contracts'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import { FlowPiSkillGrantStore, savedFlowPiSkillScope } from '../src/main/agent-flow/flow-pi-skills'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import { digest } from '../src/main/pi-capabilities/errors'
import { createCatalogScopedAgentChatTransport } from '../src/main/agent-flow/catalog-agent-transport'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import {
  guardFlowPiRecipientFetch,
  readFlowPiRecipient
} from '../src/main/model-host/flow-pi-recipient'
import {
  readFlowToolModelCredential,
  resolveFlowToolModelBinding
} from '../src/main/model-host/flow-model-binding'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import {
  agent,
  allowed,
  internal,
  mount,
  projectId,
  scopedGraph,
  sendTool,
  shapeId,
  sink,
  useNodeFetchAbortSignals
} from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)

// Native SQLite + real OpenAI-compatible SDK/HTTP on an isolated loopback and the production Flow
// host/renderer execution bridge. No actual third-party Skill, credentials, provider, or live tools.
const OLD = 'P4A_ONLY_LEGACY_FLOW_CORE_纸鸢'
const PI = 'P4A_FIXED_PI_CORE_镜头🎬'
const OTHER = 'P4A_FOREIGN_PROJECT_CORE'
const NEWER = 'P4A_NEWER_VERSION_MUST_NOT_FALL_BACK'
const ALLOWED = 'P4A_EXPLICIT_RUBRIC_🧭'
const UNSELECTED = 'P4A_PRIVATE_UNSELECTED_RESOURCE_SMALL'
const SECOND = 'P4A_PRIVATE_UNSELECTED_RESOURCE_OTHER'
const EXACT = 'references/rubric.md'
const HIDDEN = 'references/private.md'
const OTHER_PROJECT = 'p4a-sibling-project'
const THIS_STAGE = shapeId(agent)
const METHOD = '仅按本轮固定的资质与批准范围整理内容。'
const PACKAGE_ID = 'p4a-shot-method'

function pkg(
  instructions: string,
  version = '1',
  resources: Record<string, string> = {}
): SkillPackage {
  return {
    schemaVersion: 1,
    id: PACKAGE_ID,
    name: '分镜独立测试',
    version,
    description: 'Synthetic inert QA content',
    instructions,
    resources,
    requiredTools: []
  }
}
const skill = pkg(PI, '1', {
  [EXACT]: ALLOWED,
  [HIDDEN]: UNSELECTED,
  'assets/lighting.txt': SECOND
})
const legacy = pkg(OLD, '1', { 'legacy.md': 'P4A_LEGACY_RESOURCE_NOT_NEEDED' })
const selected = {
  source: 'pi',
  id: skill.id,
  version: skill.version,
  contentHash: digest(skill)
} as const

function declaration(resources?: string[], pin = selected): FlowPiSkillMethod {
  return {
    protocol: 'pi-fixed-content-v1',
    bindings: [{ pin, ...(resources ? { resources } : {}) }]
  }
}
function graphWith(
  pi?: FlowPiSkillMethod,
  legacyPin?: { id: string; version: string; contentHash: string },
  collaborative = false
) {
  const graph = scopedGraph()
  return FlowGraphSchema.parse({
    ...graph,
    graphId: 'p4a-qa-pinned',
    name: 'P4a isolated Skill adoption',
    nodes: graph.nodes.map((node) =>
      node.nodeId !== agent
        ? node
        : {
            ...node,
            ...(collaborative
              ? {
                  participation: 'collaborative',
                  decisions: { allowed: ['approve', 'edit', 'reject', 'respond'] }
                }
              : {}),
            professional: {
              profile: 'professional-v1',
              method: {
                instructions: METHOD,
                ...(legacyPin
                  ? {
                      skills: [
                        {
                          id: legacyPin.id,
                          version: legacyPin.version,
                          contentHash: legacyPin.contentHash,
                          load: 'required-core'
                        }
                      ]
                    }
                  : {})
              },
              outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }]
            },
            ...(pi ? { piSkillMethod: pi } : {})
          }
    )
  })
}
type Mounted = Awaited<ReturnType<typeof mount>>
const CONNECTION = 'p4a-catalog-connection'
const MODEL = 'fixture-local'
const ORIGINAL_MODEL = 'local-qa-upstream-1'
const modelSpec = (modelId = ORIGINAL_MODEL) => ({
  id: MODEL,
  connectionId: CONNECTION,
  modelId,
  name: 'P4a catalog fixture',
  capabilities: [
    {
      operation: 'text.generate' as const,
      asynchronous: false,
      streaming: true,
      acceptedAssetKinds: [],
      producedAssetKinds: [],
      controls: {}
    }
  ]
})
function confirmKnownToolCapability(host: SqliteModelHost) {
  const witnessed = host.getAgentToolCallingRevisions(CONNECTION, MODEL)!
  host.saveAgentToolCallingValidation({
    connectionId: CONNECTION,
    modelDefinitionId: MODEL,
    snapshot: { status: 'verified', message: 'Synthetic qualification of this exact binding' },
    expectedConnectionRevision: witnessed.connectionRevision,
    expectedModelRevision: witnessed.modelRevision
  })
}
async function sdk(
  host: SqliteModelHost,
  assets: ConstructorParameters<typeof AgentSdkModel>[2],
  taskId: string,
  finalFetch: typeof fetch
) {
  const binding = await resolveFlowToolModelBinding(host, MODEL, {}, 'dispatch')
  const { definition, connection } = binding
  const secret = await readFlowToolModelCredential(host, binding)
  const paired = createCatalogScopedAgentChatTransport(
    {
      connectionId: connection.id,
      baseURL: connection.baseUrl,
      modelId: definition.modelId,
      apiKey: secret ?? undefined,
      headers: connection.headers
    },
    finalFetch
  )
  return new AgentSdkModel(
    paired.model,
    projectId,
    assets,
    { traceId: 'p4a-sdk', taskId },
    undefined,
    paired
  )
}

type PackState = 'ready' | 'uninstalled' | 'disabled' | 'foreign-only' | 'requires-tools'
async function fixture(
  options: {
    method?: FlowPiSkillMethod | null
    state?: PackState
    usingLegacy?: boolean
    collaborative?: boolean
    respond?: NonNullable<Parameters<typeof mount>[1]>['respond']
    beforeGuard?: (ordinal: number) => void | Promise<void>
  } = {}
) {
  const old = options.usingLegacy
    ? { id: legacy.id, version: legacy.version, contentHash: digest(legacy) }
    : undefined
  const method = options.method === null ? undefined : (options.method ?? declaration())
  const graph = graphWith(method, old, options.collaborative)
  const network: string[] = []
  const finalFetch: typeof fetch = async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    network.push(target.href)
    if (target.origin !== new URL(f.url).origin || target.pathname !== '/v1/chat/completions')
      throw new Error('The isolated fixture only allows its explicitly registered loopback path')
    return fetch(input, init)
  }
  let guardChecks = 0
  const f = await mount(graph, {
    respond: options.respond,
    scopedModel: (_url, assets, taskId, dispatch) => {
      const beforeGuard = options.beforeGuard
      if (!dispatch || !beforeGuard) return sdk(catalog, assets, taskId, finalFetch)
      const guarded = guardFlowPiRecipientFetch(
        f.db,
        MODEL,
        dispatch.pin.recipientFingerprint,
        finalFetch,
        dispatch.assertCurrent
      )
      return sdk(catalog, assets, taskId, async (input, init) => {
        // This runs after real SDK serialization and provider policy, before its final
        // guarded transport. The authorization assertion itself is the real desktop host callback.
        await beforeGuard(++guardChecks)
        return guarded(input, init)
      })
    }
  })
  const catalog = new SqliteModelHost(f.db)
  const saveConnection = (url = f.url, headers: Record<string, string> = {}) =>
    catalog.saveConnection({
      id: CONNECTION,
      name: 'P4a catalog fixture',
      protocol: 'openai-compatible',
      baseUrl: url,
      headers
    })
  await saveConnection()
  catalog.saveModel(modelSpec())
  confirmKnownToolCapability(catalog)
  f.db
    .prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)')
    .run(OTHER_PROJECT, 'P4a foreign mirror fixture')
  const flow = new FlowSkillStore(f.db)
  const oldPin = flow.import(legacy)
  if (old) expect(oldPin.contentHash).toBe(old.contentHash)
  const pi = new PiCapabilityStore(f.db)
  const install = (project: string, raw: SkillPackage, enabled = true, trustOnly = false) => {
    pi.install(project, raw, trustOnly)
    if (enabled) pi.changeSkill(project, raw, true)
    return pi.skill(project, raw)
  }
  const mirror = pkg(OTHER, '1', { [EXACT]: 'FOREIGN_RESOURCE_CANARY' })
  install(OTHER_PROJECT, mirror)
  install(OTHER_PROJECT, pkg(OTHER, '2'))
  install(projectId, pkg(NEWER, '2'))
  const state = options.state ?? 'ready'
  if (state !== 'foreign-only') {
    const body =
      state === 'requires-tools'
        ? { ...skill, requiredTools: [{ id: 'external.example', version: '1' }] }
        : skill
    install(projectId, body, state !== 'disabled', state === 'uninstalled')
  }
  const scope: FlowPiSkillGrantScope = { projectId, coordinatorNodeId: f.root, nodeId: THIS_STAGE }
  return { f, graph, scope, pi, flow, oldPin, install, catalog, saveConnection, network }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

// The data-plane tests seed consent through the real DAO's confirmed path. This is
// not a native confirmation test; no fake button or boolean is production authority.
function grantStore(h: Fixture): FlowPiSkillGrantStore {
  return new FlowPiSkillGrantStore(h.f.db)
}
function permitted(h: Fixture, scope = h.scope) {
  const store = grantStore(h)
  return store.saveConfirmed(savedFlowPiSkillScope(h.f.file(), scope), store.revision(scope))
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect(error).toMatchObject({ code })
    return
  }
  throw new Error('Expected denial ' + code)
}

function payloadReads(f: Mounted) {
  const logs: string[] = []
  const original = f.db.prepare.bind(f.db)
  const watch = vi.spyOn(f.db, 'prepare').mockImplementation((source) => {
    const sql = source.toLowerCase().replace(/\s+/g, ' ')
    if (
      /select .* from pi_skills\b/.test(sql) &&
      (sql.includes('package_json') || sql.includes('select *'))
    )
      logs.push(sql)
    return original(source)
  })
  return { logs, restore: () => watch.mockRestore() }
}

function observedToolNames(f: Mounted): string[][] {
  return f.requests.map(({ raw }) => {
    const tools = (JSON.parse(raw) as { tools: Array<{ function: { name: string } }> }).tools
    return (tools ?? []).map(({ function: entry }) => entry.name).sort()
  })
}

function snapshot(f: Mounted) {
  const rows = f.db
    .prepare('SELECT snapshot_json FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=?')
    .all(projectId, THIS_STAGE) as { snapshot_json: string }[]
  return rows.map(({ snapshot_json }) => JSON.parse(snapshot_json))
}

async function advancingSource(h: Fixture, requestId?: string) {
  try {
    const reply = await h.f.submit(undefined, requestId)
    return { state: reply.task.state, code: reply.task.code, reply }
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error)) throw error
    return { state: 'rejected', code: error.code, reply: undefined }
  }
}

describe('P4a independent exact project Skill admission and actual model transport', () => {
  it('uses an explicit Pi-source pin in scoped professional Agent only, rejects scope/tools shortcuts', () => {
    const good = declaration([EXACT])
    expect(FlowPiSkillMethodSchema.parse(good)).toEqual(good)
    for (const bad of [
      { ...good, protocol: 'automatic' },
      { ...good, grant: true },
      { ...good, bindings: [{ ...good.bindings[0], tools: ['network'] }] },
      { ...good, bindings: [{ ...good.bindings[0], pin: { ...selected, source: 'flow' } }] },
      { ...good, bindings: [{ ...good.bindings[0], resources: [EXACT, EXACT] }] },
      { ...good, bindings: [{ ...good.bindings[0], resources: ['unknown.bin'] }] },
      { ...good, bindings: [{ ...good.bindings[0], pin: { ...selected, projectId } }] }
    ])
      expect(FlowPiSkillMethodSchema.safeParse(bad).success).toBe(false)
    const yes = graphWith(good)
    expect(FlowGraphSchema.safeParse({ ...yes, inputProtocol: undefined }).success).toBe(false)
    const attachedToTool = {
      ...yes,
      nodes: yes.nodes.map((node) =>
        node.nodeId === internal ? { ...node, piSkillMethod: good } : node
      )
    }
    expect(FlowGraphSchema.safeParse(attachedToTool).success).toBe(false)
  })

  it('without explicit Flow authorization, installed and enabled + a matching old Pi node binding load zero bodies and send zero requests', async () => {
    const h = await fixture()
    h.pi.replaceGrant(
      { projectId, nodeId: THIS_STAGE, kind: 'chat' },
      {
        skills: [{ id: selected.id, version: selected.version, contentHash: selected.contentHash }],
        tools: []
      },
      []
    )
    const watch = payloadReads(h.f)
    try {
      const result = await advancingSource(h)
      expect(result.code).toBe('FLOW_PI_SKILL_NOT_AUTHORIZED')
      expect(h.f.requests).toHaveLength(0)
      expect(watch.logs).toHaveLength(0)
      expect(h.f.observed.some(({ grant }) => grant.command.targetNodeId === shapeId(sink))).toBe(
        false
      )
    } finally {
      watch.restore()
    }
  })

  it('actual accepted Flow receives only exact Pi core, no resources by default or additional tool permissions', async () => {
    const h = await fixture()
    const approved = permitted(h)
    expect(grantStore(h).authorized(savedFlowPiSkillScope(h.f.file(), h.scope))).toEqual(approved)
    expect((await advancingSource(h)).state).toBe('completed')
    expect(h.f.requests).toHaveLength(2)
    expect(h.network).toHaveLength(2)
    for (const { raw, payload } of h.f.requests) {
      expect(payload.methodInstructions).toEqual(expect.stringContaining(PI))
      expect(raw.split(PI)).toHaveLength(2)
      for (const secret of [
        OLD,
        NEWER,
        OTHER,
        ALLOWED,
        UNSELECTED,
        SECOND,
        'pi_read_resource',
        'mcp_',
        'grantRevision'
      ])
        expect(raw).not.toContain(secret)
    }
    const shapes = h.f.observed.map(({ grant }) => grant.command.targetNodeId)
    expect(shapes.filter((value) => value === shapeId(sink))).toHaveLength(1)
    expect(snapshot(h.f).every((s) => Boolean(s.piSkillTaskPin))).toBe(true)
    for (const privateText of [PI, ALLOWED, UNSELECTED, SECOND])
      expect.soft(JSON.stringify(snapshot(h.f))).not.toContain(privateText)
  })

  it('one approved resource is exactly the only additional body, while tools and legacy output remain unchanged', async () => {
    const h = await fixture({ method: declaration([EXACT]) })
    await permitted(h)
    expect((await advancingSource(h)).state).toBe('completed')
    expect(h.f.requests).toHaveLength(2)
    for (const { raw, payload } of h.f.requests) {
      expect(payload.methodInstructions).toEqual(expect.stringContaining(ALLOWED))
      expect(raw).not.toContain(UNSELECTED)
      expect(raw).not.toContain(SECOND)
      expect(raw).not.toContain('pi_read_resource')
      expect(raw).not.toContain('mcp_')
    }
    const carried = h.f.observed.find(
      ({ grant }) => grant.command.targetNodeId === shapeId(internal)
    )!
    const hostSnapshot = JSON.stringify(snapshot(h.f))
    const command = JSON.stringify(carried.grant.command)
    const approvals = JSON.stringify(h.f.db.prepare('SELECT * FROM flow_pi_skill_grants').all())
    for (const privateText of [PI, ALLOWED, UNSELECTED, SECOND]) {
      expect.soft(command).not.toContain(privateText)
      expect.soft(hostSnapshot).not.toContain(privateText)
      expect.soft(approvals).not.toContain(privateText)
    }
    const control = await fixture({ method: null, usingLegacy: true })
    expect((await advancingSource(control)).state).toBe('completed')
    expect(observedToolNames(h.f)).toEqual(observedToolNames(control.f))
    expect(control.f.requests.every(({ raw }) => raw.includes(OLD) && !raw.includes(PI))).toBe(true)
    expect(control.f.requests[0].payload.fixedInputs).toMatchObject([
      { value: { kind: 'text', text: allowed } }
    ])
    expect(snapshot(control.f).every((s) => !Object.hasOwn(s, 'piSkillTaskPin'))).toBe(true)
  })

  it.each(['uninstalled', 'disabled', 'foreign-only'] as const)(
    '%s never falls back to same name, another source or a newer Pi version',
    async (state) => {
      const h = await fixture({ state })
      expectCode(() => permitted(h), 'FLOW_PI_SKILL_NOT_AVAILABLE')
      const result = await advancingSource(h)
      expect(result.code).toMatch(/^FLOW_PI_SKILL_(NOT_AUTHORIZED|NOT_AVAILABLE)$/)
      expect(h.f.requests).toHaveLength(0)
    }
  )

  it.each(['hash', 'version', 'resource', 'forbidden-tool'] as const)(
    'a declared %s mismatch does not grant authority or trigger any model call',
    async (cause) => {
      const mismatched =
        cause === 'hash'
          ? { ...selected, contentHash: 'sha256:' + '9'.repeat(64) }
          : cause === 'version'
            ? { ...selected, version: 'not-installed-version' }
            : cause === 'forbidden-tool'
              ? {
                  ...selected,
                  contentHash: digest({
                    ...skill,
                    requiredTools: [{ id: 'external.example', version: '1' }]
                  })
                }
              : selected
      const h = await fixture({
        method: declaration(
          cause === 'resource' ? ['references/absent.md'] : undefined,
          mismatched
        ),
        state: cause === 'forbidden-tool' ? 'requires-tools' : 'ready'
      })
      const code =
        cause === 'resource'
          ? 'FLOW_PI_SKILL_RESOURCE_MISSING'
          : cause === 'forbidden-tool'
            ? 'FLOW_PI_SKILL_UNSUPPORTED'
            : 'FLOW_PI_SKILL_NOT_AVAILABLE'
      expectCode(() => permitted(h), code)
      expect(h.f.requests).toHaveLength(0)
    }
  )

  it('other project and other coordinator attempts cannot create this stage authority', async () => {
    const h = await fixture()
    const watch = payloadReads(h.f)
    try {
      expectCode(
        () =>
          permitted(h, {
            ...h.scope,
            projectId: OTHER_PROJECT
          }),
        'FLOW_PI_SKILL_SCOPE_INVALID'
      )
      expectCode(
        () =>
          permitted(h, {
            ...h.scope,
            coordinatorNodeId: 'shape:p4a-different-coordinator'
          }),
        'FLOW_PI_SKILL_SCOPE_INVALID'
      )
      expect(watch.logs).toHaveLength(0)
    } finally {
      watch.restore()
    }
    expect((await advancingSource(h)).code).toBe('FLOW_PI_SKILL_NOT_AUTHORIZED')
    expect(h.f.requests).toHaveLength(0)
  })

  it('revoke makes an old exact opt-in inert and cannot become an implicit re-approval', async () => {
    const h = await fixture()
    const prior = permitted(h)
    const store = grantStore(h)
    const at = savedFlowPiSkillScope(h.f.file(), h.scope)
    expect(store.authorized(at)).toEqual(prior)
    store.revoke(h.scope)
    expect(store.authorized(at)).toBeUndefined()
    expectCode(() => store.saveConfirmed(at, prior.grantRevision), 'FLOW_PI_SKILL_SCOPE_CHANGED')
    const watch = payloadReads(h.f)
    try {
      const outcome = await advancingSource(h)
      expect(outcome.code).toBe('FLOW_PI_SKILL_NOT_AUTHORIZED')
      expect(watch.logs).toHaveLength(0)
      expect(h.f.requests).toHaveLength(0)
    } finally {
      watch.restore()
    }
  })

  it('publishing opt-in preserves original legacy definition bytes and keeps resources and local grants outside the definition', async () => {
    const h = await fixture({ usingLegacy: true })
    const store = new FlowDefinitionStore(
      h.f.db,
      (id) => (id === projectId ? h.f.file() : null),
      () => buildCapabilityCatalog()
    )
    const prior = graphWith(undefined, h.oldPin)
    const first = store.publishGraph({
      projectId,
      definitionId: 'p4a-legacy-integrity',
      name: 'Legacy',
      graph: prior
    })
    const read = () =>
      h.f.db
        .prepare(
          'SELECT body_json,content_hash FROM flow_definitions WHERE project_id=? AND definition_id=? AND version=1'
        )
        .get(projectId, first.definitionId)
    const bytes = read()
    const next = store.publishGraph({
      projectId,
      definitionId: first.definitionId,
      name: 'P4a draft',
      graph: h.graph
    })
    expect(next.version).toBe(2)
    expect(next.contentHash).not.toBe(first.contentHash)
    expect(store.getGraph(projectId, first.definitionId, 1)).toEqual(first)
    expect(read()).toEqual(bytes)
    expect(JSON.stringify(next)).toContain('pi-fixed-content-v1')
    for (const secret of [PI, ALLOWED, UNSELECTED, 'grantRevision', 'tools_json'])
      expect(JSON.stringify(next)).not.toContain(secret)
  })

  it('changing a declared resource selection never inherits an earlier grant, even under the same pin', async () => {
    const h = await fixture()
    const prior = permitted(h)
    const root = h.f.card(h.f.root)
    const cfg = JSON.parse(root.props.config)
    const row = cfg.graph.nodes.find(({ nodeId }: { nodeId: string }) => nodeId === THIS_STAGE)
    expect(row).toBeDefined()
    row.piSkillMethod = declaration([EXACT])
    root.props.config = JSON.stringify(cfg)
    const store = grantStore(h)
    expect(store.revision(h.scope)).toBe(prior.grantRevision)
    expect(store.authorized(savedFlowPiSkillScope(h.f.file(), h.scope))).toBeUndefined()
    const watch = payloadReads(h.f)
    try {
      expect((await advancingSource(h)).code).toBe('FLOW_PI_SKILL_NOT_AUTHORIZED')
      expect(watch.logs).toHaveLength(0)
      expect(h.f.requests).toHaveLength(0)
    } finally {
      watch.restore()
    }
  })

  it('disable purges only matching grant; enabling an installed pin again does not restore yesterday’s authority', async () => {
    const h = await fixture()
    permitted(h)
    h.pi.changeSkill(projectId, { id: skill.id, version: skill.version }, false)
    expect(grantStore(h).revision(h.scope)).toBeUndefined()
    h.pi.changeSkill(projectId, { id: skill.id, version: skill.version }, true)
    expect(grantStore(h).revision(h.scope)).toBeUndefined()
    const watch = payloadReads(h.f)
    try {
      expect((await advancingSource(h)).code).toBe('FLOW_PI_SKILL_NOT_AUTHORIZED')
      expect(watch.logs).toHaveLength(0)
      expect(h.f.requests).toHaveLength(0)
    } finally {
      watch.restore()
    }
  })

  it('identical ID/version/hash available in the legacy store cannot stand in for missing Pi installation', async () => {
    const same = { ...pkg('P4A_SAME_BYTE_CONTROL'), id: 'p4a-identical-across-stores' }
    const pin = {
      source: 'pi',
      id: same.id,
      version: same.version,
      contentHash: digest(same)
    } as const
    const h = await fixture({ method: declaration(undefined, pin) })
    expect(h.flow.import(same).contentHash).toBe(pin.contentHash)
    const watch = payloadReads(h.f)
    try {
      expectCode(() => permitted(h), 'FLOW_PI_SKILL_NOT_AVAILABLE')
      expect(watch.logs).toHaveLength(0)
      expect(h.f.requests).toHaveLength(0)
    } finally {
      watch.restore()
    }
  })

  it('another correctly authorized project with identical saved shapes and package bytes never pays for this one', async () => {
    const h = await fixture({ state: 'foreign-only' })
    // Different id/version on each seed first, then share the same package with both projects.
    const same = { ...skill, id: 'p4a-cross-project-exact-pin' }
    const pin = {
      source: 'pi',
      id: same.id,
      version: same.version,
      contentHash: digest(same)
    } as const
    h.install(projectId, same)
    h.install(OTHER_PROJECT, same)
    const root = h.f.card(h.f.root)
    const config = JSON.parse(root.props.config)
    const specialist = config.graph.nodes.find(
      ({ nodeId }: { nodeId: string }) => nodeId === THIS_STAGE
    )
    specialist.piSkillMethod = declaration(undefined, pin)
    root.props.config = JSON.stringify(config)
    const inA = h.f.file()
    const inB = { ...inA, meta: { ...inA.meta, id: OTHER_PROJECT } }
    const foreign = { ...h.scope, projectId: OTHER_PROJECT }
    const store = grantStore(h)
    store.saveConfirmed(savedFlowPiSkillScope(inB, foreign))
    expect(store.authorized(savedFlowPiSkillScope(inB, foreign))).toBeDefined()
    expect(store.authorized(savedFlowPiSkillScope(inA, h.scope))).toBeUndefined()
    const watch = payloadReads(h.f)
    try {
      expect((await advancingSource(h)).code).toBe('FLOW_PI_SKILL_NOT_AUTHORIZED')
      expect(watch.logs).toHaveLength(0)
      expect(h.f.requests).toHaveLength(0)
    } finally {
      watch.restore()
    }
  })

  it('malformed restored package bytes fail closed; integrity read is not a model disclosure', async () => {
    const h = await fixture()
    permitted(h)
    // Fault-injection in this synthetic database only: isolate integrity failure from a missing pin.
    h.f.db
      .prepare('UPDATE pi_skills SET package_json=? WHERE project_id=? AND id=? AND version=?')
      .run('null', projectId, skill.id, skill.version)
    const watch = payloadReads(h.f)
    try {
      expect((await advancingSource(h)).code).toBe('FLOW_PI_SKILL_NOT_AVAILABLE')
      expect(watch.logs.length).toBeGreaterThan(0)
      expect(h.f.requests).toHaveLength(0)
      expect(h.f.observed.some(({ grant }) => grant.command.targetNodeId === shapeId(sink))).toBe(
        false
      )
    } finally {
      watch.restore()
    }
  })

  it('the granted fixed content is for the specialist model only; actual scoped discussion sends none of it', async () => {
    const wire: Array<{ action: string; body: string }> = []
    const h = await fixture({
      method: declaration([EXACT]),
      collaborative: true,
      respond(raw, res, ordinal) {
        const message = typedRequest(raw)
        if (!message.tools) {
          wire.push({ action: 'discussion', body: raw })
          answer(res, ordinal, '仅针对本轮问题回答，不使用未附带文件')
        } else if (message.receipts?.length) {
          wire.push({ action: 'finish', body: raw })
          sendTool(res, 'finish_task', { outputs: message.receipts.at(-1)?.outputRefs }, ordinal)
        } else {
          wire.push({ action: 'execute', body: raw })
          sendTool(res, 'execute_node', { targetNodeId: shapeId(internal) }, ordinal)
        }
      }
    })
    permitted(h)
    expect((await advancingSource(h)).state).toBe('waiting')
    expect(wire.map(({ action }) => action)).toEqual(['execute', 'finish'])
    expect(wire.every(({ body }) => body.includes(PI) && body.includes(ALLOWED))).toBe(true)

    const view = h.f.host.collaboration({ projectId, nodeId: THIS_STAGE })!
    expect(view.task.waitKind).toBe('human')
    expect(view.discussionContext?.state).toBe('ready')
    await h.f.host.cooperate({
      projectId,
      nodeId: THIS_STAGE,
      taskId: view.task.taskId,
      waitRevision: view.task.waitRevision,
      revision: view.revision,
      eventId: 'p4a-minimal-discussion',
      action: 'discuss',
      text: '请核对这项本轮问题'
    })
    expect(wire.map(({ action }) => action)).toEqual(['execute', 'finish', 'discussion'])
    for (const no of [PI, ALLOWED, UNSELECTED, SECOND, 'pi_read_resource', 'mcp_'])
      expect(wire[2].body).not.toContain(no)
    expect(wire[2].body).toContain('请核对这项本轮问题')
    expect(h.f.observed.some(({ grant }) => grant.command.targetNodeId === shapeId(sink))).toBe(
      false
    )
  })

  it('revoking while the first legitimate model request is in flight prevents its later private carrier and second request', async () => {
    let arrived!: () => void, release!: () => void
    const modelEntered = new Promise<void>((resolve) => {
      arrived = resolve
    })
    const unblock = new Promise<void>((resolve) => {
      release = resolve
    })
    const rawWire: string[] = []
    const h = await fixture({
      respond: async (raw, res, ordinal) => {
        rawWire.push(raw)
        if (ordinal === 1) {
          arrived()
          await unblock
        }
        sendTool(res, 'execute_node', { targetNodeId: shapeId(internal) }, ordinal)
      }
    })
    permitted(h)
    const running = advancingSource(h)
    try {
      await Promise.race([
        modelEntered,
        running.then((result) => {
          throw new Error('The first authorized request never left: ' + result.code)
        })
      ])
      expect(rawWire).toHaveLength(1)
      expect(rawWire[0]).toContain(PI)
      grantStore(h).revoke(h.scope)
    } finally {
      release()
    }
    const result = await running
    expect(result.code).toBe('FLOW_PI_SKILL_NOT_AUTHORIZED')
    expect(rawWire).toHaveLength(1)
    expect(
      h.f.observed.some(({ grant }) =>
        [shapeId(internal), shapeId(sink)].includes(
          grant.command.targetNodeId as ReturnType<typeof shapeId>
        )
      )
    ).toBe(false)
  })

  it.each([
    { action: 'revoke', boundary: 1, code: 'FLOW_PI_SKILL_NOT_AUTHORIZED' },
    { action: 'disable', boundary: 1, code: 'FLOW_PI_SKILL_NOT_AUTHORIZED' },
    { action: 'renew', boundary: 1, code: 'FLOW_PI_SKILL_SCOPE_CHANGED' },
    { action: 'revoke', boundary: 2, code: 'FLOW_PI_SKILL_NOT_AUTHORIZED' }
  ] as const)(
    'rechecks current authority after provider rewrite, before wire #$boundary on $action',
    async ({ action, boundary, code }) => {
      let started!: () => void
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        started = resolve
      })
      const resume = new Promise<void>((resolve) => {
        release = resolve
      })
      let hostChecks = 0
      const h = await fixture({
        beforeGuard: (ordinal) => {
          hostChecks = ordinal
          if (ordinal !== boundary) return
          started()
          return resume
        }
      })
      const old = permitted(h)
      const running = advancingSource(h)
      try {
        await Promise.race([
          held,
          running.then((result) => {
            throw new Error(
              'The authorized dispatch never reached the isolated boundary: ' + result.code
            )
          })
        ])
        expect(hostChecks).toBe(boundary)
        expect(h.network).toHaveLength(boundary - 1)
        expect(h.f.requests).toHaveLength(boundary - 1)
        const grant = grantStore(h)
        if (action === 'disable') {
          const store = new PiCapabilityStore(h.f.db)
          store.changeSkill(projectId, selected, false)
        } else if (action === 'renew') {
          const saved = savedFlowPiSkillScope(h.f.file(), h.scope)
          const replacement = grant.saveConfirmed(
            saved,
            old.grantRevision,
            old.recipientFingerprint
          )
          expect(replacement.grantRevision).not.toBe(old.grantRevision)
        } else grant.revoke(h.scope)
      } finally {
        release()
      }
      const result = await running
      expect(result.code).toBe(code)
      expect(h.network).toHaveLength(boundary - 1)
      expect(h.f.requests).toHaveLength(boundary - 1)
      if (boundary === 2) expect(h.f.requests[0].raw).toContain(PI)
      expect(
        h.f.observed.filter(({ grant }) => grant.command.targetNodeId === shapeId(internal))
      ).toHaveLength(boundary - 1)
      expect(
        h.f.observed.filter(({ grant }) => grant.command.targetNodeId === shapeId(sink))
      ).toHaveLength(0)
    }
  )

  it('a newly confirmed grant revision never revalidates a queued old task pin', async () => {
    const h = await fixture()
    const prior = permitted(h)
    const fresh = permitted(h)
    expect(fresh.grantRevision).not.toBe(prior.grantRevision)
    const watched = payloadReads(h.f)
    try {
      const stored = savedFlowPiSkillScope(h.f.file(), h.scope)
      expectCode(() => grantStore(h).resolve(stored, prior), 'FLOW_PI_SKILL_SCOPE_CHANGED')
      expect(watched.logs).toHaveLength(0)
      expect(h.f.requests).toHaveLength(0)
    } finally {
      watched.restore()
    }
  })

  it.each(['endpoint', 'model-id', 'header-routing'] as const)(
    'same model definition id with re-verified changed %s does not receive granted fixed content',
    async (change) => {
      const h = await fixture({ method: declaration([EXACT]) })
      const first = await resolveFlowToolModelBinding(h.catalog, MODEL, {}, 'dispatch')
      const oldPin = permitted(h)
      if (change === 'model-id') {
        h.catalog.saveModel(modelSpec('local-qa-upstream-2'))
      } else if (change === 'endpoint') {
        await h.saveConnection(h.f.url.replace(/\/v1$/, '/new-recipient'))
      } else {
        await h.saveConnection(h.f.url, { 'x-fixture-routing': 'channel-b' })
      }
      // Avoid a false negative from ordinary tool verification being invalidated by edit.
      // This fixture records a fresh successful model probe for the remapped destination.
      confirmKnownToolCapability(h.catalog)
      const after = await resolveFlowToolModelBinding(h.catalog, MODEL, {}, 'dispatch')
      expect(after.definition.id).toBe(first.definition.id)
      expect(after.definition.agentToolCallingValidation?.status).toBe('verified')
      expect([
        after.definition.modelId,
        after.connection.baseUrl,
        after.connection.headers
      ]).not.toEqual([first.definition.modelId, first.connection.baseUrl, first.connection.headers])
      const watched = payloadReads(h.f)
      try {
        const outcome = await advancingSource(h)
        expect(outcome.code).toBe('FLOW_PI_SKILL_RECIPIENT_CHANGED')
        expect(h.f.requests).toHaveLength(0)
        expect(h.network).toHaveLength(0)
        expect(watched.logs).toHaveLength(0)
        expect(h.f.observed.some(({ grant }) => grant.command.targetNodeId === shapeId(sink))).toBe(
          false
        )
        expect(grantStore(h).revision(h.scope)).toBe(oldPin.grantRevision)
      } finally {
        watched.restore()
      }
    }
  )

  it('the final guarded route blocks a late destination or model mismatch after an otherwise valid approval', async () => {
    const h = await fixture()
    const approved = permitted(h)
    const recipient = readFlowPiRecipient(h.f.db, MODEL)
    expect(approved.recipientFingerprint).toBe(recipient.fingerprint)
    const counter = vi.fn<typeof fetch>(async () => new Response('synthetic marker'))
    const fetchGuard = guardFlowPiRecipientFetch(
      h.f.db,
      MODEL,
      approved.recipientFingerprint,
      counter
    )
    const body = (model = recipient.modelId) => ({
      method: 'POST',
      body: JSON.stringify({ model })
    })
    // A positive control ensures that the guard is not simply rejecting everything.
    expect((await fetchGuard(recipient.requestUrl, body())).status).toBe(200)
    expect(counter).toHaveBeenCalledTimes(1)
    counter.mockClear()
    const alternatePath = new URL(recipient.requestUrl)
    alternatePath.pathname += '/different-recipient'
    await expect(fetchGuard(alternatePath, body())).rejects.toMatchObject({
      code: 'FLOW_PI_SKILL_RECIPIENT_CHANGED'
    })
    await expect(
      fetchGuard(recipient.requestUrl, body('not-the-bound-model'))
    ).rejects.toMatchObject({
      code: 'FLOW_PI_SKILL_RECIPIENT_CHANGED'
    })
    expect(counter).not.toHaveBeenCalled()

    await h.saveConnection(h.f.url, { 'x-fixture-routing': 'a-later-route' })
    confirmKnownToolCapability(h.catalog)
    await expect(fetchGuard(recipient.requestUrl, body())).rejects.toMatchObject({
      code: 'FLOW_PI_SKILL_RECIPIENT_CHANGED'
    })
    expect(counter).not.toHaveBeenCalled()
    expect(h.network).toHaveLength(0)
  })
})

function typedRequest(raw: string) {
  const parsed = JSON.parse(raw) as {
    tools?: unknown[]
    messages: Array<{ role: string; content: string }>
  }
  const user = parsed.messages.find(({ role }) => role === 'user')?.content
  if (!user) throw new Error('Expected model-slot text request')
  return {
    tools: Array.isArray(parsed.tools) && parsed.tools.length > 0,
    ...(JSON.parse(user) as { receipts?: Array<{ outputRefs: unknown[] }> })
  }
}

function answer(res: ServerResponse, ordinal: number, text: string): void {
  const frame = (delta: object, finish: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'p4a-fixture-' + ordinal,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: finish }]
    }) +
    '\n\n'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(frame({ content: text }, null) + frame({}, 'stop') + 'data: [DONE]\n\n')
}
