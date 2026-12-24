// @vitest-environment jsdom
import { beforeAll, expect, it } from 'vitest'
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
import { parseStoryboardData } from '@shared/engine/helpers'
import { firstFrameInjections, firstFrameItems } from '@shared/engine/storyboard-frames'
import { runWorkflow } from '@renderer/engine/executor'
import { storyboardCurrentFrameIds } from '@renderer/canvas/storyboard-frame-results'
import { firstFrameBatchTemplate } from '@renderer/canvas/storyboard-batch-flow'

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
const project = 'p-frames'
const propsFor = (id: string) => ({
  id,
  kind: 'image' as const,
  path: 'projects/' + project + '/media/' + id + '.png',
  mime: 'image/png'
})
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
it('preserves four review slots per board and does not generate composite images', () => {
  const board = parseStoryboardData({
    shots: rows,
    boards: [{ id: 'north' }, { id: 'south' }, { id: 'west' }]
  })!
  expect(board.boards?.map((b) => [b.id, b.slots])).toEqual([
    ['north', ['S1', 'S2', 'S3', 'S4']],
    ['south', ['S5', 'S6', 'S7', 'S8']],
    ['west', ['S9', null, null, null]]
  ])
  expect(firstFrameItems(board.shots, pins).map((s) => s.id)).toEqual(rows.map((s) => s.id))
})
it('does not transform arbitrary references in a model-authored row into provider attachments; rejects duplicate IDs and foreign or missing images', () => {
  const source = { nodeId: 'loop', portId: 'out-item', runId: 'run' }
  const item = firstFrameItems([{ ...rows[0], references: pins.S1 }])[0]
  expect(() => firstFrameInjections(item, project, [], source, 1)).toThrow('未绑定')
  const [bound] = firstFrameItems([rows[0]], pins)
  expect(() =>
    firstFrameInjections(
      bound,
      project,
      [propsFor('hero'), { ...propsFor('A'), path: 'projects/foreign/media/A.png' }],
      source,
      1
    )
  ).toThrow('场景')
  const [duplicate] = firstFrameItems([rows[0], rows[0]], pins)
  expect(() => firstFrameInjections(duplicate, project, [], source, 1)).toThrow('镜号')
})
it('canvas Run: 9 independently referenced first frames, one missing reference never reaches the gateway, repair/reorder/retake reuse all other shots', async () => {
  resetEnginePhase()
  const undoApproval = approveAllConfirms()
  const receipts: { shot: string; ids: string[] }[] = []
  const catalog = ['hero', 'A', 'B'].map(propsFor)
  const restore = installWindowApi({
    ...fullModelCatalogApi(),
    listMedia: async () => ({ ok: true, data: catalog }),
    checkProjectMediaFiles: async (_p: string, ids: string[]) => ({
      ok: true, data: { missingMediaIds: ids.filter(id => !catalog.some(a => a.id === id)) }
    }),
    gateway: {
      ...(makeChatGatewayApi().gateway as object),
      imageGenerate: async (input: { prompt: string; referenceMediaIds: string[] }) => {
        const shot = 'S' + input.prompt.match(/镜头(\d+)/)?.[1]
        receipts.push({ shot, ids: input.referenceMediaIds })
        catalog.push(propsFor(shot + '-' + receipts.length))
        return mediaEnvelopeOk(
          shot + '-' + receipts.length,
          'projects/' + project + '/media/' + shot + '.png',
          'image/png'
        )
      }
    }
  })
  try {
    const { editor, node } = buildFlowEditor(
      [
        {
          id: 'board',
          nodeType: 'storyboard',
          text: JSON.stringify({ shots: rows }),
          meta: {
            storyboardFrameRefs: {
              ...pins,
              S4: [pins.S4[0], { ...pins.S4[1], mediaId: 'missing' }]
            }
          }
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
      const result = runStateOf(node('loop')).result as {
        items: {
          source: { itemId: string }
          status: string
          error?: string
          outputs?: Record<string, Record<string, { mediaId: string }>>
        }[]
      }
      expect(result?.items, JSON.stringify(runStateOf(node('loop')))).toHaveLength(9)
      return result.items
    }
    const first = await run()
    expect(
      first.filter((x) => x.status === 'failed').map((x) => [x.source.itemId, x.error])
    ).toEqual([['S4', expect.stringContaining('场景')]])
    expect(receipts).toHaveLength(8)
    const board = node('board')!
    editor.updateShape({
      id: board.id,
      type: 'node-card',
      meta: { storyboardFrameRefs: pins },
      props: { text: JSON.stringify({ shots: [...rows].reverse() }) }
    })
    const repaired = await run()
    expect(repaired.filter((x) => x.status === 'reused')).toHaveLength(8)
    expect(repaired.map((s) => s.source.itemId)).toEqual(rows.map((s) => s.id).reverse())
    expect(receipts).toHaveLength(9)
    for (const item of firstFrameItems(rows, pins))
      expect(await storyboardCurrentFrameIds(editor, 'board', item, project)).toEqual([expect.stringContaining(String(item.id) + '-')])
    for (const x of repaired)
      expect(x.outputs?.gen?.['out-image']?.mediaId).toContain(x.source.itemId + '-')
    for (const row of receipts)
      expect(row.ids).toEqual(['hero', Number(row.shot.slice(1)) % 2 ? 'A' : 'B'])
    editor.updateShape({
      id: board.id,
      type: 'node-card',
      meta: { storyboardFrameTakes: { S2: 1 } }
    })
    const retake = await run()
    expect(retake.filter((s) => s.status === 'done').map((s) => s.source.itemId)).toEqual(['S2'])
    expect(receipts).toHaveLength(10)
    expect((await run()).filter((x) => x.status === 'reused')).toHaveLength(9)
    expect(receipts).toHaveLength(10)
    // The OpenAI stub profile supports at most four references; an oversized shot never submits.
    const more = ['C','D','E'].map(propsFor)
    catalog.push(...more)
    editor.updateShape({ id: board.id, type: 'node-card', meta: {storyboardFrameRefs: {
      ...pins, S2: [...pins.S2, ...more.map(m => ({mediaId:m.id,role:'道具'}))]
    }}})
    expect((await run()).find(x => x.source.itemId === 'S2')?.error).toContain('最多支持')
    expect(receipts).toHaveLength(10)
  } finally {
    restore()
    undoApproval()
  }
})
