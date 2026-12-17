import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrateDatabase, DB_SCHEMA_VERSION } from '../src/main/store/db-migrations'
import { FlowMcpLedger } from '../src/main/agent-flow/flow-mcp-ledger'
import { flowMcpRecipientFingerprint, readFlowMcpToolMetadata } from '../src/main/agent-flow/flow-mcp-recipient'
import { prepareFlowMcpIntent } from '../src/main/agent-flow/flow-mcp-intent'
import type { FlowMcpTool } from '../src/shared/agent-flow/flow-mcp-tool'

const hash = (value: string): string => 'sha256:' + value.repeat(64)
const project = 'project-receiver'
const tool: FlowMcpTool = {
  protocol: 'flow-mcp-tool-v1',
  adapter: { id: 'memory-fixture', version: '1', contractHash: hash('a') },
  recipient: { connectionId: 'receiver-one', toolName: 'create_label', toolHash: hash('b'), recipientFingerprint: hash('c') },
  inputs: [{ key: 'label', kind: 'string' }], resultSchema: { id: 'list.items', version: 1 }
}
const toolList = [{
  name: tool.recipient.toolName, description: 'test descriptor', contentHash: tool.recipient.toolHash,
  inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false }
}]
const dbs: Database.Database[] = []
afterEach(() => { for (const db of dbs.splice(0)) db.close() })

function open(): Database.Database {
  const db = new Database(':memory:')
  dbs.push(db)
  return db
}
function row(db: Database.Database): void {
  db.prepare('INSERT INTO pi_servers(project_id,server_id,name,transport,endpoint,secret,enabled,tools_json) VALUES (?,?,?,?,?,?,?,?)')
    .run(project, tool.recipient.connectionId, 'fixture', 'http', 'http://127.0.0.1:1/mcp',
      'inaccessible-vault-reference', 1, JSON.stringify(toolList))
}
function reason(action: () => unknown, code: string): void {
  try { action() } catch (error) { expect(error).toMatchObject({ code }); return }
  throw new Error('Expected guarded rejection: ' + code)
}

