import { describe, expect, it } from 'vitest'
import { compileTimelineEditPlan, TimelineEditPlanSchema } from '../src/shared/timeline-edit-plan'
import { GraphPatchOpSchema } from '../src/shared/agent-access/graph-ops'
import { createEmptyTimeline } from '../src/shared/timeline'
import type { TimelineMediaCatalog } from '../src/shared/timeline-document'
const media: TimelineMediaCatalog = new Map([
  ['new', { id: 'new', kind: 'video', path: 'project/new.mp4', name: '新片' }]
])
const doc = createEmptyTimeline(),
  trackId = doc.tracks[0].id,
  bg = doc.tracks[1].id
const clip = {
  id: 'a',
  trackId,
  kind: 'video',
  mediaId: 'old',
  mediaPath: 'p/old',
  name: '旧',
  inMs: 2000,
  startMs: 0,
  durationMs: 10000,
  sourceDurationMs: 15000,
  volume: 0.8
}
const audio = { ...clip, id: 'bg', kind: 'audio', trackId: bg, inMs: 0, metadata: 'untouched' }
const tail = { ...clip, id: 'tail', startMs: 10000, durationMs: 2000 }
const original = JSON.stringify({ ...doc, clips: [clip, audio, tail], unknownField: 42 })
const replace = {
  markerId: 'm1',
  action: 'replace',
  sourceInMs: 1000,
  mediaId: 'new',
  audio: 'mute',
  trackId,
  clipId: 'a',
  startMs: 3000,
  endMs: 5000
}
function run(markers: unknown[], source = original, ms: number | undefined = 8000) {
  const p = TimelineEditPlanSchema.parse({ version: 1, markers })
  return JSON.parse(compileTimelineEditPlan(source, p, media, () => ms))
}
describe('时间标记剪辑', () => {
  it('graph.patch 公开类型化标记，拒绝路径和负数', () => {
    const op = {
      action: 'node.update',
      nodeId: 'shape:timeline',
      timelineEditPlan: { version: 1, markers: [replace] }
    }
    expect(GraphPatchOpSchema.safeParse(op).success).toBe(true)
    for (const invalid of [
      { ...replace, mediaPath: 'secret' },
      { ...replace, sourceInMs: -1 }
    ])
      expect(
        GraphPatchOpSchema.safeParse({
          ...op,
          timelineEditPlan: { version: 1, markers: [invalid] }
        }).success
      ).toBe(false)
  })
  it('中间替换只变 [3000,5000)，原片源入点连续、后段不移、其他轨不改', () => {
    const r = run([replace])
    expect(r.unknownField).toBe(42)
    expect(r.clips.slice(-2)).toEqual([audio, tail])
    expect(
      r.clips.slice(0, 3).map((c: any) => [c.mediaId, c.inMs, c.startMs, c.durationMs, c.volume])
    ).toEqual([
      ['old', 2000, 0, 3000, 0.8],
      ['new', 1000, 3000, 2000, 0],
      ['old', 7000, 5000, 5000, 0.8]
    ])
    expect(run([replace])).toEqual(r)
  })
  it.each([
    [{ ...replace, startMs: 10 }, /不足/],
    [{ ...replace, clipId: 'x' }, /片段/],
    [{ ...replace, trackId: bg }, /片段/],
    [{ ...replace, mediaId: 'foreign' }, /项目/],
    [{ ...replace, endMs: 11000 }, /越界/],
    [{ ...replace, sourceInMs: 7000 }, /过短/]
  ] as const)('整个无效计划不写入', (row, msg) => expect(() => run([row])).toThrow(msg))
  it('不截断超过源范围；不覆盖锁轨；重复标记或相撞区间失败', () => {
    expect(() => run([replace], original, 0)).toThrow(/时长/)
    const d = JSON.parse(original)
    d.tracks[0].locked = true
    expect(() => run([replace], JSON.stringify(d))).toThrow(/锁定/)
    expect(() => run([replace, replace])).toThrow(/重复/)
    expect(() => run([replace, { ...replace, markerId: 'm2' }])).toThrow(/重叠/)
  })
  it('两镜对调一次提交，不误判中间状态重叠；没有写到旁轨', () => {
    const p = (id: string, clipId: string, startMs: number) => ({
      action: 'place',
      markerId: id,
      clipId,
      trackId,
      startMs
    })
    const r = run([p('b', 'tail', 0), p('a', 'a', 2000)])
    expect(r.clips.map((c: any) => [c.id, c.startMs])).toEqual([
      ['a', 2000],
      ['bg', 0],
      ['tail', 0]
    ])
    expect(() => run([p('b', 'tail', 0)])).toThrow(/重叠/)
  })
})
