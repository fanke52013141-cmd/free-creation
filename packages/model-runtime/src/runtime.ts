import type { ChatCheck, ModelValidationKey } from '@free-creation/model-contracts'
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

// A local OAuth session must never be usable as a fallback for a missing HTTP or Vidu key.
const isCli = (id: unknown): boolean => id === 'vidu-cli' || id === 'dreamina-cli'
const usesLocalSession = ({ connection, adapter }: ResolvedWithAdapter): boolean =>
  connection.protocol === 'dreamina-cli' && adapter.id === 'dreamina-cli'

const adapterFromConnection = (connection: Connection): string | null =>
  connection.protocol === 'custom-http'
    ? 'custom-http'
    : typeof connection.metadata.adapterId === 'string'
      ? connection.metadata.adapterId
      : ['openai', 'openai-compatible', 'openrouter', 'anthropic', 'google', 'minimax', 'qianwen', 'volcengine', 'toapis', 'custom'].includes(connection.protocol)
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

  private async credential(target: ResolvedWithAdapter): Promise<string | null> {
    // A blank credential only denotes a local session for the pinned Dreamina
    // adapter. Null means a missing credential, never a fallback to ambient auth.
    if (usesLocalSession(target)) return ''
    const secret = await this.options.ports.secrets.readSecretForRequest(target.connection.id, target.connection.baseUrl)
    return secret || null
  }

  async validateModel(connectionId: string, modelDefinitionId: string, operation: ModelOperation, signal?: AbortSignal, chatCheck?: ChatCheck): Promise<ValidationResult> {
    const checkedAt = this.now().toISOString()
    const port = this.options.ports.validations
    if (chatCheck && operation !== 'text.generate')
      return { status: 'unsupported', checkedAt, message: '此项检查仅适用于文本模型' }
    const validationKey: ModelValidationKey = chatCheck ? `chat:${chatCheck}` : operation
    const key = JSON.stringify([connectionId, modelDefinitionId, validationKey])
    const owner = Symbol()
    const generations = pending.get(port) ?? new Map<string, symbol>()
    const persist = port.beginValidation?.(connectionId, modelDefinitionId, validationKey, checkedAt)
    if (persist === null)
      return { status: 'validating', checkedAt, message: '该模型的此项能力正在验证，未重复提交。请等待原验证结果' }
    pending.set(port, generations)
    generations.set(key, owner)
    let upstreamTaskId: string | undefined
    const withReceipt = (text: string): string =>
      upstreamTaskId && !text.includes(upstreamTaskId)
        ? text + '；原任务 ' + upstreamTaskId + '，请先核对，避免重复计费'
        : text
    const record = async (status: ValidationRecord['status'], message: string, action?: string): Promise<ValidationResult> => {
      const stale = { status: 'failed' as const, checkedAt, message: withReceipt('验证结果已过期，请查看最新配置和验证状态') }
      if (status !== 'verified') message = withReceipt(message)
      if (generations.get(key) !== owner) return stale
      generations.delete(key)
      const result: ValidationRecord = { connectionId, modelDefinitionId, operation: validationKey, status, message, action, checkedAt, ...(status === 'verified' ? { verifiedAt: checkedAt } : {}) }
      if (persist) {
        if (!persist(result)) return stale
      } else await port.saveValidation(result)
      return { status, message, action, checkedAt }
    }
    try {
      let resolved: ResolvedWithAdapter
      try { resolved = await this.lookup(connectionId, modelDefinitionId, operation) }
      catch (error) { return await record('failed', this.errorMessage(error)) }
      let secret: string | null
      try {
        secret = await this.credential(resolved)
      } catch {
        return await record('failed', '模型密钥与当前端点不匹配，请重新保存 API Key', '请在模型设置中重新保存 API Key')
      }
      if (secret === null) return await record('failed', '该连接没有可用 API Key', '保存 API Key 后重新验证')
      if (!resolved.adapter.supports(operation, resolved.model)) return await record('unsupported', '该模型未声明支持此调用能力', '选择支持此能力的模型')
      if (isCli(resolved.connection.protocol) && !persist?.admissionToken)
        return await record('failed', '无法确认本机 CLI 验证的执行归属，未向供应商提交')
      try {
        const beforeSubmit = persist?.isCurrent
          ? async (): Promise<void> => {
              signal?.throwIfAborted()
              if (!persist?.isCurrent?.())
                throw Object.assign(new Error('验证配置或原执行已变更，未提交供应商任务'), { code: 'PROVIDER_DRIFTED' })
            }
          : undefined
        await beforeSubmit?.()
        const recordAccepted = beforeSubmit
          ? (taskId: string): void => {
              if (!upstreamTaskId && typeof taskId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(taskId)) {
                upstreamTaskId = taskId
                persist?.recordAccepted?.(taskId)
              }
            }
          : undefined
        const finding = await resolved.adapter.validate({
          ...resolved, secret, signal, chatCheck,
          ...(beforeSubmit && { beforeSubmit, admissionToken: persist?.admissionToken, recordAccepted })
        })
        return await record(finding.status, finding.message, finding.action)
      } catch (error) {
        return await record('failed', `验证请求失败：${this.errorMessage(error)}`, '检查网络、Base URL 与 API Key 后重试')
      }
    } finally {
      if (generations.get(key) === owner) generations.delete(key)
      persist?.release?.()
    }
  }

  async resolveForExecution(connectionId: string, modelDefinitionId: string, operation: ModelOperation): Promise<ResolvedModelTarget> {
    const validation = await this.options.ports.validations.getValidation(connectionId, modelDefinitionId, operation)
    if (validation?.status !== 'verified') throw new ModelRuntimeError('not-verified', `模型尚未通过 ${operation} 调用验证${validation?.message ? `：${validation.message}` : ''}`, validation?.action ?? '请先在模型设置中验证此模型')
    const resolved = await this.lookup(connectionId, modelDefinitionId, operation)
    let secret: string | null
    try {
      secret = await this.credential(resolved)
    } catch {
      throw new ModelRuntimeError('invalid-configuration', '模型密钥与当前端点不匹配，请重新保存 API Key', '请在模型设置中重新保存 API Key')
    }
    if (secret === null) throw new ModelRuntimeError('invalid-configuration', '模型连接没有可用 API Key')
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
    if ((isCli(adapterId) || isCli(connection.protocol)) && adapterId !== connection.protocol)
      throw new ModelRuntimeError('invalid-configuration', '本机 CLI 连接与协议适配器不匹配')
    if (!adapter) throw new ModelRuntimeError('invalid-configuration', '该连接没有已注册的协议适配器')
    return { connection, model, target, operation, adapter }
  }

  private errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error) }
}

export { isModelOperationVerified }
