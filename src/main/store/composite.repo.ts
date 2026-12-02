import type { CompositeManifest } from '../../shared/composite/manifest'
import type {
  CompositeCapabilitySummary,
  CompositeDraftRecord,
  CompositeVersionRecord
} from '../../shared/composite/types'
import { compositeContentHash, parseCompositeManifest } from '../../shared/composite/manifest'
import { validateCompositePublication } from '../../shared/composite/validate'
import { planCompositeUpgrade } from '../../shared/composite/upgrade'
import { CompositePublishError, compositeErrorCode } from '../../shared/composite/errors'
import { newSpanId, newTraceId } from '../../shared/observability'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { getDb } from './db'

interface CapabilityRow {
  id: string
  name: string
  description: string
  tags: string
  latest_version: string | null
  archived: number
  created_at: number
  updated_at: number
}

interface VersionRow {
  capability_id: string
  version: string
  manifest: string
  content_hash: string
  published_at: number
}

interface DraftRow {
  capability_id: string
  manifest: string
  revision: number
  updated_at: number
}

function rowToSummary(row: CapabilityRow): CompositeCapabilitySummary {
  let tags: string[] = []
  try {
    const parsed = JSON.parse(row.tags) as unknown
    if (Array.isArray(parsed)) tags = parsed.filter((tag): tag is string => typeof tag === 'string')
  } catch {
    // 损坏的 tags 不阻塞发现；按无标签处理。
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tags,
    latestVersion: row.latest_version,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToVersion(row: VersionRow): CompositeVersionRecord {
  return {
    capabilityId: row.capability_id,
    version: row.version,
    manifest: JSON.parse(row.manifest) as CompositeManifest,
    contentHash: row.content_hash,
    publishedAt: row.published_at
  }
}

function rowToDraft(row: DraftRow): CompositeDraftRecord {
  return {
    capabilityId: row.capability_id,
    manifest: JSON.parse(row.manifest) as CompositeManifest,
    revision: row.revision,
    updatedAt: row.updated_at
  }
}

function assertPublishManifest(value: unknown): CompositeManifest {
  // 已发布版本可同步读取，用于嵌套依赖环/深度/展开预算校验。
  const getCapability = (capabilityId: string, version: string): CompositeManifest | null => {
    const row = getDb()
      .prepare('SELECT manifest FROM composite_versions WHERE capability_id = ? AND version = ?')
      .get(capabilityId, version) as { manifest: string } | undefined
    if (!row) return null
    try {
      return JSON.parse(row.manifest) as CompositeManifest
    } catch {
      return null
    }
  }
  const result = validateCompositePublication(value, {
    getCapability,
    hasCapability: (capabilityId, version) => getCapability(capabilityId, version) !== null
  })
  if (!result.ok) {
    throw new CompositePublishError(
      'PUBLISH_INVALID',
      `组合契约无效：${result.issues.map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`).join('；')}`,
      {
        issues: result.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message
        }))
      }
    )
  }
  return value as CompositeManifest
}

function assertManifest(value: unknown): CompositeManifest {
  const result = parseCompositeManifest(value)
  if (!result.ok) {
    throw new Error(
      `组合契约无效：${result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('；')}`
    )
  }
  return result.manifest
}

function compareSemver(left: string, right: string): number {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function upsertCapabilityRow(manifest: CompositeManifest, now: number): void {
  const existing = getDb()
    .prepare('SELECT * FROM composite_capabilities WHERE id = ?')
    .get(manifest.capabilityId) as CapabilityRow | undefined
  const tags = JSON.stringify(manifest.tags ?? [])
  if (!existing) {
    getDb()
      .prepare(
        `INSERT INTO composite_capabilities (id, name, description, tags, latest_version, archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 0, ?, ?)`
      )
      .run(
        manifest.capabilityId,
        manifest.name,
        manifest.description ?? '',
        tags,
        now,
        now
      )
    return
  }
  getDb()
    .prepare(
      `UPDATE composite_capabilities SET name = ?, description = ?, tags = ?, updated_at = ? WHERE id = ?`
    )
    .run(manifest.name, manifest.description ?? '', tags, now, manifest.capabilityId)
}

/** 保存草稿：同 capabilityId 覆盖，revision 自增；expectedRevision 用于并发保护。 */
export async function saveCompositeDraft(
  manifestInput: unknown,
  expectedRevision?: number
): Promise<CompositeDraftRecord> {
  const manifest = assertManifest(manifestInput)
  const now = Date.now()
  const db = getDb()
  const existing = db
    .prepare('SELECT * FROM composite_drafts WHERE capability_id = ?')
    .get(manifest.capabilityId) as DraftRow | undefined
  const currentRevision = existing?.revision ?? 0
  if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
    emitGatewayEvent(
      'composite.draft.save_failed',
      '节点流草稿修订冲突，保留原草稿',
      { traceId: newTraceId(), spanId: newSpanId() },
      {
        phase: 'repository',
        attributes: {
          code: 'DRAFT_REVISION_CONFLICT',
          capabilityId: manifest.capabilityId,
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        }
      }
    )
    throw new CompositePublishError(
      'DRAFT_REVISION_CONFLICT',
      `草稿修订冲突：期望 ${expectedRevision}，当前 ${currentRevision}`,
      {
        capabilityId: manifest.capabilityId,
        expectedRevision,
        currentRevision
      }
    )
  }
  const revision = currentRevision + 1
  upsertCapabilityRow(manifest, now)
  db.prepare(
    `INSERT INTO composite_drafts (capability_id, manifest, revision, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(capability_id) DO UPDATE SET
       manifest = excluded.manifest, revision = excluded.revision, updated_at = excluded.updated_at`
  ).run(manifest.capabilityId, JSON.stringify(manifest), revision, now)
  emitGatewayEvent(
    'composite.draft.saved',
    '节点流草稿已保存',
    { traceId: newTraceId(), spanId: newSpanId() },
    {
      phase: 'repository',
      attributes: {
        capabilityId: manifest.capabilityId,
        revision,
        ...(expectedRevision === undefined ? {} : { expectedRevision })
      }
    }
  )
  return {
    capabilityId: manifest.capabilityId,
    manifest,
    revision,
    updatedAt: now
  }
}

export function getCompositeDraft(capabilityId: string): CompositeDraftRecord | null {
  const row = getDb()
    .prepare('SELECT * FROM composite_drafts WHERE capability_id = ?')
    .get(capabilityId) as DraftRow | undefined
  return row ? rowToDraft(row) : null
}

export function deleteCompositeDraft(capabilityId: string): boolean {
  return (
    getDb().prepare('DELETE FROM composite_drafts WHERE capability_id = ?').run(capabilityId).changes > 0
  )
}

export interface CompositePublishOptions {
  publishedBy?: string
  /**
   * 发布所基于的草稿修订。传入时必须与当前草稿一致，否则拒绝并保留草稿；
   * CLI/MCP 与 GUI 使用同一校验，避免旧页面把别人的改动静默覆盖。
   */
  expectedRevision?: number
}

/**
 * 发布不可变版本（W1）。
 *
 * - 同 capabilityId+version 同摘要 → 幂等返回；
 * - 同 capabilityId+version 不同摘要 → 拒绝覆盖（VERSION_IMMUTABLE）；
 * - 新版本号必须大于最新发布（VERSION_NOT_NEWER）；
 * - expectedRevision 与当前草稿不一致 → 拒绝（DRAFT_REVISION_CONFLICT），草稿保留。
 */
export async function publishCompositeVersion(
  manifestInput: unknown,
  publishedByOrOptions: string | CompositePublishOptions = {}
): Promise<{ record: CompositeVersionRecord; created: boolean }> {
  const options: CompositePublishOptions =
    typeof publishedByOrOptions === 'string'
      ? { publishedBy: publishedByOrOptions }
      : publishedByOrOptions
  const manifest = assertPublishManifest(manifestInput)
  const contentHash = await compositeContentHash(manifest)
  const db = getDb()
  const traceId = newTraceId()
  const spanId = newSpanId()
  emitGatewayEvent(
    'composite.publish.started',
    '节点流发布开始',
    { traceId, spanId },
    {
      phase: 'repository',
      attributes: {
        capabilityId: manifest.capabilityId,
        version: manifest.version,
        ...(options.expectedRevision === undefined
          ? {}
          : { expectedRevision: options.expectedRevision })
      }
    }
  )
  try {
    if (options.expectedRevision !== undefined) {
      const draft = db
        .prepare('SELECT * FROM composite_drafts WHERE capability_id = ?')
        .get(manifest.capabilityId) as DraftRow | undefined
      const currentRevision = draft?.revision ?? 0
      if (currentRevision !== options.expectedRevision) {
        throw new CompositePublishError(
          'DRAFT_REVISION_CONFLICT',
          `草稿修订冲突：期望 ${options.expectedRevision}，当前 ${currentRevision}`,
          {
            capabilityId: manifest.capabilityId,
            version: manifest.version,
            expectedRevision: options.expectedRevision,
            currentRevision
          }
        )
      }
    }

    const now = Date.now()
    const existing = db
      .prepare('SELECT * FROM composite_versions WHERE capability_id = ? AND version = ?')
      .get(manifest.capabilityId, manifest.version) as VersionRow | undefined
    if (existing) {
      if (existing.content_hash === contentHash) {
        emitGatewayEvent(
          'composite.publish.completed',
          '节点流发布幂等返回，未新增版本',
          { traceId, spanId },
          {
            phase: 'repository',
            attributes: {
              capabilityId: manifest.capabilityId,
              version: manifest.version,
              created: false
            }
          }
        )
        return { record: rowToVersion(existing), created: false }
      }
      throw new CompositePublishError(
        'VERSION_IMMUTABLE',
        `版本 ${manifest.capabilityId}@${manifest.version} 已发布且不可覆盖；请发布新的主版本`,
        {
          capabilityId: manifest.capabilityId,
          version: manifest.version,
          existingHash: existing.content_hash,
          incomingHash: contentHash
        }
      )
    }

    const capability = db
      .prepare('SELECT * FROM composite_capabilities WHERE id = ?')
      .get(manifest.capabilityId) as CapabilityRow | undefined
    if (
      capability?.latest_version &&
      compareSemver(manifest.version, capability.latest_version) <= 0
    ) {
      throw new CompositePublishError(
        'VERSION_NOT_NEWER',
        `版本 ${manifest.version} 不高于当前最新发布 ${capability.latest_version}；新版本必须递增`,
        {
          capabilityId: manifest.capabilityId,
          version: manifest.version,
          latestVersion: capability.latest_version
        }
      )
    }

    if (capability?.latest_version &&
        compareSemver(manifest.version.split('.')[0], capability.latest_version.split('.')[0]) === 0) {
      const previous = getCompositeVersion(manifest.capabilityId, capability.latest_version)
      if (previous) {
        const { impact } = planCompositeUpgrade(previous.manifest, manifest, [])
        if (impact.removedInputs.length || impact.removedOutputs.length ||
            impact.typeChanged.length || impact.schemaChanged.length ||
            impact.cardinalityChanged.length || impact.requiredChanged.length ||
            impact.addedRequiredInputs.length) {
          const message = '公开端口存在不兼容变更，请递增主版本号'
          throw new CompositePublishError('PUBLISH_INVALID', message, {
            capabilityId: manifest.capabilityId,
            version: manifest.version,
            latestVersion: capability.latest_version,
            issues: [{ code: 'MAJOR_VERSION_REQUIRED', path: 'version', message }]
          })
        }
      }
    }

    const transaction = db.transaction(() => {
      upsertCapabilityRow(manifest, now)
      db.prepare(
        `INSERT INTO composite_versions
           (capability_id, version, manifest, content_hash, published_at, published_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        manifest.capabilityId,
        manifest.version,
        JSON.stringify(manifest),
        contentHash,
        now,
        options.publishedBy ?? 'local'
      )
      db.prepare(
        `UPDATE composite_capabilities SET latest_version = ?, archived = 0, updated_at = ? WHERE id = ?`
      ).run(manifest.version, now, manifest.capabilityId)
    })
    transaction()
    const saved = db
      .prepare('SELECT * FROM composite_versions WHERE capability_id = ? AND version = ?')
      .get(manifest.capabilityId, manifest.version) as VersionRow
    emitGatewayEvent(
      'composite.publish.completed',
      '节点流新版本已发布',
      { traceId, spanId },
      {
        phase: 'repository',
        attributes: {
          capabilityId: manifest.capabilityId,
          version: manifest.version,
          created: true
        }
      }
    )
    return { record: rowToVersion(saved), created: true }
  } catch (error) {
    emitGatewayEvent(
      'composite.publish.failed',
      '节点流发布失败，草稿与既有版本保留',
      { traceId, spanId },
      {
        phase: 'repository',
        attributes: {
          code: compositeErrorCode(error, 'PUBLISH_FAILED'),
          capabilityId: manifest.capabilityId,
          version: manifest.version
        }
      }
    )
    throw error
  }
}

