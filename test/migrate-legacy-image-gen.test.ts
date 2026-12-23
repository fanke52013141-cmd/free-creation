// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import { migrateLegacyImageGenNodes } from '@renderer/canvas/migrate-legacy-image-gen'

describe('image source identity on reopen', () => {
  it.each([
    ['unfilled reference slot', '', '', false],
    ['project media reference', '', 'projects/test/media/hero.png', false],
    ['plain caption is not a prompt config', '说明文字', '', false],
    ['explicit old generator', '{"prompt":"角色设计"}', '', true]
  ] as const)('%s', (_name, text, mediaPath, migrate) => {
    const shape = {
      id: 'shape:example',
      type: 'node-card',
      props: { nodeType: 'image', title: '图片', text, mediaPath }
    }
    const updateShapes = vi.fn((updates: Array<{ props: { nodeType: string; title: string } }>) => {
      Object.assign(shape.props, updates[0].props)
    })
    const editor = { getCurrentPageShapes: () => [shape], updateShapes } as unknown as Editor
    expect(migrateLegacyImageGenNodes(editor)).toBe(migrate ? 1 : 0)
    expect(shape.props.nodeType).toBe(migrate ? 'image-gen' : 'image')
    expect(shape.props.title).toBe(migrate ? '生图' : '图片')
    expect(migrateLegacyImageGenNodes(editor)).toBe(0)
    expect(updateShapes).toHaveBeenCalledTimes(migrate ? 1 : 0)
  })
})
