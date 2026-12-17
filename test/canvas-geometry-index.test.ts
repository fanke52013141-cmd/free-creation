// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Editor,
  createShapeId,
  createTLStore,
  defaultBindingUtils,
  defaultTools,
  type TLShapeId
} from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { canvasGeometryIndex } from '@renderer/canvas/canvas-geometry-index'
import { nodePageIndex } from '@renderer/canvas/node-page-index'
import { canvasNodePortLayout } from '@renderer/canvas/node-port-layout'
import {
  mountPortOcclusionIndex,
  disposePortOcclusionIndex,
  nodePortOcclusionSignature
} from '@renderer/canvas/port-occlusion-index'
import { createEdge } from '@renderer/canvas/graph'
import { registerAllNodeTypes } from './helpers/registerNodes'

registerAllNodeTypes()
const editors: Editor[] = []

function createEditor(): Editor {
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
  return editor
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.dispose()
  vi.restoreAllMocks()
})

function card(editor: Editor, name: string, x: number, y: number, nodeType = 'text'): TLShapeId {
  const id = createShapeId(name)
  editor.createShape({ id, type: 'node-card', x, y, props: { nodeType, title: name } })
  return id
}

function oracle(editor: Editor, current = canvasGeometryIndex(editor)) {
  const result = editor.getCurrentPageShapes().flatMap((shape) => {
    if (shape.type !== 'node-card') return []
    const bounds = editor.getShapePageBounds(shape.id)
    if (!bounds) return []
    return [
      [
        shape.id,
        {
          id: shape.id,
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          minX: bounds.minX,
          minY: bounds.minY,
          maxX: bounds.maxX,
          maxY: bounds.maxY,
          opacity: shape.opacity,
          maskEligible: shape.opacity !== 0 && !shape.meta.iterationTemplateCard
        }
      ]
    ]
  })
  expect([...current.entries]).toEqual(result)
}

