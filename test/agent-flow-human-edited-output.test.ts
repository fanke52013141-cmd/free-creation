import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import {
  agentReplyOutputProjection,
  projectAgentOutputs
} from '../src/shared/agent-flow/agent-outputs'
import type { ProjectFile } from '../src/shared/types'
import type { FlowAssetVersion } from '../src/shared/agent-flow/assets'

const dbs: Database.Database[] = []
const folders: string[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) if (db.open) db.close()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function connect(path: string) {
  const db = new Database(path)
  dbs.push(db)
  migrateDatabase(db)
  return db
}

function fixture(path = ':memory:') {
  const db = connect(path)
  db.prepare(
    "INSERT INTO projects(id,name,created_at,updated_at) VALUES ('p','fixture',0,0), ('q','fixture',0,0)"
  ).run()
  const node = (id: string, nodeType: string) => ({
    id,
    type: 'node-card',
    props: {
      nodeType,
      title: id,
      config: '{}',
      text: 'V1',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle',
      w: 340,
      h: 260
    },
    meta: {}
  })
  const agent = node('shape:agent', 'agent')
  const source = node('shape:draft', 'text')
  const project = (id: string): ProjectFile | null =>
    ['p', 'q'].includes(id)
      ? {
          version: 1,
          meta: { id, name: id, createdAt: 0, updatedAt: 0, graphVersion: 1 },
          nodes: [],
          edges: [],
          groups: [],
          tldrawSnapshot: { store: { [agent.id]: agent, [source.id]: source } }
        }
      : null
  const store = new FlowAssetStore(db, project)
  const v1 = store.submit({
    projectId: 'p',
    nodeId: source.id,
    portId: 'out-text',
    submissionId: 'v1',
    expectedGraphVersion: 1,
    traceId: 'trace',
    spanId: 'span'
  })
  const input = {
    projectId: 'p',
    agentNodeId: agent.id,
    taskId: 'task',
    roleId: 'editor',
    gateId: 'sha256:' + 'a'.repeat(64),
    eventId: 'event',
    waitRevision: 1,
    baseRef: v1.ref,
    value: { kind: 'text' as const, text: '  V2 人工定稿 🎬\n' }
  }
  const submit = (change: Partial<Parameters<FlowAssetStore['submitHumanEditedOutput']>[0]> = {}) =>
    db.transaction(() => store.submitHumanEditedOutput({ ...input, ...change })).immediate()
  return { db, project, store, agent, source, input, v1, submit }
}

// The desktop host freezes both direct and target inputs through this same submit path.
function publishedTask(f: ReturnType<typeof fixture>, versions: FlowAssetVersion[]) {
  const { db, store, agent, input } = f
  const refs = versions.map((version) => version.ref)
  const outputs = agentReplyOutputProjection(
    refs,
    versions.map((version) => version.value)
  )
  db.prepare(
    `INSERT INTO flow_agent_tasks
    (thread, project_id, task_id, agent_node_id, snapshot_json, skills_json, state, output_refs_json)
    VALUES ('thread', 'p', ?, ?, '{}', '[]', 'completed', ?)`
  ).run(input.taskId, agent.id, JSON.stringify(refs))
  agent.meta = {
    nodeRun: { runId: 'run', status: 'success', startedAt: 1, inputs: {} },
    nodeResult: JSON.stringify({ schemaVersion: 1, taskId: input.taskId, outputs })
  }
  return (submissionId: string, portId = 'out-text') =>
    store.submit({
      projectId: 'p',
      nodeId: agent.id,
      portId,
      submissionId,
      expectedGraphVersion: 1,
      traceId: 'downstream',
      spanId: 'freeze'
    })
}

