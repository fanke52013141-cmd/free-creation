import { describe, expect, it } from 'vitest'
import {
  buildMcpToolsList,
  MCP_CORE_OPERATION_IDS,
  MCP_META_TOOL_NAMES,
  MCP_SERVER_INSTRUCTIONS,
  parseOpsCallArgs,
  resolveMcpProfile,
  runOpsSchema,
  runOpsSearch
} from '../src/local-agent/mcp-profile'
import {
  ACCESS_OPERATIONS,
  advertisedJsonSchema,
  operationDirectory,
  toolInputSchema,
  type AccessOperationId
} from '../src/shared/agent-access/registry'

describe('MCP progressive disclosure (core vs full profile)', () => {
  it('defaults to core profile and supports explicit --profile full / env override', () => {
    expect(resolveMcpProfile(['mcp', 'serve'], {})).toBe('core')
    expect(resolveMcpProfile(['mcp', 'serve', '--profile', 'full'], {})).toBe('full')
    expect(resolveMcpProfile(['mcp', 'serve', '--profile=full'], {})).toBe('full')
    expect(resolveMcpProfile(['mcp', 'serve'], { CANVAS_MCP_PROFILE: 'full' })).toBe('full')
  })

  it('shrinks tools/list payload by >90% in core profile while keeping <=28 tools', () => {
    const core = buildMcpToolsList('core')
    const full = buildMcpToolsList('full')
    expect(full.length).toBe(Object.keys(ACCESS_OPERATIONS).length)
    expect(core.length).toBeLessThanOrEqual(28)
    expect(core.every((tool) => tool.outputSchema === undefined)).toBe(true)

    const coreBytes = Buffer.byteLength(JSON.stringify(core), 'utf8')
    const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8')
    expect(coreBytes).toBeLessThan(fullBytes * 0.1)

    // Every declared core operation ID must exist in ACCESS_OPERATIONS with no duplicates (prevents phantom tools)
    expect(new Set(MCP_CORE_OPERATION_IDS).size).toBe(MCP_CORE_OPERATION_IDS.length)
    for (const opId of MCP_CORE_OPERATION_IDS) {
      expect(Object.hasOwn(ACCESS_OPERATIONS, opId), `missing opId in registry: ${opId}`).toBe(true)
    }
    expect(core.length).toBe(MCP_CORE_OPERATION_IDS.length + 3)

    // Core profile directly exposes scheme-A graph patch preview ops, composite execute, and meta-tools
    const names = new Set(core.map((t) => t.name))
    expect(names.has('graph_patch_propose')).toBe(true)
    expect(names.has('graph_patch_confirm')).toBe(true)
    expect(names.has('graph_patch_discard')).toBe(true)
    expect(names.has('composite_execute')).toBe(true)
    expect(names.has('composite_execute_wait')).toBe(true)
    expect(names.has(MCP_META_TOOL_NAMES.search)).toBe(true)
    expect(names.has(MCP_META_TOOL_NAMES.schema)).toBe(true)
    expect(names.has(MCP_META_TOOL_NAMES.call)).toBe(true)
    expect(names.has('flowAgent_build_propose')).toBe(false)
    expect(MCP_SERVER_INSTRUCTIONS).toContain('graph_patch_propose')
    expect(MCP_SERVER_INSTRUCTIONS).toContain('idempotencyKey')
    expect(MCP_SERVER_INSTRUCTIONS).toContain('in-images')
    expect(MCP_SERVER_INSTRUCTIONS).toContain('composite_execute')
  })

  it('guides canvas and node-flow callers to their own receipt, confirmation, and output paths', () => {
    const lines = MCP_SERVER_INSTRUCTIONS.split('\n')
    const canvas = lines.find((line) => line.includes('Canvas execution:'))
    const composite = lines.find((line) => line.includes('Published node flow:'))
    const recovery = lines.find((line) => line.includes('OUTCOME_UNKNOWN'))
    expect(canvas).toContain('taskId')
    expect(canvas).toContain('run_wait')
    expect(canvas).toContain('output_get')
    expect(canvas).not.toContain('composite_execute')
    expect(composite).toContain('confirmCost=true')
    expect(composite).toContain('in-<id>')
    expect(composite).toContain('runId')
    expect(composite).toContain('composite_execute_wait')
    expect(composite).not.toMatch(/\b(?:run_wait|output_get)\b/)
    expect(recovery).toContain('same key and intent')
    expect(MCP_SERVER_INSTRUCTIONS).not.toMatch(/\ball \d+ node types/i)
  })

  it('uses the same optional-default projection as CLI for the complete registry', () => {
    const registry = new Map((operationDirectory() as Array<{
      operationId: AccessOperationId
      inputSchema: Record<string, unknown>
    }>).map((op) => [op.operationId, op.inputSchema]))
    const full = new Map(buildMcpToolsList('full').map((entry) => [entry.name, entry]))
    const core = new Map(buildMcpToolsList('core').map((entry) => [entry.name, entry]))
    for (const [id, cli] of registry) {
      const toolName = id.replaceAll('.', '_')
      const advertised = full.get(toolName)?.inputSchema
      const byId = runOpsSchema({ operationId: id })
      expect(byId.ok, id).toBe(true)
      if (!byId.ok) throw new Error(id)
      expect(advertised, id).toEqual(advertisedJsonSchema(toolInputSchema(id)))
      expect(byId.data.inputSchema, id).toEqual(advertised)
      const direct = core.get(toolName)
      if (direct) expect(direct.inputSchema, id).toEqual(advertised)
      const cliBody = Object.fromEntries(Object.entries(cli).filter(([key]) => key !== '$schema'))
      // MCP wraps business input; recursive definitions live on the envelope root.
      const wrapped = (advertised?.properties as Record<string, Record<string, unknown>>)?.input
      const mcpBody = { ...wrapped, ...(advertised?.$defs ? { $defs: advertised.$defs } : {}) }
      expect(mcpBody, id).toEqual(cliBody)
    }
    expect(core.get(MCP_META_TOOL_NAMES.search)?.inputSchema.required ?? []).not.toContain('limit')
    expect(core.get(MCP_META_TOOL_NAMES.call)?.inputSchema.required).toEqual(['operationId'])
  })

  it('advertises default=false without relaxing cost, confirmation, or request ownership fields', () => {
    const full = new Map(buildMcpToolsList('full').map((entry) => [entry.name, entry.inputSchema]))
    const schema = (name: string) => full.get(name)!
    const input = (name: string) => (schema(name).properties as Record<string, {
      required: string[]; properties: Record<string, { default?: unknown }>
    }>).input
    const key = Date.now() + ':550e8400-e29b-41d4-a716-446655440000'
    expect(schema('node_execute').required).toContain('idempotencyKey')
    expect(input('node_execute').required).not.toContain('confirmPaidRerun')
    expect(input('node_execute').properties.confirmPaidRerun.default).toBe(false)
    expect(toolInputSchema('node.execute').parse({
      input: { projectId: 'p', expectedGraphVersion: 0, nodeIds: ['shape:n'] }, idempotencyKey: key
    }).input).toMatchObject({ mode: 'subgraph', confirmPaidRerun: false })
    expect(input('provider_testConnection').properties.confirmNetwork.default).toBe(false)
    expect(input('provider_testConnection').required).not.toContain('confirmNetwork')
    expect(toolInputSchema('provider.testConnection').parse({
      input: { providerId: 'fixture' }, idempotencyKey: key
    }).input).toMatchObject({ confirmNetwork: false })
    expect(input('composite_run_submitHuman').required).toEqual(['runId', 'nodeId', 'value'])
    expect(schema('composite_run_submitHuman').required).toContain('idempotencyKey')
    expect(toolInputSchema('composite.run.submitHuman').safeParse({
      input: { runId: 'run', nodeId: 'person', confirmed: true }, idempotencyKey: key
    }).success).toBe(false)
  })

  it('discovers and validates extended operations via canvas_ops_search / schema / call', () => {
    const found = runOpsSearch({ group: 'library', limit: 10 })
    expect(found.ok).toBe(true)
    if (found.ok) {
      expect(found.data.matched).toBeGreaterThan(0)
      expect(found.data.operations.every((op) => op.operationId.startsWith('library'))).toBe(true)
    }

    const schema = runOpsSchema({ operationId: 'skill.list' })
    expect(schema.ok).toBe(true)
    if (schema.ok) {
      expect(schema.data.operationId).toBe('skill.list')
      expect(schema.data.inputSchema).toBeTruthy()
    }

    const missing = runOpsSchema({ operationId: 'nonexistent.op' })
    expect(missing.ok).toBe(false)

    const call = parseOpsCallArgs({
      operationId: 'skill.list',
      input: { offset: 0, limit: 10 },
      requestId: 'req-1'
    })
    expect(call.ok).toBe(true)
    if (call.ok) {
      expect(call.operationId).toBe('skill.list')
      expect(call.args).toMatchObject({ input: { offset: 0, limit: 10 }, requestId: 'req-1' })
    }
  })
})
