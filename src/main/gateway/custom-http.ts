import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import {
  CUSTOM_HTTP_MAX_IMAGE_BYTES,
  CUSTOM_HTTP_MAX_RESPONSE_BYTES,
  customHttpAuthHeader,
  customHttpHeadersIssue,
  customHttpLiteralUrlIssue,
  readJsonPath,
  renderCustomHttpBody,
  renderCustomHttpPollPath,
  type CustomHttpDeclaration
} from '../../shared/custom-http'
import { decodeImageDataUrl, verifiedImage } from './image-protocol'
import { parseProtocolJson, opaqueId } from './protocol-ids'
import { GatewayError } from './gateway-error'
import { relayIsPublicAddress } from './relay-image-download'

export interface CustomHttpTransportRequest {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: Buffer
  timeoutMs: number
  signal?: AbortSignal
  maxResponseBytes: number
}

export interface CustomHttpTransportResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

export interface CustomHttpTransport {
  request(input: CustomHttpTransportRequest): Promise<CustomHttpTransportResponse>
}

export interface CustomHttpExecutionHooks {
  /** Called immediately before the first submit request; never called when polling an original task. */
  reserve?(): void
  /** Durable remote task identity after the submit response yielded a valid task id. */
  accepted?(taskId: string): void
  /** Definite rejection or terminal task failure; safe to release a receipt reservation. */
  rejected?(): void
  onTaskAccepted?(taskId: string): void
  onDownloadStarted?(): void
  onDownloadCompleted?(bytes: number, mime: string): void
  onDownloadFailed?(error: unknown): void
}

export interface CustomHttpImageResult {
  buf: Buffer
  mime: string
  ext: string
  width: number
  height: number
  remoteTaskId?: string
  source: 'url' | 'base64'
}

export interface CustomHttpImageRequest {
  declaration: CustomHttpDeclaration
  baseUrl: string
  apiKey: string
  headers?: Record<string, string>
  modelId: string
  prompt: string
  size?: string
  aspectRatio?: string
  signal?: AbortSignal
  /** Polling timeout cap used by paid validation so a large declaration timeout cannot hang a UI probe. */
  timeoutCapMs?: number
  /** Existing durable remote task id: poll only, never submit a new request. */
  originalTaskId?: string
  hooks?: CustomHttpExecutionHooks
}

let testTransport: CustomHttpTransport | undefined

/** Test seam mirroring setImageNetworkFetch; production always uses the guarded native transport. */
export function setCustomHttpTransportForTest(transport: CustomHttpTransport | undefined): void {
  testTransport = transport
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue
    return Array.isArray(value) ? value.join(', ') : value
  }
  return undefined
}

function mergeHeaders(
  ...groups: Array<Record<string, string> | undefined>
): Record<string, string> {
  const merged = new Map<string, { name: string; value: string }>()
  for (const group of groups) {
    for (const [name, value] of Object.entries(group ?? {})) {
      merged.set(name.toLowerCase(), { name, value })
    }
  }
  return Object.fromEntries([...merged.values()].map(({ name, value }) => [name, value]))
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  )
}

/** Public DNS check before/at connection; literal IPs are checked synchronously. */
export async function assertPublicCustomHttpUrl(urlText: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(urlText)
  } catch {
    throw new GatewayError('CUSTOM_HTTP_INVALID_CONFIG', '自定义 HTTP 请求地址无效')
  }
  if (url.protocol !== 'https:') {
    throw new GatewayError('CUSTOM_HTTP_INSECURE_URL', '自定义 HTTP 请求只允许 HTTPS 地址')
  }
  if (url.username || url.password) {
    throw new GatewayError('CUSTOM_HTTP_INVALID_CONFIG', '自定义 HTTP 地址不能包含用户名或密码')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || isBlockedHostname(host)) {
    throw new GatewayError('CUSTOM_HTTP_PRIVATE_ADDRESS', '已阻止访问本机、内网或云元数据地址')
  }
  if (isIP(host)) {
    if (!relayIsPublicAddress(host))
      throw new GatewayError('CUSTOM_HTTP_PRIVATE_ADDRESS', '已阻止访问本机、内网或云元数据地址')
    return url
  }
  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true })
  } catch {
    throw new GatewayError('CUSTOM_HTTP_NETWORK', '自定义 HTTP 目标域名解析失败')
  }
  if (!addresses.length || addresses.some((item) => !relayIsPublicAddress(item.address))) {
    throw new GatewayError('CUSTOM_HTTP_PRIVATE_ADDRESS', '已阻止访问本机、内网或云元数据地址')
  }
  return url
}