describe('Agent Flow human-edited fixed delivery', () => {
  it('projects the exact saved edit to the Agent output and retains the original draft', () => {
    const { store, agent, source, input, v1, submit } = fixture()
    source.props.text = 'unsubmitted canvas edit'
    const v2 = submit()
    expect(v2.ref).toMatchObject({ sourceNodeId: agent.id, sourcePortId: 'out-text' })
    expect(v2.ref.versionId).not.toBe(v1.ref.versionId)
    expect(v2.value).toEqual(input.value)
    expect(v2.digest).toBe(createHash('sha256').update(JSON.stringify(input.value)).digest('hex'))
    const [downstream] = store.resolveInputs('p', [v2.ref])
    const outputs = agentReplyOutputProjection([v2.ref], [downstream.value])
    expect(
      projectAgentOutputs({
        ...agent,
        meta: { nodeResult: JSON.stringify({ schemaVersion: 1, taskId: input.taskId, outputs }) }
      })
    ).toEqual({ 'out-text': input.value })
    expect(store.resolveInputs('p', [v1.ref])).toEqual([v1])
    expect(store.list('p', source.id, 'out-text')).toHaveLength(1)
  })

  it('reuses the exact adopted version for downstream freezes only after task and canvas verification', () => {
    const f = fixture()
    const { db, store, agent, input, v1 } = f
    const edited = f.submit()
    const freeze = publishedTask(f, [edited])
    db.exec("UPDATE flow_agent_tasks SET state='waiting'")
    expect(() => freeze('invalid')).toThrow('ASSET_OUTPUT_UNAVAILABLE')
    db.exec("UPDATE flow_agent_tasks SET state='completed'")
    const meta = agent.meta
    agent.meta = {
      ...meta,
      nodeResult: JSON.stringify({
        schemaVersion: 1,
        taskId: input.taskId,
        outputs: { 'out-text': v1.value }
      })
    }
    expect(() => freeze('invalid')).toThrow('ASSET_OUTPUT_INVALID')
    expect(store.readSubmission('p', 'invalid')).toBeNull()
    agent.meta = meta
    expect(freeze('first')).toEqual(edited)
    expect(freeze('second')).toEqual(edited)
    expect(store.readSubmission('p', 'first')).toEqual(edited)
    expect(store.list('p', agent.id, 'out-text')).toHaveLength(1)
    expect(() => freeze('first', 'out-json')).toThrow('ASSET_SUBMISSION_CONFLICT')
  })

  it('preserves the chosen JSON version even if a new unrelated result has the same body', () => {
    const f = fixture()
    const { agent, store } = f
    const source = {
      projectId: 'p',
      agentNodeId: agent.id,
      submissionId: 'source',
      data: { title: 'V1' }
    }
    const first = store.submitSearchResult(source)
    const data = { title: 'V2', shots: [1, 2] }
    const edited = f.submit({ baseRef: first.ref, value: { data, kind: 'json' } })
    const unrelated = store.submitSearchResult({ ...source, submissionId: 'other', data })
    expect(unrelated.digest).toBe(edited.digest)
    expect(unrelated.ref.versionId).not.toBe(edited.ref.versionId)
    expect(publishedTask(f, [edited])('freeze', 'out-json')).toEqual(edited)
    expect(store.list('p', agent.id, 'out-json')).toHaveLength(3)
  })

  it('does not treat a different node’s tool draft or aggregate as a same-port fixed Agent edition', () => {
    const f = fixture()
    const freeze = publishedTask(f, [f.v1])
    const alias = freeze('alias')
    expect(alias.ref.sourceNodeId).toBe(f.agent.id)
    expect(alias.ref.versionId).not.toBe(f.v1.ref.versionId)
    expect(alias.value).toEqual(f.v1.value)
    const g = fixture()
    const edited = g.submit()
    const aggregate = publishedTask(g, [g.v1, edited])('aggregate', 'out-json')
    expect(aggregate.ref.versionId).not.toBe(edited.ref.versionId)
    expect(aggregate.value).toMatchObject({ kind: 'json', data: { kind: 'flow.agent-output-set' } })
  })

  it('normalizes a markdown draft on a processor port but does not convert media to editable text', () => {
    const { db, source, store, submit } = fixture()
    source.props.nodeType = 'processor'
    source.meta = {
      nodeRun: { runId: 'run', status: 'success', startedAt: 1, inputs: {} },
      nodeResult: JSON.stringify({ kind: 'markdown', text: '# V1' })
    }
    const draft = store.submit({
      projectId: 'p',
      nodeId: source.id,
      portId: 'out-value',
      submissionId: 'markdown',
      expectedGraphVersion: 1,
      traceId: 'trace',
      spanId: 'span'
    })
    expect(draft.value.kind).toBe('markdown')
    expect(submit({ baseRef: draft.ref }).ref.sourcePortId).toBe('out-text')
    const body = JSON.stringify({
      kind: 'video',
      mediaId: 'local-test',
      mediaPath: 'test.mp4',
      mime: 'video/mp4'
    })
    db.prepare('UPDATE flow_asset_versions SET value_json=?, digest=? WHERE version_id=?').run(
      body,
      createHash('sha256').update(body).digest('hex'),
      draft.ref.versionId
    )
    expect(() => submit({ eventId: 'media', baseRef: draft.ref })).toThrow('ASSET_OUTPUT_INVALID')
  })

  it('publishes in place for an Agent JSON draft, replays reordered keys, and preserves every version', () => {
    const { store, agent, submit } = fixture()
    const first = store.submitSearchResult({
      projectId: 'p',
      agentNodeId: agent.id,
      submissionId: 'source',
      data: { line: 'V1' }
    })
    const value = { kind: 'json' as const, data: { title: 'V2', shots: [1, null, true] } }
    const second = submit({ baseRef: first.ref, value })
    expect(second.ref).toMatchObject({
      sourceNodeId: agent.id,
      sourcePortId: 'out-json',
      assetId: first.ref.assetId
    })
    expect(second.ref.versionId).not.toBe(first.ref.versionId)
    expect(second.ordinal).toBe(2)
    expect(
      submit({
        baseRef: first.ref,
        value: { kind: 'json', data: { shots: [1, null, true], title: 'V2' } }
      })
    ).toEqual(second)
    expect(() =>
      submit({
        baseRef: first.ref,
        value: { kind: 'json', data: { shots: [null, 1, true], title: 'V2' } }
      })
    ).toThrow('ASSET_SUBMISSION_CONFLICT')
    const third = submit({
      baseRef: second.ref,
      value: { kind: 'json', data: { title: 'V3' } },
      eventId: 'event-3',
      waitRevision: 2,
      gateId: 'sha256:' + 'b'.repeat(64)
    })
    expect(third.ordinal).toBe(3)
    expect(store.resolveInputs('p', [first.ref, second.ref, third.ref])).toEqual([
      first,
      second,
      third
    ])
    expect(submit({ baseRef: first.ref, value })).toEqual(second)
    expect(agentReplyOutputProjection([second.ref], [second.value])).toEqual({ 'out-json': value })
    expect(store.list('p', agent.id, 'out-json').map((s) => s.ordinal)).toEqual([3, 2, 1])
  })

  it('resolves the exact event again after a real SQLite reopen; conflicting authorization or content fails closed', () => {
    const folder = mkdtempSync(join(tmpdir(), 'af-human-edit-'))
    folders.push(folder)
    const path = join(folder, 'flow.db')
    const { db, project, agent, input, v1, submit } = fixture(path)
    const edited = submit()
    db.close()
    const reopened = connect(path)
    const store = new FlowAssetStore(reopened, project)
    const replay = (overrides = {}) =>
      reopened
        .transaction(() => store.submitHumanEditedOutput({ ...input, ...overrides }))
        .immediate()
    expect(replay()).toEqual(edited)
    for (const change of [
      { roleId: 'different' },
      { waitRevision: 2 },
      { gateId: 'sha256:' + 'b'.repeat(64) },
      { value: { kind: 'text', text: 'unrelated text' } },
      { baseRef: edited.ref }
    ])
      expect(() => replay(change)).toThrow('ASSET_SUBMISSION_CONFLICT')
    expect(store.resolveInputs('p', [v1.ref, edited.ref])).toEqual([v1, edited])
    expect(store.list('p', agent.id, 'out-text')).toHaveLength(1)
    const receipts = reopened
      .prepare('SELECT submission_id,signature FROM flow_asset_submissions')
      .all()
    expect(receipts).toHaveLength(2)
    expect(JSON.stringify(receipts)).not.toContain('人工定稿')
    reopened
      .prepare('UPDATE flow_asset_submissions SET version_id = ? WHERE version_id = ?')
      .run(v1.ref.versionId, edited.ref.versionId)
    expect(() => replay()).toThrow('ASSET_INTEGRITY_FAILED')
  })

  it('cannot publish a detached draft, and rolls back both the new version and receipt if adoption fails', () => {
    const { db, store, input, agent, v1, submit } = fixture()
    expect(() => store.submitHumanEditedOutput(input)).toThrow('ASSET_TRANSACTION_REQUIRED')
    expect(() =>
      db
        .transaction(() => {
          const edited = store.submitHumanEditedOutput(input)
          expect(store.read('p', edited.ref.versionId).value).toEqual(input.value)
          throw new Error('adoption failed')
        })
        .immediate()
    ).toThrow('adoption failed')
    expect(store.list('p', agent.id, 'out-text')).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM flow_asset_submissions').get()).toEqual({ n: 1 })
    expect(store.read('p', v1.ref.versionId)).toEqual(v1)
    expect(submit().ordinal).toBe(1)
  })

  it('undoes an insert even if the parent catches receipt storage failure; error and phase contain no content', () => {
    const { db, store, agent, input, submit } = fixture()
    db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON flow_asset_submissions
      BEGIN SELECT RAISE(ABORT, 'sensitive database detail'); END;`)
    db.transaction(() => {
      expect(() => store.submitHumanEditedOutput(input)).toThrow(
        expect.objectContaining({
          code: 'ASSET_STORAGE_FAILED',
          phase: 'receipt-persist',
          message: 'ASSET_STORAGE_FAILED'
        })
      )
    }).immediate()
    expect(store.list('p', agent.id, 'out-text')).toEqual([])
    db.exec('DROP TRIGGER reject_receipt')
    expect(submit().ordinal).toBe(1)
  })

  it('validates the complete project, agent, reference, port and digest before publication', () => {
    const { db, store, source, agent, v1, submit } = fixture()
    expect(() => submit({ projectId: 'unknown' })).toThrow('ASSET_PROJECT_MISSING')
    expect(() => submit({ projectId: 'q' })).toThrow('ASSET_VERSION_MISSING')
    expect(() => submit({ agentNodeId: 'missing' })).toThrow('ASSET_NODE_MISSING')
    expect(() => submit({ agentNodeId: source.id })).toThrow('ASSET_TYPE_UNSUPPORTED')
    expect(() => submit({ value: { kind: 'json', data: {} } })).toThrow('ASSET_OUTPUT_INVALID')
    for (const field of ['assetId', 'sourceNodeId', 'sourcePortId']) {
      expect(() => submit({ baseRef: { ...v1.ref, [field]: 'other' } })).toThrow(
        'ASSET_REFERENCE_MISMATCH'
      )
    }
    expect(() => submit({ baseRef: { ...v1.ref, versionId: 'other' } })).toThrow(
      'ASSET_VERSION_MISSING'
    )
    db.prepare("UPDATE flow_asset_versions SET port_id = 'out-json' WHERE version_id = ?").run(
      v1.ref.versionId
    )
    const baseRef = { ...v1.ref, sourcePortId: 'out-json' }
    expect(() => submit({ baseRef })).toThrow('ASSET_PORT_INVALID')
    db.prepare("UPDATE flow_asset_versions SET digest = 'corrupt' WHERE version_id = ?").run(
      v1.ref.versionId
    )
    expect(() => submit({ baseRef })).toThrow('ASSET_INTEGRITY_FAILED')
    expect(store.list('p', agent.id, 'out-text')).toEqual([])
  })

  it('rejects unknown or in-flight writes targeting the same output owner', () => {
    const { db, agent, store, submit } = fixture()
    db.exec(
      "INSERT INTO flow_command_tasks (task_id,project_id,agent_node_id,max_steps) VALUES ('tid','p','parent',1)"
    )
    db.prepare(
      `INSERT INTO flow_commands
      (project_id,command_id,signature,command_json,target_node_id,task_id,lease_id,owner_session,run_id,state,receipt_json,created_at)
      VALUES ('p','cmd','sig','{}',?,'tid','lease','session','run','pending','{}',0)`
    ).run(agent.id)
    expect(() => submit()).toThrow('ASSET_SOURCE_OCCUPIED')
    db.exec("UPDATE flow_commands SET state='unknown' WHERE command_id='cmd'")
    expect(() => submit()).toThrow('ASSET_SOURCE_OCCUPIED')
    expect(store.list('p', agent.id, 'out-text')).toEqual([])
    db.exec("UPDATE flow_commands SET state='committed' WHERE command_id='cmd'")
    expect(submit().ordinal).toBe(1)
  })

  it('rejects malformed scope and non-JSON values instead of silently changing the submitted output', () => {
    const { db, agent, store, input, submit } = fixture()
    const cyclic: unknown[] = []
    cyclic.push(cyclic)
    for (const invalid of [
      { gateId: 'fake' },
      { eventId: '' },
      { roleId: '' },
      { waitRevision: 0 },
      { value: { kind: 'image', mediaId: 'untrusted' } },
      { value: { kind: 'text', text: '   \t' } },
      { value: { kind: 'text', text: '\ud800' } },
      { value: { ...input.value, extra: 'hidden' } }
    ]) {
      expect(() => submit(invalid as any)).toThrow('ASSET_OUTPUT_INVALID')
    }
    const fixed = store.submitSearchResult({
      projectId: 'p',
      agentNodeId: agent.id,
      submissionId: 'source',
      data: { valid: true }
    })
    for (const data of [
      undefined,
      { nested: undefined },
      [NaN],
      new Map(),
      Infinity,
      new Date(),
      cyclic,
      { title: '\udc00' },
      { ['\ud800']: 'invalid key' }
    ]) {
      expect(() => submit({ baseRef: fixed.ref, value: { kind: 'json', data } })).toThrow(
        'ASSET_OUTPUT_INVALID'
      )
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM flow_asset_versions').get()).toEqual({ n: 2 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM flow_asset_submissions').get()).toEqual({ n: 2 })
  })

  it('measures the full UTF-8 envelope, allowing the exact 1 MiB limit and rejecting one more byte', () => {
    const { submit } = fixture()
    const empty = { kind: 'text' as const, text: '文' }
    const exact = {
      ...empty,
      text: empty.text + 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(empty)))
    }
    expect(() => submit({ value: { kind: 'text', text: exact.text + 'x' } })).toThrow(
      'ASSET_VALUE_TOO_LARGE'
    )
    expect(submit({ value: exact }).value).toEqual(exact)
  })
})
