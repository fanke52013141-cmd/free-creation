// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import {
  disposePortOcclusionIndex,
  mountPortOcclusionIndex,
  nodePortOcclusionSignature
} from '../src/renderer/src/canvas/port-occlusion-index'

it('does not flush tldraw listeners during rendering and shares just one subscription per canvas', () => {
  const off = vi.fn()
  const listen = vi.fn(() => off)
  const editor = { store: { listen }, getCurrentPageShapes: () => [] } as unknown as Editor
  const id = 'shape:fixture' as TLShapeId
  expect(nodePortOcclusionSignature(editor, id)).toBe('')
  expect(listen).not.toHaveBeenCalled()
  mountPortOcclusionIndex(editor)
  mountPortOcclusionIndex(editor)
  nodePortOcclusionSignature(editor, id)
  expect(listen).toHaveBeenCalledTimes(1)
  disposePortOcclusionIndex(editor)
  disposePortOcclusionIndex(editor)
  expect(off).toHaveBeenCalledTimes(1)
  mountPortOcclusionIndex(editor)
  expect(listen).toHaveBeenCalledTimes(2)
  disposePortOcclusionIndex(editor)
  expect(off).toHaveBeenCalledTimes(2)
})
