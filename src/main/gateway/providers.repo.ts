import { chatControls, ChatModelSettingsSchema, hasVerifiedChatInput } from '@free-creation/model-contracts'
import { isRelayImageBase, isRelayImageModel } from '../../shared/relay-image'
import { relayEnvSecret, relayImageCredentialTarget } from './relay-image-env'
import { isToapisImageBase, isToapisImageModel, isToapisImageRoute } from '../../shared/toapis-image'
// 供应商配置仓库：providers 表 CRUD（表结构 db.ts 迁移已建）
// api_key_ref 存 safeStorage 密文（enc:）；加密上线前写入的裸明文行由
// upgradeLegacyApiKeys() 在启动时收口。
import { nanoid } from 'nanoid'
import type { GatewayModelInfo, ProviderConfig, ProviderSummary } from '../../shared/types'
import type { SaveProviderInput } from '../../shared/contracts'
import { getDb } from '../store/db'
import { decryptSecret, encryptionAvailable, encryptSecret, encryptRelayImageSecret, isEncryptedSecret, parseVaultRef, vaultRef } from './keycrypto'
import { getActiveVault } from '../security/keystore/vault'
import {
  cliMediaCapabilities,
  cliMediaEntry,
  cliProtocolForSpec,
  DREAMINA_CATALOG_ORIGIN,
  isCliMediaProtocol
} from '../../shared/cli-media-catalog'
import { validateViduBaseURL } from '../../shared/vidu-cli'
import { driverForSpec } from '../../shared/provider-driver'
import { apiKeyPreview } from '../../shared/security/api-key-preview'
import { originOf } from '@free-creation/model-runtime'
import type { Capability, Connection, ModelOperation } from '@free-creation/model-contracts'
import { SqliteModelHost } from '../model-host/sqlite-model-host'

interface ProviderRow {
  id: string
  name: string
  spec_id: string
  base_url: string
  api_key_ref: string | null
  models: string
  created_at: number
}

interface CatalogRow {
  connection_id: string
  definition_id: string
  headers_json?: string
  metadata_json?: string
  name: string
  protocol: string
  base_url: string
  secret_ref: string | null
  created_at: string
  model_id: string
  model_name: string
  capabilities_json: string
}

const catalogSpec = (protocol: string): ProviderConfig['specId'] => {
  if (protocol === 'vidu-cli') return 'vidu'
  if (protocol === 'dreamina-cli') return 'dreamina'
  if (protocol === 'minimax') return 'minimax'
  if (protocol === 'seedance') return 'seedance'
  if (protocol === 'toapis') return 'toapis'
  if (protocol === 'volcengine') return 'volc-speech'
  if (protocol === 'openrouter') return 'openrouter'
  return 'relay'
}

const operationModality: Record<string, GatewayModelInfo['modality'] | undefined> = {
  'text.generate': 'text', 'text.embed': 'text', 'image.generate': 'image', 'image.edit': 'image',
  'video.generate': 'video', 'speech.synthesize': 'audio', 'speech.transcribe': 'audio',
  'voice.clone': 'audio', 'voice.design': 'audio'
}

function catalogRows(onlyId?: string, includeUnverified = false): CatalogRow[] {
  return getDb().prepare(`SELECT c.id AS connection_id, m.id AS definition_id, c.name, c.protocol, c.base_url, c.secret_ref, c.created_at, c.headers_json, c.metadata_json,
      m.model_id, m.name AS model_name, m.capabilities_json
    FROM model_connections c LEFT JOIN model_definitions m ON m.connection_id = c.id
    WHERE c.enabled = 1 AND ((? = 1 AND m.id IS NULL) OR m.enabled = 1)
      AND (? IS NULL OR c.id = ?)
      AND (? = 1 OR EXISTS (SELECT 1 FROM model_validations v WHERE v.connection_id = c.id
        AND v.model_definition_id = m.id AND v.status = 'verified'))
    ORDER BY c.created_at ASC, m.name ASC`).all(Number(includeUnverified), onlyId ?? null, onlyId ?? null, Number(includeUnverified)) as CatalogRow[]
}

function catalogModels(row: CatalogRow): GatewayModelInfo[] {
  let capabilities: Array<{ operation?: string }> = []
  try { capabilities = JSON.parse(row.capabilities_json) as Array<{ operation?: string }> } catch { /* invalid rows stay invisible */ }
  const statuses = new Map((getDb().prepare(`SELECT operation, status FROM model_validations WHERE connection_id = ? AND model_definition_id = ?`).all(row.connection_id, row.definition_id) as Array<{ operation: string; status: string }>).map(v => [v.operation, v.status]))
  const cliEntry = cliMediaEntry(row.protocol, row.model_id)
  const byModality = new Map<GatewayModelInfo['modality'], string[]>()
  for (const capability of capabilities) {
    const operation = capability.operation
    if (!operation || (statuses.get(operation) !== 'verified' &&
        !(operation === 'text.generate' && statuses.get('chat:text') === 'verified'))) continue
    if (isCliMediaProtocol(row.protocol) && !cliEntry?.operations.some((op) => op === operation)) continue
    const modality = operationModality[operation]
    if (modality) byModality.set(modality, [...(byModality.get(modality) ?? []), operation])
  }
  const text = (capabilities as Capability[]).find(item => item.operation === 'text.generate')
  const controls = chatControls(text)
  const mediaVerified = (kind: 'image' | 'audio'): boolean =>
    text?.acceptedAssetKinds.includes(kind) === true &&
    (statuses.get(`chat:${kind}`) ?? statuses.get('text.generate')) === 'verified'
  return [...byModality.entries()].map(([modality, verifiedOperations]) => ({
    id: row.model_id, name: row.model_name, modality, operations: verifiedOperations,
    ...(modality === 'text' && text ? {
      declaredImageInput: text.acceptedAssetKinds.includes('image'),
      ...(mediaVerified('image') ? { verifiedImageInput: true as const } : {}),
      imageInput: mediaVerified('image'),
      audioInput: mediaVerified('audio')
    } : {}),
    ...(modality === 'text' && controls ? {
      contextLimit: controls.contextWindow,
      outputLimit: controls.maxOutputTokens,
      toolCalling: controls.toolCalling,
      reasoningEfforts: controls.reasoningEfforts.filter(effort => statuses.get(`chat:${effort}`) === 'verified')
    } : {})
  }))
}

