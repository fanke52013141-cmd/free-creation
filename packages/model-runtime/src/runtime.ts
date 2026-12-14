import type { Connection, ModelOperation, ModelTarget, ValidationStatus } from '@free-creation/model-contracts'
import { isModelOperationVerified } from '@free-creation/model-contracts'
import { ModelRuntimeError } from './errors.js'
import type { ProviderAdapter } from './provider-adapter.js'
import type { ResolvedModelTarget, RuntimePorts, ValidationRecord } from './ports.js'

type ResolvedWithAdapter = Omit<ResolvedModelTarget, 'secret'> & { adapter: ProviderAdapter }

export interface ModelRuntimeOptions {
  ports: RuntimePorts
  adapterForConnection?: (connection: Connection) => string | null
  now?: () => Date
}

export interface ValidationResult {
  status: ValidationStatus
  message: string
  action?: string
  checkedAt: string
}

const adapterFromConnection = (connection: Connection): string | null =>
  typeof connection.metadata.adapterId === 'string'
    ? connection.metadata.adapterId
    : ['openai', 'openai-compatible', 'openrouter', 'anthropic', 'google', 'minimax', 'volcengine', 'toapis', 'custom'].includes(connection.protocol)
      ? 'http'
      : connection.protocol

// The in-memory host has no DB row to fence; share generations across runtimes on that host.
const pending = new WeakMap<RuntimePorts['validations'], Map<string, symbol>>()

export class ModelRuntime {
  private readonly adapters = new Map<string, ProviderAdapter>()
  private readonly getAdapterId: (connection: Connection) => string | null
  private readonly now: () => Date

  constructor(private readonly options: ModelRuntimeOptions) {
    this.getAdapterId = options.adapterForConnection ?? adapterFromConnection
    this.now = options.now ?? (() => new Date())
  }

  register(adapter: ProviderAdapter): void {
    if (this.adapters.has(adapter.id)) throw new Error(`Duplicate model provider adapter: ${adapter.id}`)
    this.adapters.set(adapter.id, adapter)
  }

  async validateModel(connectionId: string, modelDefinitionId: string, operation: ModelOperation, signal?: AbortSignal): Promise<ValidationResult> {
    const checkedAt = this.now().toISOString()
    const port = this.options.ports.validations
    const key = JSON.stringify([connectionId, modelDefinitionId, operation])
    const owner = Symbol()
    const generations = pending.get(port) ?? new Map<string, symbol>()
    const persist = port.beginValidation?.(connectionId, modelDefinitionId, operation, checkedAt)
    pending.set(port, generations)
    generations.set(key, owner)
    const record = async (status: ValidationRecord['status'], message: string, action?: string): Promise<ValidationResult> => {
      const stale = { status: 'failed' as const, checkedAt, message: '验证结果已过期，请查看最新配置和验证状态' }
      if (generations.get(key) !== owner) return stale
      generations.delete(key)
      const result: ValidationRecord = { connectionId, modelDefinitionId, operation, status, message, action, checkedAt, ...(status === 'verified' ? { verifiedAt: checkedAt } : {}) }
      if (persist) {
        if (!persist(result)) return stale
      } else await port.saveValidation(result)
      return { status, message, action, checkedAt }
    }
    let resolved: ResolvedWithAdapter
    try { resolved = await this.lookup(connectionId, modelDefinitionId, operation) }
    catch (error) { return record('failed', this.errorMessage(error)) }
    let secret: string | null
    try {
      secret = await this.options.ports.secrets.readSecretForRequest(connectionId, resolved.connection.baseUrl)
    } catch {
      return record('failed', '模型密钥与当前端点不匹配，请重新保存 API Key', '请在模型设置中重新保存 API Key')
    }
    if (!secret) return record('failed', '该连接没有可用 API Key', '保存 API Key 后重新验证')
    if (!resolved.adapter.supports(operation, resolved.model)) return record('unsupported', '该模型未声明支持此调用能力', '选择支持此能力的模型')
    try {
      const finding = await resolved.adapter.validate({ ...resolved, secret, signal })
      return record(finding.status, finding.message, finding.action)
    } catch (error) {
      return record('failed', `验证请求失败：${this.errorMessage(error)}`, '检查网络、Base URL 与 API Key 后重试')
    }
  }

  async resolveForExecution(connectionId: string, modelDefinitionId: string, operation: ModelOperation): Promise<ResolvedModelTarget> {
    const validation = await this.options.ports.validations.getValidation(connectionId, modelDefinitionId, operation)
    if (validation?.status !== 'verified') throw new ModelRuntimeError('not-verified', `模型尚未通过 ${operation} 调用验证${validation?.message ? `：${validation.message}` : ''}`, validation?.action ?? '请先在模型设置中验证此模型')
    const resolved = await this.lookup(connectionId, modelDefinitionId, operation)
    let secret: string | null
    try {
      secret = await this.options.ports.secrets.readSecretForRequest(connectionId, resolved.connection.baseUrl)
    } catch {
      throw new ModelRuntimeError('invalid-configuration', '模型密钥与当前端点不匹配，请重新保存 API Key', '请在模型设置中重新保存 API Key')
    }
    if (!secret) throw new ModelRuntimeError('invalid-configuration', '模型连接没有可用 API Key')
    const current = await this.options.ports.validations.getValidation(connectionId, modelDefinitionId, operation)
    if (current?.status !== 'verified' || current.checkedAt !== validation.checkedAt)
      throw new ModelRuntimeError('not-verified', '验证状态已变化，请重新确认模型配置')
    return { ...resolved, secret }
  }

  private async lookup(connectionId: string, modelDefinitionId: string, operation: ModelOperation): Promise<ResolvedWithAdapter> {
    const [connection, model] = await Promise.all([this.options.ports.configuration.getConnection(connectionId), this.options.ports.configuration.getModel(modelDefinitionId)])
    if (!connection) throw new ModelRuntimeError('invalid-configuration', `模型连接 ${connectionId} 不存在`)
    if (!connection.enabled) throw new ModelRuntimeError('invalid-configuration', '模型连接已停用')
    if (!model || model.connectionId !== connectionId) throw new ModelRuntimeError('invalid-configuration', '模型目标不存在或不属于该连接')
    if (model.enabled === false) throw new ModelRuntimeError('invalid-configuration', '模型已停用')
    if (!model.capabilities.some(capability => capability.operation === operation))
      throw new ModelRuntimeError('invalid-configuration', '模型未声明此调用能力')
    const target: ModelTarget = { connectionId, modelId: model.modelId, operation }
    const adapterId = this.getAdapterId(connection)
    const adapter = adapterId ? this.adapters.get(adapterId) : undefined
    if (!adapter) throw new ModelRuntimeError('invalid-configuration', '该连接没有已注册的协议适配器')
    return { connection, model, target, operation, adapter }
  }

  private errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error) }
}

export { isModelOperationVerified }
