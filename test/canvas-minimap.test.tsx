// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Box,
  createShapeId,
  createTLStore,
  defaultBindingUtils,
  defaultTools,
  Editor,
  PageRecordType
} from 'tldraw'
import { CanvasBottomDock } from '@renderer/canvas/CanvasMinimap'
import { NodeCardUtil } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { createEdge } from '@renderer/canvas/graph'
import { getNodeType } from '@renderer/nodes/registry'
import { canvasMinimapScene } from '@renderer/canvas/minimap-scene'
import { registerAllNodeTypes } from './helpers/registerNodes'

const a = createShapeId('a')
const b = createShapeId('b')
let editor: Editor
let host: HTMLDivElement
let root: Root
const node = (id: string) => host.querySelector<SVGRectElement>('[data-minimap-node="' + id + '"]')!
const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="小地图导航"]')!
const viewport = () => host.querySelector<SVGRectElement>('[data-minimap-viewport]')!
function renderDock() {
  act(() => {
    root.render(<CanvasBottomDock editor={editor} />)
  })
}
function open() {
  renderDock()
  act(() => {
    trigger().click()
  })
}

beforeAll(() => {
  registerAllNodeTypes()
})
beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
  editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    getContainer: () => host
  })
  editor.updateViewportScreenBounds(new Box(0, 0, 800, 500))
  editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
  editor.createShape({
    id: a,
    type: 'node-card',
    x: -1000,
    y: -1000,
    props: { nodeType: 'text', w: 340, h: 300 }
  })
  editor.createShape({
    id: b,
    type: 'node-card',
    x: 5000,
    y: 3000,
    props: { nodeType: 'text', w: 340, h: 300 }
  })
  expect(
    createEdge(editor, { shapeId: a, portId: 'out-text' }, { shapeId: b, portId: 'in-text' }, false)
  ).toBe(true)
})
afterEach(() => {
  act(() => {
    root.unmount()
  })
  editor.dispose()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('画布小地图：真实 tldraw + React', () => {
  it.each([0.16, 2])('restores %s zoom to 100%% around the viewport center', (z) => {
    editor.setCamera({ x: 35, y: -40, z }, { immediate: true })
    editor.setSelectedShapes([a])
    const before = canvasMinimapScene(editor)
    const center = editor.getViewportPageBounds().center
    renderDock()

    act(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="恢复缩放至 100%"]')!.click()
    })

    expect(editor.getZoomLevel()).toBe(1)
    expect(host.querySelector('.dock-zoom-label')?.textContent).toBe('100%')
    expect(editor.getViewportPageBounds().center.x).toBeCloseTo(center.x)
    expect(editor.getViewportPageBounds().center.y).toBeCloseTo(center.y)
    expect(editor.getSelectedShapeIds()).toEqual([a])
    expect(canvasMinimapScene(editor)).toBe(before)
  })

  it('does not rebuild content on camera moves inside graph, but refits when leaving it', () => {
    open()
    const original = canvasMinimapScene(editor)
    expect(original.edges).toMatchObject([{ x1: -660, y1: -850, x2: 5000, y2: 3150 }])
    const scans = vi.spyOn(original.nodes, 'map')
    const edgeScans = vi.spyOn(original.edges, 'map')
    const left = node(a).getAttribute('x')
    const box = viewport().getAttribute('x')
    for (let i = 1; i <= 20; i++)
      act(() => {
        editor.setCamera({ x: -25 * i, y: -15 * i, z: 1 + i / 20 }, { immediate: true })
      })
    expect(viewport().getAttribute('x')).not.toBe(box)
    expect(host.querySelector('.dock-zoom-label')?.textContent).toBe('200%')
    expect(canvasMinimapScene(editor)).toBe(original)
    expect(scans).not.toHaveBeenCalled()
    expect(edgeScans).not.toHaveBeenCalled()
    act(() => {
      editor.setCamera({ x: 26000, y: 0, z: 1 }, { immediate: true })
    })
    expect(node(a).getAttribute('x')).not.toBe(left)
    expect(scans).toHaveBeenCalled()
    expect(edgeScans).toHaveBeenCalled()
    expect(canvasMinimapScene(editor)).toBe(original)
  })

  it('preserves colors, selection, streaming edits, geometry, arrows, and page changes', () => {
    const first = editor.getCurrentPageId()
    open()
    const scene = canvasMinimapScene(editor)
    expect(node(a).getAttribute('fill')).toBe(getNodeType('text')!.color)
    expect(node(a).getAttribute('stroke')).toBe('none')
    act(() => {
      editor.setSelectedShapes([a])
    })
    expect(node(a).getAttribute('stroke')).toBe('#fff')
    expect(node(a).getAttribute('opacity')).toBe('1')
    act(() => {
      editor.updateShape({
        id: a,
        type: 'node-card',
        props: { text: 'streaming', exec: 'running' },
        meta: { nodeRun: 'run' }
      })
    })
    expect(canvasMinimapScene(editor)).toBe(scene)
    act(() => {
      editor.updateShape({
        id: b,
        type: 'node-card',
        x: 1900,
        y: 1000,
        props: { nodeType: 'image', w: 510, h: 480 }
      })
    })
    expect(node(b).getAttribute('fill')).toBe(getNodeType('image')!.color)
    expect(canvasMinimapScene(editor).edges[0]).toMatchObject({ x2: 1900, y2: 1240 })
    act(() => {
      editor.deleteShapes([scene.edges[0].id])
    })
    expect(host.querySelector('.dock-minimap-svg line')).toBeNull()
    const second = PageRecordType.createId()
    act(() => {
      editor.createPage({ id: second, name: 'Other' }).setCurrentPage(second)
    })
    expect(host.querySelector('.dock-minimap-empty')?.textContent).toBe('空画布')
    act(() => {
      editor.createShape({ type: 'node-card', x: 0, y: 0 })
    })
    expect(node(a)).toBeNull()
    expect(host.querySelectorAll('[data-minimap-node]')).toHaveLength(1)
    act(() => {
      editor.setCurrentPage(first)
    })
    expect(node(a)).not.toBeNull()
    expect(host.querySelectorAll('[data-minimap-node]')).toHaveLength(2)
  })

  it('ignores hidden-map camera changes, reads edits when opened, and closes on Escape', () => {
    renderDock()
    const read = vi.spyOn(editor, 'getCurrentPageShapes')
    act(() => {
      editor.setCamera({ x: 35, y: 45, z: 1.5 }, { immediate: true })
    })
    expect(read).not.toHaveBeenCalled()
    expect(host.querySelector('.dock-zoom-label')?.textContent).toBe('150%')
    act(() => {
      trigger().click()
    })
    expect(node(a)).not.toBeNull()
    act(() => {
      trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    act(() => {
      editor.deleteShapes([a])
    })
    act(() => {
      trigger().click()
    })
    expect(node(a)).toBeNull()
    expect(node(b)).not.toBeNull()
  })

  it('clicks a card to zoom to it and drags the background through the exact inverse projection', () => {
    open()
    const svg = host.querySelector<SVGSVGElement>('.dock-minimap-svg')!
    const center = vi.spyOn(editor, 'centerOnPoint').mockReturnValue(editor)
    const zoom = vi.spyOn(editor, 'zoomToSelection').mockReturnValue(editor)
    Object.assign(svg, {
      getBoundingClientRect: () => ({ left: 40, top: 70, width: 440, height: 300 }),
      setPointerCapture: vi.fn(),
      hasPointerCapture: vi.fn(() => true),
      releasePointerCapture: vi.fn()
    })
    const point = (target: Element, type: string, x: number, y: number) => {
      const event = Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }), {
        pointerId: 11
      })
      act(() => {
        target.dispatchEvent(event)
      })
    }
    point(node(b), 'pointerdown', 100, 120)
    expect(editor.getSelectedShapeIds()).toEqual([b])
    expect(zoom).toHaveBeenCalledWith({ animation: { duration: 200 } })
    expect(center).not.toHaveBeenCalled()
    // The center of the fitted graph is the middle of the original world
    // bounds, including both cards. CSS stretches this svg to 2x.
    point(svg, 'pointerdown', 260, 220)
    expect(svg.setPointerCapture).toHaveBeenCalledWith(11)
    const target = center.mock.calls.at(-1)![0]
    expect(target.x).toBeCloseTo(2170)
    expect(target.y).toBeCloseTo(1150)
    const fit = Math.min(196 / 6540, 126 / 4500)
    point(svg, 'pointermove', 280, 190)
    expect(center.mock.calls.at(-1)![0].x).toBeCloseTo(2170 + 10 / fit)
    expect(center.mock.calls.at(-1)![0].y).toBeCloseTo(1150 - 15 / fit)
    point(svg, 'pointercancel', 280, 190)
    expect(svg.releasePointerCapture).toHaveBeenCalledWith(11)
    point(svg, 'pointermove', 220, 180)
    expect(center).toHaveBeenCalledTimes(2)
  })

  it('rebuilds the scene after history rollover while the popup was hidden', () => {
    const first = canvasMinimapScene(editor)
    editor.updateShape({ id: b, type: 'node-card', x: 2200 })
    for (let i = 0; i < 200; i++)
      editor.updateShape({ id: a, type: 'node-card', props: { text: 'word-' + i } })
    const second = canvasMinimapScene(editor)
    expect(second).not.toBe(first)
    expect(second.edges[0].x2).toBe(2200)
  })
})
