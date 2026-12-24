import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeDb } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import {
  captureCanvasHistoryInPlace,
  createCanvasRestoreService
} from '../src/main/store/canvas-restore.repo'
import { saveBufferAsset, deleteMedia, listMedia, getMediaAbsPath } from '../src/main/store/media.repo'
import { listHistorySnapshots } from '../src/main/store/workspace-state.repo'
import { firstFrameItems, firstFrameInjections } from '../src/shared/engine/storyboard-frames'
import type { CanvasHistoryDocument } from '../src/shared/history-restore'

vi.mock('electron', () => ({ app: undefined }))
const old = process.env.CANVAS_DATA_DIR
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fc-weekly-restore-'))
  process.env.CANVAS_DATA_DIR = dir
})
afterEach(() => {
  closeDb()
  if (old === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = old
  rmSync(dir, { recursive: true, force: true })
})
const shots = [{ id: 'S01', scene: '第一镜的首帧', assetIds: ['hero'] }]
const source = { nodeId: 'board', portId: 'out-item', runId: 'r' }
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
function doc(title: string, mediaId?: string): CanvasHistoryDocument {
  return {
    snapshot: {
      store: {
        'shape:board': {
          id: 'shape:board',
          typeName: 'shape',
          type: 'node-card',
          props: { nodeType: 'storyboard', title, text: JSON.stringify({ shots }) },
          meta: mediaId
            ? { storyboardFrameRefs: { S01: [{ mediaId, assetId: 'hero', role: '角色' }] } }
            : {}
        }
      }
    },
    graph: { nodes: [{ id: 'shape:board', type: 'storyboard', title }], edges: [], groups: [] }
  }
}
describe('weekly cross-feature: in-place restore must protect per-shot local image refs', () => {
  for (const deletion of ['beforePreview', 'afterPreview', 'truncateAfterPreview', 'none'] as const)
    it(deletion, async () => {
      const { id: projectId } = createProject('weekly')
      const asset = await saveBufferAsset(projectId, png, '.png', '1x1 reference')
      const current = doc('当前版')
      const version = saveProject({
        id: projectId,
        expectedGraphVersion: 0,
        graph: current.graph,
        tldrawSnapshot: current.snapshot
      })!.graphVersion
      const snapshot = captureCanvasHistoryInPlace({
        projectId,
        label: '含分镜参考图',
        current: doc('目标版', asset.id)
      })
      const service = createCanvasRestoreService(() => projectId)
      if (deletion === 'beforePreview') expect(await deleteMedia(asset.id, projectId)).toBe(true)
      const p = service.preview({ projectId, snapshotId: snapshot.id, current }, 1)
      if (deletion === 'afterPreview') expect(await deleteMedia(asset.id, projectId)).toBe(true)
      if (deletion === 'truncateAfterPreview') truncateSync(getMediaAbsPath(asset.path)!, 0)
      let receipt = '',
        code = ''
      try {
        receipt = service.commit(
          { projectId, restoreId: p.restoreId, expectedGraphVersion: version },
          1
        ).outcome
      } catch (e) {
        code = String((e as { code?: string }).code)
      }
      const reopened = openProject(projectId)!
      let downstream = ''
      try {
        const snap = reopened.tldrawSnapshot as {
          store: Record<string, { meta: { storyboardFrameRefs?: unknown } }>
        }
        const item = firstFrameItems(shots, snap.store['shape:board'].meta.storyboardFrameRefs)[0]
        downstream =
          'packets:' + firstFrameInjections(item, projectId, listMedia(projectId), source, 1).length
      } catch (e) {
        downstream = (e as Error).message
      }
      const evidence = {
        deletion,
        previewAvailable: p.preview.media.available.includes(asset.id),
        previewMissing: p.preview.media.missing.includes(asset.id),
        commit: receipt || code,
        versionChange: reopened.meta.graphVersion - version,
        snapshots: listHistorySnapshots(projectId).length,
        downstream
      }
      expect(evidence).toMatchObject({
        previewAvailable: deletion !== 'beforePreview',
        previewMissing: deletion === 'beforePreview',
        commit: deletion === 'none' ? 'applied' : 'MEDIA_MISSING',
        versionChange: deletion === 'none' ? 1 : 0,
        snapshots: deletion === 'none' ? 2 : 1
      })
      if (deletion === 'none') expect(downstream).toBe('packets:2')
    })
})