export function getCompositeVersion(
  capabilityId: string,
  version: string,
  db = getDb()
): CompositeVersionRecord | null {
  const row = db
    .prepare('SELECT * FROM composite_versions WHERE capability_id = ? AND version = ?')
    .get(capabilityId, version) as VersionRow | undefined
  return row ? rowToVersion(row) : null
}

export function getCompositeCapability(capabilityId: string): CompositeCapabilitySummary | null {
  const row = getDb()
    .prepare('SELECT * FROM composite_capabilities WHERE id = ?')
    .get(capabilityId) as CapabilityRow | undefined
  return row ? rowToSummary(row) : null
}

export function listCompositeVersions(capabilityId: string): CompositeVersionRecord[] {
  const rows = getDb()
    .prepare('SELECT * FROM composite_versions WHERE capability_id = ? ORDER BY published_at DESC')
    .all(capabilityId) as VersionRow[]
  return rows.map(rowToVersion)
}

/** BL-10：固定版本引用需要完整目录；仅展示调用方显式传 limit 时才截断。 */
export function listAllCompositeVersions(limit?: number): CompositeVersionRecord[] {
  const rows = limit === undefined
    ? getDb().prepare('SELECT * FROM composite_versions ORDER BY published_at DESC').all()
    : getDb()
        .prepare('SELECT * FROM composite_versions ORDER BY published_at DESC LIMIT ?')
        .all(Math.max(1, Math.min(2000, limit)))
  return (rows as VersionRow[]).map(rowToVersion)
}

