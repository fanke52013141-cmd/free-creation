// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

const image = ['text', 'file', 'website', 'image', 'image-gen', 'image-edit', 'image-crop', 'image-split', 'chat', 'ai-process']
const media = [...image, 'video', 'video-asset', 'video-clip', 'video-frame', 'timeline', 'speech', 'audio', 'sound-adjust', 'silence-trim']

describe('portable renderer edition', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })
  for (const [flavor, expected] of [['lite-image', image], ['lite-media', media]] as const) {
    it(flavor + ': actual registered specs, menu and reverse drag candidates', async () => {
      vi.stubGlobal('__CANVAS_LITE_EDITION__', flavor)
      const { registerAllNodeTypes } = await import('./helpers/registerNodes')
      registerAllNodeTypes()
      const { allNodeTypes, getNodeType } = await import('@renderer/nodes/registry')
      const { PALETTE_NODE_GROUPS, DEFAULT_PALETTE_CATEGORY_ORDER } = await import('@shared/palette-menu-order')
      const { compatibleUpstreamCreateChoices } = await import('@renderer/canvas/node-create-options')
      expect(allNodeTypes().map(s => s.type).sort()).toEqual([...expected].sort())
      if (flavor === 'lite-media') {
        expect(getNodeType('video-clip')?.description).toContain('原音频')
        expect(getNodeType('video-clip')?.description).not.toContain('人声')
      }
      expect(getNodeType('vocal-separate')).toBeUndefined()
      expect(DEFAULT_PALETTE_CATEGORY_ORDER.flatMap(id => PALETTE_NODE_GROUPS[id]).sort()).toEqual([...expected].sort())
      for (const blocked of ['composite', 'storyboard', 'human-task', 'state-machine']) expect(getNodeType(blocked)).toBeUndefined()
      const choices = compatibleUpstreamCreateChoices({ shapeId: 'shape:target', direction: 'in', portId: 'in-text', portType: 'text' })
      expect(choices).toContainEqual(expect.objectContaining({ type:'website', targetPortId:'out-text' }))
      expect(choices.every(c => expected.includes(c.type))).toBe(true)
      // Inspect the actual React menus, not just the allowlist behind them.
      const { createElement } = await import('react')
      const { renderToStaticMarkup } = await import('react-dom/server')
      const { NodeCreateMenu } = await import('@renderer/canvas/NodeCreateMenu')
      const { NodeContextMenu } = await import('@renderer/canvas/NodeContextMenu')
      const { SearchPalette } = await import('@renderer/canvas/SearchPalette')
      const editor = {} as import('tldraw').Editor
      const noop = () => {}
      const creation = renderToStaticMarkup(createElement(NodeCreateMenu,
        { x:0, y:0, onPick:noop, onTemplate:noop, onUpload:noop, onGallery:noop, onClose:noop }))
      expect(creation).toContain('上传本地文件')
      expect(creation).not.toContain('剧本 → 分镜')
      expect(creation.includes('声音创作')).toBe(flavor === 'lite-media')
      const context = renderToStaticMarkup(createElement(NodeContextMenu,
        { x:0, y:0, ids:['shape:a' as import('tldraw').TLShapeId], onClose:noop, editor }))
      expect(context).toContain('复制')
      expect(context).not.toContain('保存节点')
      const search = renderToStaticMarkup(createElement(SearchPalette,
        { editor, projectId:'p', onOpenResult:noop, onDropNode:noop, onDropMedia:noop }))
      expect(search).toContain('placeholder="搜节点、素材"')
    }, 60000)
    it(flavor + ': file drop classifies before import, accepts images/documents and handles missing MIME', async () => {
      vi.stubGlobal('__CANVAS_LITE_EDITION__', flavor)
      const { editionAcceptsDroppedFile: ok } = await import('@renderer/canvas/edition-media')
      expect(ok({name:'clip.MP4',type:''})).toBe(flavor === 'lite-media')
      expect(ok({name:'x.dat',type:'audio/wav'})).toBe(flavor === 'lite-media')
      expect(ok({name:'x.m4a',type:'application/octet-stream'})).toBe(flavor === 'lite-media')
      expect(ok({name:'input.pdf',type:'application/pdf'})).toBe(true)
      expect(ok({name:'image.png',type:'image/png'})).toBe(true)
    })
  }
})
