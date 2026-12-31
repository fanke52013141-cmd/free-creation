import type { ModelDefinition, ModelOperation } from '@free-creation/model-contracts'
import type {
  ProviderAdapter,
  ProviderValidationFinding,
  ProviderValidationRequest
} from '@free-creation/model-runtime'
import {
  customHttpConfigIssues,
  customHttpLiteralUrlIssue,
  parseCustomHttpDeclaration,
  type CustomHttpDeclaration
} from '../../shared/custom-http'
import { executeCustomHttpImage } from '../gateway/custom-http'

const VALIDATION_PROMPT = 'A single blue dot on a white background.'
const VALIDATION_TIMEOUT_CAP_MS = 180_000

function safeMessage(error: unknown, secret: string): string {
  const raw = error instanceof Error ? error.message : String(error)
  const scrubbed = secret && secret.length >= 4 ? raw.split(secret).join('***') : raw
  return scrubbed.replace(/https?:\/\/[^\s)"']+/gi, '[地址]').slice(0, 400)
}

/**
 * Validates `custom-http@1` by executing the exact declared production request once.
 * It reuses the gateway protocol core (same headers, template rendering, polling and
 * image decoding) and never writes project media. First version supports image.generate only.
 */
export class CustomHttpValidationAdapter implements ProviderAdapter {
  readonly id = 'custom-http'

  supports(operation: ModelOperation, model: ModelDefinition): boolean {
    return operation === 'image.generate' && model.capabilities.some((item) => item.operation === 'image.generate')
  }

  async validate(request: ProviderValidationRequest): Promise<ProviderValidationFinding> {
    if (request.operation !== 'image.generate') {
      return {
        status: 'unsupported',
        message: 'UNSUPPORTED_PROTOCOL_FEATURE: 自定义 HTTP 首版仅支持文生图（image.generate）',
        action: '自定义 HTTP 暂不支持视频、语音、文本、向量或图片编辑，请改用对应供应商协议'
      }
    }
    if (
      request.model.capabilities.length !== 1 ||
      request.model.capabilities.some(
        (capability) =>
          capability.operation !== 'image.generate' ||
          capability.acceptedAssetKinds.length > 0 ||
          capability.producedAssetKinds.some((kind) => kind !== 'image' && kind !== 'binary')
      )
    ) {
      return {
        status: 'unsupported',
        message: 'UNSUPPORTED_PROTOCOL_FEATURE: 自定义 HTTP 首版仅支持无参考图的文生图能力',
        action: '删除参考图、图片编辑或其他能力声明后重新验证'
      }
    }
    const rawDeclaration = request.connection.metadata.customHttp
    const issues = customHttpConfigIssues(rawDeclaration)
    if (issues.length) {
      return {
        status: 'failed',
        message: `${issues[0]!.code}: ${issues[0]!.message}`,
        action: '修正自定义 HTTP 声明并重新保存连接后再验证'
      }
    }
    const literalIssue = customHttpLiteralUrlIssue(request.connection.baseUrl)
    if (literalIssue) {
      return { status: 'failed', message: `UNSUPPORTED_PROTOCOL_FEATURE: ${literalIssue}` }
    }
    let declaration: CustomHttpDeclaration
    try {
      declaration = parseCustomHttpDeclaration(rawDeclaration)
    } catch (error) {
      return { status: 'failed', message: safeMessage(error, request.secret) }
    }
    try {
      await request.beforeSubmit?.()
      await executeCustomHttpImage({
        declaration,
        baseUrl: request.connection.baseUrl,
        apiKey: request.secret,
        headers: request.connection.headers,
        modelId: request.model.modelId,
        prompt: VALIDATION_PROMPT,
        size: '1024x1024',
        aspectRatio: '1:1',
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.recordAccepted ? { hooks: { onTaskAccepted: request.recordAccepted } } : {}),
        timeoutCapMs: VALIDATION_TIMEOUT_CAP_MS
      })
      return {
        status: 'verified',
        message: declaration.mode === 'async'
          ? '已验证自定义 HTTP 异步生图：提交、轮询并取回有效图片（测试图片不保存到项目）'
          : '已验证自定义 HTTP 同步生图：已按声明请求并解码有效图片（测试图片不保存到项目）'
      }
    } catch (error) {
      return {
        status: 'failed',
        message: `自定义 HTTP 验证失败：${safeMessage(error, request.secret)}`,
        action: '核对请求路径、字段映射、响应字段路径和上游账号权限后重新保存并验证'
      }
    }
  }
}
