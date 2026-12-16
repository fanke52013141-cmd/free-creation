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
import { NodeCardUtil } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { createDataEdgePathSignal } from '@renderer/canvas/data-edge-projection'
import { canvasGeometryIndex } from '@renderer/canvas/canvas-geometry-index'
import { createEdge } from '@renderer/canvas/graph'
import { registerAllNodeTypes } from './helpers/registerNodes'

registerAllNodeTypes()
const editors: Editor[] = []
afterEach(() => {
  for (const editor of editors.splice(0)) editor.dispose()
  vi.restoreAllMocks()
})

function fixture(count = 8) {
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
  const card = (name: string, x: number, y: number, nodeType: string) => {
    const id = createShapeId(name)
    editor.createShape({ id, type: 'node-card', x, y, props: { nodeType, title: name } })
    return id
  }
  const pairs = Array.from({ length: count }, (_, i) => {
    const source = card('source' + i, i % 2 ? 880 : -100, i * 410, 'text')
    const target = card('target' + i, i % 2 ? 100 : 880, i * 410 + 128, 'code')
    expect(
      createEdge(
        editor,
        { shapeId: source, portId: 'out-text' },
        { shapeId: target, portId: 'in-text' },
        false
      )
    ).toBe(true)
    return { source, target }
  })
  const signal = createDataEdgePathSignal(editor, null, true)
  const check = () => {
    const actual = signal.get()
    const full = createDataEdgePathSignal(editor, null, false).get()
    expect(actual.edges).toEqual(full.edges)
    return actual
  }
  return { editor, pairs, check, signal, card }
}

