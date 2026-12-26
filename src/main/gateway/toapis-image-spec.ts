import { crc32 } from 'node:zlib'
// ToAPIs has a shared async envelope, not a shared input schema.
// No reference file or credential is logged by these helpers.
import { GatewayError } from './gateway-error'
import { boundedBytes, verifiedImage } from './image-protocol'
import { downloadRelayImage, parsePublicArtifactUrl } from './relay-image-download'

const GEMINI = 'gemini-2.5-flash-image-preview'
const VIP = 'gpt-image-2-vip'
const GEMINI_RATIOS = ['1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '21:9']
const FORMATS = ['image/png', 'image/jpeg', 'image/webp'] as const
const DOCS_CDN = new Set(['files.toapis.com', 'files.toapis.cn'])
export const hasSpecificToapisContract = (model: string): boolean =>
  model === GEMINI || model === VIP

export function assertToapisReference(model: string, media: { buf: Buffer; mime: string }): void {
  if (!hasSpecificToapisContract(model)) return
  const maxMiB = model === GEMINI ? 20 : 30
  if (!media.buf.length || media.buf.length > maxMiB * 1024 * 1024)
    throw new GatewayError('INVALID_INPUT', '单张参考图片不能为空且不能超过 ' + maxMiB + ' MB')
  const formats: readonly string[] =
    model === GEMINI ? [...FORMATS, 'image/heic', 'image/heif'] : FORMATS
  if (!formats.includes(media.mime.toLowerCase().replace(/^image\/jpg$/, 'image/jpeg')))
    throw new GatewayError('INVALID_INPUT', '该模型不支持所选参考图片格式')
}

interface ToapisWireInput {
  modelId: string
  prompt: string
  size?: string
  resolution?: string
  background?: string
  referenceUrls?: readonly string[]
}
export function buildToapisImageBody(x: ToapisWireInput): Record<string, unknown> {
  const refs = x.referenceUrls ?? []
  const body: Record<string, unknown> = { model: x.modelId, prompt: x.prompt, n: 1 }
  if (hasSpecificToapisContract(x.modelId) && refs.length > (x.modelId === GEMINI ? 3 : 16))
    throw new GatewayError('INVALID_INPUT', '参考图超出模型上限，请减少连接的图片')
  if (x.size && x.size !== 'auto') body.size = x.size
  if (x.modelId === GEMINI) {
    if (x.size && x.size !== 'auto' && !GEMINI_RATIOS.includes(x.size))
      throw new GatewayError('INVALID_INPUT', 'Gemini 不支持所选画幅；请选择比例而非像素尺寸')
    if (x.resolution && x.resolution.toLowerCase() !== '1k')
      throw new GatewayError('INVALID_INPUT', '此 Gemini 模型只支持 1K 分辨率')
    if (x.background && x.background !== 'auto')
      throw new GatewayError('INVALID_INPUT', '此 Gemini 模型不支持指定背景')
    body.metadata = { resolution: '1K' }
    if (refs.length) body.image_urls = refs
    return body
  }
  if (x.modelId === VIP && x.size && x.size !== 'auto' && !/^\d{1,4}:\d{1,4}$/.test(x.size))
    throw new GatewayError('INVALID_INPUT', 'ToAPIs VIP 的尺寸应使用比例而非像素尺寸')
  if (x.modelId === VIP && x.resolution && !['1k', '2k', '4k'].includes(x.resolution))
    throw new GatewayError('INVALID_INPUT', 'ToAPIs VIP 支持 1k、2k、4k 分辨率')
  body.response_format = 'url'
  if (x.resolution || x.modelId === VIP) body.resolution = x.resolution ?? '1k'
  if (x.modelId === VIP || x.modelId === 'gpt-image-2-official') body.quality = 'low'
  if (x.background === 'transparent') body.background = x.background
  if (refs.length) body.reference_images = refs
  return body
}

// The only deliverable in a ToAPIs completion is result.data[].url. Never use
// echoed inputs, status URLs, credentials embedded in a URL, or task metadata.
export function toapisDeliveredUrl(
  task: Record<string, unknown>,
  exclude: ReadonlySet<string> = new Set()
): string | null {
  const result = task.result as { data?: unknown } | null | undefined
  if (!Array.isArray(result?.data)) return null
  for (const item of result.data) {
    const url: unknown = item && typeof item === 'object' ? item.url : null
    if (typeof url === 'string' && /^https:\/\//i.test(url) && !exclude.has(url)) return url
  }
  return null
}

/**
 * Some native raster decoders recover a partial picture from truncated files.
 * Verify the PNG container independently: exact IHDR, complete bounded chunks
 * including CRCs, at least one nonempty IDAT, and IEND at the actual EOF.
 * crc32 is provided by Node >=22.2 (Electron 39 ships a newer Node).
 */
export async function verifyToapisImageBytes(buf: Buffer, claimedType?: string) {
  if (buf.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) {
    const invalid = () => new GatewayError('INVALID_IMAGE','ToAPIs 返回的 PNG 不完整或已损坏')
    if (buf.length < 57 || buf.readUInt32BE(8) !== 13 || buf.toString('ascii',12,16) !== 'IHDR') throw invalid()
    let pos = 8
    let hasData = false
    let ended = false
    let chunks = 0
    while (pos + 12 <= buf.length) {
      // Keep fragmented input bounded as well as total file bytes.
      if (++chunks > 65536) throw invalid()
      const len = buf.readUInt32BE(pos)
      const end = pos + 12 + len
      if (end > buf.length || crc32(buf.subarray(pos + 4, end - 4)) !== buf.readUInt32BE(end - 4))
        throw invalid()
      const kind = buf.toString('latin1',pos + 4,pos + 8)
      if (kind === 'IHDR' && pos !== 8) throw invalid()
      if (kind === 'IDAT' && len > 0) hasData = true
      if (kind === 'IEND') {
        if (len !== 0 || !hasData || end !== buf.length) throw invalid()
        ended = true
        break
      }
      pos = end
    }
    if (!ended) throw invalid()
  }
  const img = await verifiedImage(buf, claimedType)
  if (!(FORMATS as readonly string[]).includes(img.mime))
    throw new GatewayError('INVALID_IMAGE','ToAPIs 返回了不支持的图片格式')
  return img
}

export async function fetchToapisResult(
  raw: string,
  apiKey: string,
  signal: AbortSignal,
  fetcher: typeof fetch
) {
  const url = parsePublicArtifactUrl(raw, apiKey)
  signal.throwIfAborted()
  if (DOCS_CDN.has(url.hostname)) {
    // Official file storage can follow the desktop's configured system proxy.
    // Do not forward provider headers, browser cookies or follow redirects.
    const res = await fetcher(url.href, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      signal
    })
    if (res.status !== 200)
      throw new GatewayError('DOWNLOAD_FAILED', 'ToAPIs 成品下载失败：HTTP ' + res.status)
    return verifyToapisImageBytes(await boundedBytes(res), res.headers.get('content-type') ?? undefined)
  }
  // Some storage is outside the documented CDN. TLS-verified, pinned-public-IP
  // fetch prevents a returned URL from reaching local services or receiving keys.
  return verifyToapisImageBytes(await downloadRelayImage(raw, apiKey, signal, undefined, FORMATS))
}