/** Connect-time DNS guard: every resolved address must be public, defeating DNS rebinding. */
const guardedLookup = ((
  hostname: string,
  options: { all?: boolean; family?: number },
  callback: (error: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
): void => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(host)) {
    if (!relayIsPublicAddress(host)) {
      const error = Object.assign(new Error('blocked private address'), { code: 'EPRIVATE' })
      callback(error as NodeJS.ErrnoException, '')
      return
    }
    callback(null, host, isIP(host))
    return
  }
  void dnsLookup(host, { all: true, verbatim: true }).then((addresses) => {
    if (!addresses.length || addresses.some((item) => !relayIsPublicAddress(item.address))) {
      const error = Object.assign(new Error('blocked private address'), { code: 'EPRIVATE' })
      callback(error as NodeJS.ErrnoException, '')
      return
    }
    if (options.all) {
      callback(null, addresses.map((item) => ({ address: item.address, family: item.family })))
      return
    }
    callback(null, addresses[0]!.address, addresses[0]!.family)
  }).catch(() => {
    const error = Object.assign(new Error('dns lookup failed'), { code: 'ENOTFOUND' })
    callback(error as NodeJS.ErrnoException, '')
  })
}) as unknown as import('node:https').RequestOptions['lookup']

function nativeRequest(input: CustomHttpTransportRequest): Promise<CustomHttpTransportResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    let target: URL
    try {
      target = new URL(input.url)
    } catch {
      rejectPromise(new GatewayError('CUSTOM_HTTP_INVALID_CONFIG', '自定义 HTTP 请求地址无效'))
      return
    }
    if (target.protocol !== 'https:') {
      rejectPromise(new GatewayError('CUSTOM_HTTP_INSECURE_URL', '自定义 HTTP 请求只允许 HTTPS 地址'))
      return
    }
    const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (isBlockedHostname(host) || (isIP(host) && !relayIsPublicAddress(host))) {
      rejectPromise(new GatewayError('CUSTOM_HTTP_PRIVATE_ADDRESS', '已阻止访问本机、内网或云元数据地址'))
      return
    }
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const req = httpsRequest(target, {
      method: input.method,
      headers: input.headers,
      agent: false,
      lookup: guardedLookup
    }, (res) => {
      const status = res.statusCode ?? 0
      const chunks: Buffer[] = []
      let length = 0
      res.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > input.maxResponseBytes) {
          res.destroy(Object.assign(new Error('response too large'), { code: 'ERESPONSETOOLARGE' }))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => finish(() => resolvePromise({
        status,
        headers: res.headers,
        body: Buffer.concat(chunks, length)
      })))
      res.on('error', (error) => finish(() => rejectPromise(normalizeTransportError(error, input.signal))))
    })
    req.on('error', (error) => finish(() => rejectPromise(normalizeTransportError(error, input.signal))))
    const onAbort = (): void => {
      req.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      finish(() => rejectPromise(new GatewayError('CUSTOM_HTTP_CANCELLED', '自定义 HTTP 请求已取消')))
    }
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }))
      finish(() => rejectPromise(new GatewayError('CUSTOM_HTTP_TIMEOUT', '自定义 HTTP 请求超时，结果未知')))
    }, input.timeoutMs)
    if (input.signal?.aborted) {
      onAbort()
      return
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })
    if (input.body?.length) req.write(input.body)
    req.end()
  })
}

