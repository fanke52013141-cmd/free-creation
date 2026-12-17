import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrateDatabase } from '../src/main/store/db-migrations'
import {
  prepareFlowMcpIntent,
  type PrepareFlowMcpIntentInput
} from '../src/main/agent-flow/flow-mcp-intent'
import { FlowMcpLedger } from '../src/main/agent-flow/flow-mcp-ledger'

const A = 'p4b-fixture-project-a'
const B = 'p4b-fixture-project-b'
const LABEL = 'P4B_SELECTED_纸鸢🎬'
const PRIVATE = 'P4B_SYNTHETIC_EXCLUDED_灯塔'
const CARRIER = 'shape:p4b-private-tool'
const digest = (ch: string) => 'sha256:' + ch.repeat(64)
const APPROVED_1 = digest('e')
const APPROVED_2 = digest('f')
const openFixtures: Array<() => void> = []

afterEach(() => {
  for (const end of openFixtures.splice(0)) end()
})

function databaseFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'p4b-primitives-qa-'))
  const path = join(directory, 'intents.sqlite')
  const connections: Database.Database[] = []
  const connect = () => {
    const db = new Database(path, { timeout: 5000 })
    db.pragma('foreign_keys = ON')
    connections.push(db)
    return db
  }
  const first = connect()
  first.pragma('journal_mode = WAL')
  migrateDatabase(first)
  const insert = first.prepare(
    'INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)'
  )
  insert.run(A, 'P4b fictional project A')
  insert.run(B, 'P4b fictional project B')
  openFixtures.push(() => {
    for (const connection of connections.reverse()) if (connection.open) connection.close()
    rmSync(directory, { force: true, recursive: true })
  })
  return { first, connect }
}

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

function raw(
  opts: {
    projectId?: string
    anchor?: string
    slot?: string
    audience?: string
    endpointRevision?: string
    label?: string
    family?: string
    reverseEffect?: boolean
  } = {}
) {
  const effect = opts.reverseEffect
    ? { noteRef: 'local-fixture-note', actionType: 'store-note' }
    : { actionType: 'store-note', noteRef: 'local-fixture-note' }
  return {
    projectId: opts.projectId ?? A,
    occurrence: { anchor: opts.anchor ?? digest('0'), slot: opts.slot ?? 'fixed-writer-step' },
    tool: {
      protocol: 'flow-mcp-tool-v1' as const,
      adapter: { id: 'synthetic-notes', version: '1', contractHash: digest('1') },
      recipient: {
        connectionId: opts.endpointRevision ? 'registered-alias-2' : 'registered-alias-1',
        toolName: 'p4b_save_note',
        toolHash: digest('2'),
        recipientFingerprint: opts.endpointRevision ?? digest('3')
      },
      inputs: [{ key: 'label', kind: 'string' as const }],
      resultSchema: { id: 'list.items', version: 1 }
    },
    projections: [{ targetPortId: 'in-label', value: opts.label ?? LABEL }],
    semantics: {
      audience: opts.audience ?? digest('4'),
      family: opts.family ?? 'note-store',
      effect
    }
  }
}
function prepared(opts?: Parameters<typeof raw>[0]) {
  return prepareFlowMcpIntent(raw(opts))
}

function output(versionId = 'synthetic-v1') {
  return {
    responseDigest: digest('5'),
    output: {
      assetId: 'synthetic-asset',
      versionId,
      sourceNodeId: CARRIER,
      sourcePortId: 'out-json'
    }
  }
}
function stableCode(operation: () => unknown, code: string) {
  try {
    operation()
  } catch (error) {
    expect(error).toMatchObject({ code })
    return
  }
  throw new Error('Expected deterministic refusal: ' + code)
}

