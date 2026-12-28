import { simulateStreamingMiddleware, wrapLanguageModel } from 'ai'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { getDb } from '../store/db'
import { RELAY_IMAGE_MODELS, isRelayImageBase } from '../../shared/relay-image'
// 模型工厂：按供应商配置创建 AI SDK 实例。
// 全部文本/图片走 @ai-sdk/openai-compatible（调研结论：官方厂商端点均 OpenAI 兼容，
// 中转站天然对口）；视频走 video.ts 的任务式适配器，不经 AI SDK。
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { ImageModel, LanguageModel } from 'ai'
import type { ProviderConfig } from '../../shared/types'
import type { SaveProviderInput } from '../../shared/contracts'
import { getProvider } from './providers.repo'
import { createGlmCompatibleFetch, glmCompatibleFetch } from './glm-request'
import { driverForSpec } from '../../shared/provider-driver'

import { GatewayError } from './gateway-error'
export { GatewayError } from './gateway-error'

/** 供应商协议驱动见 shared/provider-driver：网关与设置面板共用一份判定。 */
export async function requireProvider(providerId: string): Promise<ProviderConfig> {
  const p = await getProvider(providerId)
  if (!p) throw new GatewayError('PROVIDER_NOT_FOUND', `供应商不存在：${providerId}`)
  // 本机 CLI 通道（即梦）没有 Base URL / API Key：凭据是机器上的 OAuth 登录态，
  // 因此不套用密钥校验，否则每次调用都会报“未配置 Base URL”。
  if (driverForSpec(p.specId) === 'local-cli') return p
  if (!p.baseURL) throw new GatewayError('PROVIDER_NO_URL', `供应商「${p.name}」未配置 Base URL`)
  if (!p.apiKey && isRelayImageBase(p.baseURL)) throw new GatewayError('PROVIDER_NO_KEY', '请在模型管理中填写此图片接口的 API Key；若使用环境变量，须同时绑定 OPENAI_API_KEY 和 OPENAI_BASE_URL')
  if (!p.apiKey) {
    throw new GatewayError(
      'PROVIDER_NO_KEY',
      `供应商「${p.name}」的 API Key 不可用。请在“模型供应商”中重新输入 API Key 并点击测试。`
    )
  }
  return p
}

function createCompatible(
  p: Pick<ProviderConfig, 'id' | 'baseURL' | 'apiKey' | 'headers'>,
  trustedFinalFetch?: typeof fetch
): ReturnType<typeof createOpenAICompatible> {
  return createOpenAICompatible({
    name: p.id,
    baseURL: p.baseURL,
    apiKey: p.apiKey || undefined,
    headers: p.headers,
    fetch: trustedFinalFetch ? createGlmCompatibleFetch(trustedFinalFetch) : glmCompatibleFetch
  })
}

export interface CatalogChatModelInput {
  connectionId: string
  baseURL: string
  apiKey?: string
  headers?: Record<string, string>
  modelId: string
}

/** Main-only catalog adapter; caller resolves credentials without opening/migrating the app DB.
 * If supplied, trustedFinalFetch receives the final body, after provider and redirect policy.
 * It is a main-process dependency, not a connection setting or an IPC argument.
 */
export function createCatalogChatModel(
  input: CatalogChatModelInput,
  trustedFinalFetch?: typeof fetch
): LanguageModel {
  if (isRelayImageBase(input.baseURL)) throw new GatewayError('INVALID_INPUT', '此连接仅文生图，不支持对话')
  return createOpenAICompatible({
    name: input.connectionId,
    baseURL: input.baseURL,
    apiKey: input.apiKey,
    headers: input.headers,
    fetch: trustedFinalFetch ? createGlmCompatibleFetch(trustedFinalFetch) : glmCompatibleFetch
  }).chatModel(input.modelId)
}

/** Main-only image validation uses exactly the production compatible SDK route,
 * without creating a project or persisting a disposable test image. */
