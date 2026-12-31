import { z } from 'zod'

/**
 * Declarative custom HTTP model protocol (`custom-http@1`).
 *
 * The first shipped version intentionally covers one operation only: text-to-image
 * (`image.generate`). A declaration describes a fixed JSON request plus either a
 * synchronous image response or submit -> poll -> image retrieval. Nothing in a
 * declaration is executable: there is no JavaScript, expression language, remote
 * script, multipart upload, signing callback, WebSocket or arbitrary header template.
 *
 * Secrets never belong in a declaration. They live in the model vault and are added
 * by the runtime as either `Authorization: Bearer <secret>` or one named header.
 */

export const CUSTOM_HTTP_PROTOCOL = 'custom-http@1' as const
export const CUSTOM_HTTP_PLACEHOLDERS = ['prompt', 'model', 'size', 'aspectRatio'] as const
export type CustomHttpPlaceholder = (typeof CUSTOM_HTTP_PLACEHOLDERS)[number]

export const CUSTOM_HTTP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const CUSTOM_HTTP_MAX_IMAGE_BYTES = 32 * 1024 * 1024
export const CUSTOM_HTTP_DEFAULT_REQUEST_TIMEOUT_MS = 120_000

const HEADER_NAME_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/
const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'cookie',
  'authorization'
])
const FORBIDDEN_AUTH_HEADERS = new Set([...FORBIDDEN_HEADERS, 'content-type', 'accept', 'user-agent'])
const FORBIDDEN_FEATURE_KEYS = new Set([
  'multipart',
  'multipartForm',
  'formData',
  'form-data',
  'form',
  'websocket',
  'ws',
  'signature',
  'signing',
  'signScript',
  'script',
  'scripts',
  'expression',
  'expressions',
  'eval',
  'javascript',
  'operations',
  'function',
  'functions',
  'graphql',
  'stream',
  'streaming',
  'callback',
  'webhook',
  'remoteScript'
])
const FORBIDDEN_FEATURE_VALUES = new Set([
  'multipart/form-data',
  'multipart',
  'websocket',
  'ws',
  'wss',
  'javascript',
  'expression',
  'script',
  'signed',
  'signature'
])

const HeaderNameSchema = z
  .string()
  .regex(HEADER_NAME_RE, '请求头名称无效')
  .refine((name) => !FORBIDDEN_HEADERS.has(name.toLowerCase()), '该请求头由运行时管理，不能在模板中声明')

const AuthHeaderNameSchema = z
  .string()
  .regex(HEADER_NAME_RE, '鉴权请求头名称无效')
  .refine((name) => !FORBIDDEN_AUTH_HEADERS.has(name.toLowerCase()), '该请求头不能作为 API Key 的鉴权头')

const PathSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (value) =>
      value.startsWith('/') &&
      !value.startsWith('//') &&
      !/[\s#\\]/.test(value) &&
      !value.split(/[/?]/).some((segment) => segment === '..' || segment === '.'),
    '请求路径必须是以 / 开头的相对路径，不能包含协议、主机、空白或 ..'
  )

const PollPathSchema = PathSchema.refine(
  (value) => {
    const placeholders = [...value.matchAll(PLACEHOLDER_RE)].map((match) => match[1])
    return placeholders.length > 0 && placeholders.every((name) => name === 'taskId')
  },
  '轮询路径必须包含 {{taskId}}，且只能使用这一个占位符'
)

const JsonPathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[A-Za-z_$][A-Za-z0-9_$-]*(?:\.[A-Za-z_$][A-Za-z0-9_$-]*|\[\d{1,3}\])*$/,
    '响应字段路径格式无效（示例：data[0].url）'
  )

const HeaderTemplateSchema = z.record(HeaderNameSchema, z.string().max(2000))
const EncodingSchema = z.enum(['auto', 'url', 'base64'])
const ImageResponseSchema = z
  .object({ path: JsonPathSchema, encoding: EncodingSchema.default('auto') })
  .strict()

