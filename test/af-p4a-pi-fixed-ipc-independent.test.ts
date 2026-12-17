import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import * as admission from '../src/main/security/license/business-ipc'
import { registerFlowPiSkillsIpc } from '../src/main/ipc/flow-pi-skills.ipc'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { resolveFlowToolModelBinding } from '../src/main/model-host/flow-model-binding'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import { FlowPiSkillGrantStore } from '../src/main/agent-flow/flow-pi-skills'
import { digest } from '../src/main/pi-capabilities/errors'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { IPC } from '../src/shared/contracts'
import type { FlowPiSkillRequest } from '../src/shared/agent-flow/flow-pi-skill'
import type { ProjectFile } from '../src/shared/types'

const holder = vi.hoisted(() => ({
  db: undefined as Database.Database | undefined,
  file: undefined as ProjectFile | undefined
}))
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, dialog: { showMessageBox: vi.fn() } }))
vi.mock('../src/main/store/db', () => ({ getDb: () => holder.db }))
vi.mock('../src/main/store/projects.repo', () => ({
  openProject: (id: string) => (holder.file?.meta.id === id ? holder.file : null)
}))

const projectId = 'p4a-ipc-qa'
const MODEL = 'p4a-exact-model'
const REAL_WIRE_MODEL = 'qa-wire-model-v1'
const CID = 'p4a-ipc-catalog'
const ROUTE_V1 = 'http://127.0.0.1:49681/v1'
const ROUTE_V2 = 'http://127.0.0.1:49681/second-recipient'
const NEVER_SHOW_HEADER = 'CANARY_HEADER_VALUE_MUST_NOT_APPEAR_IN_APPROVAL'
const skill = {
  schemaVersion: 1 as const,
  id: 'ipc-p4a-confirm',
  version: '1',
  name: '固定获批文本',
  description: 'Synthetic only',
  instructions: 'CANARY_P4A_CORE_PRIVATE_NOT_IN_MODAL',
  requiredTools: [],
  resources: {
    'references/a.md': 'CANARY_P4A_BODY_PRIVATE_NOT_IN_MODAL',
    'references/b.md': 'CANARY_NOT_SELECTED'
  }
}
const inputGraph = () =>
  FlowGraphSchema.parse({
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'p4a-ipc-fixture',
    name: 'IPC exact stage',
    goal: 'Check authorization for one stage',
    entry: 'expert',
    exits: ['sink'],
    nodes: [
      {
        nodeId: 'expert',
        title: '当前受控专家',
        kind: 'agent',
        participation: 'autonomous',
        goal: 'Use approved content only',
        completion: 'Observe authorized stage',
        modelDefinitionId: MODEL,
        allowedNodeIds: ['private-tool'],
        professional: {
          profile: 'professional-v1',
          outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }]
        },
        scopedInputs: { budgetBytes: 0, requestBudgetBytes: 32768, selectors: [] },
        piSkillMethod: {
          protocol: 'pi-fixed-content-v1',
          bindings: [
            {
              pin: {
                source: 'pi',
                id: skill.id,
                version: skill.version,
                contentHash: digest(skill)
              },
              resources: ['references/a.md']
            }
          ]
        }
      },
      {
        nodeId: 'private-tool',
        title: 'Private echo',
        kind: 'capability',
        participation: 'autonomous',
        goal: 'Echo approved content',
        completion: 'Show output',
        capability: 'text-pass@1',
        toolOf: 'expert'
      },
      {
        nodeId: 'sink',
        title: 'Sink',
        kind: 'capability',
        participation: 'autonomous',
        goal: 'Take one result',
        completion: 'Show the result',
        capability: 'text-pass@1',
        scopedInputs: {
          budgetBytes: 1024,
          selectors: [
            {
              sourceStageKey: 'expert',
              sourcePortId: 'out-text',
              path: 'text',
              required: true,
              consumer: { kind: 'tool', nodeId: 'sink', targetPortId: 'in-value' }
            }
          ]
        }
      }
    ],
    edges: [
      {
        kind: 'data',
        from: { nodeId: 'expert', portId: 'out-text' },
        to: { nodeId: 'sink', portId: 'in-value' }
      }
    ]
  })

