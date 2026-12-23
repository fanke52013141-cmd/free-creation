import { describe, expect, it } from 'vitest'
import {
  buildImageSplitPixelTiles,
  DEFAULT_IMAGE_SPLIT_CONFIG,
  parseImageSplitConfig
} from '../src/shared/image-split'
import {
  CONTACT_SHEET,
  contactSheetLayout,
  fitContactImage
} from '../src/shared/image-contact-sheet'

describe('non-uniform grid and contact sheets', () => {
  it('partitions an odd image exactly once in row order', () => {
    const cfg = {
      ...DEFAULT_IMAGE_SPLIT_CONFIG,
      rows: 2,
      columns: 3,
      xCuts: [0.2, 0.9],
      yCuts: [0.7]
    }
    const counts = new Uint8Array(17 * 13)
    const tiles = buildImageSplitPixelTiles(cfg, 17, 13)
    expect(tiles.map((t) => [t.x, t.y])).toEqual([
      [0, 0],
      [3, 0],
      [15, 0],
      [0, 9],
      [3, 9],
      [15, 9]
    ])
    for (const t of tiles)
      for (let y = t.y; y < t.y + t.height; y++)
        for (let x = t.x; x < t.x + t.width; x++) counts[y * 17 + x]++
    expect([...counts].every((n) => n === 1)).toBe(true)
    expect(parseImageSplitConfig(JSON.stringify(cfg))).toEqual(cfg)
  })
  it('rejects subpixel cells; discards invalid separators on UI dimension changes', () => {
    expect(() =>
      buildImageSplitPixelTiles({ ...DEFAULT_IMAGE_SPLIT_CONFIG, xCuts: [0.001, 0.002] }, 12, 10)
    ).toThrow(/像素/)
    expect(parseImageSplitConfig('{"columns":2,"xCuts":[0.5,0.7]}').xCuts).toBeUndefined()
  })
  it('contains all inputs without altering aspect ratio and numbers only the review layout', () => {
    const src = Object.freeze([
      { w: 160, h: 90 },
      { w: 80, h: 160 },
      { w: 400, h: 300 },
      { w: 100, h: 100 }
    ])
    const before = JSON.stringify(src)
    const slots = contactSheetLayout(src.length)
    expect([CONTACT_SHEET.width, CONTACT_SHEET.height]).toEqual([3840, 2160])
    expect(slots.map((s) => [s.x, s.y, s.label])).toEqual([
      [0, 0, 'S01'],
      [1920, 0, 'S02'],
      [0, 1080, 'S03'],
      [1920, 1080, 'S04']
    ])
    for (const [i, s] of slots.entries()) {
      const img = fitContactImage(s, src[i].w, src[i].h)
      expect(img.width).toBeLessThanOrEqual(s.width)
      expect(img.height).toBeLessThanOrEqual(s.height)
      expect(Math.abs(img.width / img.height - src[i].w / src[i].h)).toBeLessThan(0.002)
    }
    expect(JSON.stringify(src)).toBe(before)
    expect(() => contactSheetLayout(0)).toThrow()
    expect(() => contactSheetLayout(65)).toThrow()
  })
})
