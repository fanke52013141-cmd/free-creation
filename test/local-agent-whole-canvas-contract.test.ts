import { describe, expect, it } from 'vitest'
import { buildMcpToolsList, runOpsSchema, runOpsSearch } from '../src/local-agent/mcp-profile'
import {
  ACCESS_OPERATIONS,
  ACCESS_OUTPUTS,
  operationSpec,
  toolInputSchema
} from '../src/shared/agent-access/registry'

const scope = {
  projectId: 'p',
  mode: 'canvas',
  graphVersion: 2,
  scopeHash: 'a'.repeat(64),
  nodeCount: 51,
  edgeCount: 0
}
const input = {
  projectId: scope.projectId,
  expectedGraphVersion: scope.graphVersion,
  expectedScopeHash: scope.scopeHash
}
const idempotencyKey = '1764244200000:550e8400-e29b-41d4-a716-446655440000'
const base = {
  projectId: 'p',
  taskId: 'task-1',
  source: 'node-run',
  state: 'running',
  cancelRequested: false,
  error: null,
  createdAt: 1,
  updatedAt: 2,
  hostResident: true
}

describe('whole-canvas public contract', () => {
  it('allows only scope-bound submission, without any manual list or preauthorisation flags', () => {
    expect(toolInputSchema('graph.runPlan').safeParse({ input: { projectId: 'p' } }).success).toBe(
      true
    )
    expect(toolInputSchema('graph.execute').safeParse({ input }).success).toBe(false)
    expect(toolInputSchema('graph.execute').safeParse({ input, idempotencyKey }).success).toBe(true)
    for (const rejected of [
      { projectId: 'p', expectedGraphVersion: 2 },
      { projectId: 'p', expectedScopeHash: scope.scopeHash },
      { ...input, expectedScopeHash: 'A'.repeat(64) },
      { ...input, nodeIds: ['shape:n1'] },
      { ...input, confirmPaidRerun: true },
      { ...input, inputs: [] },
      { ...input, mode: 'single' }
    ])
      expect(ACCESS_OPERATIONS['graph.execute'].input.safeParse(rejected).success).toBe(false)
    expect(operationSpec('graph.runPlan')).toMatchObject({
      effect: 'read',
      cost: 'none',
      openWorld: false
    })
    expect(operationSpec('graph.execute')).toMatchObject({
      effect: 'execute',
      cost: 'possible',
      openWorld: true
    })
  })
  it('round-trips compact receipts independently of explicit target limits', () => {
    expect(ACCESS_OUTPUTS['graph.runPlan'].parse(scope)).toEqual(scope)
    const accepted = { ...scope, taskId: 'task-1', accepted: true, state: 'accepted' }
    expect(ACCESS_OUTPUTS['graph.execute'].parse(accepted)).toEqual(accepted)
    for (const state of ['completed', 'failed', 'cancelled', 'handed-off'])
      expect(ACCESS_OUTPUTS['graph.execute'].safeParse({ ...accepted, state }).success).toBe(true)
    for (const id of ['run.get', 'run.wait'] as const) {
      expect(ACCESS_OUTPUTS[id].parse({ ...base, ...scope })).toEqual({ ...base, ...scope })
      expect(
        ACCESS_OUTPUTS[id].safeParse({ ...base, ...scope, nodeIds: ['shape:n'] }).success
      ).toBe(false)
      expect(
        ACCESS_OUTPUTS[id].safeParse({ ...base, mode: 'single', nodeIds: ['shape:n'] }).success
      ).toBe(true)
      expect(
        ACCESS_OUTPUTS[id].safeParse({
          ...base,
          ...scope,
          state: 'handed-off',
          handoffNodeId: 'shape:manual'
        }).success
      ).toBe(true)
      expect(
        ACCESS_OUTPUTS[id].safeParse({
          ...base,
          mode: 'single',
          nodeIds: ['shape:n'],
          state: 'handed-off'
        }).success
      ).toBe(false)
      const tooMany = Array.from({ length: 51 }, (_, i) => 'shape:n' + i)
      expect(
        ACCESS_OUTPUTS[id].safeParse({ ...base, mode: 'subgraph', nodeIds: tooMany }).success
      ).toBe(false)
      expect(
        ACCESS_OPERATIONS['node.execute'].input.safeParse({
          projectId: 'p',
          expectedGraphVersion: 2,
          nodeIds: tooMany
        }).success
      ).toBe(false)
    }
  })
  it('separates acceptance of a cancel request from delivery or a stopped task', () => {
    for (const delivery of ['acknowledged', 'unconfirmed', 'not-needed']) {
      const cancel = {
        projectId: 'p',
        taskId: 'task-1',
        state: 'cancel-requested',
        cancelRequested: true,
        delivery
      }
      expect(ACCESS_OUTPUTS['run.cancel'].parse(cancel)).toEqual(cancel)
    }
    const legacy = { projectId: 'p', taskId: 'task-1', state: 'cancelled', cancelRequested: false }
    expect(ACCESS_OUTPUTS['run.cancel'].parse(legacy)).toEqual(legacy)
  })
  it('exposes the same API on full and discoverable core, keeping the core tool budget', () => {
    const full = new Map(buildMcpToolsList('full').map((t) => [t.name, t]))
    expect(buildMcpToolsList('core').length).toBeLessThanOrEqual(28)
    for (const id of ['graph.runPlan', 'graph.execute', 'run.cancel'] as const) {
      const found = runOpsSearch({ query: id })
      expect(found.ok && found.data.operations.some((r) => r.operationId === id)).toBe(true)
      const schema = runOpsSchema({ operationId: id })
      expect(schema.ok && schema.data.inputSchema).toEqual(
        full.get(id.replace('.', '_'))?.inputSchema
      )
    }
  })
})
