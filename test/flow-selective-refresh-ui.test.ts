// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import {
  verifiedRefreshPreview,
  verifiedRefreshReceipt,
  verifiedRefreshDiscovery,
  readRefreshLocator,
  writeRefreshLocator,
  refreshLocatorKey,
  formatRefreshQuote,
  sameRefreshWait
} from '../src/renderer/src/canvas/stage-selective-refresh-client'
const scope = { projectId: 'p', coordinatorId: 'f', runId: 'r' },
  input = { ...scope, operationId: 'op', selectedNodeIds: ['board'] }
const plan = {
  selected: ['board'],
  required: ['prep'],
  approvedCandidate: ['prep', 'board'],
  retainedStale: ['other'],
  ready: ['prep'],
  skipped: [],
  reasons: [],
  blockers: []
}
const preview = {
  operationId: 'op',
  plan,
  quote: { kind: 'bounded', quoteId: 'q', currency: 'CNY', maxMinorUnits: 10, expiresAt: 500 },
  expiresAt: 500
}
const result = {
  operationId: 'op',
  state: 'partial',
  approvedNodeIds: ['prep', 'board'],
  completed: ['prep', 'board'].map((nodeId) => ({
    nodeId,
    taskId: nodeId + '-task',
    outputRefs: [
      { assetId: nodeId, versionId: nodeId + '-new', sourceNodeId: nodeId, sourcePortId: 'out' }
    ]
  })),
  retainedStale: ['other']
}
describe('D5 strict renderer read and intent', () => {
  it('only an exact selected scope, necessary prerequisites and verified quote may be reviewed', () => {
    expect(formatRefreshQuote({ ...preview.quote, kind: 'bounded' })).toBe(
      'CNY 0.10（10 最小货币单位）'
    )
    expect(verifiedRefreshPreview(preview, input, ['prep', 'board', 'other'])).toEqual(preview)
    expect(() =>
      verifiedRefreshPreview(
        { ...preview, plan: { ...plan, approvedCandidate: ['prep', 'board', 'outside'] } },
        input,
        ['prep', 'board', 'other']
      )
    ).toThrow()
    expect(() =>
      verifiedRefreshPreview({ ...preview, quote: { kind: 'unknown' } }, input, [
        'prep',
        'board',
        'other'
      ])
    ).toThrow()
    expect(() => verifiedRefreshPreview(preview, input, ['board', 'other'])).toThrow()
  })
  it('a partial result never pretends the retained stale work completed or accepts an unrelated operation', () => {
    expect(verifiedRefreshReceipt(result, 'op', ['board', 'prep'])).toEqual(result)
    expect(() => verifiedRefreshReceipt(result, 'other')).toThrow()
    expect(() => verifiedRefreshReceipt({ ...result, state: 'completed' }, 'op')).toThrow()
    expect(() =>
      verifiedRefreshReceipt({ ...result, completed: [result.completed[0]] }, 'op')
    ).toThrow()
  })
  it('discovery cannot move unrelated historical bindings into the selected scope', () => {
    const d = {
      selectiveRefreshNodeIds: ['other'],
      staleStageBindings: [
        {
          nodeId: 'other',
          stageKey: 'other',
          oldOutputRefs: [],
          inputs: [
            {
              sourceStageNodeId: 'role',
              sourceStageKey: 'role-stage',
              sourceNodeId: 'role-tool',
              sourcePortId: 'out-value',
              previousVersionId: 'role-v1',
              previousOrdinal: 1,
              currentVersionId: 'role-v2',
              currentOrdinal: 2
            }
          ]
        }
      ],
      receipt: result,
      resumeAvailable: false
    }
    expect(verifiedRefreshDiscovery(d)).toEqual(d)
    // Missing one half of the current version/ordinal pair fails the shared schema.
    const first = d.staleStageBindings[0].inputs[0]
    expect(() =>
      verifiedRefreshDiscovery({
        ...d,
        staleStageBindings: [
          { ...d.staleStageBindings[0], inputs: [{ ...first, currentOrdinal: undefined }] }
        ]
      })
    ).toThrow()
    expect(() =>
      verifiedRefreshDiscovery({
        ...d,
        staleStageBindings: [{ ...d.staleStageBindings[0], nodeId: 'foreign' }]
      })
    ).toThrow()
    expect(() => verifiedRefreshDiscovery({ ...d, resumeAvailable: true })).toThrow()
  })
  it('an admitted waiting scope retains proven historical rows without making them selectable', () => {
    const r = {operationId:'wave', state:'waiting', approvedNodeIds:['board'],
      retainedStale:['board','other'], completed:[], humanWait:{nodeId:'board', taskId:'task-new', waitRevision:1}}
    const row = (nodeId: string) => ({nodeId,stageKey:nodeId,oldOutputRefs:[],inputs:[]})
    const view = {selectiveRefreshNodeIds:[], staleStageBindings:[row('board'),row('other')], receipt:r, resumeAvailable:false}
    expect(verifiedRefreshDiscovery(view)).toEqual(view)
    expect(() => verifiedRefreshDiscovery({...view,staleStageBindings:[row('foreign')]})).toThrow()
    expect(() => verifiedRefreshDiscovery({...view,selectiveRefreshNodeIds:['foreign']})).toThrow()
    expect(() => verifiedRefreshDiscovery({...view,staleStageBindings:[row('board'),row('board')]})).toThrow()
  })
  it('opaque locator only, exact scope and no silent overwrite; human wait compares all three fields', () => {
    localStorage.clear()
    writeRefreshLocator(scope, 'op', null)
    expect(localStorage.getItem(refreshLocatorKey(scope))).toBe('op')
    expect(readRefreshLocator({ ...scope, runId: 'other' })).toBeNull()
    expect(() => writeRefreshLocator(scope, 'new', null)).toThrow()
    expect(readRefreshLocator(scope)).toBe('op')
    const wait = { nodeId: 'human', taskId: 'new', waitRevision: 3 }
    expect(sameRefreshWait(wait, wait)).toBe(true)
    expect(sameRefreshWait(wait, { ...wait, taskId: 'old' })).toBe(false)
    expect(sameRefreshWait(wait, { ...wait, waitRevision: 2 })).toBe(false)
  })
})