function placeholderProblem(value: unknown, allowed: ReadonlySet<string>): string | null {
  if (typeof value === 'string') {
    for (const match of value.matchAll(PLACEHOLDER_RE)) {
      if (!allowed.has(match[1] ?? '')) return `不支持的占位符 {{${String(match[1] ?? '').slice(0, 40)}}}`
    }
    return null
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const problem = placeholderProblem(item, allowed)
      if (problem) return problem
    }
    return null
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const keyProblem = placeholderProblem(key, allowed)
      if (keyProblem) return keyProblem
      const problem = placeholderProblem(item, allowed)
      if (problem) return problem
    }
    return null
  }
  return '请求体只能包含 JSON 字符串、数字、布尔、null、数组或对象'
}

function jsonTemplateIssue(value: unknown, depth = 0, budget = { nodes: 0, chars: 0 }): string | null {
  budget.nodes += 1
  if (budget.nodes > 400) return '请求体模板过大（最多 400 个 JSON 节点）'
  if (depth > 8) return '请求体模板嵌套过深（最多 8 层）'
  if (typeof value === 'string') {
    budget.chars += value.length
    if (value.length > 8000) return '请求体模板单个字符串不能超过 8000 字符'
    if (budget.chars > 32_000) return '请求体模板总长度不能超过 32000 字符'
    return null
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return null
  if (Array.isArray(value)) {
    if (value.length > 50) return '请求体模板数组最多 50 项'
    for (const item of value) {
      const issue = jsonTemplateIssue(item, depth + 1, budget)
      if (issue) return issue
    }
    return null
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > 100) return '请求体模板对象最多 100 个字段'
    for (const [key, item] of entries) {
      if (key.length > 120) return '请求体模板字段名不能超过 120 字符'
      const issue = jsonTemplateIssue(item, depth + 1, budget)
      if (issue) return issue
    }
    return null
  }
  return '请求体模板包含不支持的 JSON 值'
}

const allowedPlaceholders = new Set<string>(CUSTOM_HTTP_PLACEHOLDERS)
const JsonTemplateSchema = z.unknown().superRefine((value, ctx) => {
  const issue = jsonTemplateIssue(value)
  if (issue) {
    ctx.addIssue({ code: 'custom', message: issue })
    return
  }
  const problem = placeholderProblem(value, allowedPlaceholders)
  if (problem) ctx.addIssue({ code: 'custom', message: `UNSUPPORTED_PROTOCOL_FEATURE: ${problem}` })
})

const RequestSchema = z
  .object({
    method: z.literal('POST'),
    path: PathSchema,
    headers: HeaderTemplateSchema.optional(),
    body: JsonTemplateSchema
  })
  .strict()

const AuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bearer') }).strict(),
  z.object({ type: z.literal('header'), name: AuthHeaderNameSchema }).strict()
])

const CommonFields = {
  protocol: z.literal(CUSTOM_HTTP_PROTOCOL),
  auth: AuthSchema,
  request: RequestSchema,
  requestTimeoutMs: z.number().int().min(1000).max(600_000).default(CUSTOM_HTTP_DEFAULT_REQUEST_TIMEOUT_MS)
}

const SyncDeclarationSchema = z
  .object({
    ...CommonFields,
    mode: z.literal('sync'),
    response: z.object({ image: ImageResponseSchema }).strict()
  })
  .strict()

const AsyncPollSchema = z
  .object({
    path: PollPathSchema,
    headers: HeaderTemplateSchema.optional(),
    intervalMs: z.number().int().min(250).max(60_000).default(2000),
    timeoutMs: z.number().int().min(1000).max(1_800_000).default(600_000),
    status: z
      .object({
        path: JsonPathSchema,
        done: z.array(z.string().trim().min(1).max(64)).min(1).max(8),
        failed: z.array(z.string().trim().min(1).max(64)).min(1).max(8)
      })
      .strict(),
    image: ImageResponseSchema
  })
  .strict()

const AsyncDeclarationSchema = z
  .object({
    ...CommonFields,
    mode: z.literal('async'),
    response: z.object({ taskId: JsonPathSchema }).strict(),
    poll: AsyncPollSchema
  })
  .strict()

function containsPromptPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return [...value.matchAll(PLACEHOLDER_RE)].some((match) => match[1] === 'prompt')
  if (Array.isArray(value)) return value.some(containsPromptPlaceholder)
  if (value && typeof value === 'object') return Object.values(value).some(containsPromptPlaceholder)
  return false
}