/** 请求路径读取连接密钥：目标来源必须与持久化连接端点一致。 */
async function readConnectionSecret(connectionId: string, ref: string | null, currentBaseUrl: string, targetUrl: string): Promise<string> {
  if (isRelayImageBase(currentBaseUrl)) {
    if (!relayImageCredentialTarget(currentBaseUrl, targetUrl)) return ''
    if (!ref) return relayEnvSecret(currentBaseUrl, targetUrl) ?? ''
    if (!isEncryptedSecret(ref) && !parseVaultRef(ref)) return ''
  }
  if (!ref) return ''
  const targetOrigin = originOf(targetUrl)
  if (!targetOrigin || targetOrigin !== originOf(currentBaseUrl)) return ''
  const parsed = parseVaultRef(ref)
  if (parsed) {
    if (parsed.kind !== 'connection' || parsed.id !== connectionId) return ''
    const vault = getActiveVault()
    if (!vault) return ''
    try {
      return (await vault.readForRequest('connection', connectionId, targetUrl)) ?? ''
    } catch {
      return ''
    }
  }
  // Legacy enc:/plain:/裸值没有独立 origin 元数据；仅在同一持久化端点内兼容读取。
  return decryptSecret(ref)
}

/** 请求路径读取旧 providers 表密钥；目标来源必须与当前 base_url 一致。 */
async function readProviderSecret(id: string, ref: string | null, currentBaseUrl: string, targetUrl: string): Promise<string> {
  if (isRelayImageBase(currentBaseUrl)) {
    if (!relayImageCredentialTarget(currentBaseUrl, targetUrl)) return ''
    if (!ref) return relayEnvSecret(currentBaseUrl, targetUrl) ?? ''
    if (!isEncryptedSecret(ref) && !parseVaultRef(ref)) return ''
  }
  if (!ref) return ''
  const targetOrigin = originOf(targetUrl)
  if (!targetOrigin || targetOrigin !== originOf(currentBaseUrl)) return ''
  const parsed = parseVaultRef(ref)
  if (parsed) {
    if (parsed.kind !== 'provider' || parsed.id !== id) return ''
    const vault = getActiveVault()
    if (!vault) return ''
    try {
      return (await vault.readForRequest('provider', id, targetUrl)) ?? ''
    } catch {
      return ''
    }
  }
  return decryptSecret(ref)
}

function dreaminaFingerprint(metadata: string | undefined): string | undefined {
  if (!metadata) return
  try {
    const parsed = JSON.parse(metadata)?.dreaminaAccountFingerprint
    if (typeof parsed === 'string' && /^[a-f0-9]{64}$/.test(parsed)) return parsed
  } catch { /* Never execute an unbound or corrupt local account. */ }
  return undefined
}

/** An old node key may follow only its own migrated connection, never a similarly named model. */
async function migratedCliId(config: ProviderConfig): Promise<string | undefined> {
  if (!cliProtocolForSpec(config.specId) || !config.id.startsWith('legacy-')) return
  const legacyId = config.id.slice('legacy-'.length)
  const row = getDb().prepare(`SELECT * FROM providers WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM model_connections WHERE id = ?)`).get(legacyId, legacyId) as ProviderRow | undefined
  if (!row || row.spec_id !== config.specId) return
  if (config.specId === 'dreamina') return config.dreaminaAccountFingerprint ? legacyId : undefined
  if (!config.apiKey || config.baseURL !== row.base_url) return
  return await readProviderSecret(legacyId, row.api_key_ref, row.base_url, config.baseURL) === config.apiKey ? legacyId : undefined
}

const isExactToapisImageProvider = (provider: Pick<ProviderConfig, 'specId' | 'baseURL' | 'models'>): boolean =>
  isToapisImageBase(provider.baseURL) && provider.models.some(model =>
    model.modality === 'image' && isToapisImageModel(model.id) &&
    isToapisImageRoute(provider.specId, provider.baseURL, model.id))

/** Fixed-endpoint image models have locally saved providers and separately
 * verified catalog projections. Preserve the old project key only when they
 * still name the same endpoint, credential and managed definitions. Do not
 * relabel the entire ToAPIS connection (it may also contain other modalities). */