describe('P4b independent fixed projections and immutable intent', () => {
  it('consumes only the declared scalar projection, ignores the size of unrelated business material', () => {
    const make = (size: number) => {
      const original = {
        label: LABEL,
        other: { label: PRIVATE, body: '噪'.repeat(Math.floor(size / 3)) }
      }
      return prepareFlowMcpIntent({
        ...raw(),
        projections: [{ targetPortId: 'in-label', value: original.label }]
      })
    }
    const short = make(1024)
    const large = make(1024 * 1024)
    expect(short).toEqual(large)
    expect(JSON.stringify(large.arguments)).toBe(JSON.stringify({ label: LABEL }))
    expect(JSON.stringify(large)).not.toContain(PRIVATE)
  })

  it.each([
    ['missing field', []],
    [
      'duplicate same field',
      [
        { targetPortId: 'in-label', value: LABEL },
        { targetPortId: 'in-label', value: LABEL }
      ]
    ],
    [
      'extra field',
      [
        { targetPortId: 'in-label', value: LABEL },
        { targetPortId: 'in-foreign', value: PRIVATE }
      ]
    ],
    ['wrong target sole field', [{ targetPortId: 'in-foreign', value: LABEL }]],
    [
      'whole arbitrary object injected',
      [{ targetPortId: 'in-label', value: { label: LABEL, private: PRIVATE } }]
    ],
    ['numeric coercion', [{ targetPortId: 'in-label', value: 5 }]],
    ['null not a value', [{ targetPortId: 'in-label', value: null }]],
    ['UTF-8 over field limit', [{ targetPortId: 'in-label', value: '界'.repeat(1366) }]]
  ])('rejects %s before creating an intent', (_name, projections) => {
    expect(() =>
      prepareFlowMcpIntent({
        ...raw(),
        projections: projections as unknown as PrepareFlowMcpIntentInput['projections']
      })
    ).toThrow()
  })

  it('validates Unicode bytes and keeps semantically equal key ordering idempotent', () => {
    const exactly = '界'.repeat(1365) + 'x'
    expect(Buffer.byteLength(exactly, 'utf8')).toBe(4096)
    expect(prepared({ label: exactly }).arguments.label).toBe(exactly)
    expect(prepared().identity).toEqual(prepared({ reverseEffect: true }).identity)
  })

  it('does not let an alternate route or changed parameters replace content on the same occurrence', () => {
    const fixture = databaseFixture()
    const ledger = new FlowMcpLedger(fixture.first)
    const expected = prepared()
    const first = ledger.reserve(expected.identity)
    expect(ledger.reserve(prepared({ reverseEffect: true }).identity)).toEqual(first)
    stableCode(
      () => ledger.reserve(prepared({ label: 'different real input' }).identity),
      'FLOW_MCP_OCCURRENCE_CONFLICT'
    )
    stableCode(
      () => ledger.reserve(prepared({ endpointRevision: digest('6') }).identity),
      'FLOW_MCP_OCCURRENCE_CONFLICT'
    )
    expect(ledger.read(A, first.businessActionId)).toEqual(first)
  })

  it('explicit local declaration is not authorization; raw extra options cannot change recipient or arguments', () => {
    const normal = prepared()
    const draft = {
      ...raw(),
      arguments: { label: PRIVATE, side: PRIVATE },
      endpoint: 'only-an-inert-unregistered-name',
      approval: APPROVED_1
    }
    stableCode(() => prepareFlowMcpIntent(draft), 'FLOW_MCP_INTENT_INVALID')
    expect(normal.arguments).toEqual({ label: LABEL })
  })
})

