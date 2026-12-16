// @vitest-environment jsdom
import { atom, createShapeId, type Editor, type TLShape } from 'tldraw'
import { expect, it } from 'vitest'
import { nodePageIndex } from '@renderer/canvas/node-page-index'
it('ignores unrelated text edits but invalidates on binding, order and port changes', () => {
  const shapes = atom('index test shapes', [
    { id: 'shape:a', type: 'node-card', index: 'a1', props: { text: 'a' }, meta: {} },
    { id: 'shape:b', type: 'node-card', index: 'a2', props: { text: 'b' }, meta: {} },
    {
      id: 'shape:edge',
      type: 'arrow',
      index: 'a3',
      meta: { fromPort: 'out-text', toPort: 'in-value' }
    }
  ] as unknown as TLShape[])
  const endpoint = atom('index test endpoint', 'shape:b')
  const editor = {
    getCurrentPageShapes: () => shapes.get(),
    getBindingsFromShape: () => [{ toId: 'shape:a' }, { toId: endpoint.get() }]
  } as unknown as Editor
  const first = nodePageIndex(editor)
  shapes.set(
    shapes
      .get()
      .map((shape) =>
        shape.id === 'shape:a'
          ? ({ ...shape, props: { ...shape.props, text: 'changed' } } as TLShape)
          : shape
      )
  )
  expect(nodePageIndex(editor)).toBe(first)
  endpoint.set('shape:c')
  expect(nodePageIndex(editor).arrows.has('shape:b')).toBe(false)
  expect(nodePageIndex(editor).arrows.has('shape:c')).toBe(true)
  shapes.set(
    shapes
      .get()
      .map((shape) => (shape.id === 'shape:a' ? ({ ...shape, index: 'a4' } as TLShape) : shape))
  )
  expect(nodePageIndex(editor).sequence.get('shape:a')).toBe(2)
})

it('refreshes provenance visibility and group counts without store history', () => {
  let shapes = [
    { id: 'shape:source', type: 'node-card', index: 'a1', meta: {} },
    {
      id: 'shape:asset',
      type: 'node-card',
      index: 'a2',
      meta: { artifactProducerId: 'shape:source', artifactProducerPortId: 'out-image' }
    }
  ] as unknown as TLShape[]
  const editor = {
    getCurrentPageShapes: () => shapes,
    getBindingsFromShape: () => []
  } as unknown as Editor
  expect(nodePageIndex(editor).portConnections.get('shape:source')?.out.has('out-image')).toBe(true)
  shapes = [shapes[0], { ...shapes[1], meta: { ...shapes[1].meta, artifactLinkHidden: true } }]
  expect(nodePageIndex(editor).portConnections.has('shape:source')).toBe(false)
  shapes = [...shapes, { id: 'shape:group', type: 'group' } as TLShape]
  expect(nodePageIndex(editor).counts.groups).toBe(1)
})

it('tracks the chosen first endpoint even if malformed legacy bindings have the same set', () => {
  const a = createShapeId('a')
  const b = createShapeId('b')
  const c = createShapeId('c')
  const base = createShapeId('base')
  const edge = createShapeId('edge')
  const start = (toId: string) => ({ toId, props: { terminal: 'start' } })
  const end = (toId: string) => ({ toId, props: { terminal: 'end' } })
  let bindings = [start(a), start(b), end(c)]
  const editor = {
    getCurrentPageShapes: () => [
      { id: base, type: 'arrow', index: 'a1', meta: {} },
      { id: edge, type: 'arrow', index: 'a2', meta: {} }
    ],
    getBindingsFromShape: (id: string) => (id === base ? [start(a), end(b)] : bindings)
  } as unknown as Editor
  expect(nodePageIndex(editor).rawArrowById.get(edge)?.startId).toBe(a)
  bindings = [start(b), start(a), end(c)]
  expect(nodePageIndex(editor).rawArrowById.get(edge)?.startId).toBe(b)
})