async function migratedImageProviderId(config: ProviderConfig): Promise<string | undefined> {
  const relay = config.specId === 'image-relay-999' && isRelayImageBase(config.baseURL)
  const toapis = isExactToapisImageProvider(config)
  if ((!relay && !toapis) || !config.id.startsWith('legacy-') || !config.apiKey) return
  // Legacy provider rows never stored routing headers. A changed catalog
  // workspace/tenant header can select another account even with the same key.
  if (toapis && Object.keys(config.headers ?? {}).length) return
  const legacyId = config.id.slice('legacy-'.length)
  if (!legacyId) return
  const row = getDb().prepare(`SELECT * FROM providers WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM model_connections WHERE id = ?)`).get(legacyId, legacyId) as ProviderRow | undefined
  if (!row || row.base_url !== config.baseURL ||
      !(relay ? ['relay', 'openai', 'image-relay-999'] : ['relay', 'openai', 'toapis']).includes(row.spec_id)) return
  const legacyModels = toConfig(row, '').models
  const definitions = getDb().prepare(`SELECT id, model_id FROM model_definitions WHERE connection_id = ?`)
    .all(config.id) as Array<{ id: string; model_id: string }>
  // A provider-wide alias must not expose model IDs which were never part of
  // the old provider, nor be established by a manually added definition.
  if (!config.models.length || !config.models.every(model =>
    legacyModels.some(old => old.id === model.id && old.modality === model.modality) &&
    definitions.some(def => def.model_id === model.id &&
      def.id === `legacy-${legacyId}-${model.id}`.replace(/[^a-zA-Z0-9_-]/g, '_')))) return
  const legacyKey = await readProviderSecret(legacyId, row.api_key_ref, row.base_url, config.baseURL)
  return legacyKey === config.apiKey ? legacyId : undefined
}

async function migratedProviderId(config: ProviderConfig): Promise<string | undefined> {
  return config.specId === 'image-relay-999' || isExactToapisImageProvider(config)
    ? migratedImageProviderId(config)
    : migratedCliId(config)
}

function catalogEntries(onlyId?: string, includeUnverified = false): Array<{ row: CatalogRow; config: ProviderConfig }> {
  const grouped = new Map<string, { row: CatalogRow; config: ProviderConfig }>()
  for (const row of catalogRows(onlyId, includeUnverified)) {
    const relayImage = isRelayImageBase(row.base_url)
    const models = (row.model_id ? catalogModels(row) : []).filter(model => !relayImage ||
      (isRelayImageModel(model.id) && model.modality === 'image' && model.operations?.includes('image.generate')))
      .map(model => relayImage ? { ...model, operations: ['image.generate'] } : model)
    if (!models.length && !includeUnverified) continue
    const current = grouped.get(row.connection_id)
    if (current) { current.config.models.push(...models); continue }
    const headers: Record<string, string> = row.headers_json ? JSON.parse(row.headers_json) : {}
    const fingerprint = row.protocol === 'dreamina-cli' ? dreaminaFingerprint(row.metadata_json) : undefined
    if (row.protocol === 'dreamina-cli' && !fingerprint && !includeUnverified) continue
    const config: ProviderConfig = {
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(fingerprint ? { dreaminaAccountFingerprint: fingerprint } : {}),
      id: row.connection_id, name: row.name, specId: relayImage ? 'image-relay-999' : catalogSpec(row.protocol), baseURL: row.base_url,
      apiKey: '',
      models, createdAt: Date.parse(row.created_at) || Date.now()
    }
    grouped.set(row.connection_id, { row, config })
  }
  return [...grouped.values()].map(({ row, config }) => ({
    row,
    config: {
      ...config,
      models: config.models.filter((m, i, list) => list.findIndex((x) => x.id === m.id && x.modality === m.modality) === i)
    }
  }))
}

const protocolFor = (specId: ProviderConfig['specId']): Connection['protocol'] => {
  const cli = cliProtocolForSpec(specId)
  if (cli) return cli
  if (specId === 'minimax') return 'minimax'
  if (specId === 'seedance') return 'seedance'
  if (specId === 'toapis') return 'toapis'
  if (specId === 'volc-speech') return 'volcengine'
  if (specId === 'openrouter') return 'openrouter'
  return 'openai-compatible'
}

/** Only the exact migrated account can supply proof for a saved HTTP provider. */
export async function resolveChatCatalogId(id: string, modelId: string): Promise<string> {
  const row = getDb().prepare(`SELECT * FROM providers WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM model_connections WHERE id = ?)`).get(id, id) as ProviderRow | undefined
  if (!row || cliProtocolForSpec(row.spec_id as ProviderConfig['specId'])) return id
  const target = 'legacy-' + id
  const connection = getDb().prepare('SELECT protocol, base_url, secret_ref, headers_json FROM model_connections WHERE id = ? AND enabled = 1')
    .get(target) as { protocol: string; base_url: string; secret_ref: string | null; headers_json: string } | undefined
  if (!connection || connection.base_url !== row.base_url ||
      connection.protocol !== protocolFor(row.spec_id as ProviderConfig['specId'])) return id
  // The legacy HTTP transport sends no custom headers. A catalog connection
  // with custom headers can route to a different deployment on the same URL.
  try {
    const headers = JSON.parse(connection.headers_json) as unknown
    if (!headers || typeof headers !== 'object' || Array.isArray(headers) || Object.keys(headers).length) return id
  } catch {
    return id
  }
  const managedId = (target + '-' + modelId).replace(/[^a-zA-Z0-9_-]/g, '_')
  const definition = new SqliteModelHost(getDb()).listModels(target).find(model => model.modelId === modelId)
  if (!definition?.enabled || definition.id !== managedId) return id
  const key = await readProviderSecret(id, row.api_key_ref, row.base_url, row.base_url)
  if (!key || key !== await readConnectionSecret(target, connection.secret_ref, row.base_url, row.base_url)) return id
  return target
}

/** Locate a saved provider's own mirror when opening validation. Never guess a target
 * from a display name or cross account boundaries by following a key prefix alone. */
export async function resolveLegacyValidationConnectionId(providerId: string, modelId: string): Promise<string | undefined> {
  const id = await resolveChatCatalogId(providerId, modelId)
  if (id !== providerId) return id
  const row = getDb().prepare('SELECT * FROM providers WHERE id=? AND NOT EXISTS (SELECT 1 FROM model_connections WHERE id=?)').get(providerId, providerId) as ProviderRow | undefined
  if (!row || !cliProtocolForSpec(row.spec_id as ProviderConfig['specId'])) return
  const target = 'legacy-' + providerId
  const config = await getCliProviderForProbe(target)
  return config && (await migratedCliId(config)) === providerId ? target : undefined
}