function normalizeTransportError(error: unknown, signal?: AbortSignal): GatewayError {
  if (error instanceof GatewayError) return error
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
    return new GatewayError('CUSTOM_HTTP_CANCELLED', '自定义 HTTP 请求已取消')
  const info = error as { code?: string; message?: string }
  if (info.code === 'EPRIVATE')
    return new GatewayError('CUSTOM_HTTP_PRIVATE_ADDRESS', '已阻止访问本机、内网或云元数据地址')
  if (info.code === 'ERESPONSETOOLARGE')
    return new GatewayError('CUSTOM_HTTP_RESPONSE_TOO_LARGE', '自定义 HTTP 响应超过大小上限')
  if (info.code === 'ETIMEDOUT' || info.code === 'ESOCKETTIMEDOUT' || /timed?\s*out/i.test(info.message ?? ''))
    return new GatewayError('CUSTOM_HTTP_TIMEOUT', '自定义 HTTP 请求超时，结果未知')
  return new GatewayError('CUSTOM_HTTP_NETWORK', '自定义 HTTP 网络请求失败')
}

const nativeTransport: CustomHttpTransport = { request: nativeRequest }

function transportFor(): { transport: CustomHttpTransport; guarded: boolean } {
  if (testTransport) return { transport: testTransport, guarded: false }
  return { transport: nativeTransport, guarded: true }
}

function redactSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text
  return text.split(secret).join('***')
}

function safeUpstreamDetail(bodyText: string, secret: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const candidates: unknown[] = [
      (parsed.error as Record<string, unknown> | undefined)?.message,
      parsed.error,
      parsed.message,
      parsed.detail
    ]
    const value = candidates.find((item) => typeof item === 'string' && item.trim())
    if (typeof value !== 'string') return ''
    return redactSecret(value.replace(/[\r\n\t]+/g, ' ').trim(), secret).slice(0, 160)
  } catch {
    return ''
  }
}

function parseJsonObject(body: Buffer): Record<string, unknown> {
  try {
    const value = parseProtocolJson(body.toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('not an object')
    return value
  } catch {
    throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '自定义 HTTP 上游未返回有效 JSON 对象')
  }
}

function authHeaders(
  declaration: CustomHttpDeclaration,
  secret: string,
  baseHeaders: Record<string, string> | undefined,
  requestHeaders: Record<string, string> | undefined,
  json: boolean
): Record<string, string> {
  const conflict = customHttpHeadersIssue(baseHeaders, declaration)
  if (conflict) throw new GatewayError('CUSTOM_HTTP_INVALID_CONFIG', conflict)
  const [authName, authValue] = customHttpAuthHeader(declaration, secret)
  return mergeHeaders(
    { Accept: 'application/json' },
    baseHeaders,
    requestHeaders,
    json ? { 'Content-Type': 'application/json' } : undefined,
    { [authName]: authValue }
  )
}

interface RawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

async function send(
  request: CustomHttpImageRequest,
  transport: CustomHttpTransport,
  guarded: boolean,
  input: {
    url: string
    method: 'GET' | 'POST'
    headers: Record<string, string>
    body?: Buffer
    timeoutMs: number
    maxBytes: number
  }
): Promise<RawResponse> {
  if (guarded) {
    // nativeRequest checks again at connect time; this syntax check also blocks literal private hosts
    // before any bytes are written.
    const literal = customHttpLiteralUrlIssue(new URL(input.url).origin)
    if (literal) throw new GatewayError('CUSTOM_HTTP_PRIVATE_ADDRESS', literal)
  }
  try {
    return await transport.request({
      url: input.url,
      method: input.method,
      headers: input.headers,
      ...(input.body ? { body: input.body } : {}),
      timeoutMs: input.timeoutMs,
      signal: request.signal,
      maxResponseBytes: input.maxBytes
    })
  } catch (error) {
    if (error instanceof GatewayError) throw error
    throw normalizeTransportError(error, request.signal)
  }
}

