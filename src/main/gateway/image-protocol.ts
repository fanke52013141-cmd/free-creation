import { createCanvas, loadImage } from '@napi-rs/canvas'
import { assertMatchingId, opaqueId } from './protocol-ids'
import type { ImageGifPreset, ImageOutputFormat } from '../../shared/image-capabilities'
import { VIDU_DEFAULT_GIF_PRESET } from '../../shared/vidu-models'

export const MAX_IMAGE_BYTES = 64 * 1024 * 1024
const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif'
}

type Fields = Record<string, unknown>
const object = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {}

// HTTP 200 can still be a query-layer auth/transport error. Only an explicit
// terminal task status permits discarding the accepted remote receipt.
export function hasTerminalFailure(receipt: Fields): boolean {
  return [receipt.status, object(receipt.data).status].some(
    (s) => typeof s === 'string' && isFailure(s.trim().toLowerCase())
  )
}

export function receiptState(receipt: Fields): string {
  const nested = object(receipt.data)
  if (receipt.error || nested.error || receipt.success === false || nested.success === false)
    return 'failed'
  const statuses = [receipt.status, nested.status]
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.toLowerCase().trim())
  if (statuses.some(isFailure)) return 'failed'
  return statuses.find((s) => !isComplete(s)) ?? statuses[0] ?? ''
}

export const isFailure = (status: string): boolean =>
  ['failed', 'error', 'cancelled', 'canceled', 'rejected', 'expired'].includes(status)
export const isComplete = (status: string): boolean =>
  ['completed', 'success', 'succeeded', 'done', 'finished'].includes(status)

export function receiptId(receipt: Fields): string | undefined {
  const data = object(receipt.data)
  return opaqueId(
    receipt.task_id ?? receipt.taskId ?? data.task_id ?? data.taskId ?? receipt.id ?? data.id
  )
}

const IMAGE_RESULT_FIELDS = ['output', 'result', 'images', 'image_url', 'imageUrl', 'data', 'url'] as const

/** A result may carry its own image ID; only an explicitly reported task ID is an
 * ownership claim. Check every selectable result, not echoed inputs or metadata. */
export function assertImageResultTaskIds(value: unknown, taskId: string, depth = 0): void {
  if (depth > 6 || !value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) assertImageResultTaskIds(item, taskId, depth + 1)
    return
  }
  const fields = object(value)
  assertMatchingId(fields, taskId, ['task_id', 'taskId'])
  for (const key of IMAGE_RESULT_FIELDS) assertImageResultTaskIds(fields[key], taskId, depth + 1)
}

/** Only documented output containers; never recurse into status_url, input, metadata or errors. */
export function extractFirstImageValue(
  value: unknown,
  exclude: ReadonlySet<string> = new Set(),
  depth = 0
): string | null {
  if (depth > 6 || value == null) return null
  if (typeof value === 'string') {
    if (exclude.has(value)) return null
    return /^(?:https?:\/\/|data:image\/)/i.test(value) ? value : null
  }
  const fields = object(value)
  if (isFailure(receiptState(fields))) return null
  const candidates = Array.isArray(value)
    ? value
    : IMAGE_RESULT_FIELDS.map(
        (key) => fields[key]
      )
  for (const child of candidates) {
    const found = extractFirstImageValue(child, exclude, depth + 1)
    if (found) return found
  }
  return null
}

export async function boundedBytes(res: Response, maxBytes = MAX_IMAGE_BYTES): Promise<Buffer> {
  if (!res.body) throw new Error('生成图片为空')
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let length = 0
  try {
    if (Number(res.headers.get('content-length')) > maxBytes)
      throw new Error('生成图片超过大小上限')
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > maxBytes) throw new Error('生成图片超过大小上限')
      parts.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(parts, length)
}

/** Enforce agreement between payload, declared type, file extension and actual decoder. */
export interface ImageFrame {
  width: number
  height: number
}

interface VerifiedImage extends ImageFrame {
  buf: Buffer
  mime: string
  ext: string
}

export async function verifiedImage(buf: Buffer, claimedType?: string): Promise<VerifiedImage> {
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) throw new Error('生成图片为空或超过大小上限')
  const mime = buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    ? 'image/png'
    : buf.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
      ? 'image/jpeg'
      : buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'
        ? 'image/webp'
        : /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))
          ? 'image/gif'
          : ''
  const declared = claimedType
    ?.split(';')[0]
    ?.trim()
    .toLowerCase()
    .replace(/^image\/jpg$/, 'image/jpeg')
  if (!mime || (declared && declared !== 'application/octet-stream' && declared !== mime))
    throw new Error('返回内容不是有效图片或类型不匹配，未入库')
  if (
    mime === 'image/png' &&
    (buf.length < 45 || buf.readUInt32BE(16) * buf.readUInt32BE(20) > 64_000_000)
  )
    throw new Error('图片尺寸无效或超过上限')
  const image = await loadImage(buf)
  if (!(image.width > 0 && image.height > 0) || image.width * image.height > 64_000_000)
    throw new Error('图片尺寸无效或超过上限')
  return { buf, mime, ext: EXTENSIONS[mime], width: image.width, height: image.height }
}

