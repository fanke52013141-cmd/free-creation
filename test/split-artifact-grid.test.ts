// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { Editor, createShapeId, createTLStore, defaultBindingUtils, defaultTools } from 'tldraw'
import {
  materializeArtifact,
  materializeArtifactGrid,
  materializeDocumentArtifact
} from '@renderer/canvas/artifact-materializer'
import { focusCanvas } from '@renderer/canvas/focus-canvas'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { imageSplitExecutor } from '@shared/engine/executors/imageSplit'
import type { NodeExecutionContext, ProducedArtifact } from '@shared/engine/executor-types'
import { registerAllNodeTypes } from './helpers/registerNodes'

registerAllNodeTypes()
const editors: Editor[] = []
afterEach(() => {
  for (const editor of editors.splice(0)) editor.dispose()
})
function fixture() {
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
  const editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: 'select',
    getContainer: () => document.createElement('div')
  })
  editors.push(editor)
  const card = (name: string, x: number, y: number) => {
    const id = createShapeId(name)
    editor.createShape({
      id,
      type: 'node-card',
      x,
      y,
      props: { nodeType: 'image-split', title: name, w: 340, h: 300 }
    })
    return editor.getShape<NodeCardShape>(id)!
  }
  const source = card('split', 1200, 500)
  const artifacts = (n: number) =>
    Array.from({ length: n }, (_, i): ProducedArtifact => ({
      kind: 'image',
      mediaId: 'image-' + i,
      mediaPath: 'local/image-' + i + '.png',
      mime: 'image/png',
      portId: 'out-images',
      title: '图' + (i + 1)
    }))
  const results = (run: string) =>
    editor
      .getCurrentPageShapes()
      .filter((s) => s.type === 'node-card' && s.meta.artifactRunId === run)
      .sort((a, b) => Number(a.meta.artifactGridIndex) - Number(b.meta.artifactGridIndex))
      .map((s) => s as NodeCardShape)
  return { editor, card, source, artifacts, results }
}