function upstreamError(response: RawResponse, secret: string): GatewayError {
  const detail = safeUpstreamDetail(response.body.toString('utf8'), secret)
  const unknownOutcome = response.status >= 500 || response.status === 408 || response.status === 409
  const code = response.status === 401 || response.status === 403
    ? 'CUSTOM_HTTP_AUTH_FAILED'
    : unknownOutcome
      ? 'CUSTOM_HTTP_UPSTREAM_ERROR'
      : 'CUSTOM_HTTP_UPSTREAM_REJECTED'
  return new GatewayError(
    code,
    unknownOutcome
      ? `自定义 HTTP 上游暂时不可用或未返回明确结果（HTTP ${response.status}${detail ? `：${detail}` : ''}），本次结果未确认`
      : `自定义 HTTP 上游拒绝请求（HTTP ${response.status}${detail ? `：${detail}` : ''}）`
  )
}

function isDefiniteRejection(error: unknown): boolean {
  return (
    error instanceof GatewayError &&
    (error.code === 'CUSTOM_HTTP_UPSTREAM_REJECTED' || error.code === 'CUSTOM_HTTP_AUTH_FAILED')
  )
}

async function requestJson(
  request: CustomHttpImageRequest,
  transport: CustomHttpTransport,
  guarded: boolean,
  input: { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body?: Buffer; timeoutMs: number }
): Promise<{ response: RawResponse; payload: Record<string, unknown> }> {
  const response = await send(request, transport, guarded, {
    ...input,
    maxBytes: CUSTOM_HTTP_MAX_RESPONSE_BYTES
  })
  if (response.status < 200 || response.status >= 300) throw upstreamError(response, request.apiKey)
  return { response, payload: parseJsonObject(response.body) }
}

function containsSecretInUrl(raw: string, secret: string): boolean {
  if (!secret || secret.length < 6) return false
  let value = raw
  for (let i = 0; i <= 3; i += 1) {
    if (value.includes(secret)) return true
    if (!/%[0-9a-f]{2}/i.test(value)) break
    try {
      const decoded = decodeURIComponent(value)
      if (decoded === value) break
      value = decoded
    } catch {
      break
    }
  }
  return false
}

async function downloadImage(
  request: CustomHttpImageRequest,
  transport: CustomHttpTransport,
  guarded: boolean,
  urlText: string
): Promise<{ buf: Buffer; mime: string; ext: string; width: number; height: number }> {
  if (containsSecretInUrl(urlText, request.apiKey) || urlText.length > 16_384) {
    throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '响应图片地址包含鉴权信息或长度无效，已拒绝下载')
  }
  let target: URL
  try {
    target = new URL(urlText)
  } catch {
    throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '响应图片地址无效')
  }
  if (target.protocol !== 'https:' || target.username || target.password || target.hash) {
    throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '响应图片地址必须是无凭据、无片段的 HTTPS 地址')
  }
  const literalIssue = customHttpLiteralUrlIssue(target.origin)
  if (literalIssue) {
    throw new GatewayError('CUSTOM_HTTP_PRIVATE_ADDRESS', literalIssue)
  }
  if (guarded) await assertPublicCustomHttpUrl(urlText)
  request.hooks?.onDownloadStarted?.()
  try {
    const response = await send(request, transport, guarded, {
      url: urlText,
      method: 'GET',
      // Credential-free download: never forward API key or connection headers to an image URL.
      headers: { Accept: 'image/*' },
      timeoutMs: 120_000,
      maxBytes: CUSTOM_HTTP_MAX_IMAGE_BYTES
    })
    if (response.status < 200 || response.status >= 300) {
      throw new GatewayError('CUSTOM_HTTP_DOWNLOAD_FAILED', `生成图片下载失败（HTTP ${response.status}）`)
    }
    const verified = await verifiedImage(response.body, headerValue(response.headers, 'content-type'))
    request.hooks?.onDownloadCompleted?.(verified.buf.length, verified.mime)
    return verified
  } catch (error) {
    request.hooks?.onDownloadFailed?.(error)
    if (error instanceof GatewayError) throw error
    throw new GatewayError('CUSTOM_HTTP_DOWNLOAD_FAILED', '生成图片下载或解码失败')
  }
}

