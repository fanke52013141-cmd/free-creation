// @vitest-environment jsdom
import { beforeAll, expect, it } from 'vitest'
import { readFile, mkdtemp, rm, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import {
  saveBufferAsset,
  deleteMedia,
  listMedia,
  getMediaAbsPath
} from '../src/main/store/media.repo'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  fullModelCatalogApi,
  installWindowApi,
  makeChatGatewayApi,
  mediaEnvelopeOk,
  resetEnginePhase,
  runStateOf,
  stubProviders
} from './helpers/flowHarness'
import { missingProjectImages } from '../src/main/ipc/check-project-images'
import { firstFrameItems } from '@shared/engine/storyboard-frames'
import { runWorkflow } from '@renderer/engine/executor'
import { storyboardCurrentFrameIds } from '@renderer/canvas/storyboard-frame-results'
import { firstFrameBatchTemplate } from '@renderer/canvas/storyboard-batch-flow'

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
const project = 'p-frames'
const rows = Array.from({ length: 9 }, (_, i) => ({
  id: 'S' + (i + 1),
  scene: '镜头' + (i + 1),
  assetIds: ['hero', 'place']
}))
const pins = Object.fromEntries(
  rows.map((s, i) => [
    s.id,
    [
      { assetId: 'hero', mediaId: 'hero', role: '角色' },
      { assetId: 'place', mediaId: i % 2 ? 'B' : 'A', role: '场景' }
    ]
  ])
)
it.each(['deleteMedia', 'fileOnly'] as const)(
  '%s: missing paid output is quarantined across ordinary resumes until the user retakes that shot',
  async (deletion) => {
    resetEnginePhase()
    const undoApproval = approveAllConfirms()
    const dir = await mkdtemp(join(tmpdir(), 'weekly-deleted-frame-'))
    const prior = process.env.CANVAS_DATA_DIR
    process.env.CANVAS_DATA_DIR = dir
    createProject('test', undefined, project)
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF6sAAAAASUVORK5CYII=',
      'base64'
    )
    const ids: Record<string, string> = {}
    for (const name of ['hero', 'A', 'B'])
      ids[name] = (await saveBufferAsset(project, bytes, '.png', name)).id
    const realPins = Object.fromEntries(
      Object.entries(pins).map(([id, ps]) => [
        id,
        ps.map((p) => ({ ...p, mediaId: ids[p.mediaId] }))
      ])
    )
    const catalog = () => listMedia(project)
    let calls = 0
    let verifierOffline = false
    const checks: string[][] = []
    const restore = installWindowApi({
      ...fullModelCatalogApi(),
      listMedia: async () => ({ ok: true, data: catalog() }),
      checkProjectMediaFiles: async (p: string, ids: string[]) => {
        checks.push(ids)
        return verifierOffline
          ? { ok: false }
          : { ok: true, data: { missingMediaIds: await missingProjectImages(p, ids) } }
      },
      gateway: {
        ...(makeChatGatewayApi().gateway as object),
        imageGenerate: async () => {
          const out = await saveBufferAsset(project, bytes, '.png', 'generated-' + ++calls)
          return mediaEnvelopeOk(out.id, out.path, 'image/png')
        }
      }
    })
    try {
      const { editor, node } = buildFlowEditor(
        [
          {
            id: 'board',
            nodeType: 'storyboard',
            text: JSON.stringify({ shots: rows.slice(0, 2) }),
            meta: { storyboardFrameRefs: realPins }
          },
          ...firstFrameBatchTemplate.nodes.map((n, i) => ({
            id: i ? 'gen' : 'loop',
            nodeType: n.nodeType,
            title: n.title,
            config: n.config
          }))
        ],
        [
          { from: 'board', to: 'loop', fromPort: 'out-items', toPort: 'in-list' },
          { from: 'loop', to: 'gen', fromPort: 'out-item', toPort: 'in-prompt' }
        ]
      )
      const run = async () => {
        resetEnginePhase()
        await runWorkflow(editor, project, stubProviders())
        return (runStateOf(node('loop')).result as any).items as any[]
      }
      const first = await run()
      expect(first.map((i) => i.status)).toEqual(['done', 'done'])
      const removed = first[0].outputs.gen['out-image'].mediaId
      const media = catalog().find((x) => x.id === removed)!
      const full = getMediaAbsPath(media.path)!
      expect((await readFile(full)).equals(bytes)).toBe(true)
      // A transient catalog/IPC failure preserves the last usable record, without spending.
      verifierOffline = true
      const checkpoint = node('loop')!.meta.nodeResult
      resetEnginePhase()
      await runWorkflow(editor, project, stubProviders())
      expect(node('loop')!.meta.nodeResult).toBe(checkpoint)
      expect(calls).toBe(2)
      verifierOffline = false
      if (deletion === 'deleteMedia') expect(await deleteMedia(removed, project)).toBe(true)
      else await unlink(full)
      expect(existsSync(full)).toBe(false)
      expect(catalog().some((x) => x.id === removed)).toBe(deletion === 'fileOnly')
      const item = firstFrameItems(rows.slice(0, 2), realPins)[0]
      // The 'view first frame' action must check the real file even before a rerun updates the ledger.
      expect(await storyboardCurrentFrameIds(editor, 'board', item, project)).toEqual([])
      const second = await run()
      expect(second[1].status).toBe('reused')
      const uiIds = await storyboardCurrentFrameIds(editor, 'board', item, project)
      expect(second.map((i) => i.status)).toEqual(['failed', 'reused'])
      expect(second[0].outputs).toBeUndefined()
      expect(second[0].frameOutputMissing).toBe(true)
      expect(uiIds).not.toContain(removed)
      // A repeated default run, including a re-parse of the stored tombstone, never retries billing.
      expect((await run()).map((i) => i.status)).toEqual(['failed', 'reused'])
      expect(calls).toBe(2)
      const changed = node('board')!
      editor.updateShape({
        id: changed.id,
        type: 'node-card',
        meta: { storyboardFrameTakes: { S1: 1 } }
      })
      const repaired = await run()
      expect(repaired.map((i) => i.status)).toEqual(['done', 'reused'])
      expect(repaired[0].outputs.gen['out-image'].mediaId).not.toBe(removed)
      expect(calls).toBe(3)
      expect((await run()).map((i) => i.status)).toEqual(['reused', 'reused'])
      expect(calls).toBe(3)
      expect(checks.length).toBeGreaterThan(0)
      // Same ID cannot resolve a foreign project's media even though it is real on disk.
      const foreign = createProject('foreign')
      expect(
        await missingProjectImages(foreign.id, [repaired[0].outputs.gen['out-image'].mediaId])
      ).toEqual([repaired[0].outputs.gen['out-image'].mediaId])
    } finally {
      restore()
      undoApproval()
      closeDb()
      if (prior) process.env.CANVAS_DATA_DIR = prior
      else delete process.env.CANVAS_DATA_DIR
      await rm(dir, { force: true, recursive: true })
    }
  }
)