describe('incremental edge projection against the full collector (actual tldraw)', () => {
  it('tracks only a moved card and its incident edges; stream/selection/camera work is zero', () => {
    const { editor, pairs, check, signal } = fixture(16)
    const { source } = pairs[3]
    const before = check()
    expect(before.edges).toHaveLength(16)
    const scan = vi.spyOn(editor, 'getCurrentPageShapes')
    for (let i = 0; i < 16; i++) {
      editor.updateShape({ id: source, type: 'node-card', props: { text: 'stream ' + i } })
      expect(signal.get()).toBe(before)
    }
    editor.select(source)
    expect(scan).toHaveBeenCalledTimes(0)
    editor.setCamera({ x: 22, y: 60, z: 0.8 }, { immediate: true })
    // tldraw's own notVisibleShapes may enumerate the page on setCamera.
    // Exclude only that synchronous editor operation, never our projection.
    const cameraReads = scan.mock.calls.length
    expect(signal.get()).toBe(before)
    editor.markHistoryStoppingPoint('move')
    editor.updateShape({ id: source, type: 'node-card', x: 231, y: 150 })
    const moved = signal.get()
    expect(scan.mock.calls.length - cameraReads).toBe(0)
    expect(moved.incremental).toBe(true)
    expect(moved.built).toBe(1)
    expect(moved.positions).toBe(before.positions)
    expect(
      moved.edges.filter((edge, i) => edge !== before.edges[i]).map((e) => e.sourceId)
    ).toEqual([source])
    check()
    editor.undo()
    expect(check().edges).toEqual(before.edges)
    editor.redo()
    expect(check().edges).toEqual(moved.edges)
  })

  it('matches a full rebuild through repeated same-tick moves, resizes, opacity and reorder', () => {
    const { editor, pairs, check } = fixture()
    let seed = 2633
    const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000
    const ids = pairs.flatMap(({ source, target }) => [source, target])
    const next = () => ids[Math.floor(rand() * ids.length)]
    let incremental = 0
    check()
    for (let i = 0; i < 96; i++) {
      const id = next()
      editor.run(() => {
        switch (i % 6) {
          case 0:
            editor.updateShape({ id, type: 'node-card', opacity: rand() > 0.5 ? 0 : 1 })
            break
          case 1:
            editor.bringToFront([id])
            break
          case 2:
            editor.updateShape({
              id,
              type: 'node-card',
              props: { w: 200 + 300 * rand(), h: 180 + 340 * rand() }
            })
            break
          case 3:
            editor.updateShape({ id, type: 'node-card', rotation: rand() * 1.2 })
            break
          default:
            for (const target of [id, next(), next()])
              editor.updateShape({
                id: target,
                type: 'node-card',
                x: 2400 * rand() - 1200,
                y: 2500 * rand() - 1200
              })
        }
      })
      if (check().incremental) incremental++
    }
    expect(incremental).toBeGreaterThan(20)
  })

  it('forces a full projection on a missed revision, changed membership, drafting, grouping and synthetic links', () => {
    const { editor, pairs, check, card } = fixture()
    const [{ source, target }, other] = pairs
    check()
    editor.updateShape({ id: source, type: 'node-card', x: 75 })
    canvasGeometryIndex(editor)
    editor.updateShape({ id: other.source, type: 'node-card', x: 734 })
    expect(check().incremental).toBe(false)
    editor.updateShape({ id: source, type: 'node-card', opacity: 0 })
    expect(check().edges).toHaveLength(7)
    editor.updateShape({ id: source, type: 'node-card', opacity: 1 })
    expect(check().edges).toHaveLength(8)
    const draft = createDataEdgePathSignal(
      editor,
      { shapeId: source, portId: 'out-text', portType: 'text' },
      true
    )
    expect(draft.get().positions).toBeNull()
    editor.updateShape({ id: target, type: 'node-card', x: 613 })
    expect(draft.get().incremental).toBe(false)
    const groupId = createShapeId('pair')
    editor.groupShapes([source, target], { groupId })
    expect(check().positions).toBeNull()
    editor.updateShape({ id: groupId, type: 'group', rotation: 0.4, x: 70 })
    expect(check().incremental).toBe(false)
    editor.ungroupShapes([groupId])
    check()
    const artifact = card('artifact', 1700, 940, 'text')
    editor.updateShape({
      id: artifact,
      type: 'node-card',
      meta: { artifactProducerId: source, artifactProducerPortId: 'out-text' }
    })
    expect(check().edges.some((edge) => edge.id === 'artifact:' + artifact)).toBe(true)
    editor.updateShape({ id: source, type: 'node-card', x: 193 })
    expect(check().incremental).toBe(false)
    editor.updateShape({ id: artifact, type: 'node-card', meta: { artifactLinkHidden: true } })
    expect(check().edges.some((edge) => edge.id === 'artifact:' + artifact)).toBe(false)
  })

  it('keeps every adjacent anchor and invalid marker correct during fixed-size dynamic port edits', () => {
    const { editor, pairs, card, check } = fixture()
    const { target: code } = pairs[0]
    const target = card('sink', 1300, 0, 'code')
    const setOutputs = (...names: string[]) =>
      editor.updateShape({
        id: code,
        type: 'node-card',
        props: {
          config: JSON.stringify({
            source: 'return {}',
            outputMode: 'fields',
            outputs: names.map((name) => ({ name, type: 'string' }))
          })
        }
      })
    setOutputs('computed')
    expect(
      createEdge(
        editor,
        { shapeId: code, portId: 'out-computed' },
        { shapeId: target, portId: 'in-text' },
        false
      )
    ).toBe(true)
    const before = check()
    const output = before.edges.find((edge) => edge.sourceId === code)!
    setOutputs('extra', 'computed')
    const after = check()
    expect(after.incremental).toBe(true)
    expect(after.built).toBe(2)
    expect(after.geometry.entries).toBe(before.geometry.entries)
    expect(after.edges.find((edge) => edge.id === output.id)?.path).not.toBe(output.path)
    expect(
      after.edges.filter((edge, i) => edge !== before.edges[i]).map((edge) => edge.id)
    ).toEqual([output.id])
    setOutputs('extra')
    expect(check().edges.find((edge) => edge.id === output.id)?.invalid).toBe(true)
    setOutputs('computed')
    expect(check().edges.find((edge) => edge.id === output.id)).toEqual(output)
  })

  it('keeps a legacy missing port selectable and updates its warning when the contract returns', () => {
    const { editor, pairs, check } = fixture()
    const { source, target } = pairs[0]
    const first = check().edges.find((edge) => edge.sourceId === source)!
    const arrowId = first.id as TLShapeId
    editor.updateShape({ id: arrowId, type: 'arrow', meta: { toPort: 'in-renamed' } })
    expect(check().edges.find((edge) => edge.id === arrowId)?.invalid).toBe(true)
    editor.updateShape({ id: target, type: 'node-card', x: 730, y: 501 })
    const step = check()
    expect(step.incremental).toBe(true)
    expect(step.edges.find((edge) => edge.id === arrowId)?.invalid).toBe(true)
    editor.updateShape({ id: arrowId, type: 'arrow', meta: { toPort: 'in-text' } })
    expect(check().edges.find((edge) => edge.id === arrowId)?.invalid).toBe(false)
    const start = editor
      .getBindingsFromShape(arrowId, 'arrow')
      .find((b) => b.props.terminal === 'start')!
    editor.deleteBinding(start)
    expect(check().edges.some((edge) => edge.id === arrowId)).toBe(false)
  })
})
