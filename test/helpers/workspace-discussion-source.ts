import { buildHostedEffectiveInputPlan } from '../../src/main/agent-flow/host-effective-input-plan'
import type { WorkspaceContextSource } from '../../src/main/agent-flow/workspace-context'
const ref = {
  assetId: 'fixed',
  versionId: 'version-1',
  sourceNodeId: 'script',
  sourcePortId: 'out'
}
const scope = {
  projectId: 'pelican',
  runId: 'r',
  taskId: 'role-task',
  stageKey: 'role',
  round: 1,
  definitionRevision: 'sha256:' + 'a'.repeat(64)
}
const value = {
  kind: 'json' as const,
  data: { public: '戴橙色星标', secret: 'AF_PRIVATE_873', tool: 'AF_TOOL_ONLY' }
}
const base = {
  sourceStageKey: 'script',
  sourcePortId: 'out',
  path: 'public',
  required: true,
  consumer: { kind: 'model' as const },
  as: 'text' as const
}
export function source(): WorkspaceContextSource {
  const { hosted } = buildHostedEffectiveInputPlan({
    mode: 'fixed-order',
    scope,
    receiver: {
      kind: 'specialist',
      stageNodeId: 'role-node',
      allowedToolNodeIds: [],
      ownedTools: [],
      businessNodeIds: ['role-node']
    },
    canvasEdges: [],
    admittedEdgeIds: [],
    selectors: [base],
    authorizedBindings: [
      {
        ...base,
        targetNodeId: 'role-node',
        sourceNodeId: 'script',
        deliveryId: 'one',
        sourceRound: 1,
        ref
      }
    ],
    deliveries: [
      {
        projectId: scope.projectId,
        runId: scope.runId,
        sourceNodeId: 'script',
        sourceStageKey: 'script',
        sourcePortId: 'out',
        deliveryId: 'one',
        round: 1,
        ref,
        value
      }
    ],
    slots: [{ consumer: { kind: 'model' }, cardinality: 'one', required: true, kinds: ['text'] }],
    budgetBytes: 1024
  })
  return {
    binding: {
      projectId: scope.projectId,
      coordinatorId: 'director',
      nodeId: 'role-node',
      stageKey: 'role',
      identity: {
        kind: 'run',
        runId: scope.runId,
        taskId: scope.taskId,
        round: scope.round,
        definitionRevision: scope.definitionRevision,
        planId: hosted.hash,
        baseRef: 'orange',
        baseDigest: 'initial'
      }
    },
    branch: {
      branchId: 'A',
      revision: 1,
      mode: 'continuous',
      name: '',
      savedAt: 1,
      draft: 'AF_REJECTED_175',
      input: 'AF_NOTE_592',
      turns: [],
      archived: false,
      parentBranchId: null,
      forkSeq: null
    },
    plan: hosted,
    grant: {
      projectId: 'pelican',
      branchId: 'A',
      taskId: scope.taskId,
      planId: hosted.hash,
      recipientId: 'fixture-connection:fixture-model',
      modelLabel: 'fixture',
      purpose: 'workspace-discussion',
      grantRevision: 'grant-1',
      materialIndexes: [0],
      allowDraft: true,
      allowHistory: true
    },
    taskDefinitionRevision: scope.definitionRevision,
    modelId: 'fixture-connection:fixture-model',
    requestBudgetBytes: 16384,
    goal: '角色服饰',
    resolve: (r) => ({
      projectId: 'pelican',
      ref: r,
      value,
      digest: 'a'.repeat(64),
      ordinal: 1,
      graphVersion: 1,
      createdAt: 1
    })
  }
}
