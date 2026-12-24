import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeDb } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { saveBufferAsset, deleteMedia, listMedia, getMediaAbsPath } from '../src/main/store/media.repo'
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

import { exportProject, importProject } from '../src/main/store/transfer'
it.each(['deleted','empty'])('a backup exported by the desktop must report a %s storyboard image', async damage => {
  const { id } = createProject('weekly')
  const asset = await saveBufferAsset(id, png, '.png', 'ref')
  const target = doc('with pins', asset.id)
  saveProject({ id, expectedGraphVersion: 0, graph: target.graph, tldrawSnapshot: target.snapshot })
  if (damage === 'deleted') expect(await deleteMedia(asset.id, id)).toBe(true)
  else truncateSync(getMediaAbsPath(asset.path)!, 0)
  const gui = exportProject(id, join(dir, 'gui.canvasbundle'))
  const strict = exportProject(id, join(dir, 'strict.canvasbundle'), { requireComplete: true })
  const restored = importProject(gui.path)
  const reopened = openProject(restored.id)!
  const snap = reopened.tldrawSnapshot as {
    store: Record<string, { meta: { storyboardFrameRefs?: unknown } }>
  }
  const liveBoard = Object.values(snap.store).find((record) => record?.meta?.storyboardFrameRefs)!
  const [item] = firstFrameItems(shots, liveBoard.meta.storyboardFrameRefs)
  let outcome = ''
  try {
    outcome =
      'packets:' + firstFrameInjections(item, restored.id, listMedia(restored.id), source, 1).length
  } catch (e) {
    outcome = (e as Error).message
  }
  expect(outcome).toContain('找不到参考图')
  expect(strict.missingMediaCount).toBe(1)
  expect(gui.missingMediaCount).toBe(1)
})