beforeEach(async () => {
  vi.clearAllMocks()
  const db = new Database(':memory:')
  holder.db = db
  db.pragma('foreign_keys=ON')
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    projectId,
    'P4a fixture'
  )
  const pi = new PiCapabilityStore(db)
  pi.install(projectId, skill, false)
  pi.changeSkill(projectId, skill, true)
  const host = new SqliteModelHost(db)
  await host.saveConnection({
    id: CID,
    name: 'QA recipient',
    protocol: 'openai-compatible',
    baseUrl: ROUTE_V1,
    headers: { 'x-fixture-authentication': NEVER_SHOW_HEADER }
  })
  host.saveModel({
    id: MODEL,
    connectionId: CID,
    modelId: REAL_WIRE_MODEL,
    name: 'QA verified model',
    capabilities: [
      {
        operation: 'text.generate',
        asynchronous: false,
        streaming: true,
        acceptedAssetKinds: [],
        producedAssetKinds: [],
        controls: {}
      }
    ]
  })
  toolVerified(host)
})
afterEach(() => {
  vi.restoreAllMocks()
  holder.db?.close()
  holder.db = undefined
  holder.file = undefined
})

function toolVerified(host: SqliteModelHost) {
  const rev = host.getAgentToolCallingRevisions(CID, MODEL)!
  host.saveAgentToolCallingValidation({
    connectionId: CID,
    modelDefinitionId: MODEL,
    snapshot: { status: 'verified', message: 'Synthetic verification receipt' },
    expectedConnectionRevision: rev.connectionRevision,
    expectedModelRevision: rev.modelRevision
  })
}

function setup() {
  const nodeId = 'shape:expert'
  const bounded = compileFlowGraph(inputGraph())
  const coordinatorNodeId = bounded.coordinatorNodeId
  const nodes = bounded.nodes.map(({ id, type, title, text, config }) => ({
    id,
    type,
    title,
    node: {
      id,
      type: 'node-card',
      props: { nodeType: type, config, title, text }
    }
  }))
  holder.file = {
    version: 1,
    meta: { id: projectId, name: 'P4a IPC fixture', graphVersion: 1, createdAt: 0, updatedAt: 0 },
    groups: [],
    edges: [],
    nodes: nodes.map(({ id, type, title }) => ({
      id,
      type,
      title,
      contractVersion: 1,
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      params: {},
      content: { kind: 'empty' },
      ports: [],
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    })),
    tldrawSnapshot: { store: Object.fromEntries(nodes.map(({ id, node }) => [id, node])) }
  }
  const frame = {}
  const contents = { mainFrame: frame }
  const win = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow
  let current = win
  let active = true
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  registerFlowPiSkillsIpc(
    () => current,
    (id) => active && id === projectId
  )
  const handler = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([channel]) => channel === IPC.skillLibrary.flowPiGrant)![1]
  const input = { projectId, coordinatorNodeId, nodeId }
  const call = (action: FlowPiSkillRequest['action'], from = event, additional = {}) =>
    handler(from, { ...input, action, ...additional })
  function changeResource() {
    const root = nodes.find(({ id }) => id === coordinatorNodeId)!.node
    const cfg = JSON.parse(root.props.config)
    cfg.graph.nodes.find(
      (entry: { nodeId: string }) => entry.nodeId === nodeId
    ).piSkillMethod.bindings[0].resources = ['references/b.md']
    root.props.config = JSON.stringify(cfg)
  }
  const approvedRows = () => new FlowPiSkillGrantStore(holder.db!).revision(input)
  return {
    call,
    input,
    contents,
    approvedRows,
    changeResource,
    deactivate: () => {
      active = false
    },
    changeWindow: () => {
      current = {
        isDestroyed: () => false,
        webContents: { mainFrame: {} }
      } as unknown as BrowserWindow
    }
  }
}