async function catalogConfigs(onlyId?: string, targetUrl?: string): Promise<ProviderConfig[]> {
  const configs: ProviderConfig[] = []
  for (const { row, config } of catalogEntries(onlyId)) {
    if (row.protocol !== 'dreamina-cli')
      config.apiKey = await readConnectionSecret(config.id, row.secret_ref, config.baseURL, targetUrl ?? config.baseURL)
    const migrated = await migratedProviderId(config)
    if (migrated) config.legacyProviderId = migrated
    configs.push(config)
  }
  return configs
}

async function catalogSettingsSummaries(): Promise<ProviderSummary[]> {
  const summaries: ProviderSummary[] = []
  for (const { row, config } of catalogEntries(undefined, true)) {
    const ref = parseVaultRef(row.secret_ref)
    const needsViduIdentity = config.specId === 'vidu' && config.id.startsWith('legacy-')
    const needsToapisIdentity = isExactToapisImageProvider(config) && config.id.startsWith('legacy-')
    // The settings list needs credential presence, not the decrypted value.
    // A migrated Vidu alias still requires exact token equality to keep accounts separate.
    if (config.specId === 'image-relay-999' || (row.protocol !== 'dreamina-cli' && (!ref || needsViduIdentity || needsToapisIdentity))) {
      config.apiKey = await readConnectionSecret(config.id, row.secret_ref, config.baseURL, config.baseURL)
    }
    const migrated = await migratedProviderId(config)
    if (migrated) config.legacyProviderId = migrated
    const summary = { ...catalogToSummary(config), catalogManaged: true }
    if (config.specId !== 'image-relay-999' && ref?.kind === 'connection' && ref.id === config.id && !needsViduIdentity && !needsToapisIdentity && row.protocol !== 'dreamina-cli') {
      const meta = getActiveVault()?.getMeta('connection', config.id)
      summary.hasApiKey = Boolean(meta && meta.origin === originOf(config.baseURL))
    }
    summaries.push(summary)
  }
  return summaries
}

/** For user-initiated, read-only CLI probes only. Never used to resolve an executable model. */
export async function getCliProviderForProbe(id: string): Promise<ProviderConfig | null> {
  const row = getDb().prepare(`SELECT id, name, protocol, base_url, enabled, created_at, metadata_json
    FROM model_connections WHERE id=?`).get(id) as {
      id: string; name: string; protocol: string; base_url: string; enabled: number
      created_at: string; metadata_json: string
    } | undefined
  if (!row) {
    const legacy = await getProvider(id)
    return legacy && cliProtocolForSpec(legacy.specId) ? legacy : null
  }
  if (!row.enabled || !isCliMediaProtocol(row.protocol)) return null
  const fingerprint = row.protocol === 'dreamina-cli' ? dreaminaFingerprint(row.metadata_json) : undefined
  const host = new SqliteModelHost(getDb())
  return {
    id, name: row.name, specId: catalogSpec(row.protocol), baseURL: row.base_url,
    apiKey: row.protocol === 'vidu-cli' ? await host.readSecretForRequest(id, row.base_url) ?? '' : '',
    ...(fingerprint ? { dreaminaAccountFingerprint: fingerprint } : {}),
    models: [], createdAt: Date.parse(row.created_at)
  }
}

export interface LegacyCatalogEntry {
  legacyProviderId: string
  modelId: string
  connectionId: string
  modelDefinitionId: string
  capabilities: Capability[]
}

/**
 * 旧供应商面板曾直接写 providers 表，而当前节点运行要求模型能力通过真实验证。
 * 把旧配置同步到目录连接供用户验证；保留旧记录，配置或模型清单变化时清掉过期验证，
 * 绝不把“已保存”冒充为“已验证”。已有目录连接的凭据由目录管理，只有明确通过
 * 旧设置或导入为对应连接提交新密钥时才允许替换。显式保存可为同一迁移连接补齐空引用。
 */
