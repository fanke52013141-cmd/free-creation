import { afterEach, describe, expect, it, vi } from 'vitest'

describe('portable canvas and image action availability', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it.each(['lite-image', 'lite-media', null] as const)(
    '%s: filters structure transfers and image continuations by real availability',
    async (flavor) => {
      vi.stubGlobal('__CANVAS_LITE_EDITION__', flavor)
      const {
        CANVAS_STRUCTURE_TRANSFER_AVAILABLE,
        availableImageContinuations
      } = await import('@renderer/canvas/canvas-quick-actions')
      expect(CANVAS_STRUCTURE_TRANSFER_AVAILABLE).toBe(flavor === null)
      expect(availableImageContinuations(() => true).map(({ type }) => type)).toEqual([
        'image-crop', 'image-split', 'image-gen', 'image-edit',
        ...(flavor !== 'lite-image' ? ['video'] : [])
      ])
      expect(availableImageContinuations((type) => type === 'image-edit').map(({ type }) => type))
        .toEqual(['image-edit'])
      expect(availableImageContinuations(() => false)).toEqual([])
    }
  )
})
