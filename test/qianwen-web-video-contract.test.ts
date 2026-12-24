// Offline wire contract: no account, provider charge, signed URLs or external HTTP calls.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VideoSubmitInput } from '../src/shared/contracts'
import { qianwenPageFetch } from '../src/main/gateway/qianwen-web-bridge'
import { pollVideoWithQianwen, submitVideoWithQianwen } from '../src/main/gateway/qianwen-web-video'

const files = vi.hoisted(() => ({ dir: '' }))
vi.mock('../src/main/gateway/factory', async () => import('../src/main/gateway/gateway-error'))
vi.mock('../src/main/gateway/qianwen-web-bridge', () => ({
  qianwenPageFetch: vi.fn(), qianwenPageStamp: async () => ({})
}))
vi.mock('../src/main/gateway/cli-project-media', () => ({
  cliProjectMediaPath: (id: string) => join(files.dir, id)
}))
const base = {
  projectId: 'project', nodeId: 'node', providerId: 'qianwen-web', modelId: 'happywan',
  prompt: '@图1、＠图片2，@图1 / @图10 / @图1000 / @音频1 / @视频1'
}
const ok = (data: unknown) => ({ status: 200, text: JSON.stringify({ code: 0, data }) })
const call = vi.mocked(qianwenPageFetch)
const submitPath = '/api/web/ai/video/function?'
const url = 'https://example.invalid/right.mp4'

describe('Qwen outbound prompt and attachment slots', () => {
  let calls: string[]
  beforeEach(async () => {
    files.dir = await mkdtemp(join(tmpdir(), 'fc-qwen-contract-'))
    for (const f of ['start.png', 'end.png', 'sound.wav', 'ref.mp4']) await writeFile(join(files.dir, f), 'fixture')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })))
    calls = []
    call.mockImplementation(async (path, config) => {
      if (path.includes('oss_token')) return ok({ host: 'https://test.oss.aliyuncs.com', object: 'file', authorization: 'fixture', bucket: 'fixture', endpoint: 'fixture' })
      if (path.includes('oss/callback')) {
        const name = (config?.body as { file_name: string }).file_name
        calls.push(name)
        return ok({ material_id: name })
      }
      if (path.startsWith(submitPath)) { calls.push('submit'); return ok({ recordId: 'job' }) }
      throw new Error('Unexpected request')
    })
  })
  afterEach(async () => { vi.unstubAllGlobals(); call.mockReset(); await rm(files.dir, { recursive: true, force: true }) })
  const variants: Array<{ input: Partial<VideoSubmitInput>; expected: string; names: string[]; frames: boolean }> = [
    { input: { mode: 'first-last-frame', firstFrameMediaId: 'start.png', lastFrameMediaId: 'end.png' }, expected: '首帧、尾帧，首帧 / @图10 / @图1000 / @音频1 / @视频1', names: ['start.png','end.png'], frames: true },
    { input: { mode: 'first-frame', firstFrameMediaId: 'start.png' }, expected: '首帧、＠图片2，首帧 / @图10 / @图1000 / @音频1 / @视频1', names: ['start.png'], frames: true },
    { input: { mode: 'reference', referenceImageMediaIds: ['start.png','end.png','start.png'], referenceAudioMediaIds: ['sound.wav'], referenceVideoMediaIds: ['ref.mp4'] }, expected: '{image:start.png}、{image:end.png}，{image:start.png} / @图10 / @图1000 / {audio:sound.wav} / {video:ref.mp4}', names: ['start.png','end.png','ref.mp4','sound.wav'], frames: false },
    { input: { mode: 'text' }, expected: base.prompt, names: [], frames: false }
  ]
  for (const { input, expected, names, frames } of variants) {
    it(`${input.mode}: exact mentions, attachment order, approval and a single submit`, async () => {
      await expect(submitVideoWithQianwen({ ...base, ...input }, async () => { calls.push('approval') })).resolves.toBe('job')
      expect(calls).toEqual([...names, 'approval', 'submit'])
      const wire = call.mock.calls.find(([path]) => path.startsWith(submitPath))?.[1]?.body
      expect(wire).toMatchObject({ prompt: expected, originPrompt: expected, params: { attachmentType: frames ? 0 : 1,
        attachments: names.map(materialId => ({ materialId })) } })
    })
  }
  it('missing tail or denied approval does not submit', async () => {
    await expect(submitVideoWithQianwen({ ...base, mode: 'first-last-frame', firstFrameMediaId: 'start.png' })).rejects.toThrow('尾帧')
    expect(call).not.toHaveBeenCalled()
    await expect(submitVideoWithQianwen({ ...base, mode: 'first-frame', firstFrameMediaId: 'start.png' }, async () => { throw new Error('declined') })).rejects.toThrow('declined')
    expect(calls).toEqual(['start.png'])
  })
})

describe('Qwen only attributes a polling receipt to the requested record', () => {
  const complete = { status: 1, extra: { result_videos: [{ url }] } }
  const exact = { ...complete, record_id: 'want', task_id: 'distinct-task-id' }
  const anon = { status: 2 }
  const other = { record_id: 'other', status: 3, error: 'unrelated' }
  const succeeded = { status: 'succeeded', url }, running = { status: 'running' }
  const cases: Array<[string, unknown[], unknown]> = [
    ['anonymous before exact', [anon, exact], succeeded],
    ['other before exact', [other, exact], succeeded],
    ['anonymous after exact', [exact, anon], succeeded],
    ['single anonymous', [complete], succeeded],
    ['no items', [], running],
    ['unrelated only', [other], running],
    ['multiple anonymous', [complete, anon], running],
    ['other plus anonymous', [other, complete], running],
    ['conflicting duplicate records', [exact, { status: 3, record_id: 'want' }], running],
    ['another task identity is not anonymous', [{ ...complete, task_id: 'other-task' }], running],
    ['other record with our ID in task_id is not a match', [{ ...complete, record_id: 'other', task_id: 'want' }], running],
    ['exact failure', [{ record_id: 'want', status: 3, fail_reason: 'fixture' }], { status: 'failed', error: '千问创作网页返回失败：fixture' }]
  ]
  afterEach(() => { call.mockReset() })
  it.each(cases)('%s', async (_label, contents, expected) => {
    call.mockResolvedValueOnce(ok({ list: contents.map(content => ({ content })) }))
    await expect(pollVideoWithQianwen('want')).resolves.toEqual(expected)
    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0][0]).toContain('/batch/get?')
  })
})
