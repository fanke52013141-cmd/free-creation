// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { operationId } from '../src/renderer/src/canvas/use-stage-workspace'
import {
  stageRevisionApi,
  revisionMessage,
  checkReceipt,
  formatDraft
} from '../src/renderer/src/canvas/stage-revision-client'
import { stageHistoryApi } from '../src/renderer/src/canvas/stage-revision-client'
import type { StageRevisionReceipt } from '../src/shared/agent-flow/stage-revision'
const receipt: StageRevisionReceipt = {
  state: 'decision_saved',
  revisionId: 'op',
  route: 'revision',
  stageKey: 'role',
  affected: ['board'],
  retained: ['scene'],
  expiresAt: 100,
  cost: 'none'
}
describe('D4 renderer only acts on matching typed ports/receipts', () => {
  const old = Object.getOwnPropertyDescriptor(window, 'api')
  const expose = (a: unknown) =>
    Object.defineProperty(window, 'api', { value: a, configurable: true })
  afterEach(() => {
    if (old) Object.defineProperty(window, 'api', old)
    else Reflect.deleteProperty(window, 'api')
  })
  it('D1 only and partial D4 are not adopt capability; history requires both distinct methods', () => {
    const api = {
      flowStageOpen: () => {},
      flowStageApplyAdoption: () => {},
      flowStageListRevisionHistory: () => {}
    }
    expose(api)
    expect(stageRevisionApi()).toBeUndefined()
    expect(stageHistoryApi()).toBeUndefined()
    Object.assign(api, { flowStageCloneRevisionHistory: () => {} })
    expect(stageHistoryApi()).toBe(api)
    expect(stageRevisionApi()).toBeUndefined()
    Object.assign(api, {
      flowStagePreviewAdoption: () => {},
      flowStageInspectAdoption: () => {},
      flowStageCancelAdoption: () => {},
      flowStageRecoverAdoption: () => {}
    })
    expect(stageRevisionApi()).toBe(api)
  })
  it('wrong stage, original intent or unrecognized decision route is not success', () => {
    expect(() => checkReceipt(receipt, 'role', 'op')).not.toThrow()
    expect(() => checkReceipt(receipt, 'board', 'op')).toThrow()
    expect(() => checkReceipt(receipt, 'role', 'other')).toThrow()
    expect(() =>
      checkReceipt({ ...receipt, route: 'other' } as unknown as StageRevisionReceipt, 'role', 'op')
    ).toThrow()
  })
  it('keeps text literal and JSON types visible; two deliberate previews have different operation identity', () => {
    expect(formatDraft({ kind: 'text', text: '{"n":"2"}' })).toBe('{"n":"2"}')
    expect(formatDraft({ kind: 'json', data: { n: 2 } })).toBe('{\n  "n": 2\n}')
    expect(operationId()).not.toBe(operationId())
  })
  it('a saved-but-conflicting projection is distinct from a draft conflict or an invalid draft', () => {
    expect(revisionMessage(Error('FLOW_STAGE_REVISION_PROJECTION_CONFLICT'))).toContain(
      '未确认本次发布或同步'
    )
    expect(revisionMessage(Error('FLOW_STAGE_REVISION_PROJECTION_CONFLICT'))).not.toContain(
      '新版已保存'
    )
    expect(revisionMessage(Error('FLOW_STAGE_REVISION_CONFLICT'))).toContain('不会覆盖')
    expect(revisionMessage(Error('FLOW_STAGE_REVISION_INVALID_DRAFT'))).toContain('修改文字或 JSON')
  })
})