export function listCompositeCapabilities(options: {
  query?: string
  includeArchived?: boolean
  limit?: number
} = {}): CompositeCapabilitySummary[] {
  const query = options.query?.trim() ?? ''
  const limit = Math.max(1, Math.min(200, options.limit ?? 100))
  const clauses = [options.includeArchived ? '1 = 1' : 'archived = 0']
  const params: Array<string | number> = []
  if (query) {
    clauses.push('(id LIKE ? OR name LIKE ? OR description LIKE ? OR tags LIKE ?)')
    const pattern = `%${query}%`
    params.push(pattern, pattern, pattern, pattern)
  }
  params.push(limit)
  const rows = getDb()
    .prepare(
      `SELECT * FROM composite_capabilities WHERE ${clauses.join(' AND ')}
       ORDER BY archived ASC, updated_at DESC LIMIT ?`
    )
    .all(...params) as CapabilityRow[]
  return rows.map(rowToSummary)
}

export function archiveCompositeCapability(capabilityId: string, archived = true, emit = true): boolean {
  const changed =
    getDb()
      .prepare('UPDATE composite_capabilities SET archived = ?, updated_at = ? WHERE id = ?')
      .run(archived ? 1 : 0, Date.now(), capabilityId).changes > 0
  if (changed && emit) {
    emitGatewayEvent(
      'composite.archive.changed',
      archived ? '节点流已归档，默认发现入口隐藏' : '节点流已恢复归档',
      { traceId: newTraceId(), spanId: newSpanId() },
      {
        phase: 'repository',
        attributes: { capabilityId, archived }
      }
    )
  }
  return changed
}

