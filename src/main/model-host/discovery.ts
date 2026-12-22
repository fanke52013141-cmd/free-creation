import { RELAY_IMAGE_MODELS, isRelayImageBase, relayImageCapability } from '../../shared/relay-image'
// 供应商模型发现（`/models` 拉取）的**共享实现**。
//
// 从 ipc/models.ipc.ts 抽出来，让 GUI 的"拉取可用模型"与外部接入 `model.discover`
// 走同一份代码：同一端点绑定校验（密钥来源必须与目标 URL 一致）、同一错误文案、
// 同一诊断事件。IPC 与 agent-access 都调用这里，不各写一份。
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import type { Capability } from '@free-creation/model-contracts'
import { cliMediaCapabilities, cliMediaCatalog, isCliMediaProtocol } from '../../shared/cli-media-catalog'
import { newTraceId } from '../../shared/observability'
import type { SqliteModelHost } from './sqlite-model-host'

export interface DiscoveredModelSummary {
  id: string
  name: string
  modality?: 'image' | 'video'
  capabilities?: Capability[]
}

/** 支持统一 `/models` 列表接口的协议。 */
export const DISCOVERABLE_PROTOCOLS = [
  'openai-compatible',
  'openai',
  'openrouter',
  'toapis',
  'custom'
] as const

/**
 * 拉取某连接的可用模型列表。
 *
 * 行为与 GUI 完全一致：
 * - 本机 CLI 返回当前版本支持的命令清单，不探测账号、不代表已验证；
 * - 其余协议必须允许且有密钥；密钥经 `readSecretForRequest(connectionId, modelsUrl)`
 *   取得（P2 端点绑定：目标来源必须与密钥绑定来源一致才释放凭据）；
 * - 失败写 `model.discovery.failed` 诊断事件并抛带 HTTP 状态的错误。
 */
export async function discoverConnectionModels(
  host: SqliteModelHost,
  connectionId: string
): Promise<DiscoveredModelSummary[]> {
  if (!connectionId) throw new Error('连接 ID 不能为空')
  const connection = await host.getConnection(connectionId)
  if (!connection) throw new Error('连接不存在')
  if (isRelayImageBase(connection.baseUrl)) return RELAY_IMAGE_MODELS.map(id => ({
    id, name: id, modality: 'image',
    capabilities: [relayImageCapability()]
  }))
  if (isCliMediaProtocol(connection.protocol)) {
    return cliMediaCatalog(connection.protocol).map((entry) => ({
      id: entry.id, name: entry.name, modality: entry.modality, capabilities: cliMediaCapabilities(entry)
    }))
  }
  if (!(DISCOVERABLE_PROTOCOLS as readonly string[]).includes(connection.protocol)) {
    throw new Error('此协议未提供统一的模型列表接口；请手动添加模型 ID')
  }
  // P2 端点绑定：目标来源必须与密钥绑定来源一致才释放凭据；自定义头不得覆盖鉴权。
  const modelsUrl = `${connection.baseUrl.replace(/\/+$/, '')}/models`
  const secret = await host.readSecretForRequest(connectionId, modelsUrl)
  if (!secret) throw new Error('请先保存 API Key，再拉取可用模型')
  const traceId = newTraceId()
  emitGatewayEvent('model.discovery.started', '拉取供应商模型列表', { traceId }, {
    attributes: { component: 'models', connectionId }
  })
  const response = await fetch(modelsUrl, {
    headers: { ...connection.headers, Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(20_000),
    redirect: 'error'
  })
  if (!response.ok) {
    emitGatewayEvent('model.discovery.failed', '拉取供应商模型列表', { traceId }, {
      status: 'failed',
      level: 'warn',
      attributes: { component: 'models', code: `HTTP_${response.status}` }
    })
    throw new Error(`拉取模型失败（HTTP ${response.status}）`)
  }
  const payload = (await response.json()) as { data?: Array<{ id?: unknown; name?: unknown }> }
  const seen = new Set<string>()
  return (Array.isArray(payload.data) ? payload.data : []).flatMap((item) => {
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id)) return []
    seen.add(id)
    return [
      { id, name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id }
    ]
  })
}
