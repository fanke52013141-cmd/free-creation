// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  Editor,
  createShapeId,
  createTLStore,
  defaultBindingUtils,
  defaultTools,
  type TLShapeId
} from 'tldraw'
import { NodeCardUtil } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { batchConnectionFromSelection } from '@renderer/canvas/batch-connection'
import { createEdge, tryConnect, tryConnectBatch } from '@renderer/canvas/graph'
import { nodePageIndex } from '@renderer/canvas/node-page-index'
import type { ConnectionFrom } from '@renderer/stores/connection'
import { registerAllNodeTypes } from './helpers/registerNodes'

registerAllNodeTypes()

const id = (name: string) => createShapeId(name)
const target = id('target')
const chat = id('chat')
const text = id('text')
const image = id('image')
const json = id('json')
const code = id('code')
const via = id('via')
const ghost = id('missing')
const group = id('group')
const dynamicConfig = JSON.stringify({
  source: 'return { first: "a", second: "b" }',
  outputMode: 'fields',
  outputs: [
    { name: 'first', type: 'string' },
    { name: 'second', type: 'string' }
  ]
})

interface Row {
  start?: TLShapeId
  end?: TLShapeId
  fromPort?: string
  toPort?: string
}

interface Binding {
  toId: TLShapeId
  props: { terminal: 'start' | 'end' }
}

function card(shapeId: TLShapeId, nodeType: string, meta: Record<string, unknown> = {}) {
  return {
    id: shapeId,
    type: 'node-card',
    props: { nodeType, config: shapeId === code ? dynamicConfig : '', h: 300, w: 340 },
    meta
  }
}

function cards(hidden = false) {
  return [
    card(chat, 'chat'),
    card(text, 'text'),
    card(image, 'image'),
    card(json, 'json'),
    card(code, 'code'),
    card(via, 'text', {
      artifactProducerId: chat,
      artifactProducerPortId: 'out-markdown',
      artifactLinkHidden: hidden
    }),
    card(target, 'image-gen'),
    { ...card(group, 'text'), type: 'group' }
  ]
}

/** Record the actual writes, including their order, anchors and page coordinates. */
function fixture(nodes: ReturnType<typeof cards>, rows: Row[]) {
  type Shape = { id: TLShapeId; type: string; meta: Record<string, unknown> }
  const shapes = new Map<TLShapeId, Shape>(nodes.map((n) => [n.id, n]))
  const bindings = new Map<TLShapeId, Binding[]>()
  const history: string[] = []
  const deleted: TLShapeId[][] = []
  const created: TLShapeId[] = []
  const reads = { pages: 0, arrows: 0 }
  rows.forEach(({ start, end, fromPort, toPort }, index) => {
    const arrow = id('existing-' + index)
    shapes.set(arrow, { id: arrow, type: 'arrow', meta: { fromPort, toPort } })
    const endpoints: Binding[] = []
    if (start) endpoints.push({ toId: start, props: { terminal: 'start' } })
    if (end) endpoints.push({ toId: end, props: { terminal: 'end' } })
    bindings.set(arrow, endpoints)
  })
  const editor = {
    getShape: (key: TLShapeId) => shapes.get(key),
    getCurrentPageShapes: () => {
      reads.pages++
      return [...shapes.values()]
    },
    getBindingsFromShape: (key: TLShapeId) => {
      reads.arrows++
      return bindings.get(key) ?? []
    },
    getShapePageBounds: (key: TLShapeId) =>
      key === target
        ? { x: 960, maxX: 1300, y: 15, height: 300 }
        : { x: 70, maxX: 410, y: 410, height: 450 },
    run: (fn: () => void) => fn(),
    markHistoryStoppingPoint: (name: string) => history.push(name),
    deleteShapes: (keys: TLShapeId[]) => {
      deleted.push([...keys])
      for (const key of keys) {
        shapes.delete(key)
        bindings.delete(key)
      }
    },
    updateShape: (shape: Shape) => {
      const old = shapes.get(shape.id)
      if (old) shapes.set(shape.id, { ...old, meta: { ...old.meta, ...shape.meta } })
    },
    createShape: (shape: Shape) => {
      shapes.set(shape.id, shape)
      bindings.set(shape.id, [])
      created.push(shape.id)
    },
    createBinding: ({ fromId, ...binding }: Binding & { fromId: TLShapeId }) =>
      bindings.get(fromId)!.push(binding)
  } as unknown as Editor
  // tldraw allocates random IDs, so compare new arrows in their creation order.
  const writes = () => ({
    history,
    deleted,
    created: created.map((key) => ({ ...shapes.get(key), id: null, endpoints: bindings.get(key) }))
  })
  return { editor, writes, reads }
}