export async function bootstrapLegacyProvidersToCatalog(
  host: SqliteModelHost,
  explicitCredentialProviderIds: ReadonlySet<string> = new Set(),
  savedProviderId?: string
): Promise<LegacyCatalogEntry[]> {
  const operationsFor = (provider: ProviderConfig, model: GatewayModelInfo): ModelOperation[] => {
    const cli = cliProtocolForSpec(provider.specId)
    if (cli) return [...(cliMediaEntry(cli, model.id)?.operations ?? [])]
    if (model.modality === 'text') return ['text.generate']
    // ToAPIS gpt-image-2 的生产驱动使用同一异步任务接口完成图生图；将两个能力
    // 一起登记，但 image.edit 仍须独立真实验收后才能被功能键绑定。
    if (model.modality === 'image')
      return isToapisImageRoute(provider.specId, provider.baseURL, model.id)
        ? ['image.generate', 'image.edit'] : ['image.generate']
    if (model.modality === 'audio') {
      return provider.specId === 'minimax'
        ? ['speech.synthesize', 'voice.design', 'voice.clone']
        : ['speech.synthesize']
    }
    if (model.modality === 'video') return ['video.generate']
    return []
  }
  const capabilitiesFor = (operations: ModelOperation[]): Capability[] =>
    operations.map((operation) => ({
      operation,
      asynchronous: ['video.generate', 'voice.clone', 'voice.design'].includes(operation),
      streaming: operation === 'text.generate',
      acceptedAssetKinds: [],
      producedAssetKinds: [],
      controls: {}
    }))

  const entries: LegacyCatalogEntry[] = []
  const legacyRows = getDb()
    .prepare('SELECT * FROM providers ORDER BY created_at ASC')
    .all() as ProviderRow[]
  for (const row of legacyRows) {
    const provider = toConfig(row, await readProviderSecret(row.id, row.api_key_ref, row.base_url, row.base_url))
    if (!provider.apiKey && provider.specId !== 'dreamina') continue
    const connectionId = `legacy-${provider.id}`
    const protocol = protocolFor(provider.specId)
    const cli = isCliMediaProtocol(protocol)
    const baseUrl = protocol === 'dreamina-cli' ? DREAMINA_CATALOG_ORIGIN : provider.baseURL
    if (protocol === 'vidu-cli') {
      // Do not migrate a token to an assumed origin or block startup on an invalid legacy draft.
      try { validateViduBaseURL(baseUrl) } catch { continue }
    }
    if (cli) provider.models = provider.models.flatMap((model) => {
      const entry = cliMediaEntry(protocol, model.id)
      return entry ? [{ ...model, id: entry.id, modality: entry.modality }] : []
    })
    const currentConnection = getDb()
      .prepare('SELECT protocol, base_url, secret_ref, headers_json, enabled FROM model_connections WHERE id = ?')
      .get(connectionId) as
      | { protocol: Connection['protocol']; base_url: string; secret_ref: string | null; headers_json: string; enabled: number }
      | undefined
    // Never overwrite a manually configured CLI connection from an unrelated
    // old provider, nor transfer an API secret into a local OAuth session.
    if (currentConnection && currentConnection.protocol !== protocol &&
        (cli || isCliMediaProtocol(currentConnection.protocol))) continue
    const endpointChanged = Boolean(currentConnection && currentConnection.base_url !== baseUrl)
    const secretChanged = protocol !== 'dreamina-cli' && (
      !currentConnection || (await readConnectionSecret(connectionId, currentConnection.secret_ref, currentConnection.base_url, currentConnection.base_url)) !== provider.apiKey
    )
    const currentModels = host.listModels(connectionId)
    const nextModelIds = new Set(provider.models.map((model) => model.id))
    // Explicit catalog additions are not owned by the compatibility panel. A
    // restart must not delete them or reset sibling model verifications.
    const managedModelId = (id: string): string => `legacy-${provider.id}-${id}`.replace(/[^a-zA-Z0-9_-]/g, '_')
    const managedModels = currentModels.filter(model => model.id === managedModelId(model.modelId))
    // An explicit save may fill a missing credential on its own migrated HTTP
    // connection. Existing credentials, disabled links and custom routes stay
    // under catalog control.
    const restoreMissingCredential =
      savedProviderId === provider.id && !cli && !isRelayImageBase(baseUrl) &&
      currentConnection?.secret_ref === null && currentConnection.enabled === 1 &&
      currentConnection.protocol === protocol && !endpointChanged &&
      currentConnection.headers_json === '{}' &&
      managedModels.length > 0 && managedModels.length === currentModels.length
    if (currentConnection && (endpointChanged || secretChanged) &&
        !explicitCredentialProviderIds.has(provider.id) && !restoreMissingCredential) continue
    const currentModelIds = new Set(managedModels.map((model) => model.modelId))
    const modelListChanged =
      currentModelIds.size !== nextModelIds.size ||
      [...currentModelIds].some((modelId) => !nextModelIds.has(modelId))
    const changedCapabilityModelIds = new Set(
      provider.models.flatMap((model) => {
        const current = currentModels.find((candidate) => candidate.modelId === model.id)
        if (!current) return []
        const currentOperations = current.capabilities.map((capability) => capability.operation).sort()
        const nextOperations = operationsFor(provider, model).sort()
        return currentOperations.join(',') === nextOperations.join(',') ? [] : [model.id]
      })
    )
    const connectionChanged =
      Boolean(currentConnection) &&
      (currentConnection!.protocol !== protocol ||
        endpointChanged ||
        secretChanged ||
        (!cli && (modelListChanged || changedCapabilityModelIds.size > 0)))
    if (connectionChanged) {
      getDb().prepare('DELETE FROM model_feature_bindings WHERE connection_id = ?').run(connectionId)
      getDb().prepare('DELETE FROM model_validations WHERE connection_id = ?').run(connectionId)
    }
    if (!cli || !currentConnection || connectionChanged) await host.saveConnection({
      id: connectionId,
      name: provider.name,
      protocol,
      baseUrl,
      ...((secretChanged || (protocol === 'vidu-cli' && endpointChanged)) &&
        (!isRelayImageBase(baseUrl) || row.api_key_ref) ? { apiKey: provider.apiKey } : {})
    })
    for (const model of managedModels) {
      if (!nextModelIds.has(model.modelId) || (!cli && changedCapabilityModelIds.has(model.modelId))) {
        host.deleteModel(model.id)
      }
    }
    for (const model of provider.models) {
      const operations = operationsFor(provider, model)
      if (!operations.length) continue
      const previous = currentModels.find(item => item.modelId === model.id)
      const modelDefinitionId = previous?.id ?? managedModelId(model.id)
      const entry = cliMediaEntry(protocol, model.id)
      const configured = model.chatSettings
      const capabilities = (entry ? cliMediaCapabilities(entry) : capabilitiesFor(operations)).map(capability => {
        const old = previous?.capabilities.find(item => item.operation === capability.operation)
        if (capability.operation === 'text.generate' && configured) {
          return {
            ...capability,
            streaming: configured.streaming,
            acceptedAssetKinds: [
              ...(configured.imageInput ? ['image' as const] : []),
              ...(configured.audioInput ? ['audio' as const] : [])
            ],
            controls: { ...old?.controls, chat: configured.controls as unknown as Capability['controls'][string] }
          }
        }
        return old ?? capability
      })
      const wasDeleted = !cli && changedCapabilityModelIds.has(model.id)
      const name = cli ? previous?.name || model.name || entry?.name || model.id : model.name || model.id
      if (!previous || wasDeleted || previous.name !== name ||
          JSON.stringify(previous.capabilities) !== JSON.stringify(capabilities)) {
        host.saveModel({
          id: modelDefinitionId, connectionId, modelId: model.id, name,
          ...(previous ? { enabled: previous.enabled, metadata: previous.metadata } : {}),
          capabilities
        })
      }
      entries.push({
        legacyProviderId: provider.id,
        modelId: model.id,
        connectionId,
        modelDefinitionId,
        capabilities
      })
    }
  }
  return entries
}

