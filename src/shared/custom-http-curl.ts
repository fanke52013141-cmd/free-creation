import {
  customHttpLiteralUrlIssue,
  type CustomHttpAsyncDeclaration,
  type CustomHttpDeclaration,
  type CustomHttpSyncDeclaration
} from './custom-http'

/**
 * Local-only cURL importer for `custom-http@1`.
 *
 * This is a tokenizer, not a shell: nothing is executed. It strips credentials
 * (auth headers, cookies, secret-looking body fields and query parameters) from
 * the produced declaration. The GUI may copy `secret` into its password field;
 * external operations must never return `secret`.
 */
export interface CustomHttpCurlImport {
  baseUrl: string
  declaration: CustomHttpDeclaration
  /** Present only for the local GUI password field; never returned by external ops/logs. */
  secret?: string
  secretDetected: boolean
  authHeaderName?: string
  strippedSecretHeaders: string[]
  warnings: string[]
}

export class CustomHttpCurlError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'CustomHttpCurlError'
    this.code = code
  }
}

const SECRET_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|token|x-goog-api-key)$/i
const SECRET_FIELD_RE = /(api[_-]?key|apikey|secret|token|password|passwd|signature|authorization|credential)/i
const SIGNATURE_HEADER_RE = /(signature|^x-sign|^sign$)/i

function fail(code: string, message: string): never {
  throw new CustomHttpCurlError(code, message)
}

/** Quotes/escapes only; refuses command substitution markers outside single quotes. */
function tokenizeCurl(source: string): string[] {
  const input = source.replace(/\\\r?\n/g, ' ')
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < input.length) {
        const next = input[++i]!
        current += next === 'n' ? '\n' : next === 't' ? '\t' : next
      } else if (ch === '$' || ch === '`') {
        fail('UNSUPPORTED_PROTOCOL_FEATURE', 'cURL 中出现命令替换或变量展开，首版不执行也不解析这类内容')
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      started = true
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      current += input[++i]!
      started = true
      continue
    }
    if (ch === '$' || ch === '`') {
      fail('UNSUPPORTED_PROTOCOL_FEATURE', 'cURL 中出现命令替换或变量展开，首版不执行也不解析这类内容')
    }
    if (/\s/.test(ch)) {
      if (started || current.length) tokens.push(current)
      current = ''
      started = false
      continue
    }
    current += ch
    started = true
  }
  if (quote) fail('INVALID_CURL', 'cURL 引号未闭合')
  if (started || current.length) tokens.push(current)
  return tokens
}

function stripSecretObject(
  value: unknown,
  path: string,
  stripped: string[]
): unknown {
  if (Array.isArray(value)) return value.map((item, index) => stripSecretObject(item, `${path}[${index}]`, stripped))
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const keyPath = path ? `${path}.${key}` : key
    if (SECRET_FIELD_RE.test(key)) {
      stripped.push(key)
      continue
    }
    out[key] = stripSecretObject(item, keyPath, stripped)
  }
  return out
}

function replacePromptFields(value: unknown): { next: unknown; prompt: boolean; model: boolean; size: boolean; ratio: boolean } {
  let prompt = false
  let model = false
  let size = false
  let ratio = false
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit)
    if (!node || typeof node !== 'object') return node
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      if (typeof item === 'string' && !item.includes('{{')) {
        const lower = key.toLowerCase()
        if (/^(prompt|caption|description)$/.test(lower) && !prompt) {
          out[key] = '{{prompt}}'
          prompt = true
          continue
        }
        if ((lower === 'model' || lower === 'model_id' || lower === 'modelid') && !model) {
          out[key] = '{{model}}'
          model = true
          continue
        }
        if (lower === 'size' && !size) {
          out[key] = '{{size}}'
          size = true
          continue
        }
        if (/^(aspect[_-]?ratio|ratio)$/.test(lower) && !ratio) {
          out[key] = '{{aspectRatio}}'
          ratio = true
          continue
        }
      }
      out[key] = visit(item)
    }
    return out
  }
  const next = visit(value)
  return { next, prompt, model, size, ratio }
}

function replaceLongestStringWithPrompt(value: Record<string, unknown>): boolean {
  let bestKey: string | null = null
  let bestLength = 0
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && !item.includes('{{') && item.length > bestLength && !/^https?:\/\//i.test(item)) {
      bestKey = key
      bestLength = item.length
    }
  }
  if (!bestKey || bestLength < 2) return false
  value[bestKey] = '{{prompt}}'
  return true
}

