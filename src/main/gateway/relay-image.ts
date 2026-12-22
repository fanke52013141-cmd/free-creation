import { RELAY_IMAGE_BASE, RELAY_IMAGE_SIZES, isRelayImageModel } from '../../shared/relay-image'
import { GatewayError } from './gateway-error'
import { boundedBytes, verifiedImage } from './image-protocol'
import { GenerationAdmission } from './generation-admission'
import { downloadRelayImage } from './relay-image-download'

// A second provider ID (or a concurrent validation) still shares this endpoint's two slots.
const relayQuota = new GenerationAdmission(() => 2, 2, 2)

const disconnected = (error: unknown): boolean => {
  let current: unknown = error
  for (let i = 0; i < 6 && current && typeof current === 'object'; i++) {
    const e = current as { code?: unknown; cause?: unknown; message?: unknown }
    if (
      ['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET'].includes(String(e.code)) ||
      e.message === 'net::ERR_CONNECTION_RESET' ||
      e.message === 'net::ERR_CONNECTION_CLOSED'
    )
      return true
    current = e.cause
  }
  return false
}
export async function requestRelayPng(input: {
  model: string
  prompt: string
  size?: string
  apiKey: string
  signal?: AbortSignal
  fetcher: typeof fetch
}): Promise<Buffer> {
  const { model, prompt, apiKey, signal, fetcher } = input
  const size = input.size || '1024x1024'
  if (!Object.hasOwn(RELAY_IMAGE_SIZES, size))
    throw new GatewayError('INVALID_INPUT', '此接口只支持 1024×1024、1536×1024，不支持 2048 尺寸')
  if (
    !isRelayImageModel(model) ||
    !prompt.trim() ||
    !apiKey ||
    prompt.includes(apiKey) ||
    /\bsk-[\w-]{12,}|Bearer\s+[\w.-]{8,}/i.test(prompt)
  )
    throw new GatewayError('INVALID_INPUT', '模型、提示词或凭据无效')
  return relayQuota.run({ providerId: 'image-relay-999', signal }, async () => {
    for (let attempt = 1; ; attempt++) {
      const timeout = AbortSignal.timeout(360_000)
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        const res = await fetcher(RELAY_IMAGE_BASE + '/images/generations', {
          method: 'POST',
          redirect: 'error',
          signal: requestSignal,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify({ model, prompt, n: 1, size })
        })
        if (!res.ok) {
          await res.body?.cancel().catch(() => {})
          throw new GatewayError('UPSTREAM_ERROR', '生图 HTTP ' + res.status + '，未重试')
        }
        const raw = await boundedBytes(res, 96 * 1024 * 1024)
        let value: { data?: Array<Record<string, unknown>> }
        try {
          value = JSON.parse(raw.toString('utf8'))
        } catch {
          throw new GatewayError('INVALID_IMAGE', '图片服务返回无效 JSON')
        }
        const item = Array.isArray(value?.data) && value.data.length === 1 ? value.data[0] : null
        if (!item || typeof item !== 'object')
          throw new GatewayError('INVALID_IMAGE', '图片服务返回了无效的结果项')
        // Malformed inline bytes are an error, not permission to follow an arbitrary alternative.
        let buf: Buffer
        if (item.b64_json !== undefined && item.b64_json !== null && item.b64_json !== '') {
          if (typeof item.b64_json !== 'string' || !/^[a-z0-9+/]+={0,2}$/i.test(item.b64_json))
            throw new GatewayError('INVALID_IMAGE', 'PNG 编码无效')
          buf = Buffer.from(item.b64_json, 'base64')
          if (buf.toString('base64') !== item.b64_json)
            throw new GatewayError('INVALID_IMAGE', 'PNG 编码无效')
        } else if (typeof item.url === 'string') {
          // Download failures are deliberately terminal: never submit a newly billable POST.
          buf = await downloadRelayImage(item.url, apiKey, requestSignal)
        } else throw new GatewayError('INVALID_IMAGE', '缺少 b64_json 和可用的图片地址')
        if (buf.includes(Buffer.from(apiKey)))
          throw new GatewayError('INVALID_IMAGE', 'PNG 内容无效')
        const expected = RELAY_IMAGE_SIZES[size as keyof typeof RELAY_IMAGE_SIZES]
        if (
          buf.length < 45 ||
          buf.readUInt32BE(16) !== expected[0] ||
          buf.readUInt32BE(20) !== expected[1]
        )
          throw new GatewayError('INVALID_IMAGE', 'PNG 实际尺寸与所选规格不符')
        await verifiedImage(buf, 'image/png')
        return buf
      } catch (e) {
        signal?.throwIfAborted()
        if (timeout.aborted) throw new GatewayError('TIMEOUT', '生图请求超时，未自动重试')
        if (e instanceof GatewayError) throw e
        if (attempt <= 2 && disconnected(e)) continue
        // Never forward a provider response, connection string, credential or native error text.
        throw new GatewayError('UPSTREAM_ERROR', '图片请求或 PNG 校验失败；尝试次数：' + attempt)
      }
    }
  })
}
