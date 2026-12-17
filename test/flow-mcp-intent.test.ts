import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FlowMcpToolSchema, type FlowMcpTool } from '../src/shared/agent-flow/flow-mcp-tool'
import {
  prepareFlowMcpIntent, type PrepareFlowMcpIntentInput
} from '../src/main/agent-flow/flow-mcp-intent'
import { FlowMcpLedger, type FlowMcpEvidence } from '../src/main/agent-flow/flow-mcp-ledger'
import { migrateDatabase } from '../src/main/store/db-migrations'

const hash = (letter: string): string => 'sha256:' + letter.repeat(64)
const tool: FlowMcpTool = {
  protocol: 'flow-mcp-tool-v1',
  adapter: { id: 'reviewed-fixture', version: '1', contractHash: hash('a') },
  recipient: { connectionId: 'local-fixture', toolName: 'record_label', toolHash: hash('b'), recipientFingerprint: hash('c') },
  inputs: [{ key: 'label', kind: 'string' }, { key: 'count', kind: 'integer' }],
  resultSchema: { id: 'list.items', version: 1 }
}
const ordinary: PrepareFlowMcpIntentInput = {
  projectId: 'project-a', occurrence: { anchor: hash('1'), slot: 'label-job' }, tool,
  projections: [{ targetPortId: 'in-label', value: 'approved-local-text' }, { targetPortId: 'in-count', value: 2 }],
  semantics: { audience: hash('2'), family: 'record-label', effect: { labelKey: 'normalized-fruit', count: 2 } }
}
const exact = prepareFlowMcpIntent(ordinary).identity
const evidence: FlowMcpEvidence = {
  responseDigest: hash('e'),
  output: { assetId: 'receipt', versionId: '1', sourceNodeId: 'shape:carrier', sourcePortId: 'out-json' }
}
const opened = new Set<Database.Database>()
const dirs: string[] = []
afterEach(() => {
  for (const db of opened) { if (db.open) db.close() }
  opened.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function connect(path = ':memory:'): Database.Database {
  const db = new Database(path)
  opened.add(db)
  migrateDatabase(db)
  return db
}
function disk(): string {
  const dir = mkdtempSync(join(tmpdir(), 'free-creation-mcp-ledger-'))
  dirs.push(dir)
  return join(dir, 'local.sqlite')
}
function reason(work: () => unknown, code: string): void {
  try { work() } catch (error) { expect(error).toMatchObject({ code }); return }
  throw new Error('Expected local refusal: ' + code)
}
function start(ledger: FlowMcpLedger, input = exact): ReturnType<FlowMcpLedger['reserve']> & {
  ticket: Extract<ReturnType<FlowMcpLedger['startDispatch']>, { started: true }>['ticket']
} {
  const current = ledger.reserve(input)
  const admission = ledger.startDispatch(input, current.businessActionId, hash('a'))
  if (!admission.started) throw new Error('Expected first dispatch latch')
  return { ...current, ticket: admission.ticket }
}

describe('private MCP stage intent, only approved primitive selections', () => {
  it('serializes just declared fields; wire equality and effect keys do not depend on key order', () => {
    const a = prepareFlowMcpIntent(ordinary)
    const b = prepareFlowMcpIntent({
      ...ordinary, projections: [...ordinary.projections].reverse(),
      semantics: { ...ordinary.semantics, effect: { count: 2, labelKey: 'normalized-fruit' } }
    })
    expect(a.arguments).toEqual({ label: 'approved-local-text', count: 2 })
    expect(b).toEqual(a)
    expect(JSON.stringify(a.identity)).not.toContain('approved-local-text')
    expect(JSON.stringify(a.identity)).not.toContain('normalized-fruit')
  })

  it('rejects extra, absent, duplicate, wrong-type and byte-heavy tool fields and unrestricted schema', () => {
    const invalid = [
      ordinary.projections.slice(0, 1),
      [{ ...ordinary.projections[0] }, { ...ordinary.projections[0] }],
      ordinary.projections.map((item) => ({ ...item, value: 'text' })),
      [...ordinary.projections, { targetPortId: 'in-unused', value: 'not-declared' }]
    ]
    for (const projections of invalid)
      reason(() => prepareFlowMcpIntent({ ...ordinary, projections }), 'FLOW_MCP_FIELDS_INVALID')
    reason(() => prepareFlowMcpIntent({ ...ordinary, projections: [
      { targetPortId: 'in-label', value: '图'.repeat(1400) }, ordinary.projections[1]!
    ] }), 'FLOW_MCP_FIELDS_TOO_LARGE')
    expect(FlowMcpToolSchema.safeParse({ ...tool, autoInstall: true }).success).toBe(false)
    expect(FlowMcpToolSchema.safeParse({ ...tool, resultSchema: { id: 'json.any', version: 1 } }).success).toBe(false)
    expect(FlowMcpToolSchema.safeParse({ ...tool, recipient: { ...tool.recipient, endpoint: 'not-a-pin' } }).success).toBe(false)
  })

  it('an alias, a different project and a new business record are not permission to repeat the same effect', () => {
    const input = {
      ...ordinary, projectId: 'project-b', occurrence: { ...ordinary.occurrence, anchor: hash('d') },
      tool: { ...tool, recipient: { ...tool.recipient, connectionId: 'renamed', recipientFingerprint: hash('f') } }
    }
    const alias = prepareFlowMcpIntent(input).identity
    expect(alias.occurrenceKey).not.toBe(exact.occurrenceKey)
    expect(alias.requestDigest).not.toBe(exact.requestDigest)
    expect(alias.effectKey).toBe(exact.effectKey)
    expect(prepareFlowMcpIntent({
      ...input, semantics: { ...input.semantics, audience: hash('8') }
    }).identity.effectKey).not.toBe(exact.effectKey)
  })
})

describe('M44 native ledger (no outbound transport)', () => {
  it('keeps the exact ID after unstarted cancellation and will not latch from a nested transaction', () => {
    const db = connect()
    const ledger = new FlowMcpLedger(db)
    const action = ledger.reserve(exact)
    expect(ledger.cancelUnsent(exact.projectId, action.businessActionId).state).toBe('cancelled-unstarted')
    expect(ledger.startDispatch(exact, action.businessActionId, hash('a')).started).toBe(false)
    expect(ledger.reserve(exact)).toMatchObject({ businessActionId: action.businessActionId, state: 'cancelled-unstarted' })
    expect(ledger.reopenUnsent(exact, action.businessActionId)).toEqual(action)
    db.transaction(() => reason(() => ledger.startDispatch(exact, action.businessActionId, hash('a')), 'FLOW_MCP_DURABILITY_REQUIRED'))()
    expect(ledger.read(exact.projectId, action.businessActionId)).toEqual(action)
  })

  it('one committed ticket over twenty contenders on two persistent SQLite connections', () => {
    const path = disk()
    const first = new FlowMcpLedger(connect(path))
    const second = new FlowMcpLedger(connect(path))
    const ids = Array.from({ length: 20 }, (_, index) =>
      (index % 2 ? first : second).reserve(exact).businessActionId)
    expect(new Set(ids).size).toBe(1)
    const attempts = ids.map((id, index) =>
      (index % 2 ? first : second).startDispatch(exact, id, hash((index % 16).toString(16))))
    expect(attempts.filter(({ started }) => started)).toHaveLength(1)
    expect(attempts.filter(({ started }) => !started)).toHaveLength(19)
    expect(first.cancelUnsent(exact.projectId, ids[0]!).state).toBe('possibly-sent')
  })

  it('reopen after interruption maps the latch to unknown and does not release it after project deletion', () => {
    const path = disk()
    const db = connect(path)
    db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?, ?, 1, 1)')
      .run(exact.projectId, 'fixture')
    const first = new FlowMcpLedger(db)
    const action = start(first)
    db.close()
    const restarted = connect(path)
    const ledger = new FlowMcpLedger(restarted)
    expect(ledger.recoverInterrupted()).toBe(1)
    expect(ledger.recoverInterrupted()).toBe(0)
    expect(ledger.read(exact.projectId, action.businessActionId)?.state).toBe('unknown')
    expect(ledger.read('another-project', action.businessActionId)).toBeUndefined()
    const publish = vi.fn(() => evidence)
    expect(ledger.confirm(action.ticket, publish).state).toBe('unknown')
    expect(publish).not.toHaveBeenCalled()
    expect(ledger.startDispatch(exact, action.businessActionId, hash('b')).started).toBe(false)
    restarted.prepare('DELETE FROM projects WHERE id=?').run(exact.projectId)
    const other = prepareFlowMcpIntent({ ...ordinary, projectId: 'another-project' }).identity
    reason(() => ledger.reserve(other), 'FLOW_MCP_EFFECT_UNRESOLVED')
  })

  it('failed publication rolls back its artifact and cannot unlock another dispatch; valid success is immutable', () => {
    const db = connect()
    db.exec('CREATE TABLE fake_output(id TEXT PRIMARY KEY)')
    const ledger = new FlowMcpLedger(db)
    const action = start(ledger)
    reason(() => ledger.confirm(action.ticket, () => {
      db.prepare("INSERT INTO fake_output(id) VALUES('receipt')").run()
      return { ...evidence, output: { ...evidence.output, sourcePortId: 'out-text' } }
    }), 'FLOW_MCP_EVIDENCE_INVALID')
    expect(db.prepare('SELECT id FROM fake_output').all()).toEqual([])
    expect(ledger.startDispatch(exact, action.businessActionId, hash('c')).started).toBe(false)
    reason(() => ledger.confirm({ ...action.ticket, dispatchToken: randomUUID() }, () => evidence), 'FLOW_MCP_DISPATCH_REFUSED')
    const publish = vi.fn(() => {
      db.prepare("INSERT INTO fake_output(id) VALUES('receipt')").run()
      return evidence
    })
    const done = ledger.confirm(action.ticket, publish)
    expect(done).toEqual({ businessActionId: action.businessActionId, state: 'confirmed', evidence })
    expect(ledger.confirm(action.ticket, publish)).toEqual(done)
    expect(ledger.markUnknown(action.ticket)).toEqual(done)
    expect(ledger.reserve(exact)).toEqual(done)
    expect(publish).toHaveBeenCalledOnce()
    expect(JSON.stringify(db.prepare('SELECT * FROM flow_mcp_intents').all())).not.toContain('approved-local-text')
  })

  it('rejects edits on an occurrence and keeps distinct verified effects independent', () => {
    const ledger = new FlowMcpLedger(connect())
    const original = ledger.reserve(exact)
    const changed = prepareFlowMcpIntent({ ...ordinary, projections: [
      ordinary.projections[0]!, { targetPortId: 'in-count', value: 3 }
    ] }).identity
    reason(() => ledger.reserve(changed), 'FLOW_MCP_OCCURRENCE_CONFLICT')
    const other = prepareFlowMcpIntent({
      ...ordinary, occurrence: { ...ordinary.occurrence, anchor: hash('a') },
      semantics: { ...ordinary.semantics, effect: { labelKey: 'different-work' } }
    }).identity
    expect(ledger.reserve(other).businessActionId).not.toBe(original.businessActionId)
  })
})
