import { describe, expect, it, vi } from 'vitest'
import { buildScopedToolObservationPlan } from '../src/main/agent-flow/host-scoped-observation'
import { buildEffectiveInputPlan } from '../src/shared/agent-flow/effective-input-plan'
import type { FlowCommandReceipt } from '../src/shared/agent-flow/commands'

const hostedPlanHash = 'sha256:' + 'a'.repeat(64)
const version = {
  assetId: 'tool-asset', versionId: 'v1', sourceNodeId: 'owned-tool', sourcePortId: 'out-json'
}
const primary = buildEffectiveInputPlan({
  scope: {
    projectId: 'p', runId: 'root', taskId: 'child', stageKey: 'expert', round: 2,
    definitionRevision: 'sha256:' + 'f'.repeat(64)
  },
  budgetBytes: 4096, selectors: [], deliveries: [], grants: [], slots: []
})
const committed: FlowCommandReceipt = {
  commandId: 'command-1', projectId: 'p', taskId: 'child', targetNodeId: 'owned-tool',
  state: 'committed', runId: 'delivery-1', inputs: [],
  outputRefs: [version], effectiveInputPlanHash: hostedPlanHash
}
const observation = { toolNodeId: 'owned-tool', sourcePortId: 'out-json', path: 'allowed', required: true }

function setup() {
  const resolve = vi.fn(() => ({
    kind: 'json' as const,
    data: { allowed: 'brief accepted observation', denied: 'NEVER_RETURN_SECRET' }
  }))
  const input = {
    primary, hostedPlanHash, ownedToolNodeIds: ['owned-tool'],
    observations: [observation], receipts: [committed], resolve
  }
  return { input, resolve }
}

describe('scoped tool observations', () => {
  it('does not load any result if there is no declaration or the tool has not run yet', () => {
    const { input, resolve } = setup()
    expect(buildScopedToolObservationPlan({ ...input, observations: [] })).toBeUndefined()
    expect(buildScopedToolObservationPlan({ ...input, receipts: [] })).toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('projects just the owner-declared field from a verified committed receipt', () => {
    const { input, resolve } = setup()
    const plan = buildScopedToolObservationPlan(input)!
    expect(plan.scopeHash).toBe(primary.scopeHash)
    expect(plan.entries).toHaveLength(1)
    expect(plan.entries[0]).toMatchObject({
      value: { kind: 'json', data: 'brief accepted observation' },
      consumer: { kind: 'model' },
      ref: version
    })
    expect(JSON.stringify(plan)).not.toContain('NEVER_RETURN_SECRET')
    expect(resolve).toHaveBeenCalledExactlyOnceWith(version)
  })

  it('rejects another owner, task, project or hosted plan before loading the asset', () => {
    const { input, resolve } = setup()
    expect(() => buildScopedToolObservationPlan({
      ...input, ownedToolNodeIds: ['someone-else']
    })).toThrow('FLOW_SCOPED_OBSERVATION_SCOPE_INVALID')
    for (const receipt of [
      { ...committed, taskId: 'old-child' },
      { ...committed, projectId: 'other' },
      { ...committed, effectiveInputPlanHash: undefined }
    ]) expect(() => buildScopedToolObservationPlan({ ...input, receipts: [receipt] }))
      .toThrow('AGENT_OBSERVATION_UNVERIFIED')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('does not substitute an old successful invocation for the latest failed or pending result', () => {
    const { input, resolve } = setup()
    for (const state of ['failed', 'pending'] as const) {
      const receipts = [committed, {
        ...committed, commandId: 'command-2', state, outputRefs: []
      }]
      expect(() => buildScopedToolObservationPlan({ ...input, receipts }))
        .toThrow('FLOW_SCOPED_OBSERVATION_MISSING')
      expect(buildScopedToolObservationPlan({
        ...input, receipts, observations: [{ ...observation, required: false }]
      })).toBeUndefined()
    }
    expect(resolve).not.toHaveBeenCalled()
  })

  it('does not choose a first result at an ambiguous port or exceed the combined data budget', () => {
    const { input, resolve } = setup()
    expect(() => buildScopedToolObservationPlan({
      ...input, receipts: [{ ...committed, outputRefs: [version, { ...version, versionId: 'v2' }] }]
    })).toThrow('FLOW_SCOPED_OBSERVATION_AMBIGUOUS')
    expect(resolve).not.toHaveBeenCalled()
    expect(() => buildScopedToolObservationPlan({
      ...input, primary: { ...primary, budget: { ...primary.budget, usedBytes: 4095 } }
    })).toThrow('FLOW_CONTEXT_OVER_BUDGET')
  })
})
