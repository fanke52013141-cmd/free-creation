import { describe, expect, it } from 'vitest'
import type { AgentFlowAssetRef } from '../src/shared/agent-flow/asset-ref'
import type { FlowAgentView } from '../src/shared/agent-flow/desktop-tasks'
import type { HumanGateDecision } from '../src/shared/agent-flow/human-gate'
import type { AgentTaskRecord } from '../src/main/agent-flow/task-store'
import type { CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { professionalContractHash } from '../src/main/agent-flow/professional-skills'
import { specialistWorkbench } from '../src/main/agent-flow/workbench-projection'
import { projectFlowAgentWorkbench } from '../src/shared/agent-flow/workbench'

const digest = (c: string): string => 'sha256:' + c.repeat(64)
const ref = (versionId: string): AgentFlowAssetRef =>
  ({ assetId: 'asset', versionId, sourceNodeId: 'shape:tool', sourcePortId: 'out-value' })
const v1 = ref('v1')
const v2 = ref('v2')
const gate = {
  gateId: digest('b'), taskId: 'task', waitRevision: 4, roleId: 'owner',
  candidates: [v1], proposalRefs: [v1], purpose: 'adoption' as const,
  allowed: ['approve', 'edit', 'reject', 'respond'] as const
}
const waiting: FlowAgentView = {
  taskId: 'task', state: 'waiting', waitKind: 'human', waitRevision: 4,
  humanGate: { ...gate, allowed: [...gate.allowed] }, decisions: 1, tools: 1
}
const pending = (action: HumanGateDecision['action']): FlowAgentView => ({
  ...waiting,
  humanDecisionPending: {
    gateId: gate.gateId, taskId: gate.taskId, waitRevision: gate.waitRevision,
    action, state: 'pending-resume'
  }
})
const noDelivery = { state: 'none' as const, refs: [] as [] }
const confirmed = { state: 'confirmed' as const, refs: [v2], source: 'task-ledger' as const }
const facts = {
  runId: 'run', definitionRevision: digest('a'), candidateRefs: [v1],
  declarations: [], delivery: noDelivery, stale: false
}
const decide = (action: HumanGateDecision['action'], outputRefs: AgentFlowAssetRef[]): HumanGateDecision =>
  ({ gateId: gate.gateId, action, outputRefs, sourceEventId: 'written-by-host' })

describe('Agent Flow workbench read projection', () => {
  it('explicitly distinguishes a request for a decision from a saved edit that has not been delivered', () => {
    expect(projectFlowAgentWorkbench({ ...facts, task: waiting })).toMatchObject({
      phase: 'decision-pending', candidateRefs: [v1], proposedRefs: [v1], delivery: noDelivery,
      scope: { runId: 'run', taskId: 'task', waitRevision: 4, definitionRevision: digest('a'), gateId: gate.gateId }
    })
    const edited = projectFlowAgentWorkbench({
      ...facts, task: pending('edit'), gateDecision: decide('edit', [v2]), delivery: confirmed
    })
    expect(edited).toMatchObject({
      phase: 'delivery-pending', candidateRefs: [v1], proposedRefs: [v1],
      decision: { action: 'edit', state: 'pending-resume', selectedRefs: [v2] },
      delivery: { state: 'pending', refs: [] }
    })
    expect(edited.delivery.refs).toEqual([])
    expect(projectFlowAgentWorkbench({
      ...facts, task: { ...pending('edit'), humanDecisionPending: {
        ...pending('edit').humanDecisionPending!, state: 'resume-recorded'
      } }, gateDecision: decide('edit', [v2])
    }).decision?.state).toBe('resume-recorded')
  })

  it.each(['reject', 'respond'] as const)('never treats a saved %s as adoption', (action) => {
    expect(projectFlowAgentWorkbench({
      ...facts, task: pending(action), gateDecision: decide(action, []), delivery: confirmed
    })).toMatchObject({
      phase: 'decision-pending', decision: { action, selectedRefs: [] }, delivery: noDelivery
    })
  })

  it('separates stale, mismatched decision evidence, rejection and unknown results', () => {
    const expected = { ...facts, task: pending('edit'), gateDecision: decide('edit', [v2]), delivery: confirmed }
    const stale = projectFlowAgentWorkbench({ ...expected, stale: true })
    expect(stale).toMatchObject({ phase: 'stale', delivery: noDelivery, candidateRefs: [], proposedRefs: [] })
    expect(stale).not.toHaveProperty('decision')
    expect(stale.scope).not.toHaveProperty('gateId')
    const mismatch = projectFlowAgentWorkbench({ ...expected, gateDecision: { ...expected.gateDecision, gateId: digest('c') } })
    expect(mismatch).toMatchObject({ phase: 'blocked', code: 'HUMAN_DECISION_INVALID', delivery: noDelivery })
    expect(mismatch).not.toHaveProperty('decision')
    expect(projectFlowAgentWorkbench({
      ...facts, task: { ...waiting, state: 'blocked', code: 'HUMAN_REJECTED' }
    })).toMatchObject({ phase: 'rejected', delivery: noDelivery })
    expect(projectFlowAgentWorkbench({
      ...facts, task: { ...waiting, waitKind: 'reconcile', code: 'FLOW_COMMAND_OUTCOME_UNKNOWN' }
    })).toMatchObject({ phase: 'external-unknown', delivery: noDelivery })
  })

  it('does not label legacy, missing, or empty-input grants as the same case', () => {
    const ready = {
      state: 'ready' as const, taskId: 'task', waitRevision: 4, planHash: digest('a'),
      budget: { limitBytes: 20, usedBytes: 0, visibleBytes: 0 }, entries: []
    }
    expect(projectFlowAgentWorkbench({ ...facts, task: waiting }).inputs).toEqual({ state: 'legacy' })
    expect(projectFlowAgentWorkbench({
      ...facts, task: waiting, effectiveInputs: { state: 'unrecorded' }
    }).inputs).toEqual({ state: 'unrecorded' })
    expect(projectFlowAgentWorkbench({ ...facts, task: waiting, effectiveInputs: ready }).inputs)
      .toEqual({ state: 'ready', count: 0 })
    expect(projectFlowAgentWorkbench({ ...facts, task: waiting, effectiveInputs: { ...ready, waitRevision: 3 } }).inputs)
      .toEqual({ state: 'unavailable', code: 'AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH' })
  })
})

function completeFacts() {
  const task = { ...waiting, state: 'completed' as const, waitKind: null, humanGate: undefined }
  const record = {
    state: 'completed', waitKind: 'human', waitRevision: 4, outputRefs: [v2],
    snapshot: {
      projectId: 'project', agentNodeId: 'shape:expert', taskId: 'task',
      semanticRevision: digest('a'), config: { interactionMode: 'collaborative' }
    }
  } as AgentTaskRecord
  return {
    record, task, semanticRevision: digest('a'), parent: null as CoordinationRun | null,
    receipts: () => [], hasLegacyPublication: () => false,
    humanAccepted: () => true, outputsAvailable: () => true
  }
}
function coordinator(): CoordinationRun {
  return {
    projectId: 'project', nodeId: 'shape:coordinator', taskId: 'run', scopeRevision: 'e'.repeat(64),
    state: 'running', config: { executionMode: 'fixed-order',
      stages: [{ stageKey: 'expert-key', nodeId: 'shape:expert' }] },
    children: [{ nodeId: 'shape:expert', taskId: 'task', state: 'completed', outputs: [v2] }]
  } as CoordinationRun
}
const stage = {
  schemaVersion: 1 as const, stageKey: 'expert-key', nodeId: 'shape:expert', taskId: 'task',
  outputRefs: [v2], definitionRevision: digest('e'), humanDecided: true, reviewPassed: false,
  acceptedAt: 2, stale: false
}

describe('manual revision workbench binding', () => {
  it('keeps the prior official identity until B; a newer provisional task cannot appear as current', () => {
    const old = completeFacts()
    old.record.snapshot.coordinatorTaskId = 'run'
    const parent = coordinator()
    parent.stageDeliveries = [stage]
    parent.stageRevision = { revisionId: 'revision-1', oldTaskId: 'task', newTaskId: 'manual-new' }
    parent.children.push({ ...parent.children[0], taskId: 'manual-new', stageRevisionRound: 2 })
    expect(specialistWorkbench({ ...old, parent }).delivery).toMatchObject({state: 'confirmed',refs: [v2]})
    const provisional = completeFacts()
    provisional.record.snapshot.coordinatorTaskId = 'run'
    provisional.record.snapshot.taskId = 'manual-new'
    provisional.task.taskId = 'manual-new'
    provisional.record.snapshot.revisionOf = {
      revisionId: 'revision-1', oldTaskId: 'task', round: 2, baseRef: v2, baseDigest: digest('c')
    }
    expect(specialistWorkbench({ ...provisional, parent })).toMatchObject({
      phase: 'delivery-pending', delivery: {state: 'pending', refs: []}
    })
    // B must replace the binding and prove the exact new revision, not re-use old consent.
    delete parent.stageRevision
    parent.children = parent.children.slice(1)
    parent.stageDeliveries = [{...stage, taskId: 'manual-new'}]
    expect(specialistWorkbench({...provisional,parent}).delivery.state).toBe('unavailable')
    parent.stageDeliveries = [{...stage, taskId: 'manual-new',
      sourceRevisionId: 'revision-1', previousRefs: [v1]}]
    expect(specialistWorkbench({...provisional,parent,outputsAvailable:()=>false}).delivery.state).toBe('unavailable')
    expect(specialistWorkbench({...provisional,parent}).delivery.state).toBe('confirmed')
    parent.stageRefreshRequired = ['shape:expert']
    expect(specialistWorkbench({...provisional,parent})).toMatchObject({
      phase:'stale',delivery:{state:'none',refs:[]}
    })
  })
})

describe('specialist authoritative delivery evidence', () => {
  it('reports a standalone completed asset only if the immutable version and exact consent still exist', () => {
    const checks = completeFacts()
    expect(specialistWorkbench(checks).delivery).toEqual(confirmed)
    expect(specialistWorkbench({ ...checks, outputsAvailable: () => false })).toMatchObject({
      phase: 'blocked', code: 'AGENT_OUTPUT_UNVERIFIED', delivery: { state: 'unavailable', refs: [] }
    })
    expect(specialistWorkbench({ ...checks, humanAccepted: () => false })).toMatchObject({
      phase: 'blocked', code: 'HUMAN_DECISION_REQUIRED', delivery: { state: 'unavailable', refs: [] }
    })
  })

  it('never treats a controlled completed result, another run, or a stale/foreign stage receipt as released', () => {
    const checks = completeFacts()
    checks.record.snapshot.coordinatorTaskId = 'run'
    const parent = coordinator()
    expect(specialistWorkbench({ ...checks, parent })).toMatchObject({
      phase: 'delivery-pending', delivery: { state: 'pending', refs: [] }
    })
    expect(specialistWorkbench({ ...checks, parent: { ...parent, taskId: 'other' } })).toMatchObject({
      phase: 'blocked', delivery: { state: 'unavailable', refs: [] }
    })
    parent.stageDeliveries = [{ ...stage, outputRefs: [v1] }]
    expect(specialistWorkbench({ ...checks, parent })).toMatchObject({
      phase: 'blocked', code: 'AGENT_OUTPUT_UNVERIFIED', delivery: { state: 'unavailable', refs: [] }
    })
    parent.stageDeliveries = [stage]
    expect(specialistWorkbench({ ...checks, parent })).toMatchObject({
      phase: 'delivered', delivery: { state: 'confirmed', source: 'stage-receipt', refs: [v2] }
    })
    parent.stageDeliveries = []
    parent.reworkHistory = [{ ...stage, stale: true }]
    parent.children = []
    expect(specialistWorkbench({ ...checks, parent })).toMatchObject({
      phase: 'stale', delivery: noDelivery, candidateRefs: []
    })
  })

  it('preserves legacy model-mediated delivery only with the matching post-publish host event', () => {
    const checks = completeFacts()
    checks.record.snapshot.coordinatorTaskId = 'run'
    const parent = coordinator()
    parent.config.executionMode = undefined
    delete parent.config.stages
    expect(specialistWorkbench({ ...checks, parent }).delivery).toEqual({ state: 'pending', refs: [] })
    expect(specialistWorkbench({ ...checks, parent, hasLegacyPublication: () => true }).delivery)
      .toEqual({ state: 'confirmed', source: 'coordinator-event', refs: [v2] })
  })

  it('does not project the contents of locked professional method instructions, only their output declaration', () => {
    const checks = completeFacts()
    checks.record.snapshot.coordinatorTaskId = 'run'
    const parent = coordinator()
    const professional = { profile: 'professional-v1', method: { instructions: 'SECRET-METHOD' },
      outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }] } as const
    const expected = professionalContractHash(professional)
    checks.record.snapshot.professionalContractHash = expected
    parent.config.executionMode = 'graph'
    delete parent.config.stages
    parent.config.graph = { nodes: [{ nodeId: 'shape:expert', professional }] } as unknown as typeof parent.config.graph
    if (!parent.config.graph) throw new Error('expected graph')
    parent.stageDeliveries = [{ ...stage, stageKey: 'shape:expert' }]
    const projection = specialistWorkbench({ ...checks, parent })
    expect(projection.declarations).toEqual(professional.outputs)
    expect(projection.phase).toBe('delivery-pending')
    expect(JSON.stringify(projection)).not.toContain('SECRET-METHOD')
    checks.record.snapshot.professionalContractHash = digest('f')
    expect(specialistWorkbench({ ...checks, parent })).toMatchObject({
      phase: 'blocked', code: 'PROFESSIONAL_CONTRACT_INVALID', declarations: []
    })
  })
})