const common: ConnectionFrom = {
  shapeId: text,
  portId: 'out-text',
  portType: 'text',
  memberIds: [text, chat, text]
}
const mixed: ConnectionFrom = {
  shapeId: chat,
  portId: 'out-text',
  portType: 'text',
  memberPorts: [
    { shapeId: chat, portId: 'out-text', portType: 'text' },
    { shapeId: code, portId: 'out-second', portType: 'text' },
    { shapeId: image, portId: 'out-image', portType: 'image' },
    { shapeId: json, portId: 'out-json', portType: 'json', schema: { id: 'json.any', version: 1 } }
  ]
}

/** Independent forward traversal + raw-row scans. Image-gen has unique compatible
 * inputs in these fixtures, so there is no need to copy the production matcher. */
function fullScan(editor: Editor, rows: Row[], from: ConnectionFrom) {
  const sources =
    from.memberPorts ?? [...new Set(from.memberIds)].map((shapeId) => ({ ...from, shapeId }))
  const reached = new Set<TLShapeId>([target])
  for (const start of reached) {
    for (const row of rows) {
      if (row.start === start && row.end && editor.getShape(row.end)?.type === 'node-card')
        reached.add(row.end)
    }
  }
  if (sources.some((s) => reached.has(s.shapeId)))
    return { created: 0, skipped: 0, error: '批量连接会形成循环，未创建任何连线' }
  if (from.memberPorts && rows.some((row) => row.end === target && row.toPort === 'in-prompt'))
    return { created: 0, skipped: 0, error: '生图 没有可同时接收所选节点的兼容输入端口' }
  let created = 0
  for (const source of sources) {
    const portId =
      source.portType === 'json'
        ? 'in-prompt'
        : source.portType === 'image'
          ? 'in-images'
          : 'in-text'
    if (
      rows.some(
        (row) =>
          row.start === source.shapeId &&
          row.end === target &&
          row.fromPort === source.portId &&
          row.toPort === portId
      )
    )
      continue
    // Slow independent oracle: reconstruct remaining slots from the current model
    // before each write, preserving old stable order and same-source replacement.
    let rank: number | undefined
    if (portId !== 'in-prompt') {
      const parents = editor.getCurrentPageShapes().flatMap(shape => {
        if (shape.type !== 'arrow' || !shape.meta.fromPort || shape.meta.toPort !== portId) return []
        const b = editor.getBindingsFromShape(shape.id, 'arrow')
        const from = b.find(x => x.props.terminal === 'start')?.toId
        if (!from || editor.getShape(from)?.type !== 'node-card' ||
            b.find(x => x.props.terminal === 'end')?.toId !== target) return []
        return [{ shape, from, o: Number(shape.meta.connectOrder ?? Infinity) }]
      }).sort((a, b) => a.o - b.o)
      parents.forEach(({shape, o}, i) => {
        if (!Number.isFinite(o)) editor.updateShape({id:shape.id, type:'arrow', meta:{...shape.meta,connectOrder:i + 1}})
      })
      const old = parents.find(r => r.from === source.shapeId && source.shapeId !== code)
      rank = old ? Number(editor.getShape(old.shape.id)!.meta.connectOrder) : parents.reduce((max, row) =>
        Math.max(max, Number(editor.getShape(row.shape.id)!.meta.connectOrder)), 0) + 1
    }
    // Single-edge creation still uses the original live page scan for replacements and layout.
    if (
      createEdge(
        editor,
        { shapeId: source.shapeId, portId: source.portId },
        { shapeId: target, portId },
        false,
        rank
      )
    )
      created++
  }
  if (created === 0) return { created, skipped: sources.length, error: '所选节点均已存在相同连接' }
  editor.markHistoryStoppingPoint('create-batch-edges')
  return { created, skipped: sources.length - created }
}