export const CustomHttpDeclarationSchema = z
  .discriminatedUnion('mode', [SyncDeclarationSchema, AsyncDeclarationSchema])
  .superRefine((value, ctx) => {
    if (!containsPromptPlaceholder(value.request.body)) {
      ctx.addIssue({
        code: 'custom',
        path: ['request', 'body'],
        message: 'UNSUPPORTED_PROTOCOL_FEATURE: 请求体必须至少包含一个 {{prompt}} 占位符'
      })
    }
    if (value.mode === 'async') {
      const overlap = value.poll.status.done.filter((state) => value.poll.status.failed.includes(state))
      if (overlap.length)
        ctx.addIssue({
          code: 'custom',
          path: ['poll', 'status'],
          message: '完成状态与失败状态不能重叠'
        })
    }
  })

export type CustomHttpDeclaration = z.infer<typeof CustomHttpDeclarationSchema>
export type CustomHttpSyncDeclaration = z.infer<typeof SyncDeclarationSchema>
export type CustomHttpAsyncDeclaration = z.infer<typeof AsyncDeclarationSchema>

export interface CustomHttpConfigIssue {
  code: string
  path: string
  message: string
}

function unsupportedFeatureIssue(input: unknown): CustomHttpConfigIssue | null {
  const seen = new Set<unknown>()
  const visit = (value: unknown, path: string, depth: number): CustomHttpConfigIssue | null => {
    if (depth > 12 || value === null || typeof value !== 'object') return null
    if (seen.has(value)) return { code: 'UNSUPPORTED_PROTOCOL_FEATURE', path, message: '配置包含循环引用' }
    seen.add(value)
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const issue = visit(value[i], `${path}[${i}]`, depth + 1)
        if (issue) return issue
      }
      return null
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const keyPath = path ? `${path}.${key}` : key
      if (FORBIDDEN_FEATURE_KEYS.has(key)) {
        return {
          code: 'UNSUPPORTED_PROTOCOL_FEATURE',
          path: keyPath,
          message: `首版不支持 ${key}（仅支持固定 JSON 同步请求或提交-轮询-取图，不允许脚本、签名、multipart 或 WebSocket）`
        }
      }
      if (typeof item === 'string' && FORBIDDEN_FEATURE_VALUES.has(item.trim().toLowerCase())) {
        return {
          code: 'UNSUPPORTED_PROTOCOL_FEATURE',
          path: keyPath,
          message: `首版不支持 ${item.trim()}（不允许 multipart、WebSocket、脚本、表达式或自定义签名）`
        }
      }
      const nested = visit(item, keyPath, depth + 1)
      if (nested) return nested
    }
    return null
  }
  return visit(input, '', 0)
}

/** Offline validation shared by the save path, external op, GUI and validation adapter. */
export function customHttpConfigIssues(input: unknown): CustomHttpConfigIssue[] {
  const unsupported = unsupportedFeatureIssue(input)
  if (unsupported) return [unsupported]
  const parsed = CustomHttpDeclarationSchema.safeParse(input)
  if (parsed.success) return []
  return parsed.error.issues.map((issue) => {
    const raw = issue.message
    const feature = raw.startsWith('UNSUPPORTED_PROTOCOL_FEATURE:')
    return {
      code: feature ? 'UNSUPPORTED_PROTOCOL_FEATURE' : 'INVALID_CUSTOM_HTTP_CONFIG',
      path: issue.path.join('.') || '$',
      message: feature ? raw.slice('UNSUPPORTED_PROTOCOL_FEATURE:'.length).trim() : raw
    }
  })
}

export function parseCustomHttpDeclaration(input: unknown): CustomHttpDeclaration {
  const parsed = CustomHttpDeclarationSchema.safeParse(input)
  if (parsed.success) return parsed.data
  const issues = customHttpConfigIssues(input)
  const first = issues[0] ?? { code: 'INVALID_CUSTOM_HTTP_CONFIG', message: '自定义 HTTP 声明无效' }
  throw Object.assign(new Error(`${first.code}: ${first.message}`), { code: first.code })
}

