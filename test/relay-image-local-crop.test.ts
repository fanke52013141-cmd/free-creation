// Real local raster operations, no provider, Electron session or credential.
import { describe, expect, it, vi } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { cropImageBufferToAspectRatio } from '../src/main/media/image-transform'

vi.mock('../src/main/store/db', () => ({ getDb: vi.fn() }))
vi.mock('../src/main/store/media.repo', () => ({
  deleteMedia: vi.fn(), getMediaAbsPath: vi.fn(), saveBufferAsset: vi.fn()
}))

describe('relay local center crop', () => {
  it.each([
    [16, 9, 1448, 1086, 1440, 810],
    [21, 9, 1448, 1086, 1442, 618],
    [9, 16, 1254, 1254, 702, 1248],
    [3, 4, 1254, 1254, 939, 1252]
  ])('%i:%i is a maximal exact integer crop of %ix%i', async (
    a, b, sourceW, sourceH, width, height
  ) => {
    const source = createCanvas(sourceW, sourceH)
    const ctx = source.getContext('2d')
    const fixture = ctx.createImageData(sourceW, sourceH)
    for (let y = 0; y < sourceH; y++) {
      for (let x = 0; x < sourceW; x++) {
        const i = (y * sourceW + x) * 4
        fixture.data[i] = x % 251
        fixture.data[i + 1] = y % 239
        fixture.data[i + 2] = (x + 7 * y) % 233
        fixture.data[i + 3] = 255
      }
    }
    ctx.putImageData(fixture, 0, 0)
    const cropped = await cropImageBufferToAspectRatio(source.toBuffer('image/png'), a, b)
    const image = await loadImage(cropped)
    expect([image.width, image.height]).toEqual([width, height])
    expect(image.width * b).toBe(image.height * a)
    const canvas = createCanvas(width, height)
    const actual = canvas.getContext('2d')
    actual.imageSmoothingEnabled = false
    actual.drawImage(image, 0, 0)
    const pixels = actual.getImageData(0, 0, width, height).data
    const expected = ctx.getImageData(
      Math.floor((sourceW - width) / 2), Math.floor((sourceH - height) / 2), width, height
    ).data
    expect(Buffer.from(pixels).equals(Buffer.from(expected))).toBe(true)
  })

  it('rejects malformed/too narrow dimensions and does not decode an already-cancelled job', async () => {
    const png = createCanvas(8, 8).toBuffer('image/png')
    await expect(cropImageBufferToAspectRatio(png, 0, 9)).rejects.toThrow('比例无效')
    await expect(cropImageBufferToAspectRatio(png, 16, 9)).rejects.toThrow('尺寸不足')
    const signal = AbortSignal.abort(new Error('fixture cancellation'))
    await expect(cropImageBufferToAspectRatio(Buffer.alloc(0), 1, 1, signal))
      .rejects.toThrow('fixture cancellation')
  })
})
