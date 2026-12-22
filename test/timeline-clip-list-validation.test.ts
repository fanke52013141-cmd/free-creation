import { expect, it, vi } from 'vitest'
import { timelineExecutor } from '../src/shared/engine/executors/timeline'
import { createEmptyTimeline } from '../src/shared/timeline'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
const media = { id: 'a', kind: 'video', path: 'projects/p/media/a.mp4', mime: 'video/mp4' }
const item = { index: 1, kind: 'video', mediaId: media.id, mediaPath: media.path, mime: media.mime }
it.each([
  ['非数组', { items: [] }, [media]],
  ['空表', [], [media]],
  ['过长', Array.from({ length: 13 }, (_, i) => ({ ...item, index: i + 1 })), [media]],
  ['顺序断裂', [{ ...item, index: 2 }], [media]],
  ['未授权项目片段', [{ ...item, mediaPath: 'projects/other/media/a.mp4' }], [media]],
  ['已删除素材', [item], []],
  ['非视频对象', [{ id: 's01', index: 1, kind: 'storyboard-frame' }], [media]]
])('%s → 不合成、不覆盖已保存结果', async (_label, data, assets) => {
  const gateway = {
    listProjectMedia: vi.fn(async () => ({ ok: true, data: assets })),
    composeTimeline: vi.fn(),
    probeMediaMetadata: vi.fn()
  }
  const shape = {
    props: { text: '', config: '{"assembleMode":"auto"}' },
    meta: { nodeResult: 'prior' }
  }
  const ctx = {
    shape,
    projectId: 'p',
    inputs: new Map([['in-items', [{ value: { kind: 'json', data } }]]]),
    gateway,
    signal: { cancelled: false }
  } as unknown as NodeExecutionContext
  expect(await timelineExecutor(ctx)).toMatchObject({ status: 'failed', diagnosticPhase: 'input' })
  expect(gateway.probeMediaMetadata).not.toHaveBeenCalled()
  expect(gateway.composeTimeline).not.toHaveBeenCalled()
  expect(shape.meta.nodeResult).toBe('prior')
})
it('拒绝单视频和列表重复接线；有手工片段时不静默覆盖或忽略输入', async () => {
  const data = createEmptyTimeline()
  data.clips.push({
    id: 'c',
    kind: 'video',
    trackId: data.tracks[0].id,
    startMs: 0,
    durationMs: 100,
    inMs: 0,
    name: 'orig',
    mediaId: 'original',
    mediaPath: 'projects/p/media/original.mp4'
  })
  const packet = { value: { kind: 'json', data: [item] } }
  const inputs = new Map<string, unknown>([
    ['in-items', [packet]],
    ['in-video', [{ value: { ...item } }]]
  ])
  const gateway = {
    listProjectMedia: vi.fn(),
    composeTimeline: vi.fn(),
    probeMediaMetadata: vi.fn()
  }
  const props = { text: JSON.stringify(data), config: '{"assembleMode":"auto"}' }
  const ctx = {
    shape: { props },
    projectId: 'p',
    inputs,
    gateway,
    signal: { cancelled: false }
  } as unknown as NodeExecutionContext
  expect(await timelineExecutor(ctx)).toMatchObject({
    status: 'failed',
    reason: expect.stringContaining('只能选一种')
  })
  inputs.delete('in-video')
  props.config = '{"assembleMode":"manual"}'
  expect(await timelineExecutor(ctx)).toMatchObject({
    status: 'failed',
    reason: expect.stringContaining('已手工编排')
  })
  expect(props.text).toBe(JSON.stringify(data))
  expect(gateway.composeTimeline).not.toHaveBeenCalled()
})
