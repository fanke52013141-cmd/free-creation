// Checks three real, compiled client transports in an isolated, absent-workbench profile.
// This is deliberately only the negative half of whole-canvas acceptance.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { mkdtemp, readdir, rm } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { startWireClient } = require('./lib/mcp-wire-client.cjs')

async function main() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-whole-closed-'))
  const cli = path.resolve(__dirname, '../../out/main/local-agent.js')
  const profile = ['--data-dir', dir]
  const projectId = 'qa-closed-canvas'
  const operations = [
    ['graph.runPlan', { projectId }],
    ['graph.execute', { projectId, expectedGraphVersion: 1, expectedScopeHash: 'a'.repeat(64) }]
  ]
  const wrap = (input) => ({ input, idempotencyKey: Date.now() + ':' + randomUUID() })
  const evidence = []
  const refused = (result, operation, transport) => {
    assert.equal(result.status, 'failed', transport + '/' + operation)
    assert.equal(result.error?.code, 'APP_NOT_RUNNING', transport + '/' + operation)
    assert.equal(result.error?.phase, 'connect')
    assert.equal(result.error?.taskId, undefined)
    assert.equal(result.data?.taskId, undefined)
    evidence.push({ operation, transport, code: result.error.code })
  }

  let sdk
  let transport
  let wire
  try {
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'mcp', 'serve', '--stdio', '--profile', 'core', ...profile],
      stderr: 'ignore'
    })
    sdk = new Client({ name: 'fc-whole-closed-qa', version: '1' }, { capabilities: {} })
    await sdk.connect(transport)
    const discovery = await sdk.listTools()
    assert(discovery.tools.some((tool) => tool.name === 'canvas_ops_call'))
    wire = await startWireClient(dir, { cli })
    for (const [operation, input] of operations) {
      const proc = spawnSync(process.execPath, [cli, ...operation.split('.'), ...profile], {
        input: JSON.stringify(wrap(input)),
        encoding: 'utf8',
        timeout: 45000
      })
      if (proc.error) throw proc.error
      assert.notEqual(proc.status, 0)
      refused(JSON.parse(proc.stdout), operation, 'cli')
      const throughCore = await sdk.callTool({
        name: 'canvas_ops_call',
        arguments: { operationId: operation, ...wrap(input) }
      })
      refused(throughCore.structuredContent, operation, 'mcp-sdk-core')
      refused(await wire.call(operation, input), operation, 'mcp-independent-full')
    }
    const executeInput = operations[1][1]
    for (const [operation, input] of [
      ['node.execute', { projectId, expectedGraphVersion: 1, mode: 'subgraph',
        nodeIds: Array.from({ length: 51 }, (_, idx) => `shape:qa-${idx}`) }],
      ['graph.execute', { ...executeInput, confirmPaidRerun: true }]
    ]) {
      const proc = spawnSync(process.execPath, [cli, ...operation.split('.'), ...profile], {
        input: JSON.stringify(wrap(input)), encoding: 'utf8', timeout: 45000
      })
      if (proc.error) throw proc.error
      assert.equal(proc.status, 2)
      const result = JSON.parse(proc.stdout)
      assert.equal(result.error?.code, 'INVALID_INPUT')
      assert.equal(result.error?.phase, 'validate')
      evidence.push({ operation, transport: 'cli', code: result.error.code })
    }
    assert.deepEqual(await readdir(dir), [], 'closed workbench should not create or reserve work')
    console.log(JSON.stringify({ ok: true, desktop: 'absent', checks: evidence, newFiles: 0, paidCalls: 0 }))
  } finally {
    wire?.close()
    await sdk?.close().catch(() => {})
    await transport?.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1 })