export function createCatalogImageModel(
  input: CatalogChatModelInput,
  trustedFinalFetch?: typeof fetch
): ImageModel {
  if (isRelayImageBase(input.baseURL)) throw new GatewayError('INVALID_INPUT', '此连接使用专用文生图接口')
  return createCompatible({
    id: input.connectionId, baseURL: input.baseURL, apiKey: input.apiKey ?? '', headers: input.headers
  }, trustedFinalFetch).imageModel(input.modelId)
}

export async function createChatModel(
  providerId: string,
  modelId: string,
  trustedFinalFetch?: typeof fetch,
  catalogId = providerId
): Promise<LanguageModel> {
  const p = await requireProvider(providerId)
  if (isRelayImageBase(p.baseURL)) throw new GatewayError('INVALID_INPUT', '此连接仅文生图，不支持对话')
  const model = createCompatible(p, trustedFinalFetch).chatModel(modelId)
  const definition = new SqliteModelHost(getDb()).listModels(catalogId).find(item => item.enabled && item.modelId === modelId)
  const capability = definition?.capabilities.find(item => item.operation === 'text.generate')
  return capability?.streaming === false
    ? wrapLanguageModel({ model, middleware: simulateStreamingMiddleware() })
    : model
}

export async function createImageModel(providerId: string, modelId: string): Promise<ImageModel> {
  const p = await requireProvider(providerId)
  if (isRelayImageBase(p.baseURL)) throw new GatewayError('INVALID_INPUT', '此连接使用专用文生图接口')
  return createCompatible(p).imageModel(modelId)
}

// 连通性测试（仅 openai-compatible 驱动；原生协议走 provider-check 的协议自检，
// 由 gateway.ipc 按 driverForSpec 分派）。优先拉 GET /models（兼作「从服务端拉取
// 模型列表」）；部分中转站不实现 /models（如微信 chatapi 返回 400），回退到最小流式
// 对话探测（必须 stream:true——实测部分端点非流式请求会挂起到超时）
export async function testProvider(
  input: SaveProviderInput
): Promise<{ models: string[]; message: string }> {
  const baseURL = input.baseURL.trim().replace(/\/+$/, '')
  if (isRelayImageBase(baseURL)) return { models: [...RELAY_IMAGE_MODELS], message: '已加载五款文生图配置；未联网，实际能力须在模型管理中验证' }
  if (!baseURL) throw new GatewayError('PROVIDER_NO_URL', 'Base URL 不能为空')
  // 已保存供应商的编辑面板不回显密钥；测试未保存的 URL/模型变更时可安全复用主进程密钥。
  const apiKey =
    input.apiKey?.trim() || (input.id ? ((await getProvider(input.id, baseURL))?.apiKey ?? '') : '')
  if (!apiKey) throw new GatewayError('PROVIDER_NO_KEY', 'API Key 不能为空')

  const res = await fetch(`${baseURL}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` }
  })
  if (res.ok) {
    const json = (await res.json()) as { data?: Array<{ id?: string }> }
    const models = (json.data ?? [])
      .map((m) => (typeof m?.id === 'string' ? m.id : ''))
      .filter(Boolean)
      .sort()
    return { models, message: `连通正常，发现 ${models.length} 个模型` }
  }

  const probeModel = input.models.find((m) => m.id?.trim())?.id.trim()
  if (!probeModel) {
    const body = await res.text().catch(() => '')
    throw new GatewayError(
      'TEST_FAILED',
      `HTTP ${res.status}${body ? `：${body.slice(0, 180)}` : ''}`
    )
  }
  const chatRes = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: probeModel,
      messages: [{ role: 'user', content: 'ping' }],
      stream: true,
      max_tokens: 1
    }),
    signal: AbortSignal.timeout(60_000)
  })
  if (!chatRes.ok) {
    const body = await chatRes.text().catch(() => '')
    throw new GatewayError(
      'TEST_FAILED',
      `HTTP ${chatRes.status}${body ? `：${body.slice(0, 180)}` : ''}`
    )
  }
  await chatRes.body?.cancel().catch(() => {})
  return {
    models: [],
    message: `连通正常（该端点不支持模型列表，已通过模型 ${probeModel} 验证对话）`
  }
}
