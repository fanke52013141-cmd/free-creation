import { ChatCheckSchema, ChatControlsSchema, type ModelValidationKey } from '@free-creation/model-contracts'
import { isRelayImageBase, isRelayImageModel, relayImageCapability } from '../../shared/relay-image'
import { relayEnvSecret } from '../gateway/relay-image-env'
import {
  customHttpConfigIssues,
  customHttpHeadersIssue,
  customHttpLiteralUrlIssue,
  stableJsonStringify,
  type CustomHttpDeclaration
} from '../../shared/custom-http'
// Desktop host for the new model module. It starts from its own tables and never reads or
// converts the legacy gateway providers table. Provider adapters receive secrets only through
// readSecretForRequest(); renderer and model catalog callers only receive the redacted Connection shape.
import { randomUUID } from 'node:crypto'
import type {
  AssetRef,
  Capability,
  Connection,
  FeatureBinding,
  JsonValue,
  MediaTask,
  ModelDefinition,
  ModelOperation,
  ModelTarget,
  ModelValidationSnapshot,
  VoiceResource
} from '@free-creation/model-contracts'
import type {
  ArtifactPort,
  ConfigurationPort,
  SecretPort,
  TaskPort,
  ValidationAttempt,
  ValidationPort,
  ValidationRecord,
  VoicePort
} from '@free-creation/model-runtime'
import { endpointBindingChanged, originOf } from '@free-creation/model-runtime'
import { decryptSecret, encryptSecret, parseVaultRef, vaultRef } from '../gateway/keycrypto'
import { assertLicenseActive } from '../security/license/gate'
import { getActiveVault } from '../security/keystore/vault'
import { cliMediaCapabilities, cliMediaEntry, DREAMINA_CATALOG_ORIGIN, isCliMediaProtocol } from '../../shared/cli-media-catalog'
import { validateViduBaseURL } from '../../shared/vidu-cli'
import { GraphWriteInProgressError } from '../../shared/graph-snapshot-sync'
import { acquireProcessLock, type ProcessLock, type ProcessLockDatabase } from '../store/process-lock'
import { opaqueId } from '../gateway/protocol-ids'
import type { AccessOutput } from '../../shared/agent-access/registry'

interface Statement {
  get(...values: unknown[]): unknown
  all(...values: unknown[]): unknown
  run(...values: unknown[]): { changes: number }
}

export interface ModelHostDatabase extends ProcessLockDatabase {
  prepare(sql: string): Statement
}

export interface ModelCatalogConnectionInput {
  id: string
  name: string
  protocol: Connection['protocol']
  baseUrl: string
  apiKey?: string
  headers?: Record<string, string>
  metadata?: Record<string, unknown>
  enabled?: boolean
}

export interface ModelCatalogModelInput {
  id: string
  connectionId: string
  name: string
  modelId: string
  capabilities: Capability[]
  metadata?: Record<string, unknown>
  enabled?: boolean
}

export interface ModelFeatureBindingInput {
  featureKey: string
  connectionId: string
  modelDefinitionId: string
  operation: ModelOperation
  enabled?: boolean
  overrides?: Record<string, JsonValue>
}

interface ConnectionRow {
  id: string
  name: string
  protocol: Connection['protocol']
  base_url: string
  secret_ref: string | null
  headers_json: string
  metadata_json: string
  enabled: number
  created_at: string
  updated_at: string
  agent_tool_calling_revision: number
}

interface ModelRow {
  id: string
  connection_id: string
  model_id: string
  name: string
  capabilities_json: string
  metadata_json: string
  enabled: number
  agent_tool_calling_revision: number
}

const json = <T>(value: string, fallback: T): T => {
  try { return JSON.parse(value) as T } catch { return fallback }
}

/**
 * Implements the storage ports used by ModelRuntime. It deliberately keeps the key outside
 * Connection.auth so the renderer-facing catalog can never accidentally serialize a provider key.
 */