describe('拆图整批落在右侧（真实 tldraw Editor）', () => {
  it.each([
    [2, 2],
    [3, 3],
    [1, 4]
  ])('%i × %i：平移与缩放不改行列和落点', (rows, cols) => {
    const compare = (pan: number) => {
      const { editor, source, artifacts, results } = fixture()
      editor.setCamera({ x: pan, y: -pan, z: pan ? 0.4 : 1 }, { immediate: true })
      const camera = editor.getCamera()
      materializeArtifactGrid(editor, source, artifacts(rows * cols), cols, 'run')
      expect(editor.getCamera()).toEqual(camera)
      const cards = results('run')
      expect(cards).toHaveLength(rows * cols)
      for (const [i, card] of cards.entries()) {
        expect([card.x, card.y]).toEqual([
          1640 + (i % cols) * (card.props.w + 80),
          500 + Math.floor(i / cols) * (card.props.h + 80)
        ])
        expect(card.parentId).toBe(editor.getCurrentPageId())
        expect(card.meta.artifactProducerId).toBe(source.id)
      }
      return cards.map(({ x, y }) => [x, y])
    }
    expect(compare(0)).toEqual(compare(4400))
  })

  it('有分组时取实际世界坐标，不把相机和分组变换应用两次', () => {
    const { editor, card, source, artifacts, results } = fixture()
    editor.groupShapes([source.id, card('second', 1150, 900).id])
    const grouped = editor.getShape<NodeCardShape>(source.id)!
    expect(grouped.parentId).not.toBe(editor.getCurrentPageId())
    expect(grouped.x).not.toBe(1200)
    materializeArtifactGrid(editor, grouped, artifacts(4), 2, 'group')
    expect(results('group').map((s) => s.parentId)).toEqual(
      Array(4).fill(editor.getCurrentPageId())
    )
    expect([results('group')[0].x, results('group')[0].y]).toEqual([1640, 500])
  })

  it('另一节点的回执、障碍物、重跑和手工删/移动不拆散新网格；重复回执不复活删除项', () => {
    const { editor, card, source, artifacts, results } = fixture()
    const other = card('other', 1200, 510)
    const obstacle = card('occupied-second-tile', 2080, 500)
    const before = editor.getShape<NodeCardShape>(obstacle.id)!
    materializeArtifactGrid(editor, source, artifacts(4), 2, 'one')
    materializeArtifactGrid(editor, other, artifacts(4), 2, 'two')
    const a = results('one'),
      b = results('two')
    expect(a[0].y).toBeGreaterThan(before.y + before.props.h)
    expect(a[1].y).toBe(a[0].y)
    expect(b[0].y).toBeGreaterThan(a[3].y + a[3].props.h)
    expect(editor.getShape<NodeCardShape>(obstacle.id)).toEqual(before)
    editor.updateShape({ id: a[1].id, type: 'node-card', x: -400, y: 55 })
    editor.deleteShapes([a[0].id])
    materializeArtifactGrid(editor, source, artifacts(4), 2, 'one')
    expect(results('one')).toHaveLength(3)
    materializeArtifactGrid(editor, source, artifacts(4), 2, 'rerun')
    expect(results('rerun')).toHaveLength(4)
    expect(editor.getShape<NodeCardShape>(a[1].id)?.x).toBe(-400)
    expect(results('two')).toEqual(b)
  })

  it('整批一次撤销/重做；点击定位只动相机', () => {
    const { editor, source, artifacts, results } = fixture()
    editor.markHistoryStoppingPoint('user-runs-split')
    materializeArtifactGrid(editor, source, artifacts(4), 2, 'batch')
    const tiles = results('batch')
    expect(tiles).toHaveLength(4)
    editor.undo()
    expect(results('batch')).toHaveLength(0)
    editor.redo()
    expect(results('batch').map((s) => s.id)).toEqual(tiles.map((s) => s.id))
    // Refit only the requested batch, without depending on animation timers in JSDOM.
    const seen: unknown[] = []
    const set = editor.setCamera.bind(editor)
    editor.setCamera = (camera, opts) => {
      seen.push(camera)
      return set(camera, { ...opts, immediate: true })
    }
    focusCanvas(
      editor,
      tiles.map((s) => s.id)
    )
    expect(seen).toHaveLength(1)
    expect(results('batch')).toEqual(tiles)
  })

  it('拆图进行中改列数，异步执行回执仍按原 2×2；下一次才是 1×4', async () => {
    const { editor, source, artifacts, results } = fixture()
    const cfg = (rows: number, columns: number) =>
      JSON.stringify({ rows, columns, scalePercent: 100 })
    editor.updateShape({ id: source.id, type: 'node-card', props: { config: cfg(2, 2) } })
    const images = artifacts(4).map((a) => ({
      id: a.mediaId,
      path: a.mediaPath,
      mime: a.mime,
      kind: 'image' as const
    }))
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const execute = (run: string) =>
      imageSplitExecutor({
        node: { id: source.id },
        shape: editor.getShape(source.id),
        runId: run,
        projectId: 'p',
        inputs: new Map([
          [
            'in-image',
            [
              {
                value: {
                  kind: 'image',
                  mediaId: 'original',
                  mediaPath: 'original.png',
                  mime: 'image/png'
                }
              }
            ]
          ]
        ]),
        signal: { cancelled: false },
        gateway: {
          splitImageGrid: async () => {
            await gate
            return { ok: true, data: images }
          }
        },
        updateResult: () => {},
        emitArtifactGrid: (items: ProducedArtifact[], cols: number) =>
          materializeArtifactGrid(editor, source, items, cols, run)
      } as unknown as NodeExecutionContext)
    const pending = execute('first')
    editor.updateShape({ id: source.id, type: 'node-card', props: { config: cfg(1, 4) } })
    release()
    expect(await pending).toMatchObject({ status: 'done' })
    expect(new Set(results('first').map((s) => s.y)).size).toBe(2)
    expect(await execute('second')).toMatchObject({ status: 'done' })
    expect(new Set(results('second').map((s) => s.y)).size).toBe(1)
  })
})

