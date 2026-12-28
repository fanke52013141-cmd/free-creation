import { ChatCheckSchema } from '@free-creation/model-contracts'
// IPC surface for the reusable model catalog. This is intentionally separate from gateway.ipc:
// callers configure named connections and model definitions, then verify each exact capability.
import { ipcMain } from '../security/license/business-ipc'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import type { ModelRuntime } from '@free-creation/model-runtime'
import { IPC, type DeleteModelConnectionInput, type DeleteModelDefinitionInput, type DeleteModelDefinitionsInput, type DiscoverModelDefinitionsInput, type DiscoveredModel, type IpcEnvelope, type ResolveModelFeatureInput, type ResolvedModelFeature, type SaveModelConnectionInput, type SaveModelDefinitionInput, type SaveModelFeatureBindingInput, type ValidateModelDefinitionInput } from '../../shared/contracts'
import type { Connection, ModelDefinition } from '@free-creation/model-contracts'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { resolveLegacyValidationConnectionId } from '../gateway/providers.repo'
import { discoverConnectionModels } from '../model-host/discovery'
import { validateAgentToolCallingOnHost } from '../model-host/agent-tool-calling'

const ok = <T>(data: T): IpcEnvelope<T> => ({ ok: true, data })
const fail = (error: unknown): IpcEnvelope<never> => ({ ok: false, error: { code: 'MODEL_CONFIGURATION_ERROR', message: error instanceof Error ? error.message : String(error) } })

function required(value: string, label: string): string {
  const result = value?.trim()
  if (!result) throw new Error(`${label}不能为空`)
  return result
}

/** Register once at startup. All responses are redacted Connection values (auth is always none). */
export function registerModelIpc(host: SqliteModelHost, runtime: ModelRuntime): void {

  ipcMain.handle(IPC.models.connections, async (_event, scope?: { legacyProviderId: string; modelId: string }): Promise<IpcEnvelope<Connection[]>> => {
    if (scope === undefined) return ok(host.listConnections())
    try {
      const id = await resolveLegacyValidationConnectionId(required(scope.legacyProviderId, '供应商'), required(scope.modelId, '模型'))
      return ok(id ? host.listConnections().filter(item => item.id === id) : [])
    } catch { return fail(new Error('无法核对保存的供应商与模型目录连接')) }
  })
  ipcMain.handle(IPC.models.definitions, (_event, connectionId?: string): IpcEnvelope<ModelDefinition[]> =>
    ok(host.listModels(connectionId))
  )
  ipcMain.handle(IPC.models.bindings, (): IpcEnvelope<import('@free-creation/model-contracts').FeatureBinding[]> => ok(host.listBindings()))
  ipcMain.handle(IPC.models.saveConnection, async (_event, input: SaveModelConnectionInput): Promise<IpcEnvelope<Connection>> => {
    try {
      required(input.id, '连接 ID'); required(input.name, '连接名称'); required(input.baseUrl, 'Base URL')
      return ok(await host.saveConnection(input))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.saveDefinition, (_event, input: SaveModelDefinitionInput): IpcEnvelope<ModelDefinition> => {
    try {
      required(input.id, '模型定义 ID'); required(input.name, '模型名称'); required(input.modelId, '上游模型 ID')
      return ok(host.saveModel(input))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.deleteDefinition, (_event, input: DeleteModelDefinitionInput): IpcEnvelope<boolean> => {
    try {
      required(input.modelDefinitionId, '模型定义 ID')
      return ok(host.deleteModel(input.modelDefinitionId))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.deleteDefinitions, (_event, input: DeleteModelDefinitionsInput): IpcEnvelope<number> => {
    try {
      if (!Array.isArray(input.modelDefinitionIds) || input.modelDefinitionIds.length === 0) throw new Error('请选择至少一个模型')
      return ok(host.deleteModels(input.modelDefinitionIds))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.deleteConnection, (_event, input: DeleteModelConnectionInput): IpcEnvelope<boolean> => {
    try {
      required(input.connectionId, '连接 ID')
      return ok(host.deleteConnection(input.connectionId))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.discover, async (_event, input: DiscoverModelDefinitionsInput): Promise<IpcEnvelope<DiscoveredModel[]>> => {
    try {
      required(input.connectionId, '连接 ID')
      // 与外部接入 model.discover 共用同一实现（端点绑定/诊断事件/错误文案都在里面）。
      return ok(await discoverConnectionModels(host, input.connectionId))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.validate, async (_event, input: ValidateModelDefinitionInput) => {
    try {
      if (input.allowCost !== true) throw new Error('模型真实验证可能产生供应商费用，必须显式确认')
      required(input.connectionId, '连接 ID'); required(input.modelDefinitionId, '模型定义 ID')
      const chatCheck = input.chatCheck === undefined ? undefined : ChatCheckSchema.parse(input.chatCheck)
      emitDomainEvent('configuration.validation_started', '模型能力验证开始', {
        connectionId: input.connectionId,
        attributes: { modelId: input.modelDefinitionId, operation: chatCheck ? `chat:${chatCheck}` : input.operation }
      })
      const result = await runtime.validateModel(input.connectionId, input.modelDefinitionId, input.operation, undefined, chatCheck)
      // A different entry point already owns this attempt. Its eventual
      // result is authoritative; do not emit a fabricated failed terminal.
      if (result.status === 'validating') return ok(result)
      const verified = result.status === 'verified'
      emitDomainEvent(verified ? 'configuration.validation_completed' : 'configuration.validation_failed',
        verified ? '模型能力验证通过' : '模型能力验证未通过', {
          status: verified ? 'success' : 'failed',
          connectionId: input.connectionId,
          attributes: { modelId: input.modelDefinitionId, operation: chatCheck ? `chat:${chatCheck}` : input.operation, state: result.status }
        })
      return ok(result)
    } catch (error) {
      emitDomainEvent('configuration.validation_failed', '模型能力验证失败', {
        status: 'failed',
        connectionId: input?.connectionId,
        attributes: { modelId: input?.modelDefinitionId }
      })
      return fail(error)
    }
  })
  ipcMain.handle(IPC.models.validateAgentToolCalling, async (_event, input) => {
    try {
      // 与外部接入共用同一实现（含 allowCost 闸门、能力/协议校验、revision 防护）。
      return ok(await validateAgentToolCallingOnHost(host, input))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.saveBinding, (_event, input: SaveModelFeatureBindingInput) => {
    try {
      required(input.featureKey, '功能标识'); required(input.connectionId, '连接 ID'); required(input.modelDefinitionId, '模型定义 ID')
      return ok(host.saveBinding(input))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC.models.resolveBinding, async (_event, input: ResolveModelFeatureInput): Promise<IpcEnvelope<ResolvedModelFeature>> => {
    try {
      required(input.featureKey, '功能标识')
      const binding = await host.getBinding(input.featureKey)
      if (!binding?.enabled) throw new Error('该功能尚未绑定已启用模型')
      if (binding.target.operation !== input.operation) throw new Error(`功能绑定能力不匹配：需要 ${input.operation}`)
      const resolved = await runtime.resolveForExecution(binding.target.connectionId, binding.modelDefinitionId, input.operation)
      return ok({ featureKey: binding.featureKey, providerId: resolved.target.connectionId, modelId: resolved.target.modelId, operation: input.operation, modelKey: `${resolved.target.connectionId}::${resolved.target.modelId}` })
    } catch (error) { return fail(error) }
  })
}
