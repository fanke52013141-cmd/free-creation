import { describe, expect, it, vi } from 'vitest'
import { commitFirstComposite, type SaveJournal } from '../src/renderer/src/composite/first-save'
import type { CompositeManifest } from '../src/shared/composite/manifest'

const manifest: CompositeManifest = {
  schemaVersion: 1, capabilityId: 'poster', version: '1.0', name: '封面',
  inputs: [], outputs: [], dependencies: [], graph: { nodes: [], edges: [] }
}
const error = { ok: false as const, error: { code: 'TEST', message: '模拟失败' } }
const ok = <T>(data: T) => ({ ok: true as const, data })
function fixture() {
  const record = { capabilityId: manifest.capabilityId, version: manifest.version, manifest, contentHash: 'digest', publishedAt: 1 }
  const draft = { capabilityId: manifest.capabilityId, manifest, revision: 1, updatedAt: 1 }
  const api = {
    validate: vi.fn(async () => ok({ ok: true, issues: [] })),
    draftSave: vi.fn(async () => ok(draft)), draftGet: vi.fn(async () => ok(draft)),
    publish: vi.fn(async () => ok({ record, created: true })), versionGet: vi.fn(async () => ok(record))
  }
  const journal: SaveJournal = {}
  const submit = () => commitFirstComposite(api as unknown as Parameters<typeof commitFirstComposite>[0], manifest, journal, vi.fn())
  return { api, journal, submit, record, draft }
}
describe('首次保存的精确版本和未确认写入', () => {
  it('校验失败：既不写草稿也不发布', async () => {
    const { api, submit } = fixture()
    api.validate.mockResolvedValueOnce(ok({ ok: false, issues: [] }))
    await expect(submit()).rejects.toThrow()
    expect(api.draftSave).not.toHaveBeenCalled()
    expect(api.publish).not.toHaveBeenCalled()
  })
  it('草稿写成功但回执丢失：只读取并复用同一修订', async () => {
    const { api, submit } = fixture()
    api.draftSave.mockRejectedValueOnce(new Error('connection'))
    await expect(submit()).rejects.toThrow()
    expect(api.publish).not.toHaveBeenCalled()
    await submit()
    expect(api.draftGet).toHaveBeenCalledWith(manifest.capabilityId)
    expect(api.draftSave).toHaveBeenCalledTimes(1)
    expect(api.publish).toHaveBeenCalledWith({ manifest, expectedRevision: 1 })
  })
  it('发布成功但回执丢失：读回内容相同的指定版本，不再进行写入', async () => {
    const { api, submit } = fixture()
    api.publish.mockRejectedValueOnce(new Error('connection'))
    await expect(submit()).rejects.toThrow(/尚未收到/)
    await submit()
    expect(api.versionGet).toHaveBeenCalledWith({ capabilityId: manifest.capabilityId, version: '1.0' })
    expect(api.draftSave).toHaveBeenCalledTimes(1)
    expect(api.publish).toHaveBeenCalledTimes(1)
  })
  it('发布失败且目标版本不存在：复用一份草稿，继续发布', async () => {
    const { api, submit } = fixture()
    api.publish.mockRejectedValueOnce(new Error('interrupted'))
    api.versionGet.mockResolvedValueOnce(ok(null) as never)
    await expect(submit()).rejects.toThrow()
    await submit()
    expect(api.draftSave).toHaveBeenCalledTimes(1)
    expect(api.publish.mock.calls).toEqual([[{ manifest, expectedRevision: 1 }], [{ manifest, expectedRevision: 1 }]])
  })
  it('无法核对发布：禁止再次写入', async () => {
    const { api, submit } = fixture()
    api.publish.mockRejectedValueOnce(new Error('lost'))
    api.versionGet.mockResolvedValueOnce(error as never)
    await expect(submit()).rejects.toThrow()
    await expect(submit()).rejects.toThrow(/未重复提交/)
    expect(api.publish).toHaveBeenCalledTimes(1)
    expect(api.draftSave).toHaveBeenCalledTimes(1)
  })
  it('不能将其他内容的同名版本当作成功', async () => {
    const { api, record, submit } = fixture()
    api.publish.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(error as never)
    api.versionGet.mockResolvedValueOnce(ok({ ...record, manifest: { ...manifest, name: '其他' } }))
    await expect(submit()).rejects.toThrow()
    await expect(submit()).rejects.toThrow(/不同内容/)
    expect(api.publish).toHaveBeenCalledTimes(1)
    expect(api.draftSave).toHaveBeenCalledTimes(1)
  })
  it('另一窗口在未确认草稿时产生了不同修订：不覆盖也不发布', async () => {
    const { api, draft, submit } = fixture()
    api.draftSave.mockRejectedValueOnce(new Error('lost'))
    api.draftGet.mockResolvedValueOnce(ok({ ...draft, revision: 2, manifest: { ...manifest, name: '其他' } }))
    await expect(submit()).rejects.toThrow(/尚未收到草稿回执/)
    await expect(submit()).rejects.toThrow(/在其他位置已变更/)
    expect(api.draftSave).toHaveBeenCalledTimes(1)
    expect(api.publish).not.toHaveBeenCalled()
  })
})