function normalizeModel(v: unknown): GatewayModelInfo | null {
  if (typeof v === 'string') return { id: v, modality: 'text' }
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>
    if (typeof o.id !== 'string' || !o.id.trim()) return null
    const modality =
      o.modality === 'image' || o.modality === 'video' || o.modality === 'audio'
        ? o.modality
        : 'text'
    return {
      id: o.id.trim(),
      name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : undefined,
      modality,
      contextLimit: typeof o.contextLimit === 'number' ? o.contextLimit : undefined,
      outputLimit: typeof o.outputLimit === 'number' ? o.outputLimit : undefined,
      ...(o.chatSettings !== undefined && modality === 'text' ? { chatSettings: ChatModelSettingsSchema.parse(o.chatSettings) } : {})
    }
  }
  return null
}

function toConfig(row: ProviderRow, decryptedApiKey: string): ProviderConfig {
  let models: unknown = []
  try {
    models = JSON.parse(row.models || '[]')
  } catch {
    // 损坏数据按空处理
  }
  const list = Array.isArray(models)
    ? models.map(normalizeModel).filter((m): m is GatewayModelInfo => m !== null)
    : []
  return {
    id: row.id,
    name: row.name,
    specId: isRelayImageBase(row.base_url) ? 'image-relay-999' : row.spec_id as ProviderConfig['specId'],
    baseURL: row.base_url,
    apiKey: decryptedApiKey,
    models: isRelayImageBase(row.base_url)
      ? list.filter(model => isRelayImageModel(model.id)).map(model => ({ ...model, modality: 'image' as const }))
      : list,
    createdAt: row.created_at
  }
}

function toSummary(row: ProviderRow): ProviderSummary {
  let models: unknown = []
  try {
    models = JSON.parse(row.models || '[]')
  } catch {
    // 损坏数据按空处理
  }
  // 密文存在不等于当前桌面环境能解密。若 DPAPI/安全存储上下文已变化，仍把它
  // 显示为"已保存"会让用户选中模型后只得到一条无 Key 的失败请求。
  //
  // P2 起密钥写在**设备绑定 vault** 里，`api_key_ref` 是 `vault:provider:<id>` 指针，
  // 不是可解密文——只用 decryptSecret 判断会把"有密钥"误报成 false。
  // 因此：vault 指针只要格式合法就视为已保存（是否真能读取由 getProvider/请求时校验）。
  const relay = isRelayImageBase(row.base_url)
  const decrypted = relay
    ? (isEncryptedSecret(row.api_key_ref) ? decryptSecret(row.api_key_ref) : '')
    : decryptSecret(row.api_key_ref)
  return {
    id: row.id,
    name: row.name,
    specId: row.spec_id as ProviderSummary['specId'],
    baseURL: row.base_url,
    models: Array.isArray(models)
      ? models.map(normalizeModel).filter((model): model is GatewayModelInfo => model !== null)
          .flatMap(model => relay
            ? (isRelayImageModel(model.id) ? [{ ...model, modality: 'image' as const }] : [])
            : [model])
      : [],
    createdAt: row.created_at,
    hasApiKey: parseVaultRef(row.api_key_ref) !== null || Boolean(decrypted) ||
      (relay && !row.api_key_ref && Boolean(relayEnvSecret(row.base_url, row.base_url))),
    // vault 指针在同步路径里解不开，预览交给 listProviders/catalog 异步路径补；
    // 旧明文行仍能给出可辨认的首尾片段。
    ...(!relay && apiKeyPreview(decrypted) ? { apiKeyPreview: apiKeyPreview(decrypted) } : {})
  }
}

/** 目录连接（已验证）→ 渲染层摘要；vault 里的密钥只能在这里异步解出预览。 */
function catalogToSummary(p: ProviderConfig): ProviderSummary {
  const preview = p.specId === 'image-relay-999' ? undefined : apiKeyPreview(p.apiKey)
  return {
    id: p.id,
    ...(p.legacyProviderId ? { legacyProviderId: p.legacyProviderId } : {}),
    name: p.name,
    specId: p.specId,
    baseURL: p.baseURL,
    models: p.models,
    createdAt: p.createdAt,
    hasApiKey: Boolean(p.apiKey),
    ...(preview ? { apiKeyPreview: preview } : {})
  }
}