describe('P4b independent durable SQLite dispatch boundaries (no network)', () => {
  it('serializes 20 competing attempts on two DB connections and replays the exact first receipt after closing both', async () => {
    const f = databaseFixture()
    const second = f.connect()
    const ledger = new FlowMcpLedger(f.first)
    const ledgers = [ledger, new FlowMcpLedger(second)]
    const intent = prepared().identity
    const before = ledger.reserve(intent)
    const gateAll = gate(),
      held = gate(),
      release = gate()
    let sends = 0
    const results = Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        await gateAll.promise
        const attempt = ledgers[index % 2].startDispatch(
          intent,
          before.businessActionId,
          index % 2 === 0 ? APPROVED_1 : APPROVED_2
        )
        if (attempt.started) {
          sends++
          held.open()
          await release.promise
          ledgers[index % 2].confirm(attempt.ticket, () => output())
        }
        return attempt.started
      })
    )
    gateAll.open()
    await Promise.race([
      held.promise,
      results.then(() => {
        throw new Error('No authorized dispatch could start')
      })
    ])
    try {
      expect(sends).toBe(1)
    } finally {
      release.open()
    }
    expect((await results).filter(Boolean)).toHaveLength(1)
    const finished = ledger.read(A, before.businessActionId)
    f.first.close()
    second.close()

    const resumed = new FlowMcpLedger(f.connect())
    expect(resumed.recoverInterrupted()).toBe(0)
    expect(resumed.reserve(prepared().identity)).toEqual(finished)
    const repeat = resumed.startDispatch(prepared().identity, before.businessActionId, APPROVED_2)
    expect(repeat.started).toBe(false)
    expect(sends).toBe(1)
  })

  it('preserves an admitted operation as unknown durably even if upstream acceptance is not known', () => {
    for (const mayHaveSent of [false, true]) {
      const f = databaseFixture()
      const start = new FlowMcpLedger(f.first)
      const intent = prepared().identity
      const row = start.reserve(intent)
      const admitted = start.startDispatch(intent, row.businessActionId, APPROVED_1)
      expect(admitted.started).toBe(true)
      const simulatedReceiver = vi.fn()
      if (mayHaveSent) simulatedReceiver()
      f.first.close()

      const restored = new FlowMcpLedger(f.connect())
      expect(restored.recoverInterrupted()).toBe(1)
      const existing = restored.read(A, row.businessActionId)
      expect(existing).toMatchObject({ state: 'unknown' })
      expect(restored.reserve(prepared().identity)).toEqual(existing)
      const retry = restored.startDispatch(intent, row.businessActionId, APPROVED_2)
      if (retry.started) simulatedReceiver()
      expect(retry.started).toBe(false)
      expect(restored.read(B, row.businessActionId)).toBeUndefined()
      stableCode(
        () =>
          restored.reserve(
            prepared({
              projectId: B,
              anchor: digest('7'),
              endpointRevision: digest('6')
            }).identity
          ),
        'FLOW_MCP_EFFECT_UNRESOLVED'
      )
      stableCode(
        () => restored.reserve(prepared({ anchor: digest('8') }).identity),
        'FLOW_MCP_EFFECT_UNRESOLVED'
      )
      expect(restored.cancelUnsent(A, row.businessActionId)).toEqual(existing)
      expect(restored.reopenUnsent(intent, row.businessActionId)).toEqual(existing)
      expect(restored.read(A, row.businessActionId)).toEqual(existing)
      expect(simulatedReceiver).toHaveBeenCalledTimes(mayHaveSent ? 1 : 0)
    }
  })

  it('does not confuse an unsent reservation with an unknown effect and does not resurrect cancellation by itself', () => {
    const f = databaseFixture()
    const original = new FlowMcpLedger(f.first)
    const intent = prepared().identity
    const row = original.reserve(intent)
    original.cancelUnsent(A, row.businessActionId)
    f.first.close()
    const restart = new FlowMcpLedger(f.connect())
    expect(restart.recoverInterrupted()).toBe(0)
    expect(restart.startDispatch(intent, row.businessActionId, APPROVED_2).started).toBe(false)
    restart.reopenUnsent(intent, row.businessActionId)
    const legitimate = restart.startDispatch(intent, row.businessActionId, APPROVED_2)
    expect(legitimate.started).toBe(true)
    expect(restart.startDispatch(intent, row.businessActionId, APPROVED_1).started).toBe(false)
  })

  it('does not trust a mismatched or unqualified confirmation and does not accept a second send if commit fails', () => {
    const f = databaseFixture()
    const local = new FlowMcpLedger(f.first)
    const intent = prepared().identity
    const row = local.reserve(intent)
    const admitted = local.startDispatch(intent, row.businessActionId, APPROVED_1)
    if (!admitted.started) throw new Error('Expected first admitted attempt')
    const publish = vi.fn(() => output())
    expect(() => local.confirm({ ...admitted.ticket, projectId: B }, publish)).toThrow()
    expect(publish).not.toHaveBeenCalled()
    f.first.exec('CREATE TABLE fixture_deliveries (version TEXT NOT NULL PRIMARY KEY)')
    const deliveries = () => f.first.prepare('SELECT version FROM fixture_deliveries').all()
    expect(() =>
      local.confirm(admitted.ticket, () => {
        f.first.prepare('INSERT INTO fixture_deliveries VALUES (?)').run('partial-v1')
        throw new Error('Synthetic local atomic commit failure')
      })
    ).toThrow('Synthetic local atomic commit failure')
    expect(deliveries()).toEqual([])
    stableCode(
      () =>
        local.confirm(admitted.ticket, () => {
          f.first.prepare('INSERT INTO fixture_deliveries VALUES (?)').run('invalid-v2')
          const invalidOutput = output('invalid-v2')
          invalidOutput.output.sourcePortId = 'out-text'
          return invalidOutput
        }),
      'FLOW_MCP_EVIDENCE_INVALID'
    )
    expect(deliveries()).toEqual([])
    expect(local.startDispatch(intent, row.businessActionId, APPROVED_2).started).toBe(false)
    local.recoverInterrupted()
    expect(local.read(A, row.businessActionId)).toMatchObject({ state: 'unknown' })
    expect(local.confirm(admitted.ticket, publish)).toMatchObject({ state: 'unknown' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('rejects the final dispatch boundary in an uncommitted transaction, before any simulated send', () => {
    const fixture = databaseFixture()
    const writer = new FlowMcpLedger(fixture.first)
    const observer = new FlowMcpLedger(fixture.connect())
    const intent = prepared().identity
    const reservation = writer.reserve(intent)
    const sender = vi.fn()
    fixture.first.transaction(() => {
      stableCode(() => {
        const admission = writer.startDispatch(intent, reservation.businessActionId, APPROVED_1)
        if (admission.started) sender()
      }, 'FLOW_MCP_DURABILITY_REQUIRED')
      expect(observer.read(A, reservation.businessActionId)).toEqual(reservation)
    })()
    expect(sender).not.toHaveBeenCalled()
    expect(observer.read(A, reservation.businessActionId)).toEqual(reservation)
    const real = writer.startDispatch(intent, reservation.businessActionId, APPROVED_2)
    expect(real.started).toBe(true)
    if (real.started) {
      expect(writer.markUnknown(real.ticket)).toMatchObject({ state: 'unknown' })
      expect(writer.markUnknown(real.ticket)).toMatchObject({ state: 'unknown' })
    }
    expect(observer.startDispatch(intent, reservation.businessActionId, APPROVED_1).started).toBe(
      false
    )
  })

  it('lets an explicitly separate, trusted new occurrence use identical arguments after confirmed history', () => {
    const fixture = databaseFixture()
    const ledger = new FlowMcpLedger(fixture.first)
    const first = prepared()
    const original = ledger.reserve(first.identity)
    const firstRun = ledger.startDispatch(first.identity, original.businessActionId, APPROVED_1)
    if (!firstRun.started) throw new Error('First synthetic action not admitted')
    const firstReceipt = output()
    const publish = vi.fn(() => firstReceipt)
    ledger.confirm(firstRun.ticket, publish)
    const persisted = ledger.read(A, original.businessActionId)
    expect(ledger.confirm(firstRun.ticket, publish)).toEqual(persisted)
    expect(
      ledger.startDispatch(first.identity, original.businessActionId, APPROVED_2).started
    ).toBe(false)
    expect(publish).toHaveBeenCalledTimes(1)

    const newOccurrence = prepared({ anchor: digest('9') })
    expect(newOccurrence.arguments).toEqual(first.arguments)
    const second = ledger.reserve(newOccurrence.identity)
    expect(second.businessActionId).not.toBe(original.businessActionId)
    const next = ledger.startDispatch(newOccurrence.identity, second.businessActionId, APPROVED_2)
    expect(next.started).toBe(true)
    if (next.started) ledger.confirm(next.ticket, () => output('synthetic-v2'))
    expect(ledger.read(A, original.businessActionId)).toEqual(persisted)
  })
})