export class SqliteModelHost
  implements ConfigurationPort, SecretPort, ValidationPort, TaskPort, ArtifactPort, VoicePort
{
  private readonly tasks = new Map<string, MediaTask>()
  private readonly assets = new Map<string, AssetRef>()
  private readonly voices = new Map<string, VoiceResource>()

  constructor(private readonly db: ModelHostDatabase) {}

  listConnections(): Connection[] {
    const rows = this.db.prepare('SELECT * FROM model_connections ORDER BY updated_at DESC').all() as ConnectionRow[]
    return rows.map((row) => this.connectionFromRow(row))
  }

  listModels(connectionId?: string): ModelDefinition[] {
    const rows = (connectionId
      ? this.db.prepare('SELECT * FROM model_definitions WHERE connection_id = ? ORDER BY name').all(connectionId)
      : this.db.prepare('SELECT * FROM model_definitions ORDER BY name').all()) as ModelRow[]
    return rows.map((row) => this.modelFromRow(row))
  }

  /** Bounded local catalog projection: never reads connection secrets, URLs or headers. */
  listAccessModels(offset: number, limit: number): AccessOutput<'model.list'> {
    const rows = this.db.prepare(`SELECT m.*, c.enabled AS connection_enabled
      FROM model_definitions m JOIN model_connections c ON c.id = m.connection_id
      ORDER BY m.id LIMIT ? OFFSET ?`).all(limit, offset) as Array<ModelRow & { connection_enabled: number }>
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM model_definitions m
      JOIN model_connections c ON c.id = m.connection_id`).get() as { n: number }
    return {
      models: rows.map((row) => {
        const model = this.modelFromRow(row)
        return {
          id: model.id, connectionId: model.connectionId, modelId: model.modelId,
          enabled: model.enabled, connectionEnabled: Boolean(row.connection_enabled),
          capabilitiesTruncated: model.capabilities.length > 32,
          capabilities: model.capabilities.slice(0, 32).map(({ operation }) => ({
            operation, validation: model.validation?.[operation]?.status ?? 'unverified'
          }))
        }
      }),
      total: total.n, reachability: 'not-probed' as const
    }
  }

  listBindings(): FeatureBinding[] {
    const rows = this.db.prepare('SELECT * FROM model_feature_bindings WHERE enabled = 1 ORDER BY feature_key').all() as Array<{ feature_key: string; connection_id: string; model_definition_id: string; operation: ModelOperation; enabled: number; overrides_json: string; updated_at: string }>
    return rows.flatMap((row) => {
      const model = this.db.prepare('SELECT model_id FROM model_definitions WHERE id = ?').get(row.model_definition_id) as { model_id: string } | undefined
      return model ? [{ featureKey: row.feature_key, modelDefinitionId: row.model_definition_id, target: { connectionId: row.connection_id, modelId: model.model_id, operation: row.operation }, enabled: Boolean(row.enabled), overrides: json(row.overrides_json, {}), updatedAt: row.updated_at }] : []
    })
  }

  async saveConnection(input: ModelCatalogConnectionInput): Promise<Connection> {
    // 授权守卫：密钥写入只在有效授权下放行。
    assertLicenseActive('model.secret.write')
    const now = new Date().toISOString()
    const existing = this.db.prepare('SELECT secret_ref, created_at, protocol, base_url, headers_json, metadata_json, agent_tool_calling_revision FROM model_connections WHERE id = ?').get(input.id) as { secret_ref: string | null; created_at: string; protocol: string; base_url: string; headers_json: string; metadata_json: string; agent_tool_calling_revision: number } | undefined
    const nextUrl = input.baseUrl.trim().replace(/\/+$/, '')
    const nextHeaders = JSON.stringify(input.headers ?? {})
    const nextApiKey = input.apiKey?.trim()
    if (isRelayImageBase(nextUrl) && (nextApiKey || Object.keys(input.headers ?? {}).length ||
      !['custom', 'openai-compatible', 'openai'].includes(input.protocol) || input.metadata?.adapterId !== undefined))
      throw new Error('此图片连接使用环境密钥和固定协议，请勿输入密钥、自定义头或适配器')
    const metadata = { ...input.metadata } as Record<string, unknown>
    // Only the signed-in local CLI can establish an account identity. It is not
    // caller-controlled metadata, and a rename must not silently unbind it.
    delete metadata.dreaminaAccountFingerprint
    if (input.protocol === 'custom-http') {
      const literalIssue = customHttpLiteralUrlIssue(nextUrl)
      if (literalIssue) throw new Error(`UNSUPPORTED_PROTOCOL_FEATURE: ${literalIssue}`)
      const issues = customHttpConfigIssues(metadata.customHttp)
      if (issues.length) throw new Error(`${issues[0]!.code}: ${issues[0]!.message}`)
      const declaration = metadata.customHttp as CustomHttpDeclaration
      const headerIssue = customHttpHeadersIssue(input.headers, declaration)
      if (headerIssue) throw new Error(`UNSUPPORTED_PROTOCOL_FEATURE: ${headerIssue}`)
    } else if (metadata.customHttp !== undefined) {
      throw new Error('UNSUPPORTED_PROTOCOL_FEATURE: 只有协议为 custom-http 的连接可以携带 customHttp 声明')
    }
    if (isCliMediaProtocol(input.protocol)) {
      if (Object.keys(input.headers ?? {}).length || metadata.adapterId !== undefined)
        throw new Error('本机 CLI 不接受自定义请求头或协议适配器')
      if (input.protocol === 'vidu-cli') {
        validateViduBaseURL(nextUrl)
      } else {
        if (nextApiKey || nextUrl !== DREAMINA_CATALOG_ORIGIN)
          throw new Error('即梦使用本机登录态，不填写 API Key；目录地址必须为 ' + DREAMINA_CATALOG_ORIGIN)
        if (existing?.protocol === input.protocol) {
          const fingerprint = json<Record<string, unknown>>(existing.metadata_json, {}).dreaminaAccountFingerprint
          if (fingerprint) metadata.dreaminaAccountFingerprint = fingerprint
        }
      }
    }
    const secretBindingChanged = Boolean(existing && endpointBindingChanged(
      {
        protocol: existing.protocol as Connection['protocol'],
        baseUrl: existing.base_url,
        headers: json(existing.headers_json, {})
      },
      {
        protocol: input.protocol,
        baseUrl: nextUrl,
        headers: input.headers ?? {}
      }
    ))
    if (existing?.secret_ref && secretBindingChanged && !nextApiKey) {
      throw new Error('连接端点已变化，必须重新输入 API Key；旧密钥不能复用到新端点')
    }
    // P2 密钥库：新密钥写设备绑定 vault（绑定连接 id 与端点来源）；vault 未注入时
    // （单元测试路径）走 safeStorage，且明文回退已被 keycrypto 停用。
    let secret: string | null
    if (nextApiKey) {
      const vault = getActiveVault()
      if (vault) {
        await vault.writeSecret({
          kind: 'connection',
          id: input.id,
          origin: originOf(nextUrl) ?? 'unknown',
          source: 'local',
          scope: 'app.run',
          plain: nextApiKey
        })
        secret = vaultRef('connection', input.id)
      } else {
        secret = encryptSecret(nextApiKey)
      }
    } else {
      secret = existing?.secret_ref ?? null
    }
    const previousMetadata = json<Record<string, unknown>>(existing?.metadata_json ?? '{}', {})
    const customHttpChanged = Boolean(existing && stableJsonStringify(previousMetadata.customHttp) !== stableJsonStringify(metadata.customHttp))
    const connectionChanged = Boolean(existing && (
      existing.protocol !== input.protocol || existing.base_url !== nextUrl ||
      existing.headers_json !== nextHeaders || Boolean(input.apiKey?.trim()) || customHttpChanged
    ))
    const toolCallingRevision = (existing?.agent_tool_calling_revision ?? 0) + Number(connectionChanged)
    this.db.prepare(`INSERT INTO model_connections (id, name, protocol, base_url, secret_ref, headers_json, metadata_json, enabled, created_at, updated_at, agent_tool_calling_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, protocol=excluded.protocol, base_url=excluded.base_url,
        secret_ref=excluded.secret_ref, headers_json=excluded.headers_json, metadata_json=excluded.metadata_json,
        enabled=excluded.enabled, updated_at=excluded.updated_at,
        agent_tool_calling_revision=excluded.agent_tool_calling_revision`).run(
      input.id, input.name.trim(), input.protocol, nextUrl, secret,
      nextHeaders, JSON.stringify(metadata), input.enabled === false ? 0 : 1,
      existing?.created_at ?? now, now, toolCallingRevision
    )
    this.db.prepare("DELETE FROM model_validations WHERE connection_id=? AND status='validating'").run(input.id)
    if (connectionChanged) {
      this.db.prepare('DELETE FROM model_validations WHERE connection_id = ?').run(input.id)
      this.db.prepare('DELETE FROM model_feature_bindings WHERE connection_id = ?').run(input.id)
    }
    return this.connectionFromRow(this.db.prepare('SELECT * FROM model_connections WHERE id = ?').get(input.id) as ConnectionRow)
  }

  saveModel(input: ModelCatalogModelInput): ModelDefinition {
    if (!input.capabilities.length) throw new Error('模型至少需要声明一项调用能力')
    const connection = this.db.prepare('SELECT id, protocol, base_url, metadata_json FROM model_connections WHERE id = ?').get(input.connectionId) as { id: string; protocol: string; base_url: string; metadata_json: string } | undefined
    if (!connection) throw new Error('模型连接不存在')
    if (connection.protocol === 'custom-http') {
      const declaration = json<Record<string, unknown>>(connection.metadata_json, {}).customHttp
      if (customHttpConfigIssues(declaration).length)
        throw new Error('UNSUPPORTED_PROTOCOL_FEATURE: 自定义 HTTP 连接声明无效，请先重新保存连接')
      if (
        input.capabilities.some(
          (capability) =>
            capability.operation !== 'image.generate' ||
            capability.acceptedAssetKinds.length > 0 ||
            capability.producedAssetKinds.some((kind) => kind !== 'image' && kind !== 'binary')
        ) ||
        input.capabilities.length !== 1
      )
        throw new Error('UNSUPPORTED_PROTOCOL_FEATURE: 自定义 HTTP 首版仅支持 text-to-image（image.generate，无参考图）')
    }
    if (isRelayImageBase(connection.base_url)) {
      if (!isRelayImageModel(input.modelId) || input.capabilities.some(c => c.operation !== 'image.generate' || c.acceptedAssetKinds.length))
        throw new Error('该图片接口仅接受列出的五个模型和文生图能力')
      input = { ...input, capabilities: [relayImageCapability()] }
    }
    if (isCliMediaProtocol(connection.protocol)) {
      const entry = cliMediaEntry(connection.protocol, input.modelId)
      if (!entry || input.capabilities.some(({ operation }) => !entry.operations.includes(operation)))
        throw new Error('本机 CLI 不支持该模型或能力，请按对应服务商的模型目录选择')
      if (new Set(input.capabilities.map(({ operation }) => operation)).size !== input.capabilities.length)
        throw new Error('同一项调用能力不能重复声明')
      const requested = new Set(input.capabilities.map(({ operation }) => operation))
      input = { ...input, modelId: entry.id, capabilities: cliMediaCapabilities(entry).filter(({ operation }) => requested.has(operation)) }
    }
    const now = new Date().toISOString()
    // A model is one configured target that may implement several operations. The UI adds
    // capabilities incrementally, so locate by the stable connection+upstream-model key first.
    const existing = this.db.prepare('SELECT id, connection_id, model_id, created_at, capabilities_json, agent_tool_calling_revision FROM model_definitions WHERE id = ? OR (connection_id = ? AND model_id = ?)').get(input.id, input.connectionId, input.modelId.trim()) as { id: string; connection_id: string; model_id: string; created_at: string; capabilities_json: string; agent_tool_calling_revision: number } | undefined
    if (existing && existing.connection_id !== input.connectionId)
      throw new Error('模型定义已属于另一条连接，请使用独立的定义 ID')
    const previousCapabilities = existing ? json<Capability[]>(existing.capabilities_json, []) : []
    // Editing an existing definition replaces its declared capabilities. Adding an already
    // configured upstream model merges operations, with the incoming declaration taking precedence.
    const mergedCapabilities = isRelayImageBase(connection.base_url) || existing?.id === input.id
      ? input.capabilities
      : [...previousCapabilities.filter((old) => !input.capabilities.some((next) => next.operation === old.operation)), ...input.capabilities]
    for (const capability of mergedCapabilities) {
      if (capability.operation === 'text.generate' && capability.controls?.chat !== undefined)
        ChatControlsSchema.parse(capability.controls.chat)
    }
    const definitionId = existing?.id ?? input.id
    const previousTextCapability = previousCapabilities.find((item) => item.operation === 'text.generate')
    const nextTextCapability = mergedCapabilities.find((item) => item.operation === 'text.generate')
    const toolCallingDefinitionChanged = Boolean(existing && (
      existing.connection_id !== input.connectionId ||
      existing.model_id !== input.modelId.trim() ||
      JSON.stringify(previousTextCapability ?? null) !== JSON.stringify(nextTextCapability ?? null)
    ))
    const toolCallingRevision = (existing?.agent_tool_calling_revision ?? 0) + Number(toolCallingDefinitionChanged)
    const changedOperations = new Set<ModelOperation>()
    if (existing) {
      for (const old of previousCapabilities) {
        const next = mergedCapabilities.find((item) => item.operation === old.operation)
        // CLI controls come from the shipped profile, never the caller. Enriching
        // old Vidu 3.2/3.4 declarations during a rename must not drop a paid proof.
        const changedControls = !isCliMediaProtocol(connection.protocol) && JSON.stringify(next) !== JSON.stringify(old)
        if (!next || changedControls || existing.connection_id !== input.connectionId || existing.model_id !== input.modelId.trim())
          changedOperations.add(old.operation)
      }
      for (const next of mergedCapabilities) {
        if (!previousCapabilities.some((old) => old.operation === next.operation)) changedOperations.add(next.operation)
      }
    }
    this.db.prepare(`INSERT INTO model_definitions (id, connection_id, model_id, name, capabilities_json, metadata_json, enabled, created_at, updated_at, agent_tool_calling_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET connection_id=excluded.connection_id, model_id=excluded.model_id, name=excluded.name,
        capabilities_json=excluded.capabilities_json, metadata_json=excluded.metadata_json, enabled=excluded.enabled, updated_at=excluded.updated_at,
        agent_tool_calling_revision=excluded.agent_tool_calling_revision`).run(
      definitionId, input.connectionId, input.modelId.trim(), input.name.trim(), JSON.stringify(mergedCapabilities),
      JSON.stringify(input.metadata ?? {}), input.enabled === false ? 0 : 1, existing?.created_at ?? now, now,
      toolCallingRevision
    )
    if (toolCallingDefinitionChanged)
      this.db.prepare('DELETE FROM agent_tool_calling_validations WHERE model_definition_id = ?').run(definitionId)
    this.db.prepare("DELETE FROM model_validations WHERE model_definition_id=? AND status='validating'").run(definitionId)
    if (changedOperations.has('text.generate'))
      this.db.prepare("DELETE FROM model_validations WHERE model_definition_id = ? AND operation LIKE 'chat:%'").run(definitionId)
    for (const operation of changedOperations) {
      this.db.prepare('DELETE FROM model_validations WHERE model_definition_id = ? AND operation = ?').run(definitionId, operation)
      this.db.prepare('DELETE FROM model_feature_bindings WHERE model_definition_id = ? AND operation = ?').run(definitionId, operation)
    }
    return this.modelFromRow(this.db.prepare('SELECT * FROM model_definitions WHERE id = ?').get(definitionId) as ModelRow)
  }

  /** Removes a configured model and every local record that can make it executable. */
  deleteModel(modelDefinitionId: string): boolean {
    const existing = this.db.prepare('SELECT id FROM model_definitions WHERE id = ?').get(modelDefinitionId)
    if (!existing) return false
    this.db.prepare('DELETE FROM model_feature_bindings WHERE model_definition_id = ?').run(modelDefinitionId)
    this.db.prepare('DELETE FROM model_validations WHERE model_definition_id = ?').run(modelDefinitionId)
    this.db.prepare('DELETE FROM agent_tool_calling_validations WHERE model_definition_id = ?').run(modelDefinitionId)
    this.db.prepare('DELETE FROM model_definitions WHERE id = ?').run(modelDefinitionId)
    return true
  }

  /** Used by the catalog's batch action. Each deletion also clears stale bindings/validation. */
  deleteModels(modelDefinitionIds: string[]): number {
    return [...new Set(modelDefinitionIds)].reduce(
      (count, modelDefinitionId) => count + (this.deleteModel(modelDefinitionId) ? 1 : 0),
      0
    )
  }

  /** A connection cannot leave models behind: remove its model records before the connection. */
  deleteConnection(connectionId: string): boolean {
    const existing = this.db.prepare('SELECT id FROM model_connections WHERE id = ?').get(connectionId)
    if (!existing) return false
    this.listModels(connectionId).forEach((model) => this.deleteModel(model.id))
    this.db.prepare('DELETE FROM model_connections WHERE id = ?').run(connectionId)
    return true
  }

  saveBinding(input: ModelFeatureBindingInput): FeatureBinding {
    const model = this.db.prepare('SELECT model_id, connection_id FROM model_definitions WHERE id = ?').get(input.modelDefinitionId) as { model_id: string; connection_id: string } | undefined
    if (!model || model.connection_id !== input.connectionId) throw new Error('功能引用的模型不存在或不属于该连接')
    const validation = this.db.prepare(`SELECT status FROM model_validations
      WHERE connection_id = ? AND model_definition_id = ? AND (operation = ? OR (? = 'text.generate' AND operation = 'chat:text'))
      ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END LIMIT 1`).get(
      input.connectionId, input.modelDefinitionId, input.operation, input.operation
    ) as { status: string } | undefined
    if (validation?.status !== 'verified') throw new Error('该模型能力尚未通过验证，不能被功能引用')
    const now = new Date().toISOString()
    this.db.prepare(`INSERT INTO model_feature_bindings (feature_key, connection_id, model_definition_id, operation, enabled, overrides_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(feature_key) DO UPDATE SET connection_id=excluded.connection_id, model_definition_id=excluded.model_definition_id,
        operation=excluded.operation, enabled=excluded.enabled, overrides_json=excluded.overrides_json, updated_at=excluded.updated_at`).run(
      input.featureKey.trim(), input.connectionId, input.modelDefinitionId, input.operation, input.enabled === false ? 0 : 1,
      JSON.stringify(input.overrides ?? {}), now
    )
    return { featureKey: input.featureKey.trim(), modelDefinitionId: input.modelDefinitionId, target: { connectionId: input.connectionId, modelId: model.model_id, operation: input.operation }, enabled: input.enabled !== false, overrides: input.overrides ?? {}, updatedAt: now }
  }

  async getConnection(id: string): Promise<Connection | null> {
    const row = this.db.prepare('SELECT * FROM model_connections WHERE id = ?').get(id) as ConnectionRow | undefined
    if (!row) return null
    return this.connectionFromRow(row)
  }

  private connectionFromRow(row: ConnectionRow): Connection {
    const metadata = json<Record<string, JsonValue>>(row.metadata_json, {})
    delete metadata.dreaminaAccountFingerprint
    return {
      id: row.id,
      name: row.name,
      protocol: row.protocol,
      baseUrl: row.base_url,
      // The actual key is intentionally resolved only by readSecretForRequest.
      auth: { type: 'none' },
      headers: json(row.headers_json, {}),
      enabled: Boolean(row.enabled),
      metadata,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  async getModel(id: string): Promise<ModelDefinition | null> {
    const row = this.db.prepare('SELECT * FROM model_definitions WHERE id = ?').get(id) as ModelRow | undefined
    if (!row) return null
    return this.modelFromRow(row)
  }

  private modelFromRow(row: ModelRow): ModelDefinition {
    const validationRows = this.db.prepare('SELECT operation, status, checked_at, verified_at, message FROM model_validations WHERE model_definition_id = ? AND connection_id = ?').all(row.id, row.connection_id) as Array<{ operation: ModelValidationKey; status: 'unverified' | 'validating' | 'verified' | 'failed' | 'unsupported'; checked_at: string | null; verified_at: string | null; message: string | null }>
    const validation: ModelDefinition['validation'] = {}
    const chatValidation: NonNullable<ModelDefinition['chatValidation']> = {}
    for (const item of validationRows) {
      const snapshot: ModelValidationSnapshot = {
        status: item.status,
        ...(item.checked_at ? { checkedAt: item.checked_at } : {}),
        ...(item.verified_at ? { verifiedAt: item.verified_at } : {}),
        ...(item.message ? { message: item.message } : {})
      }
      const chatCheck = ChatCheckSchema.safeParse(item.operation.slice(5))
      if (item.operation.startsWith('chat:') && chatCheck.success) chatValidation[chatCheck.data] = snapshot
      else if (!item.operation.startsWith('chat:')) validation[item.operation as ModelOperation] = snapshot
    }
    const agentValidation = this.db.prepare(`SELECT v.status, v.message, v.checked_at, v.verified_at,
      v.connection_revision, v.model_revision, c.agent_tool_calling_revision AS current_connection_revision
      FROM agent_tool_calling_validations v
      JOIN model_connections c ON c.id = v.connection_id
      WHERE v.model_definition_id = ? AND v.connection_id = ?`).get(row.id, row.connection_id) as
        | { status: ModelValidationSnapshot['status']; message: string | null; checked_at: string; verified_at: string | null; connection_revision: number; model_revision: number; current_connection_revision: number }
        | undefined
    const agentToolCallingValidation: ModelValidationSnapshot = agentValidation &&
      agentValidation.connection_revision === agentValidation.current_connection_revision &&
      agentValidation.model_revision === row.agent_tool_calling_revision
      ? {
          status: agentValidation.status,
          checkedAt: agentValidation.checked_at,
          ...(agentValidation.verified_at ? { verifiedAt: agentValidation.verified_at } : {}),
          ...(agentValidation.message ? { message: agentValidation.message } : {})
        }
      : { status: 'unverified' }
    return {
      id: row.id,
      connectionId: row.connection_id,
      modelId: row.model_id,
      name: row.name,
      capabilities: json<Capability[]>(row.capabilities_json, []),
      validation,
      agentToolCallingValidation,
      ...(Object.keys(chatValidation).length ? { chatValidation } : {}),
      metadata: json(row.metadata_json, {}),
      enabled: Boolean(row.enabled)
    }
  }

  async getBinding(featureKey: string): Promise<FeatureBinding | null> {
    const row = this.db.prepare('SELECT * FROM model_feature_bindings WHERE feature_key = ?').get(featureKey) as
      | { feature_key: string; connection_id: string; model_definition_id: string; operation: ModelOperation; enabled: number; overrides_json: string; updated_at: string }
      | undefined
    if (!row) return null
    const model = await this.getModel(row.model_definition_id)
    if (!model) return null
    return {
      featureKey: row.feature_key,
      modelDefinitionId: row.model_definition_id,
      target: { connectionId: row.connection_id, modelId: model.modelId, operation: row.operation },
      enabled: Boolean(row.enabled), overrides: json(row.overrides_json, {}), updatedAt: row.updated_at
    }
  }

  async readSecret(connectionId: string): Promise<string | null> {
    // 授权守卫（方案 §3.3）：密钥读取只在有效授权下放行。
    assertLicenseActive('model.secret.read')
    const row = this.db.prepare('SELECT secret_ref FROM model_connections WHERE id = ?').get(connectionId) as { secret_ref: string | null } | undefined
    const ref = row?.secret_ref ?? null
    // P2：vault 引用走设备密钥库；兼容读取尚未迁移的 enc:/plain:/裸值。
    const parsed = parseVaultRef(ref)
    if (parsed) {
      const vault = getActiveVault()
      return vault ? vault.readSecret('connection', connectionId) : null
    }
    return ref ? decryptSecret(ref) || null : null
  }

  /** 请求时读取：目标来源与绑定来源一致才释放（阻止改地址外发，方案 §4.3）。 */
  async readSecretForRequest(connectionId: string, targetUrl: string): Promise<string | null> {
    assertLicenseActive('model.secret.read')
    const row = this.db.prepare('SELECT secret_ref, base_url FROM model_connections WHERE id = ?').get(connectionId) as { secret_ref: string | null; base_url: string } | undefined
    if (row && isRelayImageBase(row.base_url)) return relayEnvSecret(row.base_url, targetUrl) ?? null
    if (!row?.secret_ref) return null
    const targetOrigin = originOf(targetUrl)
    const connectionOrigin = originOf(row.base_url)
    // Legacy enc:/plain: refs have no vault metadata. They are still bound to the
    // persisted connection endpoint and must never be released to another origin.
    if (!targetOrigin || !connectionOrigin || targetOrigin !== connectionOrigin) return null
    const parsed = parseVaultRef(row.secret_ref)
    if (parsed) {
      if (parsed.kind !== 'connection' || parsed.id !== connectionId) return null
      const vault = getActiveVault()
      if (!vault) return null
      return vault.readForRequest('connection', connectionId, targetUrl)
    }
    return decryptSecret(row.secret_ref) || null
  }

  async getValidation(connectionId: string, modelDefinitionId: string, operation: ModelValidationKey): Promise<ValidationRecord | null> {
    const row = this.db.prepare(`SELECT * FROM model_validations
      WHERE connection_id = ? AND model_definition_id = ?
        AND (operation = ? OR (? = 'text.generate' AND operation = 'chat:text'))
      ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END, checked_at DESC LIMIT 1`)
      .get(connectionId, modelDefinitionId, operation, operation) as
      | { status: ValidationRecord['status']; message: string | null; action: string | null; checked_at: string; verified_at: string | null }
      | undefined
    return row ? { connectionId, modelDefinitionId, operation, status: row.status, message: row.message ?? undefined, action: row.status === 'validating' ? undefined : row.action ?? undefined, checkedAt: row.checked_at, verifiedAt: row.verified_at ?? undefined } : null
  }

  /**
   * Called only by the paid-validation adapter after a live, read-only identity
   * check. Atomically pin the first account, never replace an existing binding.
   * A concurrent save/delete removes the validating row and prevents admission.
   */
  claimDreaminaAccount(
    connectionId: string,
    modelDefinitionId: string,
    operation: ModelOperation,
    fingerprint: string,
    admissionToken?: string
  ): boolean {
    if (!/^[a-f0-9]{64}$/.test(fingerprint) || !admissionToken) return false
    const result = this.db.prepare(`UPDATE model_connections
      SET metadata_json=json_set(metadata_json, '$.dreaminaAccountFingerprint', ?)
      WHERE id=? AND enabled=1 AND protocol='dreamina-cli'
        AND COALESCE(json_extract(metadata_json, '$.dreaminaAccountFingerprint'), ?) = ?
        AND EXISTS (SELECT 1 FROM model_validations v
          WHERE v.connection_id=model_connections.id AND v.model_definition_id=?
            AND v.operation=? AND v.status='validating' AND v.action=?)`)
      .run(fingerprint, connectionId, fingerprint, fingerprint, modelDefinitionId, operation, admissionToken)
    return result.changes === 1
  }

  /**
   * Mark the new generation before the first await. Keep the paid local-CLI
   * attempt separate from its editable validation row: even a model save/delete
   * cannot evict a still-running supplier submission. SQLite and PID ownership
   * cover independent GUI and agent hosts, with safe reclaim only after exit.
   */
  beginValidation(
    connectionId: string,
    modelDefinitionId: string,
    operation: ModelValidationKey,
    checkedAt: string
  ): ValidationAttempt | null {
    const token = randomUUID()
    const target = [connectionId, modelDefinitionId, operation]
    // The private write-once account binding is the only metadata field allowed
    // to appear during validation. All caller-controlled metadata stays fenced.
    const publicMetadata = `CASE WHEN c.protocol='dreamina-cli'
      THEN json_remove(c.metadata_json, '$.dreaminaAccountFingerprint') ELSE c.metadata_json END`
    const query = `SELECT c.protocol, m.model_id AS model, c.agent_tool_calling_revision AS cr, m.agent_tool_calling_revision AS mr,
      m.capabilities_json AS capabilities, ${publicMetadata} AS cm, m.metadata_json AS mm
      FROM model_connections c JOIN model_definitions m ON c.id=m.connection_id
      WHERE c.id=? AND m.id=? AND c.enabled=1 AND m.enabled=1`
    type Snapshot = { protocol: Connection['protocol']; model: string; cr: number; mr: number; capabilities: string; cm: string; mm: string }
    const snapshot = (): Snapshot | undefined =>
      this.db.prepare(query).get(connectionId, modelDefinitionId) as Snapshot | undefined
    let original = snapshot()
    if (!original) return () => false
    let lock: ProcessLock | undefined
    const cli = isCliMediaProtocol(original.protocol)
    if (cli || operation.startsWith('chat:')) {
      try {
        lock = acquireProcessLock((cli ? 'cli-model-validation:' : 'chat-model-validation:') +
          JSON.stringify([connectionId, original.model, operation]), this.db)
      } catch (error) {
        if (error instanceof GraphWriteInProgressError) return null
        throw error
      }
    }
    try {
      if (lock) {
        const current = snapshot()
        if (!current || current.protocol !== original.protocol || current.model !== original.model) {
          lock.release()
          return () => false
        }
        original = current
      }
      this.db.prepare(`INSERT INTO model_validations
        (connection_id, model_definition_id, operation, status, message, action, checked_at, verified_at)
        VALUES (?, ?, ?, 'validating', NULL, ?, ?, NULL)
        ON CONFLICT(connection_id, model_definition_id, operation) DO UPDATE SET
          status='validating', message=NULL, action=excluded.action, checked_at=excluded.checked_at, verified_at=NULL`)
        .run(...target, token, checkedAt)
      const where = `WHERE connection_id=? AND model_definition_id=? AND operation=? AND status='validating' AND action=?
        AND EXISTS (${query} AND c.protocol=? AND m.model_id=? AND c.agent_tool_calling_revision=? AND m.agent_tool_calling_revision=?
          AND m.capabilities_json=? AND ${publicMetadata} IS ? AND m.metadata_json IS ?)`
      const parameters = [
        ...target, token, connectionId, modelDefinitionId, original.protocol, original.model,
        original.cr, original.mr, original.capabilities, original.cm, original.mm
      ]
      const attempt: ValidationAttempt = record => {
        const result = this.db.prepare(`UPDATE model_validations SET status=?, message=?, action=?, verified_at=? ${where}`)
          .run(record.status, record.message ?? null, record.action ?? null, record.verifiedAt ?? null, ...parameters)
        return result.changes === 1
      }
      if (lock) {
        const owned = lock
        if (cli) attempt.admissionToken = token
        attempt.release = () => owned.release()
        attempt.isCurrent = () => {
          try {
            owned.assertOwned()
          } catch (error) {
            if (error instanceof GraphWriteInProgressError) return false
            throw error
          }
          return Boolean(this.db.prepare(`SELECT 1 FROM model_validations ${where}`).get(...parameters))
        }
        attempt.recordAccepted = taskId => {
          const id = opaqueId(taskId)
          if (!id) return
          this.db.prepare(`UPDATE model_validations SET message=? ${where} AND message IS NULL`)
            .run('已受理原任务 ' + id + '，正在验证产物，请勿重复提交', ...parameters)
        }
      }
      return attempt
    } catch (error) {
      lock?.release()
      throw error
    }
  }

  async saveValidation(record: ValidationRecord): Promise<void> {
    this.db.prepare(`INSERT INTO model_validations (connection_id, model_definition_id, operation, status, message, action, checked_at, verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id, model_definition_id, operation) DO UPDATE SET
        status = excluded.status, message = excluded.message, action = excluded.action,
        checked_at = excluded.checked_at, verified_at = excluded.verified_at`).run(
      record.connectionId, record.modelDefinitionId, record.operation, record.status,
      record.message ?? null, record.action ?? null, record.checkedAt, record.verifiedAt ?? null
    )
  }

  /** Persist a probe result only while the tested model and connection revisions are unchanged. */
  saveAgentToolCallingValidation(input: {
    connectionId: string
    modelDefinitionId: string
    snapshot: ModelValidationSnapshot
    expectedConnectionRevision: number
    expectedModelRevision: number
  }): void {
    const current = this.db.prepare(`SELECT c.agent_tool_calling_revision AS connection_revision,
      m.agent_tool_calling_revision AS model_revision
      FROM model_connections c JOIN model_definitions m ON m.connection_id = c.id
      WHERE c.id = ? AND m.id = ?`).get(input.connectionId, input.modelDefinitionId) as
        | { connection_revision: number; model_revision: number }
        | undefined
    if (!current) throw new Error('模型连接或模型定义已更改，请重新验证')
    if (
      current.connection_revision !== input.expectedConnectionRevision ||
      current.model_revision !== input.expectedModelRevision
    )
      throw new Error('模型或连接在验证期间发生更改，请重新验证')
    const { snapshot } = input
    this.db.prepare(`INSERT INTO agent_tool_calling_validations
      (connection_id, model_definition_id, status, message, checked_at, verified_at, connection_revision, model_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id, model_definition_id) DO UPDATE SET status=excluded.status,
        message=excluded.message, checked_at=excluded.checked_at, verified_at=excluded.verified_at,
        connection_revision=excluded.connection_revision, model_revision=excluded.model_revision`).run(
      input.connectionId,
      input.modelDefinitionId,
      snapshot.status,
      snapshot.message ?? null,
      snapshot.checkedAt ?? new Date().toISOString(),
      snapshot.verifiedAt ?? null,
      current.connection_revision,
      current.model_revision
    )
  }

  getAgentToolCallingRevisions(connectionId: string, modelDefinitionId: string): {
    connectionRevision: number
    modelRevision: number
  } | null {
    const row = this.db.prepare(`SELECT c.agent_tool_calling_revision AS connection_revision,
      m.agent_tool_calling_revision AS model_revision
      FROM model_connections c JOIN model_definitions m ON m.connection_id = c.id
      WHERE c.id = ? AND m.id = ?`).get(connectionId, modelDefinitionId) as
        | { connection_revision: number; model_revision: number }
        | undefined
    return row
      ? { connectionRevision: row.connection_revision, modelRevision: row.model_revision }
      : null
  }

  async loadTask(id: string): Promise<MediaTask | null> { return this.tasks.get(id) ?? null }
  async saveTask(task: MediaTask): Promise<void> { this.tasks.set(task.id, task) }
  async loadAsset(id: string): Promise<AssetRef | null> { return this.assets.get(id) ?? null }
  async saveAsset(asset: AssetRef): Promise<void> { this.assets.set(asset.id, asset) }
  async loadVoice(id: string): Promise<VoiceResource | null> { return this.voices.get(id) ?? null }
  async saveVoice(voice: VoiceResource): Promise<void> { this.voices.set(voice.id, voice) }
}

/** Connection target ids are product-owned model-definition ids; operation stays explicit. */
export function modelTargetOf(connectionId: string, modelId: string, operation: ModelOperation): ModelTarget {
  return { connectionId, modelId, operation }
}
