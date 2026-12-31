import { JsonValueSchema } from '@free-creation/model-contracts'
import { z } from 'zod'

/**
 * Offline helpers for the declarative `custom-http@1` image protocol.
 * These operations never send network requests, read or write secrets, or touch storage.
 * Real connectivity/cost validation remains `model.validate` with network + cost confirmation.
 */
export const CUSTOM_HTTP_OPERATIONS = {
  'model.customHttp.validateConfig': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '离线校验 custom-http@1 声明：仅支持 image.generate 固定的 HTTPS JSON 同步请求或提交-轮询-取图；返回是否合法及结构化问题列表，不联网、不读取或返回密钥、不回显请求体',
    input: z.object({ declaration: JsonValueSchema }).strict()
  },
  'model.customHttp.importCurl': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '离线从 cURL 提取 custom-http@1 生图声明草稿：只解析标准 -X/-H/-d/--url，不执行任何 shell；剥离 Authorization/Cookie/API Key 等凭据和疑似秘密字段，回执不返回秘密值；拒绝 multipart、WebSocket、签名头、非 JSON 请求体与脚本表达式',
    input: z.object({ curl: z.string().trim().min(1).max(20_000) }).strict()
  }
} as const

const configIssueSchema = z
  .object({
    code: z.enum(['INVALID_CUSTOM_HTTP_CONFIG', 'UNSUPPORTED_PROTOCOL_FEATURE']),
    path: z.string().max(200),
    message: z.string().max(400)
  })
  .strict()

export const CUSTOM_HTTP_OUTPUTS = {
  'model.customHttp.validateConfig': z
    .object({
      valid: z.boolean(),
      protocol: z.literal('custom-http@1').optional(),
      mode: z.enum(['sync', 'async']).optional(),
      auth: z.string().max(100).optional(),
      requestPath: z.string().max(500).optional(),
      responseImagePath: z.string().max(200).optional(),
      issues: z.array(configIssueSchema).max(20)
    })
    .strict(),
  'model.customHttp.importCurl': z
    .object({
      baseUrl: z.string().max(500),
      declaration: JsonValueSchema,
      secretDetected: z.boolean(),
      authHeaderName: z.string().max(64).optional(),
      strippedSecretHeaders: z.array(z.string().max(100)).max(30),
      warnings: z.array(z.string().max(300)).max(20)
    })
    .strict()
} as const