/**
 * 嵌套引用扫描（W3）：其他能力的已发布版本是否通过 dependencies
 * 固定引用该能力。只读发布快照，不读草稿（草稿不构成运行绑定）。
 */
export function listNestedCompositeReferences(
  capabilityId: string
): Array<{ capabilityId: string; version: string; refVersion: string }> {
  const rows = getDb()
    .prepare('SELECT capability_id, version, manifest FROM composite_versions WHERE capability_id != ?')
    .all(capabilityId) as Array<{ capability_id: string; version: string; manifest: string }>
  const references: Array<{ capabilityId: string; version: string; refVersion: string }> = []
  for (const row of rows) {
    let manifest: CompositeManifest
    try {
      manifest = JSON.parse(row.manifest) as CompositeManifest
    } catch {
      continue
    }
    for (const dependency of manifest.dependencies ?? []) {
      if (dependency.kind === 'capability' && dependency.id === capabilityId) {
        references.push({
          capabilityId: row.capability_id,
          version: row.version,
          refVersion: dependency.version ?? ''
        })
      }
    }
  }
  return references
}

/**
 * 物理删除节点流（W3）：调用方必须先完成引用检查（画布实例 + 嵌套引用）。
 * 同一事务删除发布版本、草稿与能力行；失败保留全部数据。
 */
