import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { saveBufferAsset } from '../src/main/store/media.repo'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { closeDb, getDb } from '../src/main/store/db'
import type { CanvasNode } from '../src/shared/types'
import { createEmptyTimeline } from '../src/shared/timeline'
import { proposeGraphPatchOp, confirmGraphPatchOp } from '../src/main/agent-access/graph-patch-ops'
import type { AccessDesktop } from '../src/main/agent-access/desktop'
import { getGraphPatchPreview } from '../src/main/agent-access/graph-patch-preview'
it('同一标记预览不写画布，确认经版本比较保存，再开仍是同一批修改；旧提案拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-marker-persist-')),
    old = process.env.CANVAS_DATA_DIR
  process.env.CANVAS_DATA_DIR = dir
  try {
    const { id } = createProject('marker'),
      oldA = await saveBufferAsset(id, Buffer.from([1]), '.png', 'old'),
      newA = await saveBufferAsset(id, Buffer.from([2]), '.png', 'new')
    const doc = createEmptyTimeline(),
      t = doc.tracks[0].id
    const original = JSON.stringify({
      ...doc,
      clips: [
        {
          id: 'shot',
          trackId: t,
          kind: 'image',
          mediaId: oldA.id,
          mediaPath: oldA.path,
          name: 'old',
          inMs: 0,
          startMs: 0,
          durationMs: 1000,
          volume: 1
        }
      ]
    })
    const node: CanvasNode = {
      id: 'shape:timeline',
      type: 'timeline',
      title: '时间线',
      contractVersion: 1,
      x: 0,
      y: 0,
      w: 300,
      h: 200,
      ports: [],
      params: {},
      content: { kind: 'text', text: original },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    }
    const saved = saveProject({ id, graph: { nodes: [node], edges: [], groups: [] } })!
    let authorization = false,
      calls = 0
    const desktop: AccessDesktop = {
      ask: async () => ({ authorized: authorization }),
      run: async (req, commit) => {
        const prior = openProject(id)!
        expect(prior.meta.graphVersion).toBe(req.expectedGraphVersion)
        const patch = req.ops?.[0]
        if (!patch || patch.action !== 'node.update' || typeof patch.text !== 'string')
          throw Error('not a compiled write')
        expect(req.ops).toHaveLength(1)
        expect(patch.timelineEditPlan).toBeUndefined()
        commit?.(prior.meta.graphVersion)
        calls++
        const result = saveProject({
          id,
          graph: {
            nodes: [
              {
                ...node,
                content: { kind: 'text', text: patch.text },
                params: { config: JSON.stringify(patch.config) }
              }
            ],
            edges: [],
            groups: []
          }
        })!
        return { graphVersion: result.graphVersion, result: { counts: { nodeUpdated: 1 } } }
      }
    }
    const ctx = { desktop, activeProjectId: () => id },
      diagnostics = { requestId: 'r', traceId: 't', spanId: 's' }
    const input = {
      expectedGraphVersion: saved.graphVersion,
      ops: [
        {
          action: 'node.update',
          nodeId: node.id,
          timelineEditPlan: {
            version: 1,
            markers: [
              {
                action: 'replace',
                trackId: t,
                clipId: 'shot',
                markerId: 't1',
                startMs: 300,
                endMs: 700,
                sourceInMs: 0,
                audio: 'mute',
                mediaId: newA.id
              }
            ]
          }
        }
      ]
    }
    const propose = async () =>
      (await proposeGraphPatchOp(ctx, id, id, input)) as {
        previewId: string
        summary: { timelineMarkers: string[] }
      }
    const p = await propose(),
      stale = await propose()
    expect(p.summary.timelineMarkers[0]).toContain('300–700ms')
    expect(getGraphPatchPreview(getDb(), id, p.previewId)?.markerSourceOps).toEqual(input.ops)
    expect(openProject(id)!.nodes[0].content).toEqual({ kind: 'text', text: original })
    await expect(
      confirmGraphPatchOp(ctx, id, id, { previewId: p.previewId }, diagnostics, () => {})
    ).rejects.toMatchObject({ code: 'HUMAN_DENIED' })
    expect(calls).toBe(0)
    authorization = true
    await confirmGraphPatchOp(ctx, id, id, { previewId: p.previewId }, diagnostics, () => {})
    expect(calls).toBe(1)
    await expect(
      confirmGraphPatchOp(ctx, id, id, { previewId: stale.previewId }, diagnostics, () => {})
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    closeDb()
    const reopened = openProject(id)!,
      c = reopened.nodes[0].content
    if (c.kind !== 'text') throw Error('no timeline')
    expect(
      JSON.parse(c.text).clips.map((x: { mediaId: string; durationMs: number }) => [
        x.mediaId,
        x.durationMs
      ])
    ).toEqual([
      [oldA.id, 300],
      [newA.id, 400],
      [oldA.id, 300]
    ])
    expect(JSON.parse(reopened.nodes[0].params.config!)).toEqual({ assembleMode: 'manual' })
  } finally {
    closeDb()
    if (!old) delete process.env.CANVAS_DATA_DIR
    else process.env.CANVAS_DATA_DIR = old
    rmSync(dir, { force: true, recursive: true })
  }
}, 90_000)

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
it.skipIf(
  spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0
)(
  '刚导入的本项目音频无需手填时长：按需探测，短素材拒绝且画布版本不变',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-marker-autoprobe-')),
      old = process.env.CANVAS_DATA_DIR
    process.env.CANVAS_DATA_DIR = dir
    try {
      const { id } = createProject('自动探测'),
        file = join(dir, 'tone.wav')
      const ff = spawnSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=f=380:r=48000:d=1',
        '-threads',
        '1',
        file
      ])
      expect(ff.status).toBe(0)
      const a = await saveBufferAsset(id, readFileSync(file), '.wav', '音频'),
        doc = createEmptyTimeline(),
        trackId = doc.tracks[1].id
      const text = JSON.stringify({
        ...doc,
        clips: [
          {
            id: 'a',
            trackId,
            kind: 'audio',
            mediaId: a.id,
            mediaPath: a.path,
            name: '音频',
            inMs: 0,
            startMs: 0,
            durationMs: 1000,
            volume: 1
          }
        ]
      })
      const n: CanvasNode = {
        id: 'shape:timeline',
        type: 'timeline',
        title: '轨道',
        contractVersion: 1,
        x: 0,
        y: 0,
        w: 300,
        h: 180,
        ports: [],
        params: {},
        content: { kind: 'text', text },
        exec: { status: 'idle' },
        meta: { source: 'input', createdAt: 0 }
      }
      const version = saveProject({
        id,
        graph: { nodes: [n], edges: [], groups: [] }
      })!.graphVersion
      const duration = () =>
        (
          getDb().prepare('SELECT duration_sec FROM media WHERE id=?').get(a.id) as {
            duration_sec: number | null
          }
        ).duration_sec
      expect(duration()).toBeNull()
      const ctx = {
        activeProjectId: () => id,
        desktop: {
          ask: async () => ({ authorized: false }),
          run: async () => {
            throw Error('should not write')
          }
        }
      }
      const req = (sourceInMs: number) => ({
        expectedGraphVersion: version,
        ops: [
          {
            action: 'node.update',
            nodeId: n.id,
            timelineEditPlan: {
              version: 1,
              markers: [
                {
                  markerId: 'm',
                  action: 'replace',
                  trackId,
                  clipId: 'a',
                  startMs: 200,
                  endMs: 800,
                  mediaId: a.id,
                  sourceInMs,
                  audio: 'replacement'
                }
              ]
            }
          }
        ]
      })
      await expect(proposeGraphPatchOp(ctx, id, id, req(100))).resolves.toMatchObject({
        summary: { nodeUpdated: 1 }
      })
      expect(duration()).toBe(1)
      await expect(proposeGraphPatchOp(ctx, id, id, req(500))).rejects.toMatchObject({
        code: 'INVALID_INPUT'
      })
      expect(openProject(id)!.meta.graphVersion).toBe(version)
    } finally {
      closeDb()
      if (!old) delete process.env.CANVAS_DATA_DIR
      else process.env.CANVAS_DATA_DIR = old
      rmSync(dir, { force: true, recursive: true })
    }
  },
  90_000
)