describe('native read-only recipient metadata with M45 revision', () => {
  it('upgrades a pre-revision device while retaining declared descriptors and the original secret reference', () => {
    const db = open()
    // Build the actual pre-revision schema; a hand-stamped partial v43
    // represents neither of the two database lineages used by preview builds.
    expect(() => migrateDatabase({
      exec(sql) {
        if (sql.includes('ADD COLUMN flow_mcp_revision')) throw new Error('before revision')
        db.exec(sql)
      },
      pragma: (sql, options) => db.pragma(sql, options)
    })).toThrow('before revision')
    expect(db.pragma('user_version', { simple: true })).toBe(44)
    row(db)
    expect(migrateDatabase(db)).toBe(44)
    expect(db.pragma('user_version', { simple: true })).toBe(DB_SCHEMA_VERSION)
    const prepare = vi.spyOn(db, 'prepare')
    const metadata = readFlowMcpToolMetadata(db, project, tool)
    expect(metadata).toMatchObject({ endpoint: 'http://127.0.0.1:1/mcp', toolName: 'create_label', toolHash: hash('b') })
    expect(metadata.revision).toMatch(/^[a-f0-9]{32}$/)
    expect(JSON.stringify(metadata)).not.toContain('inaccessible-vault-reference')
    expect(prepare.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(/secret|pi_grants|SELECT \*/i)
    prepare.mockRestore()
    expect(db.prepare('SELECT secret FROM pi_servers').get()).toEqual({ secret: 'inaccessible-vault-reference' })
  })

  it('stamp stays stable on rename/no-op; stop/start, key rotation and replacement invalidate it', () => {
    const db = open()
    migrateDatabase(db)
    row(db)
    const metadata = (): ReturnType<typeof readFlowMcpToolMetadata> => readFlowMcpToolMetadata(db, project, tool)
    const old = metadata()
    db.exec("UPDATE pi_servers SET name='renamed',enabled=1")
    expect(metadata()).toEqual(old)
    db.exec("UPDATE pi_servers SET enabled=0")
    reason(metadata, 'FLOW_MCP_RECEIVER_UNAVAILABLE')
    db.exec("UPDATE pi_servers SET enabled=1")
    const next = metadata()
    expect(next.revision).not.toBe(old.revision)
    db.exec("UPDATE pi_servers SET secret='new-local-vault-reference'")
    const third = metadata()
    expect(third.revision).not.toBe(next.revision)
    db.exec('DELETE FROM pi_servers')
    row(db)
    const fourth = metadata()
    expect(fourth.revision).not.toBe(third.revision)
    expect(new Set([old, next, third, fourth].map((item) => flowMcpRecipientFingerprint(item, hash('d')))).size).toBe(4)
    expect(flowMcpRecipientFingerprint(fourth, hash('d'))).not.toBe(flowMcpRecipientFingerprint(fourth, hash('e')))
  })

  it.each(['local-stdio', 'nonlocal-plain-http', 'query', 'no-tool-version', 'free-schema'])(
    'rejects %s without querying credentials or starting a broker', (option) => {
      const db = open()
      migrateDatabase(db)
      row(db)
      if (option === 'local-stdio') db.exec("UPDATE pi_servers SET transport='stdio'")
      if (option === 'nonlocal-plain-http') db.exec("UPDATE pi_servers SET endpoint='http://not-local.invalid/mcp'")
      if (option === 'query') db.exec("UPDATE pi_servers SET endpoint='https://inert.invalid/mcp?query=not-allowed'")
      if (option === 'no-tool-version') db.exec("UPDATE pi_servers SET tools_json='[]'")
      if (option === 'free-schema') db.prepare('UPDATE pi_servers SET tools_json=?').run(JSON.stringify([{
        ...toolList[0], inputSchema: { ...toolList[0]!.inputSchema, additionalProperties: true }
      }]))
      reason(() => readFlowMcpToolMetadata(db, project, tool),
        ['no-tool-version', 'free-schema'].includes(option) ? 'FLOW_MCP_RECEIVER_CHANGED' : 'FLOW_MCP_RECEIVER_UNAVAILABLE')
    }
  )

  it('only exact positive reconciliation can settle an uncertain result; no repeat from a second project', () => {
    const db = open()
    migrateDatabase(db)
    const ledger = new FlowMcpLedger(db)
    const input = {
      projectId: project, occurrence: { anchor: hash('1'), slot: 'stable-write' }, tool,
      projections: [{ targetPortId: 'in-label', value: 'fixture' }],
      semantics: { audience: hash('2'), family: 'stable-write', effect: { label: 'fixture' } }
    }
    const { identity } = prepareFlowMcpIntent(input)
    const reserved = ledger.reserve(identity, 'never-repeat-effect')
    const publish = vi.fn(() => ({
      responseDigest: hash('d'),
      output: { assetId: 'verified-evidence', versionId: '1', sourceNodeId: 'shape:carrier', sourcePortId: 'out-json' }
    }))
    expect(ledger.confirmReconciled(identity, reserved.businessActionId, publish).state).toBe('reserved')
    expect(publish).not.toHaveBeenCalled()
    const admission = ledger.startDispatch(identity, reserved.businessActionId, hash('0'))
    if (!admission.started) throw new Error('Expected durable reservation to win admission')
    expect(ledger.markUnknown(admission.ticket).state).toBe('unknown')
    reason(() => ledger.confirmReconciled({ ...identity, requestDigest: hash('5') }, reserved.businessActionId, publish),
      'FLOW_MCP_OCCURRENCE_CONFLICT')
    expect(publish).not.toHaveBeenCalled()
    const receipt = ledger.confirmReconciled(identity, reserved.businessActionId, publish)
    expect(receipt.state).toBe('confirmed')
    expect(ledger.confirmReconciled(identity, reserved.businessActionId, publish)).toEqual(receipt)
    expect(publish).toHaveBeenCalledOnce()
    expect(ledger.startDispatch(identity, reserved.businessActionId, hash('6')).started).toBe(false)
    const other = prepareFlowMcpIntent({ ...input, projectId: 'different-project' }).identity
    reason(() => ledger.reserve(other, 'never-repeat-effect'), 'FLOW_MCP_EFFECT_PREVIOUSLY_COMPLETED')
  })
})
