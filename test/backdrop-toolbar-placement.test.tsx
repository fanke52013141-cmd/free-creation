// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import type { Editor, TLShapeId } from 'tldraw'
import { useBackdropToolbarPlacement } from '../src/renderer/src/canvas/use-backdrop-toolbar-placement'

const tracker = vi.hoisted(() => ({ invalidate: undefined as undefined | (() => void) }))
vi.mock('tldraw', () => ({
  react: (_name: string, fn: () => void) => {
    tracker.invalidate = fn
    fn()
    return () => {
      tracker.invalidate = undefined
    }
  }
}))

describe('single selected backdrop toolbar placement', () => {
  let root: Root
  let host: HTMLDivElement
  let header: DOMRect
  let slot: DOMRect
  let viewport: DOMRect
  let pending: FrameRequestCallback | undefined
  const editor = {
    getCamera: vi.fn(),
    getShapePageBounds: vi.fn(),
    getViewportScreenBounds: vi.fn()
  } as unknown as Editor
  const id = 'shape:board' as TLShapeId
  const rect = (x: number, y: number, w: number, h: number) => new DOMRect(x, y, w, h)
  function Toolbar({ selected }: { selected: boolean }) {
    const ref = useBackdropToolbarPlacement(editor, selected ? id : undefined)
    return createElement(
      'div',
      {},
      createElement(
        'div',
        { 'data-canvas-backdrop': id },
        createElement('div', { className: 'backdrop-controls' })
      ),
      createElement('div', { className: 'test-toolbar', ref })
    )
  }
  function show(selected = true) {
    flushSync(() => root.render(createElement(Toolbar, { selected })))
    return host.querySelector<HTMLElement>('.test-toolbar')!
  }
  beforeEach(() => {
    header = rect(186, 126, 775, 32)
    slot = rect(481, 96, 62, 56)
    viewport = rect(0, 0, 1024, 650)
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    // Chrome provides CSS.escape and ResizeObserver; jsdom geometry is provided as fixtures.
    vi.stubGlobal('CSS', { escape: (value: string) => value })
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn()
        disconnect = vi.fn()
      }
    )
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
      pending = fn
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', () => {
      pending = undefined
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.matches('.test-toolbar')) {
        const dy = Number.parseFloat(this.style.translate.split(' ')[1] || '0')
        return rect(slot.x, slot.y + dy, slot.width, slot.height)
      }
      if (this.matches('.backdrop-controls')) return header
      return viewport
    })
  })
  afterEach(() => {
    flushSync(() => root.unmount())
    host.remove()
    pending = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  it('never moves a nonoverlapping toolbar or an unselected backdrop', () => {
    header = rect(700, 126, 200, 32)
    expect(show().style.translate).toBe('')
    header = rect(186, 126, 775, 32)
    expect(show(false).style.translate).toBe('')
  })
  it('displaces only the toolbar below the selected header with an eight-pixel gap', () => {
    const bar = show()
    expect(bar.getBoundingClientRect().top - header.bottom).toBe(8)
    expect(header.y).toBe(126)
    expect(bar.getBoundingClientRect().x).toBe(slot.x)
  })
  it('moves above the header if there is insufficient room below it', () => {
    viewport = rect(0, 0, 1024, 200)
    const bar = show()
    expect(header.top - bar.getBoundingClientRect().bottom).toBe(8)
    expect(bar.getBoundingClientRect().top).toBeGreaterThanOrEqual(viewport.top + 8)
  })
  it('recomputes from the unshifted slot after camera changes and restores it on deselect', () => {
    const bar = show()
    const previous = bar.style.translate
    tracker.invalidate!()
    pending!(0)
    expect(bar.style.translate).toBe(previous)
    header = rect(186, 266, 775, 32)
    tracker.invalidate!()
    pending!(0)
    expect(bar.style.translate).toBe('')
    header = rect(186, 126, 775, 32)
    tracker.invalidate!()
    pending!(0)
    expect(bar.getBoundingClientRect().top - header.bottom).toBe(8)
    expect(show(false).style.translate).toBe('')
  })
})
