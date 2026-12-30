import { describe, expect, it, vi } from 'vitest'
import {
  StageDraftSession,
  shouldSubmitComposer,
  type DraftRecord
} from '../src/renderer/src/canvas/use-stage-workspace'

const record: DraftRecord = {
  branchId: 'b',
  revision: 0,
  name: '方向 A',
  draft: '',
  input: '',
  mode: 'selection',
  turns: [],
  archived: false
}
function until<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((fn) => {
    resolve = fn
  })
  return { promise, resolve }
}
describe('Agent Flow stage workspace UI receipts', () => {
  it('does not mark dirty text saved before the matching durable reply; a newer edit survives an older reply', async () => {
    const first = until<DraftRecord>()
    const writes: string[] = []
    const session = new StageDraftSession(record, async (r) => {
      writes.push(r.patch.input ?? '')
      if (writes.length === 1) return first.promise
      return { ...record, ...r.patch, revision: 2 }
    })
    session.edit({ input: '第二个' })
    const flush = session.flush()
    expect(session.snapshot().status).toBe('saving')
    session.edit({ input: '第二个改为银色' })
    first.resolve({ ...record, input: '第二个', revision: 1 })
    expect(await flush).toBe(true)
    expect(writes).toEqual(['第二个', '第二个改为银色'])
    expect(session.snapshot()).toMatchObject({
      status: 'saved',
      input: '第二个改为银色',
      revision: 2
    })
  })
  it('rejects close/navigation after a conflict and keeps both drafts; never retries without a choice', async () => {
    const save = vi.fn(async () => {
      throw Object.assign(new Error('版本变化'), { code: 'CONFLICT' })
    })
    const session = new StageDraftSession(record, save)
    session.edit({ draft: '我的银月' })
    expect(await session.flush()).toBe(false)
    expect(await session.flush()).toBe(false)
    expect(save).toHaveBeenCalledTimes(1)
    expect(session.snapshot()).toMatchObject({ status: 'conflict', draft: '我的银月', revision: 0 })
  })
  it('does not trust a reply from another branch and does not clear the draft', async () => {
    const session = new StageDraftSession(record, async () => ({
      ...record,
      branchId: 'other',
      revision: 1,
      input: '别的'
    }))
    session.edit({ input: '未发送' })
    expect(await session.flush()).toBe(false)
    expect(session.snapshot()).toMatchObject({ input: '未发送', status: 'unsaved', revision: 0 })
  })
  it('retries an uncertain unchanged write only with the original operation identity', async () => {
    const keys: string[] = []
    const session = new StageDraftSession(record, async (req) => {
      keys.push(req.operationId)
      if (keys.length === 1) throw Error('断开')
      return { ...record, ...req.patch, revision: 1 }
    })
    session.edit({ draft: '草稿' })
    expect(await session.flush()).toBe(false)
    expect(await session.retry()).toBe(true)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
  })
  it('flushes empty text edits, and never writes on read, switch or visit alone', async () => {
    const save = vi.fn(async (req) => ({ ...record, ...req.patch, revision: 1 }))
    const session = new StageDraftSession({ ...record, input: '暂存' }, save)
    expect(await session.flush()).toBe(true)
    expect(save).not.toHaveBeenCalled()
    session.edit({ input: '' })
    expect(await session.flush()).toBe(true)
    expect(save.mock.calls[0][0].patch).toEqual({ input: '' })
  })
  it.each([
    [false, false, 13, true],
    [true, false, 13, false],
    [false, false, 229, false],
    [false, true, 13, false]
  ])('IME composition=%s shift=%s code=%s', (composition, shift, code, expected) => {
    expect(shouldSubmitComposer('Enter', Boolean(shift), Boolean(composition), Number(code))).toBe(
      expected
    )
  })
})

import { unwrap } from '../src/renderer/src/canvas/stage-workspace-client'
it('E09 gives safe next choices when the host rejects an unresolved numbered reference', () => {
  expect(() =>
    unwrap({
      ok: false,
      error: { code: 'FLOW_WORKSPACE_REFERENCE_REQUIRED', message: 'Missing reference' }
    })
  ).toThrow(/本分支已授权的回答.*编号材料.*不会自动读取整图/)
})