describe('canvas geometry index with actual tldraw store', () => {
  it('does no geometry work for stream/runtime updates and reads only moved bounds', () => {
    const editor = createEditor()
    const nodes = Array.from({ length: 50 }, (_, i) => card(editor, 'n-' + i, i * 360, 60))
    const first = canvasGeometryIndex(editor)
    oracle(editor, first)
    const bounds = vi.spyOn(editor, 'getShapePageBounds')
    const shapes = vi.spyOn(editor, 'getCurrentPageShapes')
    const bindingReads = vi.spyOn(editor, 'getBindingsFromShape')
    for (let i = 0; i < 30; i++) {
      editor.updateShape({
        id: nodes[3],
        type: 'node-card',
        props: { text: 'stream ' + i },
        meta: { nodeExtra: 'flow ' + i, progress: i }
      })
      expect(canvasGeometryIndex(editor)).toBe(first)
    }
    expect(bounds).toHaveBeenCalledTimes(0)
    expect(shapes).toHaveBeenCalledTimes(0)
    expect(bindingReads).toHaveBeenCalledTimes(0)

    editor.updateShape({ id: nodes[3], type: 'node-card', x: 777, y: 180 })
    const next = canvasGeometryIndex(editor)
    expect(next.changes).toMatchObject({ full: false, fromRevision: first.revision })
    expect([...next.changes.ids]).toEqual([nodes[3]])
    expect(next.entry(nodes[3])).toMatchObject({ x: 777, y: 180 })
    expect(first.entry(nodes[3])).toMatchObject({ x: 1080, y: 60 })
    expect(next.entry(nodes[4])).toBe(first.entry(nodes[4]))
    expect(bounds).toHaveBeenCalledTimes(1)
    expect(shapes).toHaveBeenCalledTimes(0)
    expect(bindingReads).toHaveBeenCalledTimes(0)
    oracle(editor, next)
  })

  it('tracks multi-input order, dynamic ports and partially bound legacy arrows same tick', () => {
    const editor = createEditor()
    const a = card(editor, 'source-a', 0, 0)
    const b = card(editor, 'source-b', 0, 400)
    const c = card(editor, 'code', 500, 200, 'code')
    expect(
      createEdge(
        editor,
        { shapeId: a, portId: 'out-text' },
        { shapeId: c, portId: 'in-text' },
        false,
        2
      )
    ).toBe(true)
    expect(
      createEdge(
        editor,
        { shapeId: b, portId: 'out-text' },
        { shapeId: c, portId: 'in-text' },
        false,
        1
      )
    ).toBe(true)

    const before = canvasGeometryIndex(editor)
    const beforeGraph = nodePageIndex(editor)
    expect(beforeGraph.orderedIncomingByNode.get(c)?.map((e) => e.startId)).toEqual([b, a])
    const edge = beforeGraph.orderedIncomingByNode.get(c)![0]
    const start = editor
      .getBindingsFromShape(edge.arrowId, 'arrow')
      .find((x) => x.props.terminal === 'start')!
    editor.deleteBinding(start)
    const partial = nodePageIndex(editor).rawArrowById.get(edge.arrowId)
    expect(partial).toMatchObject({ startId: null, endId: c, toPort: 'in-text' })
    expect(canvasGeometryIndex(editor).changes.arrowIds.has(edge.arrowId)).toBe(true)

    const prior = canvasGeometryIndex(editor)
    const initialLayout = canvasNodePortLayout(editor.getShape<NodeCardShape>(c)!, 'out')
    expect(initialLayout.ports.map((p) => p.id)).not.toContain('out-computed')
    editor.updateShape({
      id: c,
      type: 'node-card',
      props: {
        config: JSON.stringify({
          source: 'return { computed: "fixture" }',
          outputMode: 'fields',
          outputs: [{ name: 'computed', type: 'string' }]
        })
      }
    })
    const changed = canvasGeometryIndex(editor)
    expect(changed.entries).toBe(prior.entries)
    expect(changed.changes.portIds.has(c)).toBe(true)
    const updatedShape = editor.getShape<NodeCardShape>(c)!
    const nextLayout = canvasNodePortLayout(updatedShape, 'out')
    expect(nextLayout.ports.map((p) => p.id)).toContain('out-computed')
    expect(canvasNodePortLayout(updatedShape, 'out')).toBe(nextLayout)
    editor.updateShape({
      id: c,
      type: 'node-card',
      props: {
        config: JSON.stringify({
          ...JSON.parse(updatedShape.props.config),
          source: 'return { computed: "a new body with no contract changes" }'
        })
      }
    })
    expect(canvasGeometryIndex(editor)).toBe(changed)
    expect(before.entry(c)).toEqual(changed.entry(c))
    oracle(editor, changed)
  })

  it('refreshes the actual occlusion index for binding and fixed-size dynamic config changes', async () => {
    const editor = createEditor()
    const code = card(editor, 'code-occlusion', 400, 0, 'code')
    const json = card(editor, 'json-source', 0, 420, 'structured')
    const box = editor.getShapePageBounds(code)!
    const left = card(editor, 'left-cover', box.minX - 34, box.midY - 15)
    const right = card(editor, 'right-cover', box.maxX + 8, box.midY - 15)
    for (const id of [left, right])
      editor.updateShape({
        id,
        type: 'node-card',
        props: { w: 38, h: 30 }
      })
    mountPortOcclusionIndex(editor)
    try {
      expect(nodePortOcclusionSignature(editor, code)).toBe('in:in-text|out:out-output')
      expect(
        createEdge(
          editor,
          { shapeId: json, portId: 'out-json' },
          { shapeId: code, portId: 'in-json' },
          false
        )
      ).toBe(true)
      await vi.waitFor(() =>
        expect(nodePortOcclusionSignature(editor, code)).toBe('in:in-json|out:out-output')
      )
      editor.updateShape({
        id: code,
        type: 'node-card',
        props: {
          config: JSON.stringify({
            source: 'return { renamed: "fixture" }',
            outputMode: 'fields',
            outputs: [{ name: 'renamed', type: 'string' }]
          })
        }
      })
      await vi.waitFor(() =>
        expect(nodePortOcclusionSignature(editor, code)).toBe('in:in-json|out:out-renamed')
      )
      expect(editor.getShapePageBounds(code)).toEqual(box)
    } finally {
      disposePortOcclusionIndex(editor)
    }
  })

  it('tracks descendants, template/provenance edges, hidden geometry and undo', () => {
    const editor = createEditor()
    const outer = createShapeId('outer')
    const inner = createShapeId('inner')
    const a = card(editor, 'child-a', 0, 50)
    const b = card(editor, 'child-b', 400, 50)
    const c = card(editor, 'outer-child', 860, 50)
    const loop = card(editor, 'loop', 1300, 50)
    const frame = card(editor, 'frame', 1300, 420)
    editor.groupShapes([a, b], { groupId: inner })
    editor.groupShapes([inner, c], { groupId: outer })
    editor.updateShape({
      id: loop,
      type: 'node-card',
      meta: { artifactProducerId: a, artifactProducerPortId: 'out-text' }
    })
    editor.updateShape({
      id: frame,
      type: 'node-card',
      meta: {
        iterationTemplateCard: loop,
        iterationTemplateBodyIds: [a, b],
        iterationTemplateExpanded: true
      }
    })
    const before = canvasGeometryIndex(editor)
    expect(before.entry(frame)?.maskEligible).toBe(false)
    editor.markHistoryStoppingPoint('move')
    const group = editor.getShape(outer)!
    editor.updateShape({ id: outer, type: 'group', x: group.x + 150, rotation: 0.52 })
    const changed = canvasGeometryIndex(editor)
    expect([...changed.changes.ids]).toEqual(expect.arrayContaining([a, b, c, frame, loop]))
    expect(changed.entry(a)).not.toEqual(before.entry(a))
    oracle(editor, changed)
    editor.undo()
    oracle(editor)
    expect(canvasGeometryIndex(editor).entry(a)).toEqual(before.entry(a))
    editor.redo()
    oracle(editor)
    expect(canvasGeometryIndex(editor).entry(a)).toEqual(changed.entry(a))
  })

  it('matches the editor page census when only a group is reparented', () => {
    const editor = createEditor()
    const firstPage = editor.getCurrentPageId()
    editor.createPage({ name: 'Remote group' })
    const secondPage = editor.getPages().find((page) => page.name === 'Remote group')!.id
    editor.setCurrentPage(firstPage)
    const a = card(editor, 'group-a', 12, 10)
    const b = card(editor, 'group-b', 480, 10)
    const parent = createShapeId('group-to-move')
    editor.groupShapes([a, b], { groupId: parent })
    expect(nodePageIndex(editor).nodeCardIdSet).toEqual(new Set([a, b]))
    const before = canvasGeometryIndex(editor)
    editor.markHistoryStoppingPoint('move-group')
    editor.reparentShapes([parent], secondPage)
    expect(editor.getCurrentPageId()).toBe(firstPage)
    const visible = editor.getCurrentPageShapes()
    expect(visible.some((item) => item.id === parent)).toBe(false)
    expect(nodePageIndex(editor).counts.groups).toBe(0)
    expect(nodePageIndex(editor).nodeCardIds).toEqual(
      visible.filter((item) => item.type === 'node-card').map((item) => item.id)
    )
    const moved = canvasGeometryIndex(editor)
    oracle(editor, moved)
    expect(moved.topologyVersion).toBeGreaterThan(before.topologyVersion)
    editor.undo()
    expect(nodePageIndex(editor).nodeCardIdSet).toEqual(new Set([a, b]))
    oracle(editor)
  })

  it('matches a full rebuild through seeded mutations, page switching and a cold history gap', () => {
    const editor = createEditor()
    const firstPage = editor.getCurrentPageId()
    const nodes = Array.from({ length: 16 }, (_, i) => card(editor, 'random-' + i, i * 340, i * 22))
    let seed = 7121
    const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000
    for (let i = 0; i < 100; i++) {
      const id = nodes[Math.floor(rand() * nodes.length)]
      const change = i % 4
      if (change === 0)
        editor.updateShape({ id, type: 'node-card', x: 1000 * rand(), y: -600 * rand() })
      else if (change === 1)
        editor.updateShape({ id, type: 'node-card', opacity: rand() > 0.5 ? 0 : 1 })
      else if (change === 2)
        editor.updateShape({
          id,
          type: 'node-card',
          props: { w: 200 + 390 * rand(), h: 120 + 270 * rand() }
        })
      else editor.bringToFront([id])
      oracle(editor)
    }
    editor.createPage({ name: 'Other' })
    const page = editor.getPages().find((item) => item.name === 'Other')!.id
    editor.setCurrentPage(page)
    const newcomer = card(editor, 'different', 36, 82)
    expect([...canvasGeometryIndex(editor).entries.keys()]).toEqual([newcomer])
    editor.setCurrentPage(firstPage)
    oracle(editor)
    for (let i = 0; i < 310; i++)
      editor.updateShape({ id: nodes[0], type: 'node-card', x: 300 + i })
    oracle(editor)
    expect(canvasGeometryIndex(editor).entry(nodes[0])?.x).toBe(609)
  })
})