export function importCustomHttpCurl(curlText: string): CustomHttpCurlImport {
  const tokens = tokenizeCurl(curlText.trim())
  if (!tokens.length || tokens[0]!.toLowerCase() !== 'curl') fail('INVALID_CURL', '请粘贴以 curl 开头的完整请求')
  let explicitMethod = false
  let method = 'GET'
  let urlText = ''
  const headerLines: string[] = []
  const dataParts: string[] = []
  const warnings: string[] = []
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const next = (): string => {
      const value = tokens[++i]
      if (value === undefined) fail('INVALID_CURL', `参数 ${token} 缺少值`)
      return value
    }
    if (token === '-X' || token === '--request') {
      method = next().toUpperCase()
      explicitMethod = true
      continue
    }
    if (token === '-H' || token === '--header') {
      headerLines.push(next())
      continue
    }
    if (token === '--url') {
      urlText = next()
      continue
    }
    if (token === '-d' || token === '--data' || token === '--data-raw' || token === '--data-binary' || token === '--data-ascii') {
      dataParts.push(next())
      continue
    }
    if (token === '-F' || token === '--form' || token === '--form-string') {
      fail('UNSUPPORTED_PROTOCOL_FEATURE', '首版不支持 multipart / 表单上传，仅支持 JSON 请求体')
    }
    if (token === '--json') {
      dataParts.push(next())
      if (method === 'GET') method = 'POST'
      continue
    }
    if (['-s', '--silent', '--show-error', '-S', '--compressed', '-i', '--include', '-v', '--verbose', '-L', '--location', '-k', '--insecure', '--no-buffer', '-N'].includes(token)) {
      if (token === '-L' || token === '--location') warnings.push('已忽略重定向参数：自定义 HTTP 请求不跟随重定向，避免密钥被转发到其他站点')
      if (token === '-k' || token === '--insecure') warnings.push('已忽略证书跳过参数：自定义 HTTP 始终校验 HTTPS 证书')
      continue
    }
    if (token.startsWith('-')) {
      fail('INVALID_CURL', `不支持的 curl 参数 ${token.slice(0, 40)}，请改用标准 -X / -H / -d / --url`)
    }
    if (!urlText) {
      urlText = token
      continue
    }
    fail('INVALID_CURL', '发现多个 URL，请一次导入一个生图请求')
  }
  // Standard curl behaviour: --data / --json without an explicit -X implies POST.
  if (!explicitMethod && dataParts.length) method = 'POST'
  if (!urlText) fail('INVALID_CURL', '未找到请求 URL')
  if (/^wss?:\/\//i.test(urlText)) fail('UNSUPPORTED_PROTOCOL_FEATURE', '首版不支持 WebSocket，仅支持 HTTPS JSON 请求')
  let url: URL
  try {
    url = new URL(urlText)
  } catch {
    fail('INVALID_CURL', '请求 URL 无效')
  }
  if (url.protocol !== 'https:') {
    fail('UNSUPPORTED_PROTOCOL_FEATURE', '自定义 HTTP 首版只允许 HTTPS 地址')
  }
  if (url.username || url.password) fail('INVALID_CURL', 'URL 中不能包含用户名或密码')
  if (method !== 'POST') fail('UNSUPPORTED_PROTOCOL_FEATURE', '文生图请求只支持 POST')

  const strippedSecrets: string[] = []
  const requestHeaders: Record<string, string> = {}
  let auth: CustomHttpDeclaration['auth'] = { type: 'bearer' }
  let authHeaderName: string | undefined
  let secret: string | undefined
  const query = new URLSearchParams(url.search)
  for (const key of [...query.keys()]) {
    if (SECRET_FIELD_RE.test(key)) {
      query.delete(key)
      strippedSecrets.push(`query:${key}`)
    }
  }
  const path = url.pathname + (query.size ? `?${query.toString()}` : '')
  const literalUrlIssue = customHttpLiteralUrlIssue(url.origin)
  if (literalUrlIssue) fail('UNSUPPORTED_PROTOCOL_FEATURE', literalUrlIssue)

  for (const line of headerLines) {
    const separator = line.indexOf(':')
    if (separator <= 0) fail('INVALID_CURL', '请求头格式无效，应为 Name: Value')
    const name = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name)) fail('INVALID_CURL', '请求头名称无效')
    const lower = name.toLowerCase()
    if (lower === 'content-type' && /multipart\/form-data/i.test(value)) {
      fail('UNSUPPORTED_PROTOCOL_FEATURE', '首版不支持 multipart / 表单上传，仅支持 application/json')
    }
    if (lower === 'content-type' && /application\/x-www-form-urlencoded/i.test(value)) {
      fail('UNSUPPORTED_PROTOCOL_FEATURE', '首版不支持表单编码，仅支持 JSON 请求体')
    }
    if (SIGNATURE_HEADER_RE.test(lower)) {
      fail('UNSUPPORTED_PROTOCOL_FEATURE', '首版不支持自定义签名请求头')
    }
    if (lower === 'cookie' || lower === 'proxy-authorization') {
      strippedSecrets.push(name)
      continue
    }
    if (lower === 'authorization') {
      const bearer = /^Bearer\s+(.+)$/i.exec(value)
      if (!bearer) fail('UNSUPPORTED_PROTOCOL_FEATURE', 'Authorization 首版只支持 Bearer 方式')
      if (secret && secret !== bearer[1]) fail('UNSUPPORTED_PROTOCOL_FEATURE', '一次导入只能包含一个鉴权凭据')
      secret = bearer[1]!.trim()
      if (!secret) fail('INVALID_CURL', 'Authorization Bearer 缺少凭据')
      auth = { type: 'bearer' }
      authHeaderName = undefined
      strippedSecrets.push(name)
      continue
    }
    if (SECRET_HEADER_RE.test(lower)) {
      if (secret && secret !== value) fail('UNSUPPORTED_PROTOCOL_FEATURE', '一次导入只能包含一个鉴权凭据')
      secret = value
      auth = { type: 'header', name }
      authHeaderName = name
      strippedSecrets.push(name)
      continue
    }
    if (['accept', 'user-agent', 'accept-language'].includes(lower) || lower.startsWith('x-')) {
      requestHeaders[name] = value
    } else {
      warnings.push(`已忽略请求头 ${name}`)
    }
  }
  if (!dataParts.length) fail('INVALID_CURL', '需要包含 JSON 请求体的 -d / --data 参数')
  const rawBody = dataParts.join('')
  let parsedBody: unknown
  try {
    parsedBody = JSON.parse(rawBody)
  } catch {
    fail('INVALID_CURL', '请求体不是有效 JSON，首版只支持 JSON 请求体')
  }
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    fail('INVALID_CURL', '请求体必须是 JSON 对象')
  }
  const cleaned = stripSecretObject(parsedBody, '', strippedSecrets) as Record<string, unknown>
  if (secret) {
    const serialized = JSON.stringify(cleaned)
    if (serialized.includes(secret)) {
      fail('UNSUPPORTED_PROTOCOL_FEATURE', '请求体依赖鉴权密钥，首版不支持把密钥写进请求体')
    }
  }
  const replaced = replacePromptFields(cleaned)
  const body = replaced.next as Record<string, unknown>
  if (!replaced.prompt) {
    if (!replaceLongestStringWithPrompt(body)) {
      fail('INVALID_CURL', '未找到可作为提示词的字符串字段，请手动把提示词值改为 {{prompt}}')
    }
    warnings.push('未识别到明确的提示词字段，已将最长的字符串值改为 {{prompt}}，请核对映射')
  }
  if (!replaced.model) warnings.push('未识别到模型字段；若接口不需要 model 字段可忽略，否则请添加 {{model}}')
  if (!replaced.size) warnings.push('未识别到尺寸字段；若接口按其他字段名传尺寸，请改为 {{size}} 或 {{aspectRatio}}')
  warnings.push('响应图片字段暂按 data[0].url 填入，请按真实响应结构修改 image.path')
  warnings.push('当前按同步 JSON 响应生成草稿；如上游为异步任务，请把声明改为 async 并填写轮询路径与状态字段')
  const declaration: CustomHttpSyncDeclaration = {
    protocol: 'custom-http@1',
    mode: 'sync',
    auth,
    requestTimeoutMs: 120_000,
    request: {
      method: 'POST',
      path,
      ...(Object.keys(requestHeaders).length ? { headers: requestHeaders } : {}),
      body
    },
    response: { image: { path: 'data[0].url', encoding: 'auto' } }
  }
  // Compile-time assurance that the async variant is represented by the same union.
  void (null as unknown as CustomHttpAsyncDeclaration)
  return {
    baseUrl: url.origin,
    declaration,
    ...(secret ? { secret } : {}),
    secretDetected: Boolean(secret),
    ...(authHeaderName ? { authHeaderName } : {}),
    strippedSecretHeaders: [...new Set(strippedSecrets)],
    warnings
  }
}

/** External-safe projection: removes the credential even when it was detected. */
export function importedCurlForAccess(result: CustomHttpCurlImport): Omit<CustomHttpCurlImport, 'secret'> {
  const { secret, ...rest } = result
  void secret
  return rest
}
