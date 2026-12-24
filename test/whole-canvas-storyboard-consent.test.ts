// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { afterEach, afterAll, beforeAll, expect, it, vi } from 'vitest'
import { planWholeCanvas, runAdmittedWholeCanvas } from '@renderer/engine/whole-canvas-run'
import { useConfirmStore } from '@renderer/stores/confirm'
import { firstFrameBatchTemplate } from '@renderer/canvas/storyboard-batch-flow'
import { projectStoryboardOutputsShared } from '@shared/engine/family-projections'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  bindSaveCoordinator,
  buildFlowEditor,
  fullModelCatalogApi,
  installWindowApi,
  makeChatGatewayApi,
  mediaEnvelopeOk,
  resetEnginePhase,
  stubProviders
} from './helpers/flowHarness'

const project = 'weekly-agent'
const refs = (id: string) => ({ S1: [{ assetId: 'hero', mediaId: id, role: '角色' }] })
const graph = () =>
  buildFlowEditor(
    [
      {
        id: 'shape:board',
        nodeType: 'storyboard',
        text: JSON.stringify({
          shots: [{ id: 'S1', scene: 'one person next to a door', assetIds: ['hero'] }]
        }),
        meta: { storyboardFrameRefs: refs('actor-A') }
      },
      ...firstFrameBatchTemplate.nodes.map((n, i) => ({
        id: i ? 'shape:gen' : 'shape:loop',
        nodeType: n.nodeType,
        config: n.config,
        title: n.title
      }))
    ],
    [
      { from: 'shape:board', to: 'shape:loop', fromPort: 'out-items', toPort: 'in-list' },
      { from: 'shape:loop', to: 'shape:gen', fromPort: 'out-item', toPort: 'in-prompt' }
    ]
  )
beforeAll(() => {
  vi.stubGlobal('crypto', webcrypto)
  registerAllNodeTypes()
  bindSaveCoordinator()
})
afterEach(() => {
  resetEnginePhase()
  vi.restoreAllMocks()
})
afterAll(() => vi.unstubAllGlobals())
it.each(['storyboardFrameRefs', 'storyboardFrameTakes'] as const)(
  'Agent preflight must invalidate when the actual first-frame output changes: %s',
  async (field) => {
    const { editor, node } = graph()
    const board = node('shape:board')!
    const old = await planWholeCanvas(editor, project)
    const before = projectStoryboardOutputsShared(board as never)['out-items']
    editor.updateShape({
      id: board.id,
      type: 'node-card',
      meta: { [field]: field === 'storyboardFrameRefs' ? refs('actor-B') : { S1: 1 } }
    })
    const after = projectStoryboardOutputsShared(board as never)['out-items']
    expect(after).not.toEqual(before)
    const newer = await planWholeCanvas(editor, project)
    expect(newer.scopeHash, 'changed output was not included in plan scope').not.toBe(old.scopeHash)
    expect(() => old.assertCurrent()).toThrow('REVISION_CONFLICT')
  }
)
it('cosmetic board movement and unchanged references keep the same grant', async () => {
  const { editor, node } = graph()
  const board = node('shape:board')!
  const old = await planWholeCanvas(editor, project)
  Object.assign(board, { x: 430, y: 125 })
  expect(() => old.assertCurrent()).not.toThrow()
  expect((await planWholeCanvas(editor, project)).scopeHash).toBe(old.scopeHash)
})
it('changing the shot reference during external whole-canvas consent dispatches zero requests', async () => {
  const receipts: string[][] = []
  const media = (id: string) => ({
    id,
    kind: 'image',
    path: 'projects/' + project + '/media/' + id + '.png',
    mime: 'image/png'
  })
  const restore = installWindowApi({
    ...fullModelCatalogApi(),
    listMedia: async () => ({ ok: true, data: ['actor-A', 'actor-B'].map(media) }),
    gateway: {
      ...(makeChatGatewayApi().gateway as object),
      imageGenerate: async (input: { referenceMediaIds: string[] }) => {
        receipts.push(input.referenceMediaIds)
        return mediaEnvelopeOk('out', 'projects/' + project + '/media/out.png', 'image/png')
      }
    }
  })
  try {
    const { editor, node } = graph()
    const board = node('shape:board')!
    const old = await planWholeCanvas(editor, project)
    const running = runAdmittedWholeCanvas(
      editor,
      project,
      stubProviders(),
      {
        expectedGraphVersion: 8,
        getGraphVersion: () => 8,
        expectedScopeHash: old.scopeHash,
        abortSignal: new AbortController().signal
      },
      old
    ).then(
      (s) => s,
      (e: Error) => e.message
    )
    await vi.waitFor(() => expect(useConfirmStore.getState().options?.title).toBe('运行整个画布'))
    editor.updateShape({
      id: board.id,
      type: 'node-card',
      meta: { storyboardFrameRefs: refs('actor-B') }
    })
    useConfirmStore.getState().resolve(true)
    const outcome = await running
    expect({ outcome, receipts }).toEqual({ outcome: 'REVISION_CONFLICT', receipts: [] })
  } finally {
    if (useConfirmStore.getState().resolver) useConfirmStore.getState().resolve(false)
    restore()
  }
})