describe('批量连线：单次手势的原始绑定索引', () => {
  it('matches a forward-scan oracle for seeded cycles, legacy half-bindings, exact duplicates and replacements', () => {
    let seed = 12162026
    function pick<T>(values: T[]) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return values[Math.floor((seed / 2 ** 32) * values.length)]
    }
    const nodes = [text, chat, image, json, code, via, target, ghost, group, undefined]
    const outcomes = new Set<string>()
    for (let n = 0; n < 240; n++) {
      const rows: Row[] = Array.from({ length: n % 14 }, () => ({
        start: pick(nodes),
        end: pick([...nodes, target, target, target]),
        fromPort: pick(['out-text', 'out-markdown', 'out-image', 'out-first', undefined]),
        toPort: pick(['in-images', 'in-prompt', 'in-text', 'in-text', undefined])
      }))
      if (n % 7 === 0) rows.push({ start: target, end: via }, { start: via, end: chat })
      if (n % 11 === 0) rows.push({ end: target, toPort: 'in-prompt' })
      if (n % 3 === 0)
        rows.push({ start: chat, end: target, fromPort: 'out-markdown', toPort: 'in-text' })
      if (n % 4 === 1)
        rows.push({ start: code, end: target, fromPort: 'out-first', toPort: 'in-text' })
      if (n % 5 === 0 || n % 6 === 2)
        rows.push({ start: text, end: target, fromPort: 'out-text', toPort: 'in-text' })
      if (n % 10 === 0)
        rows.push({ start: chat, end: target, fromPort: 'out-text', toPort: 'in-text' })
      const from = n % 2 ? mixed : common
      const slow = fixture(cards(n % 4 >= 2), rows)
      const fast = fixture(cards(n % 4 >= 2), rows)
      const expected = fullScan(slow.editor, rows, from)
      const result = tryConnectBatch(fast.editor, from, target)
      expect(result, 'result case ' + n).toEqual(expected)
      expect(fast.writes(), 'arrows and history case ' + n).toEqual(slow.writes())
      expect(fast.reads).toEqual({ pages: 1, arrows: rows.length })
      outcomes.add(result.error ?? String(result.created))
    }
    for (const key of [
      '1',
      '2',
      '4',
      '所选节点均已存在相同连接',
      '批量连接会形成循环，未创建任何连线',
      '生图 没有可同时接收所选节点的兼容输入端口'
    ])
      expect(outcomes.has(key), key).toBe(true)
  })

  it('chooses the nearest many input for any outputs unless an explicit compatible port wins', () => {
    const a = id('first-any')
    const b = id('second-any')
    const nodes = [card(a, 'code'), card(b, 'code'), card(target, 'image-gen')]
    for (const [y, preferred, expected] of [
      [165, undefined, 'in-images'],
      [135, undefined, 'in-text'],
      [135, 'in-images', 'in-images']
    ] as const) {
      const { editor, reads, writes } = fixture(nodes, [])
      const from = batchConnectionFromSelection(editor, [a, b])!
      expect(tryConnectBatch(editor, from, target, { x: 900, y }, preferred)).toEqual({
        created: 2,
        skipped: 0
      })
      expect(writes().created.map((arrow) => arrow.meta?.toPort)).toEqual([expected, expected])
      expect(reads.pages).toBe(1)
    }
    const { editor, reads, writes } = fixture(nodes, [])
    expect(
      tryConnectBatch(
        editor,
        batchConnectionFromSelection(editor, [a, b])!,
        target,
        undefined,
        'in-prompt'
      )
    ).toMatchObject({ created: 0, error: '生图 的目标输入不可用' })
    expect(reads.pages).toBe(0)
    expect(writes()).toEqual({ created: [], deleted: [], history: [] })
  })

  it.each([
    { mode: 'common', from: common, missing: chat },
    { mode: 'mixed', from: mixed, missing: json },
    { mode: 'target', from: mixed, missing: target }
  ])(
    'rejects missing $mode geometry before any replacement, addition or history stop',
    ({ from, missing }) => {
      const { editor, writes } = fixture(cards(), [
        { start: chat, end: target, fromPort: 'out-markdown', toPort: 'in-text' }
      ])
      const getBounds = editor.getShapePageBounds.bind(editor)
      vi.spyOn(editor, 'getShapePageBounds').mockImplementation((key) =>
        key === missing ? undefined : getBounds(key)
      )
      expect(tryConnectBatch(editor, from, target)).toEqual({
        created: 0,
        skipped: 0,
        error: missing === target ? '目标节点位置不可用' : '所选节点位置不可用，未创建任何连线'
      })
      expect(writes()).toEqual({ created: [], deleted: [], history: [] })
    }
  )

  it('does not require bounds for a duplicate that has already been skipped', () => {
    const { editor, writes } = fixture(cards(), [
      { start: text, end: target, fromPort: 'out-text', toPort: 'in-text' }
    ])
    const getBounds = editor.getShapePageBounds.bind(editor)
    const reads = vi
      .spyOn(editor, 'getShapePageBounds')
      .mockImplementation((key) => (key === text ? undefined : getBounds(key)))
    expect(tryConnectBatch(editor, common, target)).toEqual({ created: 1, skipped: 1 })
    expect(reads).not.toHaveBeenCalledWith(text)
    expect(writes().history).toEqual(['create-batch-edges'])
  })

  it('reads the 999 existing bindings just once for all 20 members on a 1,000-node page', () => {
    const nodes = Array.from({ length: 999 }, (_, n) => card(id('n' + n), 'text'))
    nodes.push(card(target, 'image-gen'))
    const rows = nodes.slice(1).map(({ id: end }, i) => ({
      start: nodes[i].id,
      end,
      fromPort: 'out-text',
      toPort: 'in-text'
    }))
    const { editor, writes, reads } = fixture(nodes, rows)
    const memberIds = nodes.slice(0, 20).map((item) => item.id)
    const boxes = vi.spyOn(editor, 'getShapePageBounds')
    const from = batchConnectionFromSelection(editor, memberIds)!
    expect(tryConnectBatch(editor, from, target)).toEqual({ created: 20, skipped: 0 })
    expect(reads).toEqual({ pages: 1, arrows: 999 })
    expect(boxes).toHaveBeenCalledTimes(21)
    expect(writes().created.map((arrow) => arrow.meta?.connectOrder)).toEqual(
      memberIds.map((_, i) => i + 2)
    )
    expect(writes().history).toEqual(['create-batch-edges'])
  })

  it('keeps grouped page anchors, skips an existing edge, and undoes replacement + additions in one step in tldraw', () => {
    const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
    const editor = new Editor({
      store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
      shapeUtils,
      bindingUtils: defaultBindingUtils,
      tools: defaultTools,
      initialState: 'select',
      getContainer: () => document.createElement('div')
    })
    const extra = id('extra')
    try {
      for (const [i, node] of [chat, text, extra, target].entries()) {
        editor.createShape({
          id: node,
          type: 'node-card',
          x: node === target ? 900 : 100,
          y: i * 380,
          props: { nodeType: node === target ? 'image-gen' : node === chat ? 'chat' : 'text' }
        })
      }
      editor.groupShapes([chat, text], { groupId: group })
      editor.updateShape({ id: group, type: 'group', x: 275, y: 125 })
      const destination = { shapeId: target, portId: 'in-text' }
      expect(createEdge(editor, { shapeId: chat, portId: 'out-markdown' }, destination)).toBe(true)
      expect(createEdge(editor, { shapeId: extra, portId: 'out-text' }, destination)).toBe(true)
      const read = () =>
        nodePageIndex(editor)
          .orderedIncomingByNode.get(target)!
          .map((row) => [row.arrowId, row.startId, row.fromPort, row.connectOrder])
      const before = read()
      const old = before.find((r) => r[1] === chat)![0] as TLShapeId
      const from = batchConnectionFromSelection(editor, [extra, text, chat])!
      const marks = vi.spyOn(editor, 'markHistoryStoppingPoint')
      expect(tryConnect(editor, from, target)).toBe('已批量连接 2 个节点；1 个已存在相同连接')
      expect(marks.mock.calls.filter(([name]) => name === 'create-batch-edges')).toHaveLength(1)
      const after = read()
      expect(after.map((r) => r.slice(1))).toEqual([
        ...before.map((row, i) => [row[1], 'out-text', i + 1]),
        [text, 'out-text', 3]
      ])
      const arrow = editor.getShape(after.find(row => row[1] === chat)![0] as TLShapeId)!
      expect(arrow.x).toBeCloseTo(editor.getShapePageBounds(chat)!.maxX)
      expect(editor.getShape(old)).toBeUndefined()
      editor.undo()
      expect(read()).toEqual(before)
      editor.redo()
      expect(read()).toEqual(after)
    } finally {
      editor.dispose()
    }
  })
})