function isAnimatedImage({ buf, mime }: VerifiedImage): boolean {
  if (mime === 'image/gif') return true
  if (mime === 'image/webp') return buf.toString('ascii', 12, 16) === 'VP8X' && (buf[20] & 2) !== 0
  if (mime !== 'image/png') return false
  for (let offset = 8; offset + 8 <= buf.length;) {
    const type = buf.toString('ascii', offset + 4, offset + 8)
    if (type === 'acTL') return true
    if (type === 'IDAT') break
    offset += 12 + buf.readUInt32BE(offset)
  }
  return false
}

/** Fit an off-ratio still into the requested frame without losing or stretching its content. */
export async function fitImageToFrame(image: VerifiedImage, source?: ImageFrame): Promise<VerifiedImage> {
  if (!source) return image
  const ratio = source.width / source.height
  const { width, height } = image
  if (Math.abs(width - height * ratio) <= Math.max(1, ratio) || isAnimatedImage(image)) return image

  const frameWidth = Math.max(width, height * ratio)
  const frameHeight = Math.max(height, width / ratio)
  const scale = Math.min(1, 4096 / Math.max(frameWidth, frameHeight))
  const canvas = createCanvas(Math.max(1, Math.round(frameWidth * scale)), Math.max(1, Math.round(frameHeight * scale)))
  const drawScale = Math.min(canvas.width / width, canvas.height / height)
  const drawWidth = width * drawScale
  const drawHeight = height * drawScale
  const content = await loadImage(image.buf)
  canvas.getContext('2d').drawImage(content, (canvas.width - drawWidth) / 2, (canvas.height - drawHeight) / 2, drawWidth, drawHeight)
  const buf = canvas.toBuffer('image/png')
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('匹配原图比例后的图片超过大小上限，未入库')
  return { buf, mime: 'image/png', ext: '.png', width: canvas.width, height: canvas.height }
}

export async function decodeImageDataUrl(url: string): ReturnType<typeof verifiedImage> {
  if (url.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 128) throw new Error('生成图片超过大小上限')
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(url)
  if (!match) throw new Error('返回的图片 data URL 无法解析')
  return verifiedImage(Buffer.from(match[2], 'base64'), match[1])
}

/** The image decoder validates raster data but decodes only the first GIF frame.
 * Walk frame descriptors and length-prefixed subblocks (not byte-pattern matches)
 * so neither a static preview nor the wrong paid preset counts as success. */
export function assertImageOutput(
  image: { buf: Buffer; mime: string; ext: string },
  format?: ImageOutputFormat,
  preset: ImageGifPreset = VIDU_DEFAULT_GIF_PRESET
): void {
  if (!format) return
  if (image.mime !== 'image/' + format || image.ext !== '.' + format)
    throw new Error('生成图片与指定的输出格式不一致，未入库')
  if (format !== 'gif') return
  const { buf } = image
  const [width, height, frames] = preset.split(/[x_]/).map(Number)
  const invalid = (): never => { throw new Error('GIF 画幅或帧数与指定规格不一致，未入库') }
  if (buf.length < 14 || buf.readUInt16LE(6) !== width || buf.readUInt16LE(8) !== height)
    invalid()
  const palette = (packed: number): number => packed & 0x80 ? 3 * (2 << (packed & 7)) : 0
  let offset = 13 + palette(buf[10])
  let count = 0
  while (offset < buf.length) {
    const block = buf[offset++]
    if (block === 0x3b) {
      if (count !== frames || offset !== buf.length) invalid()
      return
    }
    if (block === 0x21) {
      offset++ // Extension label
    } else if (block === 0x2c) {
      if (++count > frames || offset + 10 >= buf.length) invalid()
      const w = buf.readUInt16LE(offset + 4)
      const h = buf.readUInt16LE(offset + 6)
      if (!w || !h || buf.readUInt16LE(offset) + w > width ||
          buf.readUInt16LE(offset + 2) + h > height) invalid()
      offset += 9 + palette(buf[offset + 8])
      if (buf[offset] < 2 || buf[offset] > 8 || !buf[offset + 1]) invalid()
      offset++ // LZW minimum code size
    } else invalid()
    while (offset < buf.length) {
      const size = buf[offset++]
      if (!size) break
      offset += size
    }
  }
  invalid()
}