export function deleteCompositeCapability(capabilityId: string): boolean {
  const db = getDb()
  const traceId = newTraceId()
  const spanId = newSpanId()
  try {
    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM composite_versions WHERE capability_id = ?').run(capabilityId)
      db.prepare('DELETE FROM composite_drafts WHERE capability_id = ?').run(capabilityId)
      return db.prepare('DELETE FROM composite_capabilities WHERE id = ?').run(capabilityId).changes > 0
    })
    const deleted = transaction()
    if (deleted) {
      emitGatewayEvent(
        'composite.delete.completed',
        '节点流已删除（引用检查通过后）',
        { traceId, spanId },
        { phase: 'repository', attributes: { capabilityId } }
      )
    }
    return deleted
  } catch (error) {
    emitGatewayEvent(
      'composite.delete.failed',
      '节点流删除失败，数据保留',
      { traceId, spanId },
      {
        phase: 'repository',
        attributes: { code: compositeErrorCode(error, 'DELETE_FAILED'), capabilityId }
      }
    )
    throw error
  }
}

/** 校验已发布版本的摘要是否仍与 manifest 一致（导入/运行前完整性检查）。 */
export async function verifyCompositeVersion(
  capabilityId: string,
  version: string
): Promise<{ ok: boolean; reason?: string }> {
  const record = getCompositeVersion(capabilityId, version)
  if (!record) return { ok: false, reason: '版本不存在' }
  const parsed = parseCompositeManifest(record.manifest)
  if (!parsed.ok) return { ok: false, reason: '版本 manifest 已损坏' }
  const hash = await compositeContentHash(parsed.manifest)
  return hash === record.contentHash ? { ok: true } : { ok: false, reason: '内容摘要不一致' }
}
