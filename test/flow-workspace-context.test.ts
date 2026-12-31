import { describe, expect, it } from 'vitest'
import { prepareWorkspaceContext } from '../src/main/agent-flow/workspace-context'
import type { WorkspaceTurn } from '../src/shared/agent-flow/stage-workspace'
import type {
  WorkspaceDiscussionIntent,
  WorkspaceModelInput
} from '../src/shared/agent-flow/workspace-discussion'
import { source } from './helpers/workspace-discussion-source'
const intent: WorkspaceDiscussionIntent = {
  branchId: 'A',
  expectedRevision: 1,
  message: '给两个替代装饰'
}
const localMeasure = async (v: WorkspaceModelInput) => ({
  bytes: Buffer.byteLength(JSON.stringify(v)),
  digest: 'sha256:' + 'b'.repeat(64)
})
const pair = (
  n: number,
  stamp: string,
  historyPairIds: string[] = [],
  origin = 'A'
): WorkspaceTurn[] => [
  {
    seq: n * 2,
    requestId: 'p' + n,
    originBranchId: origin,
    role: 'user',
    body: '问题' + n,
    scopeDigest: stamp,
    historyPairIds,
    state: 'complete',
    sourceRevision: 1
  },
  {
    seq: n * 2 + 1,
    requestId: 'p' + n,
    originBranchId: origin,
    role: 'assistant',
    body: '1 纸风车，2 月亮' + n,
    scopeDigest: stamp,
    historyPairIds,
    state: 'complete',
    sourceRevision: 1
  }
]
describe('workspace context scope and receiver', () => {
  it('projects only model fields and ≤4 complete same-branch successful pairs chronologically; omits notes/forks', async () => {
    const s = source(),
      baseline = await prepareWorkspaceContext(s, intent, localMeasure)
    const ok = Array.from({ length: 6 }, (_, i) =>
      pair(
        i,
        baseline.scopeDigest,
        Array.from({ length: Math.min(i, 4) }, (_, j) => 'p' + (i - Math.min(i, 4) + j))
      )
    ).flat()
    s.branch.turns = [
      ...ok,
      ...pair(7, baseline.scopeDigest, [], 'B'),
      pair(8, baseline.scopeDigest)[0],
      { ...pair(9, baseline.scopeDigest)[0], role: 'note', body: 'AF_NOTE_592' }
    ]
    const result = await prepareWorkspaceContext(
      s,
      { ...intent, message: '第二个改为银色' },
      localMeasure
    )
    expect(result.preview.pairIds).toEqual(['p2', 'p3', 'p4', 'p5'])
    const raw = JSON.stringify(result.input)
    for (const marker of [
      'AF_PRIVATE_873',
      'AF_NOTE_592',
      'AF_REJECTED_175',
      'AF_TOOL_ONLY',
      '问题7',
      '问题8'
    ])
      expect(raw).not.toContain(marker)
    expect(raw).toContain('戴橙色星标')
    s.branch.mode = 'selection'
    const strict = await prepareWorkspaceContext(s, intent, localMeasure)
    expect(strict.input.history).toEqual([])
    await expect(
      prepareWorkspaceContext(s, { ...intent, message: '第二个改为银色' }, localMeasure)
    ).rejects.toMatchObject({ code: 'FLOW_WORKSPACE_REFERENCE_REQUIRED' })
  })
  it('rejects missing/misbound grants, modified fixed source, explicit unavailable pairs and implicit ancestors', async () => {
    const s = source(),
      baseline = await prepareWorkspaceContext(s, intent, localMeasure)
    s.branch.turns = [...pair(1, baseline.scopeDigest), ...pair(2, baseline.scopeDigest, ['p1'])]
    const r = await prepareWorkspaceContext(
      s,
      { ...intent, selection: { excludePairIds: ['p1'] } },
      localMeasure
    )
    expect(r.input.history).toEqual([])
    await expect(
      prepareWorkspaceContext(
        s,
        { ...intent, selection: { pairIds: ['p2'], excludePairIds: ['p1'] } },
        localMeasure
      )
    ).rejects.toBeTruthy()
    for (const t of [
      { ...s, grant: null },
      { ...s, grant: { ...s.grant!, branchId: 'B' } },
      { ...s, modelId: 'other' }
    ])
      await expect(prepareWorkspaceContext(t, intent, localMeasure)).rejects.toBeTruthy()
    const original = s.resolve
    s.resolve = (r) => ({ ...original(r), projectId: 'other' })
    await expect(prepareWorkspaceContext(s, intent, localMeasure)).rejects.toBeTruthy()
  })
  it('does not restore an older automatic frontier after a newer completed pair had different authorization', async () => {
    const s = source(),
      baseline = await prepareWorkspaceContext(s, intent, localMeasure)
    s.branch.turns = [...pair(1, baseline.scopeDigest), ...pair(2, 'superseded-scope')]
    expect((await prepareWorkspaceContext(s, intent, localMeasure)).input.history).toEqual([])
    await expect(
      prepareWorkspaceContext(s, { ...intent, message: '第二个改为银色' }, localMeasure)
    ).rejects.toMatchObject({ code: 'FLOW_WORKSPACE_REFERENCE_REQUIRED' })
  })
  it('removes oldest automatic only using measured bytes and never truncates explicit choices', async () => {
    const s = source(),
      baseline = await prepareWorkspaceContext(s, intent, localMeasure)
    s.branch.turns = [...pair(1, baseline.scopeDigest), ...pair(2, baseline.scopeDigest, ['p1'])]
    const measured = async (v: WorkspaceModelInput) => ({
      bytes: 1200 + 100 * v.history.length,
      digest: 'sha256:' + 'c'.repeat(64)
    })
    s.requestBudgetBytes = 1300
    const r = await prepareWorkspaceContext(s, intent, measured)
    expect(r.preview.pairIds).toEqual(['p2'])
    expect(r.preview.omittedPairIds).toContain('p1')
    s.requestBudgetBytes = 1199
    await expect(
      prepareWorkspaceContext(s, { ...intent, selection: { pairIds: ['p1'] } }, measured)
    ).rejects.toMatchObject({ code: 'AGENT_CONTEXT_TOO_LARGE' })
  })
})