/** Renderer-facing settings summary; legacy data remains visible but is never node-executable. */
export async function listProviders(options?: { metadataOnly?: boolean }): Promise<ProviderSummary[]> {
  const rows = getDb()
    .prepare('SELECT * FROM providers ORDER BY created_at ASC')
    .all() as ProviderRow[]
  const legacy = rows.map(toSummary)
  const catalog = options?.metadataOnly
    ? await catalogSettingsSummaries()
    : (await catalogConfigs()).map(catalogToSummary)
  // A model name is not a connection identity. Suppress only the matching
  // migration created by bootstrapLegacyProvidersToCatalog, never another account.
  const migrated = new Map(catalog.map((provider) => [provider.id, provider]))
  // The settings page can display the original editable account once, but the
  // same IPC envelope is also used by canvas bindings and stored canonical node
  // keys. Retain runnable definitions; never attach their proofs by name alone.
  for (const provider of legacy) {
    if (cliProtocolForSpec(provider.specId) || isRelayImageBase(provider.baseURL) || isExactToapisImageProvider(provider)) continue
    const target = migrated.get('legacy-' + provider.id)
    if (!target) continue
    const definitions = new SqliteModelHost(getDb()).listModels(target.id)
    const proven = new Set<string>()
    for (const model of provider.models) {
      const definition = definitions.find(item => item.modelId === model.id && item.enabled)
      if (!definition) continue
      const vision = model.modality === 'text' && hasVerifiedChatInput(definition,'image')
      const audio = model.modality === 'text' && hasVerifiedChatInput(definition,'audio')
      const runnable = target.models.some(item => item.id === model.id && item.modality === model.modality)
      if ((!runnable && !vision && !audio) || await resolveChatCatalogId(provider.id,model.id) !== target.id) continue
      if (runnable) proven.add(model.modality+'::'+model.id)
      // A separately verified image input must survive even before plain text passes;
      // do not upgrade the whole text operation or add an invented binding.
      if (vision) { model.imageInput = true; model.verifiedImageInput = true; model.declaredImageInput = true }
      if (audio) model.audioInput = true
    }
    if (target.models.length && target.models.every(item => proven.has(item.modality+'::'+item.id)))
      target.legacyProviderId = provider.id
  }
  const remainingLegacy = legacy
    .map((provider) => {
      const target = migrated.get(`legacy-${provider.id}`)
      if (!target) return provider
      const sameRelay = isRelayImageBase(provider.baseURL) && isRelayImageBase(target.baseURL)
      const sameToapis = isExactToapisImageProvider(provider) && isExactToapisImageProvider(target)
      if (target.specId !== provider.specId && !sameRelay && !sameToapis) return provider
      if (sameRelay || sameToapis) {
        // A partially verified legacy settings row is still editable. Keep its
        // entire model list so a later save cannot delete verified siblings.
        // If endpoint/account/definition identity cannot be proven, never hide
        // this old connection merely because the catalog has a similar model.
        if (target.legacyProviderId !== provider.id) return provider
        const allMigrated = provider.models.every(model => target.models.some(entry =>
          entry.id === model.id && entry.modality === model.modality))
        return allMigrated ? { ...provider, models: [] } : provider
      }
      if (cliProtocolForSpec(provider.specId)) {
        // Never return a partial editable CLI draft. Saving just the unverified
        // remainder would remove the already-verified siblings on migration.
        if (target.legacyProviderId !== provider.id) return provider
        const allMigrated = provider.models.every((model) => target.models.some((item) => item.id === model.id))
        return allMigrated ? { ...provider, models: [] } : provider
      }
      return provider
    })
    .filter((provider) => provider.models.length > 0)
  const editableLegacy = new Map(remainingLegacy
    .filter(provider => !cliProtocolForSpec(provider.specId))
    .map(provider => [`legacy-${provider.id}`, provider]))
  return [...catalog.filter(provider => {
    const legacy = editableLegacy.get(provider.id)
    // An already verified canonical media ID may still be selected by saved projects.
    if (isRelayImageBase(provider.baseURL) || isExactToapisImageProvider(provider))
      return provider.models.length > 0 || !legacy
    return !legacy || provider.models.length > 0
  }), ...remainingLegacy]
}

/** The sole source used by canvas node selectors and executors. */
export async function listVerifiedProviders(): Promise<ProviderSummary[]> {
  return (await catalogConfigs()).map(catalogToSummary)
}

export async function getProvider(id: string, targetUrl?: string): Promise<ProviderConfig | null> {
  // 节点只允许使用已验证目录中的模型，运行时必须取同一连接的 URL 和密钥。
  // 旧 providers 表可能碰巧有同 ID 的残留行，不能让它覆盖目录连接。
  const catalog = (await catalogConfigs(id, targetUrl)).find((provider) => provider.id === id)
  if (catalog) return catalog
  const reserved = getDb().prepare('SELECT id AS catalog_id FROM model_connections WHERE id = ?').get(id) as { catalog_id: string } | undefined
  if (reserved?.catalog_id === id) return null
  const row = getDb().prepare('SELECT * FROM providers WHERE id = ?').get(id) as
    ProviderRow | undefined
  if (!row) return null
  const ref = row.api_key_ref
  const apiKey = await readProviderSecret(id, ref, row.base_url, targetUrl ?? row.base_url)
  return toConfig(row, apiKey)
}