describe('普通运行产物跟随实际生产者，不折回视口', () => {
  it('同页和切去另一页的回执均使用真实生产者的页面坐标，保留溯源和撤销', () => {
    const { editor, card, source, artifacts } = fixture()
    editor.groupShapes([source.id, card('group', 1150, 950).id])
    const producer = editor.getShape<NodeCardShape>(source.id)!
    const pageId = editor.getCurrentPageId()
    editor.createPage({ name: '另一页' })
    const otherPage = editor.getPages().find((page) => page.id !== pageId)!
    editor.setCurrentPage(otherPage.id)
    const camera = editor.getCamera()
    editor.markHistoryStoppingPoint('ordinary-results')
    materializeArtifact(editor, producer, artifacts(1)[0], 'ordinary')
    materializeDocumentArtifact(
      editor,
      producer,
      'out-text',
      { kind: 'text', text: '交付' },
      'ordinary'
    )
    const reported = () =>
      [...editor.getPageShapeIds(pageId)]
        .map((id) => editor.getShape(id) as NodeCardShape)
        .filter((s) => s.meta.artifactRunId === 'ordinary')
    const outputs = reported()
    expect(outputs).toHaveLength(2)
    expect(
      outputs.every(
        (s) => s.parentId === pageId && s.meta.artifactProducerId === producer.id && s.x >= 1640
      )
    ).toBe(true)
    expect(outputs.find((s) => s.props.nodeType === 'image')).toMatchObject({ x: 1640, y: 500 })
    expect(editor.getCurrentPageShapeIds().size).toBe(0)
    expect(editor.getCamera()).toEqual(camera)
    editor.undo()
    expect(reported()).toHaveLength(0)
    editor.redo()
    expect(
      reported()
        .map((s) => s.id)
        .sort()
    ).toEqual(outputs.map((s) => s.id).sort())
  })

  it('障碍物、另一来源和离屏相机下仍按列顺序物化，不挪原卡、不重叠', () => {
    const { editor, card, source, artifacts } = fixture()
    const obstacle = card('occupied-first-slot', 1640, 500)
    const other = card('parallel-producer', 1200, 550)
    editor.setCamera({ x: 6000, y: -8000, z: 0.4 }, { immediate: true })
    const camera = editor.getCamera()
    const batch = artifacts(4).map((item) => ({ ...item, layoutColumns: 2 }))
    materializeArtifact(editor, source, batch[0], 'batch-a')
    materializeArtifact(editor, other, batch[0], 'batch-b')
    batch.slice(1).forEach((item) => materializeArtifact(editor, source, item, 'batch-a'))
    const all = editor.getCurrentPageShapes().filter((s) => s.meta.artifactRunId) as NodeCardShape[]
    const ordered = batch.map((item) =>
      all.find((s) => s.meta.artifactRunId === 'batch-a' && s.props.mediaId === item.mediaId)!
    )
    expect(ordered.map((s) => s.x)).toEqual([
      1640,
      1640 + ordered[0].props.w + 80,
      1640,
      1640 + ordered[0].props.w + 80
    ])
    expect(ordered[0].y).toBeGreaterThanOrEqual(obstacle.y + obstacle.props.h + 42)
    expect(ordered[1].y).toBe(ordered[0].y)
    expect(ordered[2].y).toBeGreaterThan(ordered[1].y)
    expect(ordered[3].y).toBe(ordered[2].y)
    materializeArtifact(editor, source, batch[0], 'rerun')
    const next = editor.getCurrentPageShapes().find((s) => s.meta.artifactRunId === 'rerun')!
    expect(next.x).toBe(ordered[0].x)
    expect(next.y).toBeGreaterThanOrEqual(ordered[3].y + ordered[3].props.h + 42)
    for (const [i, a] of all.entries()) {
      for (const b of all.slice(i + 1)) {
        expect(
          a.x + a.props.w <= b.x ||
            b.x + b.props.w <= a.x ||
            a.y + a.props.h + 42 <= b.y ||
            b.y + b.props.h + 42 <= a.y
        ).toBe(true)
      }
    }
    for (const unchanged of [source, obstacle, other])
      expect(editor.getShape(unchanged.id)).toEqual(unchanged)
    expect(editor.getCamera()).toEqual(camera)
  })
})
