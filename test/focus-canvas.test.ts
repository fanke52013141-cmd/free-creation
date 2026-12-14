import { describe, expect, it, vi } from 'vitest'
import { Box, type Editor, type TLShapeId } from 'tldraw'
import { focusCanvas, revealPanelNode } from '../src/renderer/src/canvas/focus-canvas'

function makeEditor(boxes: Record<string, Box>): Editor {
  return {
    getCurrentPageShapes: () => [
      ...Object.keys(boxes).map((id) => ({ id, type: 'node-card' })),
      { id: 'arrow', type: 'arrow' }
    ],
    getShapePageBounds: (id: string) => boxes[id],
    getViewportScreenBounds: () => ({ x: 0, w: 1000, h: 800 }),
    getContainer: () => ({ ownerDocument: { querySelector: () => null } }),
    setCamera: vi.fn(),
    centerOnPoint: vi.fn()
  } as unknown as Editor
}

describe('定位画布内容', () => {
  it('将远处的节点整体适配到视口，不依赖当前相机或选区', () => {
    const editor = makeEditor({
      a: new Box(5000, 3000, 200, 100),
      b: new Box(6000, 3500, 200, 100)
    })
    focusCanvas(editor)
    const [camera] = vi.mocked(editor.setCamera).mock.calls[0]
    expect(camera.z).toBeLessThan(1)
    expect((5000 + camera.x) * camera.z).toBeGreaterThan(31.99)
    expect((6200 + camera.x) * camera.z).toBeLessThan(968.01)
    expect((3000 + camera.y) * camera.z).toBeGreaterThan(47.99)
    expect((3600 + camera.y) * camera.z).toBeLessThan(712.01)
  })

  it('单节点不会被过度放大；空画布返回原点', () => {
    const one = makeEditor({ a: new Box(-500, -300, 200, 100) })
    focusCanvas(one)
    expect(vi.mocked(one.setCamera).mock.calls[0][0].z).toBe(1)
    const empty = makeEditor({})
    focusCanvas(empty)
    expect(empty.centerOnPoint).toHaveBeenCalledWith({ x: 0, y: 0 }, expect.anything())
    expect(empty.setCamera).not.toHaveBeenCalled()
  })
})

describe('节点说明避让', () => {
  const makeScenario = (x: number, z = 1, locked = false): { editor: Editor; panel: HTMLElement } => {
    const editor = makeEditor({ 'shape:test': new Box(x, 123, 340, 253) })
    Object.assign(editor, {
      getCamera: () => ({ x: 0, y: -12, z }),
      getCameraOptions: () => ({ isLocked: locked }),
      pageToScreen: (point: Box) => ({ x: point.x * z }),
      stopCameraAnimation: vi.fn()
    })
    const panel = {
      getBoundingClientRect: () => ({ left: 676 }),
      parentElement: {
        querySelector: () => ({ getBoundingClientRect: () => ({ right: 84 }) })
      }
    } as unknown as HTMLElement
    return { editor, panel }
  }

  it('保留端口间距，只平移被遮挡的像素，不修改节点位置与缩放', () => {
    const { editor, panel } = makeScenario(405)
    revealPanelNode(editor, 'shape:test' as TLShapeId, panel)
    expect(editor.setCamera).toHaveBeenCalledWith({ x: -93, y: -12, z: 1 }, { immediate: true })
    expect(editor.getShapePageBounds('shape:test' as TLShapeId)?.x).toBe(405)
  })

  it('按缩放比例将屏幕位移还原为画布位移，超宽卡片不被推到左侧工具条下面', () => {
    for (const [x, z, expected] of [[1000, 0.5, -36], [250, 2, -196]]) {
      const { editor, panel } = makeScenario(x, z)
      revealPanelNode(editor, 'shape:test' as TLShapeId, panel)
      expect(editor.setCamera).toHaveBeenCalledWith({ x: expected, y: -12, z }, { immediate: true })
    }
  })

  it('卡片已经可见或相机被锁定则保持视口', () => {
    for (const { editor, panel } of [makeScenario(260), makeScenario(405, 1, true)]) {
      revealPanelNode(editor, 'shape:test' as TLShapeId, panel)
      expect(editor.setCamera).not.toHaveBeenCalled()
    }
  })
})