function decodeBase64Image(
  value: string,
  hooks: CustomHttpExecutionHooks | undefined
): Promise<{ buf: Buffer; mime: string; ext: string; width: number; height: number }> {
  if (value.startsWith('data:')) {
    return decodeImageDataUrl(value.replace(/\s+/g, '')).catch(() => {
      throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '上游返回的 Base64 图片无法解析')
    }).then((image) => {
      hooks?.onDownloadCompleted?.(image.buf.length, image.mime)
      return image
    })
  }
  if (value.length > Math.ceil(CUSTOM_HTTP_MAX_IMAGE_BYTES / 3) * 4 + 128) {
    throw new GatewayError('CUSTOM_HTTP_RESPONSE_TOO_LARGE', 'Base64 图片超过大小上限')
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(value)) {
    throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '上游返回的 Base64 图片包含无效字符')
  }
  return verifiedImage(Buffer.from(value, 'base64')).then((image) => {
    hooks?.onDownloadCompleted?.(image.buf.length, image.mime)
    return image
  }).catch(() => {
    throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '上游返回的 Base64 图片无法识别')
  })
}

async function resolveImageValue(
  request: CustomHttpImageRequest,
  transport: CustomHttpTransport,
  guarded: boolean,
  value: unknown,
  encoding: 'auto' | 'url' | 'base64'
): Promise<{ image: { buf: Buffer; mime: string; ext: string; width: number; height: number }; source: 'url' | 'base64' }> {
  if (typeof value !== 'string' || !value.trim()) {
    throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '上游响应未包含有效的图片字段')
  }
  const text = value.trim()
  if (encoding === 'url' || (encoding === 'auto' && /^https?:\/\//i.test(text))) {
    return { image: await downloadImage(request, transport, guarded, text), source: 'url' }
  }
  if (encoding === 'base64' || (encoding === 'auto' && /^data:image\//i.test(text)) || encoding === 'auto') {
    return { image: await decodeBase64Image(text, request.hooks), source: 'base64' }
  }
  throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '上游响应图片字段不是有效地址或 Base64')
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new GatewayError('CUSTOM_HTTP_CANCELLED', '自定义 HTTP 请求已取消'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectPromise(new GatewayError('CUSTOM_HTTP_CANCELLED', '自定义 HTTP 请求已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Executes a validated `custom-http@1` image request. Used by both the real gateway
 * driver and the validation adapter so probes exercise the exact production mapping.
 */
export async function executeCustomHttpImage(request: CustomHttpImageRequest): Promise<CustomHttpImageResult> {
  const { declaration } = request
  if (!request.prompt.trim()) throw new GatewayError('INVALID_INPUT', '提示词不能为空')
  if (!request.apiKey) throw new GatewayError('CUSTOM_HTTP_INVALID_CONFIG', '该连接没有可用 API Key')
  const baseIssue = customHttpLiteralUrlIssue(request.baseUrl)
  if (baseIssue) throw new GatewayError('CUSTOM_HTTP_INVALID_CONFIG', baseIssue)
  const headerIssue = customHttpHeadersIssue(request.headers, declaration)
  if (headerIssue) throw new GatewayError('CUSTOM_HTTP_INVALID_CONFIG', headerIssue)
  const { transport, guarded } = transportFor()
  const base = request.baseUrl.replace(/\/+$/, '')
  const variables = {
    prompt: request.prompt.trim(),
    model: request.modelId,
    size: request.size && request.size !== 'auto' ? request.size : 'auto',
    aspectRatio: request.aspectRatio && request.aspectRatio !== 'auto' ? request.aspectRatio : ''
  }
  const submitUrl = base + declaration.request.path
  const submitHeaders = authHeaders(
    declaration,
    request.apiKey,
    request.headers,
    declaration.request.headers,
    true
  )
  const submitBody = Buffer.from(JSON.stringify(renderCustomHttpBody(declaration.request.body, variables)), 'utf8')

  if (declaration.mode === 'sync') {
    request.hooks?.reserve?.()
    let submit: { payload: Record<string, unknown> }
    try {
      submit = await requestJson(request, transport, guarded, {
        url: submitUrl,
        method: 'POST',
        headers: submitHeaders,
        body: submitBody,
        timeoutMs: declaration.requestTimeoutMs
      })
    } catch (error) {
      if (isDefiniteRejection(error)) request.hooks?.rejected?.()
      throw error
    }
    const value = readJsonPath(submit.payload, declaration.response.image.path)
    const resolved = await resolveImageValue(request, transport, guarded, value, declaration.response.image.encoding)
    return { ...resolved.image, source: resolved.source }
  }

  // Async submit -> poll -> image retrieval. An original task id means polling only; never resubmit.
  let taskId: string | undefined = request.originalTaskId
  if (!taskId) {
    request.hooks?.reserve?.()
    let submit: { payload: Record<string, unknown> }
    try {
      submit = await requestJson(request, transport, guarded, {
        url: submitUrl,
        method: 'POST',
        headers: submitHeaders,
        body: submitBody,
        timeoutMs: declaration.requestTimeoutMs
      })
    } catch (error) {
      if (isDefiniteRejection(error)) request.hooks?.rejected?.()
      throw error
    }
    const rawTaskId = readJsonPath(submit.payload, declaration.response.taskId)
    const accepted = opaqueId(rawTaskId)
    if (!accepted) {
      throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '上游响应未返回有效任务号，未确认任务是否受理')
    }
    taskId = accepted
    request.hooks?.accepted?.(accepted)
    request.hooks?.onTaskAccepted?.(accepted)
  }
  if (!taskId) throw new GatewayError('CUSTOM_HTTP_INVALID_RESPONSE', '缺少可轮询的原任务号')
  const pollUrl = base + renderCustomHttpPollPath(declaration.poll.path, taskId)
  const pollHeaders = authHeaders(
    declaration,
    request.apiKey,
    request.headers,
    declaration.poll.headers,
    false
  )
  const startedAt = Date.now()
  const declaredDeadline = startedAt + declaration.poll.timeoutMs
  const cappedDeadline = request.timeoutCapMs
    ? startedAt + Math.min(declaration.poll.timeoutMs, request.timeoutCapMs)
    : declaredDeadline
  for (;;) {
    request.signal?.throwIfAborted()
    const { payload } = await requestJson(request, transport, guarded, {
      url: pollUrl,
      method: 'GET',
      headers: pollHeaders,
      timeoutMs: declaration.requestTimeoutMs
    })
    const rawState = readJsonPath(payload, declaration.poll.status.path)
    const state = typeof rawState === 'string' ? rawState.trim() : rawState === undefined || rawState === null ? '' : String(rawState)
    if (declaration.poll.status.failed.includes(state)) {
      request.hooks?.rejected?.()
      throw new GatewayError('CUSTOM_HTTP_TASK_FAILED', `自定义 HTTP 上游任务失败（状态：${state.slice(0, 64)}）`)
    }
    if (declaration.poll.status.done.includes(state)) {
      const value = readJsonPath(payload, declaration.poll.image.path)
      const resolved = await resolveImageValue(request, transport, guarded, value, declaration.poll.image.encoding)
      return { ...resolved.image, remoteTaskId: taskId, source: resolved.source }
    }
    if (Date.now() >= cappedDeadline) {
      throw new GatewayError(
        'CUSTOM_HTTP_TIMEOUT',
        '自定义 HTTP 任务仍在处理，等待超时；原任务号已保留，可稍后按原任务取回结果'
      )
    }
    const remaining = cappedDeadline - Date.now()
    await wait(Math.max(0, Math.min(declaration.poll.intervalMs, remaining)), request.signal)
  }
}
