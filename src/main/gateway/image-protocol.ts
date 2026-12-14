import { loadImage } from '@napi-rs/canvas'
import { opaqueId } from './protocol-ids'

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
    : ['output', 'result', 'images', 'image_url', 'imageUrl', 'data', 'url'].map(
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
export async function verifiedImage(
  buf: Buffer,
  claimedType?: string
): Promise<{ buf: Buffer; mime: string; ext: string }> {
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
  return { buf, mime, ext: EXTENSIONS[mime] }
}

export async function decodeImageDataUrl(url: string): ReturnType<typeof verifiedImage> {
  if (url.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 128) throw new Error('生成图片超过大小上限')
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(url)
  if (!match) throw new Error('返回的图片 data URL 无法解析')
  return verifiedImage(Buffer.from(match[2], 'base64'), match[1])
}