export async function saveProvider(input: SaveProviderInput): Promise<ProviderSummary> {
  const protocol = cliProtocolForSpec(input.specId)
  const models = input.models.map(normalizeModel).filter((m): m is GatewayModelInfo => m !== null).map((model) => {
    if (!protocol) return model
    const entry = cliMediaEntry(protocol, model.id)
    if (!entry) throw new Error('本机 CLI 不支持该模型，请从模型目录选择')
    return { ...model, id: entry.id, name: model.name || entry.name, modality: entry.modality }
  })
  if (protocol && new Set(models.map((model) => model.id)).size !== models.length)
    throw new Error('同一 CLI 连接中不能重复添加相同模型')
  const id = input.id ?? nanoid(10)
  const baseURL = input.baseURL.trim().replace(/\/+$/, '')
  const apiKey = input.apiKey?.trim() ?? ''
  const relay = isRelayImageBase(baseURL)
  if (relay && (!['relay', 'openai', 'image-relay-999'].includes(input.specId) ||
      !models.length || models.some(model => !isRelayImageModel(model.id) || model.modality !== 'image') ||
      models.length !== input.models.length || new Set(models.map(model => model.id)).size !== models.length))
    throw new Error('此图片接口只支持五款文生图模型；请选择图片模态与兼容协议')
  if (protocol === 'vidu-cli') validateViduBaseURL(baseURL)
  if (protocol === 'dreamina-cli' && (apiKey || (baseURL && baseURL !== DREAMINA_CATALOG_ORIGIN)))
    throw new Error('即梦使用本机 CLI 登录态，不接受自定义地址或 API Key')
  if (input.id && (getDb().prepare('SELECT id AS catalog_id FROM model_connections WHERE id=?').get(input.id) as { catalog_id?: string } | undefined)?.catalog_id === input.id)
    throw new Error('该连接由模型目录管理，请在模型供应商面板中打开该连接并编辑')
  const existingRow = input.id
    ? (getDb().prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined)
    : undefined
  const existingOrigin = existingRow ? originOf(existingRow.base_url) : null
  const nextOrigin = originOf(baseURL)
  const endpointChanged = Boolean(existingRow && (
    existingRow.spec_id !== input.specId ||
    existingOrigin !== nextOrigin ||
    isRelayImageBase(existingRow.base_url) !== isRelayImageBase(baseURL) ||
    (existingOrigin === null && existingRow.base_url !== baseURL)
  ))
  if (existingRow?.api_key_ref && endpointChanged && !apiKey) {
    throw new Error('供应商端点已变化，必须重新输入 API Key；旧密钥不能复用到新端点')
  }
  const existing = input.id ? await getProvider(input.id) : null
  // 本机 CLI 通道（即梦）没有 API Key：凭据是机器上的 OAuth 登录态，不是密钥列。
  if (driverForSpec(input.specId) !== 'local-cli' && !apiKey && !existing &&
      !(relay && relayEnvSecret(baseURL, baseURL)))
    throw new Error('新建供应商必须提供 API Key')

  // P2 起新 key 写入设备绑定 vault（来源绑定该供应商 baseURL），引用列存 vault: 指针。
  // 未提交新 key 时只有端点事实未变才保留原 api_key_ref。
  let apiKeyRef: string | null
  if (apiKey) {
    const vault = getActiveVault()
    if (vault) {
      await vault.writeSecret({
        kind: 'provider',
        id,
        origin: originOf(baseURL) ?? 'unknown',
        source: 'local',
        scope: 'app.run',
        plain: apiKey
      })
      apiKeyRef = vaultRef('provider', id)
    } else {
      apiKeyRef = relay ? encryptRelayImageSecret(apiKey) : encryptSecret(apiKey)
    }
  } else {
    apiKeyRef = existingRow ? existingRow.api_key_ref : null
  }

  const row: ProviderRow = {
    id,
    name: input.name.trim(),
    spec_id: input.specId,
    base_url: baseURL,
    api_key_ref: apiKeyRef,
    models: JSON.stringify(models),
    created_at: existing?.createdAt ?? Date.now()
  }
  getDb()
    .prepare(
      `INSERT INTO providers (id, name, spec_id, base_url, api_key_ref, models, created_at)
       VALUES (@id, @name, @spec_id, @base_url, @api_key_ref, @models, @created_at)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, spec_id = excluded.spec_id, base_url = excluded.base_url,
         api_key_ref = excluded.api_key_ref, models = excluded.models`
    )
    .run(row)
  const saved = getDb().prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow
  const preview = relay ? undefined : apiKeyPreview(apiKey || existing?.apiKey)
  const summary: ProviderSummary = {
    ...toSummary(saved),
    ...(preview ? { apiKeyPreview: preview } : {})
  }
  await bootstrapLegacyProvidersToCatalog(
    new SqliteModelHost(getDb()),
    apiKey ? new Set([id]) : undefined,
    id
  )
  return summary
}

export async function deleteProvider(id: string): Promise<boolean> {
  const res = getDb().prepare('DELETE FROM providers WHERE id = ?').run(id)
  if (!res.changes) return false
  new SqliteModelHost(getDb()).deleteConnection(`legacy-${id}`)
  const vault = getActiveVault()
  if (vault) {
    await vault.deleteSecret('provider', id)
    await vault.deleteSecret('connection', `legacy-${id}`)
  }
  return res.changes > 0
}

/**
 * safeStorage 上线前写入的 Key 是裸明文（或 plain: 降级串），它们至今明文躺在 app.db 里。
 * 启动时把这些行重新加密成 enc:；本机暂无加密能力时一行都不写——写成 plain: 不是升级，
 * 只是把「也许还能读」换成「一定更糟」。
 */
export function upgradeLegacyApiKeys(): number {
  if (!encryptionAvailable()) return 0
  const db = getDb()
  const rows = db.prepare('SELECT id, api_key_ref FROM providers').all() as Array<{
    id: string
    api_key_ref: string | null
  }>
  let upgraded = 0
  for (const row of rows) {
    const stored = row.api_key_ref
    if (!stored || isEncryptedSecret(stored)) continue
    const cipher = encryptSecret(decryptSecret(stored))
    if (!isEncryptedSecret(cipher)) continue
    db.prepare('UPDATE providers SET api_key_ref = ? WHERE id = ?').run(cipher, row.id)
    upgraded++
  }
  return upgraded
}
