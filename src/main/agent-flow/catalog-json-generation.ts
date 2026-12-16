import type Database from 'better-sqlite3'
import type { ScopedAgentFetchTransport } from './scoped-model-input'
import type { FlowJsonModelPin } from '../../shared/agent-flow/flow-json-model'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { createDesktopModelRuntime } from '../model-host/runtime'
import { flowChatProtocolSupported } from '../model-host/flow-model-binding'
import { GatewayError } from '../gateway/factory'
import { createCatalogScopedAgentChatTransport } from './catalog-agent-transport'

/** Privileged last-hop admission: re-resolve the verified binding, even after a renderer read. */
export async function prepareFlowJsonChatTransport(
  database: Database.Database,
  policy: FlowJsonModelPin
): Promise<ScopedAgentFetchTransport> {
  const host = new SqliteModelHost(database)
  const binding = await host.getBinding(policy.featureKey)
  if (!binding?.enabled || binding.target.operation !== 'text.generate')
    throw new GatewayError('FLOW_JSON_MODEL_UNAVAILABLE', '功能没有已验证的文本生成绑定')
  const runtime = createDesktopModelRuntime(host)
  let resolved: Awaited<ReturnType<typeof runtime.resolveForExecution>>
  try {
    resolved = await runtime.resolveForExecution(
      binding.target.connectionId,
      binding.modelDefinitionId,
      'text.generate'
    )
  } catch {
    // A provider or validation diagnostic can contain private configuration.
    throw new GatewayError('FLOW_JSON_MODEL_UNAVAILABLE', '文本生成模型未验证、不可用或密钥已变化')
  }
  const current = await host.getBinding(policy.featureKey)
  if (
    !current?.enabled ||
    current.target.operation !== 'text.generate' ||
    current.updatedAt !== binding.updatedAt ||
    current.modelDefinitionId !== binding.modelDefinitionId ||
    current.target.connectionId !== resolved.target.connectionId ||
    current.target.modelId !== resolved.target.modelId ||
    `${resolved.target.connectionId}::${resolved.target.modelId}` !== policy.expectedModelKey
  )
    throw new GatewayError(
      'FLOW_JSON_MODEL_BINDING_CHANGED',
      '当前已验证的模型与固定流程定义不一致'
    )
  if (!flowChatProtocolSupported(resolved.connection.protocol))
    throw new GatewayError('FLOW_JSON_MODEL_UNAVAILABLE', '专业 JSON 生成暂不支持此供应商协议')
  return createCatalogScopedAgentChatTransport({
    connectionId: resolved.connection.id,
    baseURL: resolved.connection.baseUrl,
    apiKey: resolved.secret,
    headers: resolved.connection.headers,
    modelId: resolved.target.modelId
  })
}