describe('P4a real registered IPC handler, synthetic native dialog only', () => {
  it('metadata-only inspect, explicit cancel never reads the package or writes scope; real CONFIRM creates one local grant', async () => {
    const f = setup()
    const original = holder.db!.prepare.bind(holder.db!)
    const readSQL: string[] = []
    vi.spyOn(holder.db!, 'prepare').mockImplementation((sql) => {
      if (/select \* from pi_skills/i.test(sql)) readSQL.push(sql)
      return original(sql)
    })
    const modal = vi.mocked(dialog.showMessageBox)
    modal.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    await expect(f.call('inspect')).resolves.toMatchObject({
      ok: true,
      data: { state: 'authorization-required' }
    })
    expect(readSQL).toHaveLength(0)
    expect(f.approvedRows()).toBeUndefined()
    await expect(f.call('authorize')).resolves.toMatchObject({
      ok: false,
      error: { code: 'FLOW_PI_SKILL_CANCELLED' }
    })
    expect(readSQL).toHaveLength(0)
    expect(f.approvedRows()).toBeUndefined()
    const shown = JSON.stringify(modal.mock.calls[0][1])
    expect(shown).toContain(skill.id)
    expect(shown).toContain(digest(skill))
    expect(shown).toContain('references/a.md')
    expect(shown).not.toContain('references/b.md')
    expect(shown).not.toContain('CANARY')
    expect(shown).toContain(REAL_WIRE_MODEL)
    expect(shown).toContain('127.0.0.1')
    modal.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    await expect(f.call('authorize')).resolves.toMatchObject({
      ok: true,
      data: { state: 'authorized' }
    })
    expect(readSQL).toHaveLength(1)
    expect(f.approvedRows()).toBeTruthy()
    await expect(f.call('revoke')).resolves.toMatchObject({
      ok: true,
      data: { state: 'authorization-required' }
    })
    expect(f.approvedRows()).toBeUndefined()
    expect(readSQL).toHaveLength(1)
  })

  it('foreign renderer, subframe and caller-supplied approval are denied before native confirmation', async () => {
    const f = setup()
    const modal = vi.mocked(dialog.showMessageBox)
    for (const sender of [
      {
        sender: { mainFrame: {} },
        senderFrame: {}
      },
      {
        sender: f.contents,
        senderFrame: {}
      }
    ]) {
      await expect(
        f.call('authorize', sender as unknown as IpcMainInvokeEvent)
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'FLOW_PI_SKILL_SCOPE_INVALID' }
      })
    }
    await expect(
      f.call('authorize', undefined, { confirm: true, installed: true })
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'FLOW_PI_SKILL_REQUEST_INVALID' }
    })
    f.deactivate()
    await expect(f.call('authorize')).resolves.toMatchObject({ ok: false })
    expect(modal).not.toHaveBeenCalled()
    expect(f.approvedRows()).toBeUndefined()
  })

  it.each(['declaration', 'window', 'recipient', 'license'] as const)(
    'confirmation arriving after the %s changes cannot authorize earlier selected content',
    async (change) => {
      const f = setup()
      let accept!: (reply: { response: number; checkboxChecked: boolean }) => void
      vi.mocked(dialog.showMessageBox).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            accept = resolve
          })
      )
      const waiting = f.call('authorize')
      expect(vi.mocked(dialog.showMessageBox)).toHaveBeenCalledTimes(1)
      if (change === 'declaration') f.changeResource()
      else if (change === 'window') f.changeWindow()
      else if (change === 'license') vi.spyOn(admission, 'businessOperationAllowed').mockReturnValue(false)
      else {
        const host = new SqliteModelHost(holder.db!)
        await host.saveConnection({
          id: CID,
          name: 'QA new recipient',
          protocol: 'openai-compatible',
          baseUrl: ROUTE_V2
        })
        toolVerified(host)
        const remap = await resolveFlowToolModelBinding(host, MODEL, {}, 'dispatch')
        expect(remap.connection.baseUrl).toBe(ROUTE_V2)
        expect(remap.definition.id).toBe(MODEL)
      }
      accept({ response: 1, checkboxChecked: false })
      await expect(waiting).resolves.toMatchObject({
        ok: false,
        error: {
          code:
            change === 'recipient'
              ? 'FLOW_PI_SKILL_RECIPIENT_CHANGED'
              : change === 'declaration'
                ? 'FLOW_PI_SKILL_SCOPE_CHANGED'
                : 'FLOW_PI_SKILL_SCOPE_INVALID'
        }
      })
      expect(f.approvedRows()).toBeUndefined()
    }
  )
})