export function customHttpDeclarationSummary(declaration: CustomHttpDeclaration): Record<string, unknown> {
  return {
    protocol: declaration.protocol,
    mode: declaration.mode,
    auth: declaration.auth.type === 'bearer' ? 'bearer' : `header:${declaration.auth.name}`,
    requestPath: declaration.request.path,
    requestTimeoutMs: declaration.requestTimeoutMs,
    responseImagePath: declaration.mode === 'sync' ? declaration.response.image.path : declaration.poll.image.path,
    ...(declaration.mode === 'async'
      ? {
          taskIdPath: declaration.response.taskId,
          pollPath: declaration.poll.path,
          pollIntervalMs: declaration.poll.intervalMs,
          pollTimeoutMs: declaration.poll.timeoutMs
        }
      : {})
  }
}

/** Key-order independent JSON used to detect connection declaration changes. */
export function stableJsonStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableJsonStringify).join(',') + ']'
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
  return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + stableJsonStringify(item)).join(',') + '}'
}

/** Renders only registered `{{placeholder}}` tokens in a deep-cloned JSON template. */
export function renderCustomHttpBody(
  template: unknown,
  variables: Partial<Record<CustomHttpPlaceholder, string>>
): unknown {
  if (typeof template === 'string') {
    return template.replace(PLACEHOLDER_RE, (token, name: string) =>
      Object.prototype.hasOwnProperty.call(variables, name) ? String(variables[name as CustomHttpPlaceholder] ?? '') : token
    )
  }
  if (Array.isArray(template)) return template.map((item) => renderCustomHttpBody(item, variables))
  if (template && typeof template === 'object') {
    return Object.fromEntries(
      Object.entries(template as Record<string, unknown>).map(([key, item]) => [
        renderCustomHttpBody(key, variables) as string,
        renderCustomHttpBody(item, variables)
      ])
    )
  }
  return template
}

export function renderCustomHttpPollPath(path: string, taskId: string): string {
  return path.split('{{taskId}}').join(encodeURIComponent(taskId))
}

export function readJsonPath(root: unknown, path: string): unknown {
  let current: unknown = root
  for (const segment of path.split('.')) {
    const match = /^([A-Za-z_$][A-Za-z0-9_$-]*)((?:\[\d{1,3}\])*)$/.exec(segment)
    if (!match) return undefined
    current = current && typeof current === 'object'
      ? (current as Record<string, unknown>)[match[1]!]
      : undefined
    const indexes = [...match[2]!.matchAll(/\[(\d{1,3})\]/g)]
    for (const index of indexes) {
      if (!Array.isArray(current)) return undefined
      current = current[Number(index[1])]
    }
  }
  return current
}

export function customHttpAuthHeader(declaration: CustomHttpDeclaration, secret: string): [string, string] {
  return declaration.auth.type === 'bearer'
    ? ['Authorization', 'Bearer ' + secret]
    : [declaration.auth.name, secret]
}

/** Synchronous literal-only URL checks used by offline validation/save. DNS is checked at request time. */
export function customHttpLiteralUrlIssue(baseUrl: string): string | null {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return 'Base URL 不是有效地址'
  }
  if (url.protocol !== 'https:') return '自定义 HTTP 连接首版只允许 HTTPS 地址'
  if (url.username || url.password) return 'Base URL 不能包含用户名或密码'
  if (url.search || url.hash) return 'Base URL 不能包含查询串或片段，请把路径写进声明'
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const ipv6 = host.includes(':')
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === '169.254.169.254' ||
    (ipv6 && (
      host === '::1' ||
      host === '::' ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('::ffff:127.') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:192.168.') ||
      host.startsWith('::ffff:169.254.')
    ))
  )
    return '不允许使用本机、内网或云元数据地址'
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    )
      return '不允许使用本机、内网或云元数据地址'
  }
  return null
}

export function customHttpHeadersIssue(
  headers: Record<string, string> | undefined,
  declaration: CustomHttpDeclaration | undefined
): string | null {
  if (!headers || !declaration) return null
  const authName = declaration.auth.type === 'header' ? declaration.auth.name.toLowerCase() : 'authorization'
  for (const rawName of Object.keys(headers)) {
    const name = rawName.toLowerCase()
    if (!HEADER_NAME_RE.test(rawName) || FORBIDDEN_HEADERS.has(name) || name === authName)
      return `请求头 ${rawName.slice(0, 40)} 不能由自定义 HTTP 连接手动覆盖`
  }
  return null
}
