import { createHash } from 'node:crypto'
import type { CompositeManifest } from '../../shared/composite/manifest'
import type {
  CompositeCapabilitySummary,
  CompositeDraftRecord,
  CompositeVersionRecord
} from '../../shared/composite/types'
import { canonicalCompositeJson, compositeContentHash, parseCompositeManifest } from '../../shared/composite/manifest'
import { validateCompositePublication, type CompositeValidationIssue, type CompositeValidationResult } from '../../shared/composite/validate'
import { readCompositeInstanceConfig } from '../../shared/composite/instance-config'
import { planCompositeUpgrade } from '../../shared/composite/upgrade'
import { compositeVersionKey, validateCompositeExpansion, type CompositeExpansionIssue } from '../../shared/composite/expansion'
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

function publicationFailure(issues: readonly CompositeValidationIssue[]): CompositePublishError {
  return new CompositePublishError(
    'PUBLISH_INVALID',
    `组合契约无效：${issues.map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`).join('；')}`,
    { issues }
  )
}

/** Both adapters and the writer resolve exactly the same stored version, including its digest. */
export function validateStoredCompositePublication(
  manifest: unknown,
  db = getDb()
): CompositeValidationResult {
  const versions = new Map<string, CompositeVersionRecord | null>()
  const getCapabilityVersion = (id: string, version: string): CompositeVersionRecord | null => {
    const key = JSON.stringify([id, version])
    if (!versions.has(key)) versions.set(key, getVerifiedCompositeVersion(id, version, db))
    return versions.get(key) ?? null
  }
  return validateCompositePublication(manifest, { getCapabilityVersion })
}

/** Validate the whole fixed tree (identity, digest, cycles, budgets) before comparing semantics.
 * No cache survives this preview/transaction; previously accepted bytes are never rewritten. */
export function fixedComparisonTree(previous: CompositeManifest, next: CompositeManifest, db=getDb()):
  {ok:true;lookup:(id:string,version:string)=>CompositeManifest|null} | {ok:false;issue:CompositeExpansionIssue} {
  const versions = new Map<string,CompositeVersionRecord | null>()
  const record = (id:string,version:string): CompositeVersionRecord | null => {
    const key = compositeVersionKey(id,version)
    if (!versions.has(key)) versions.set(key,getVerifiedCompositeVersion(id,version,db))
    return versions.get(key) ?? null
  }
  for (const root of [previous,next]) {
    const expanded=validateCompositeExpansion(root,ref=>record(ref.capabilityId,ref.version),{allowNestedManualGate:true})
    if (!expanded.ok) return {ok:false as const,issue:expanded.issue}
  }
  return {ok:true as const,lookup:(id:string,version:string):CompositeManifest | null =>
    versions.get(compositeVersionKey(id,version))?.manifest ?? null}
}

/** Parse/normalize once, including optional undefined fields that SQLite JSON will drop. */
function durablePublishManifest(value: unknown): CompositeManifest {
  const parsed = parseCompositeManifest(value)
  if (!parsed.ok)
    throw publicationFailure(parsed.issues.map((issue) => ({ ...issue, code: 'MANIFEST_SCHEMA' })))
  try {
    const durable = JSON.parse(JSON.stringify(parsed.manifest))
    const result = parseCompositeManifest(durable)
    if (result.ok) return durable as CompositeManifest
  } catch {
    // Non-JSON values (for example a cycle inside defaultValue) must not become a partial version.
  }
  throw publicationFailure([
    { code: 'MANIFEST_SCHEMA', path: '$', message: '组合契约必须能完整保存为 JSON' }
  ])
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

function currentDraftRevision(id: string): number {
  const row = getDb().prepare('SELECT revision FROM composite_drafts WHERE capability_id=?')
    .get(id) as { revision: number } | undefined
  return row?.revision ?? 0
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

function upsertCapabilityRow(
  manifest: CompositeManifest,
  now: number,
  publishing: boolean
): void {
  getDb().prepare(
    `INSERT INTO composite_capabilities
       (id, name, description, tags, latest_version, archived, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, 0, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name, description=excluded.description, tags=excluded.tags, updated_at=excluded.updated_at
     WHERE ? = 1 OR composite_capabilities.latest_version IS NULL`
  ).run(manifest.capabilityId, manifest.name, manifest.description ?? '',
    JSON.stringify(manifest.tags ?? []), now, now, publishing ? 1 : 0)
}

/** Read, compare and advance revision under one cross-process SQLite writer transaction. */
export async function saveCompositeDraft(
  manifestInput: unknown,
  expectedRevision?: number
): Promise<CompositeDraftRecord> {
  const trace = { traceId: newTraceId(), spanId: newSpanId() }
  let manifest: CompositeManifest | undefined
  try {
    const draft = assertManifest(manifestInput)
    manifest = draft
    const now = Date.now()
    const db = getDb()
    const revision = db.transaction(() => {
      const currentRevision = currentDraftRevision(draft.capabilityId)
      if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
        throw new CompositePublishError(
          'DRAFT_REVISION_CONFLICT',
          `草稿修订冲突：期望 ${expectedRevision}，当前 ${currentRevision}`,
          { capabilityId: draft.capabilityId, expectedRevision, currentRevision }
        )
      }
      const next = currentRevision + 1
      upsertCapabilityRow(draft, now, false)
      db.prepare(
        `INSERT INTO composite_drafts (capability_id, manifest, revision, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(capability_id) DO UPDATE SET
           manifest=excluded.manifest, revision=excluded.revision, updated_at=excluded.updated_at`
      ).run(draft.capabilityId, JSON.stringify(draft), next, now)
      return next
    }).immediate()
    emitGatewayEvent('composite.draft.saved', '节点流草稿已保存', trace, {
      phase: 'repository',
      attributes: {
        capabilityId: draft.capabilityId,
        revision,
        ...(expectedRevision === undefined ? {} : { expectedRevision })
      }
    })
    return { capabilityId: draft.capabilityId, manifest: draft, revision, updatedAt: now }
  } catch (error) {
    emitGatewayEvent('composite.draft.save_failed', '节点流草稿未保存，保留原记录', trace, {
      phase: 'repository',
      attributes: {
        code: compositeErrorCode(error, manifest ? 'DRAFT_SAVE_FAILED' : 'MANIFEST_SCHEMA'),
        ...(manifest ? { capabilityId: manifest.capabilityId } : {}),
        ...(expectedRevision === undefined ? {} : { expectedRevision })
      }
    })
    throw error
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
  const trace = { traceId: newTraceId(), spanId: newSpanId() }
  let manifest: CompositeManifest | undefined
  const attributes = (): Record<string, string | number> => ({
    ...(manifest ? { capabilityId: manifest.capabilityId, version: manifest.version } : {}),
    ...(options.expectedRevision === undefined ? {} : { expectedRevision: options.expectedRevision })
  })
  const announce = (): void => emitGatewayEvent('composite.publish.started', '节点流发布开始', trace, {
    phase: 'repository', attributes: attributes()
  })
  try {
    const snapshot = durablePublishManifest(manifestInput)
    manifest = snapshot
    announce()
    const contentHash = await compositeContentHash(snapshot)
    const db = getDb()
    // Hashing can yield; all reads that authorize writes occur strictly inside the same write lock.
    const published = db.transaction(() => {
      if (options.expectedRevision !== undefined) {
        const currentRevision = currentDraftRevision(snapshot.capabilityId)
        if (currentRevision !== options.expectedRevision) {
          throw new CompositePublishError(
            'DRAFT_REVISION_CONFLICT',
            `草稿修订冲突：期望 ${options.expectedRevision}，当前 ${currentRevision}`,
            { capabilityId: snapshot.capabilityId, version: snapshot.version,
              expectedRevision: options.expectedRevision, currentRevision }
          )
        }
      }

      const target = checkCompositeVersion(snapshot.capabilityId,snapshot.version,db)
      if (target.status === 'inconsistent') throw new CompositePublishError('STORAGE_INCONSISTENT','已发布版本记录不完整')
      const existing = target.record
      if (existing) {
        if (existing.contentHash === contentHash && compositeVersionIntact(existing))
          return { record: existing, created: false }
        throw new CompositePublishError(
          'VERSION_IMMUTABLE',
          `版本 ${snapshot.capabilityId}@${snapshot.version} 已发布且不可覆盖；请发布新版`,
          { capabilityId: snapshot.capabilityId, version: snapshot.version,
            existingHash: existing.contentHash, incomingHash: contentHash }
        )
      }

      const latestVersion = getCompositeCapability(snapshot.capabilityId)?.latestVersion
      if (latestVersion && compareSemver(snapshot.version, latestVersion) <= 0) {
        throw new CompositePublishError(
          'VERSION_NOT_NEWER',
          `版本 ${snapshot.version} 不高于当前最新发布 ${latestVersion}；新版本必须递增`,
          { capabilityId: snapshot.capabilityId, version: snapshot.version, latestVersion }
        )
      }

      const validation = validateStoredCompositePublication(snapshot, db)
      if (!validation.ok) throw publicationFailure(validation.issues)

      if (latestVersion) {
        const previous = getVerifiedCompositeVersion(snapshot.capabilityId, latestVersion, db)
        if (!previous) throw new CompositePublishError('STORAGE_INCONSISTENT','发布基线缺失或与摘要不一致')
        const tree=fixedComparisonTree(previous.manifest,snapshot,db)
        if(!tree.ok) throw new CompositePublishError('STORAGE_INCONSISTENT','无法核实用于兼容比较的固定依赖', {issues:[tree.issue]})
        if (snapshot.version.split('.')[0] === latestVersion.split('.')[0]) {
          const { impact } = planCompositeUpgrade(previous.manifest, snapshot, [], tree.lookup)
          if (impact.removedInputs.length || impact.removedOutputs.length ||
              impact.typeChanged.length || impact.schemaChanged.length ||
              impact.cardinalityChanged.length || impact.requiredChanged.length ||
              impact.addedRequiredInputs.length || impact.narrowedGroups.length || impact.defaultChanged.some((item) => item.callerMustProvide)) {
            const message = '公开端口存在不兼容变更，请递增主版本号'
            throw new CompositePublishError('PUBLISH_INVALID', message, {
              capabilityId: snapshot.capabilityId,
              version: snapshot.version,
              latestVersion,
              issues: [{ code: 'MAJOR_VERSION_REQUIRED', path: 'version', message }]
            })
          }
        }
      }

      const now = Date.now()
      upsertCapabilityRow(snapshot, now, true)
      db.prepare(
        `INSERT INTO composite_versions
           (capability_id, version, manifest, content_hash, published_at, published_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(snapshot.capabilityId, snapshot.version, JSON.stringify(snapshot), contentHash,
        now, options.publishedBy ?? 'local')
      db.prepare(
        `UPDATE composite_capabilities SET latest_version = ?, archived = 0, updated_at = ? WHERE id = ?`
      ).run(snapshot.version, now, snapshot.capabilityId)
      return {
        record: { capabilityId: snapshot.capabilityId, version: snapshot.version,
          manifest: snapshot, contentHash, publishedAt: now },
        created: true
      }
    }).immediate()
    emitGatewayEvent('composite.publish.completed',
      published.created ? '节点流新版本已发布' : '节点流发布幂等返回，未新增版本', trace, {
        phase: 'repository', attributes: { ...attributes(), created: published.created }
      })
    return published
  } catch (error) {
    if (!manifest) announce()
    emitGatewayEvent('composite.publish.failed', '节点流发布失败，草稿与既有版本保留', trace, {
      phase: 'repository', attributes: { ...attributes(), code: compositeErrorCode(error, 'PUBLISH_FAILED') }
    })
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

/** Verify the persisted body, not just a caller's equality check against the stored digest. */
export function compositeVersionIntact(record: CompositeVersionRecord): boolean {
  return record.manifest?.capabilityId === record.capabilityId &&
    record.manifest?.version === record.version &&
    parseCompositeManifest(record.manifest).ok &&
    createHash('sha256').update(canonicalCompositeJson(record.manifest), 'utf8').digest('hex') ===
      record.contentHash
}

export function checkCompositeVersion(capabilityId:string, version:string, db=getDb()):
  {status:'absent'|'inconsistent';record:null} | {status:'verified';record:CompositeVersionRecord} {
  try {
    const record = getCompositeVersion(capabilityId, version, db)
    if (!record) return {status:'absent',record:null}
    return compositeVersionIntact(record) ? {status:'verified',record} : {status:'inconsistent',record:null}
  } catch (error) {
    if (error instanceof SyntaxError) return {status:'inconsistent',record:null}
    throw error
  }
}

export function getVerifiedCompositeVersion(capabilityId:string, version:string, db=getDb()): CompositeVersionRecord | null {
  return checkCompositeVersion(capabilityId,version,db).record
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
  return (rows as VersionRow[]).flatMap((row) => {
    try {
      const record = rowToVersion(row)
      return compositeVersionIntact(record) ? [record] : []
    } catch (error) {
      if (error instanceof SyntaxError) return []
      throw error
    }
  })
}

export function listCompositeCapabilities(options: {
  query?: string
  includeArchived?: boolean
  limit?: number
  offset?: number
} = {}): CompositeCapabilitySummary[] {
  const query = options.query?.trim() ?? ''
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(200, options.limit!)) : 100
  const offset = Number.isSafeInteger(options.offset) ? Math.max(0, options.offset!) : 0
  const clauses = ['latest_version IS NOT NULL', ...(options.includeArchived ? [] : ['archived = 0'])]
  const params: Array<string | number> = []
  if (query) {
    clauses.push(`(instr(lower(id), lower(?)) > 0 OR instr(lower(name), lower(?)) > 0
      OR instr(lower(description), lower(?)) > 0 OR instr(lower(tags), lower(?)) > 0)`)
    params.push(query, query, query, query)
  }
  params.push(limit, offset)
  const rows = getDb()
    .prepare(
      `SELECT * FROM composite_capabilities WHERE ${clauses.join(' AND ')}
       ORDER BY archived ASC, updated_at DESC, id ASC LIMIT ? OFFSET ?`
    )
    .all(...params) as CapabilityRow[]
  return rows.map(rowToSummary)
}

/** Do not rebind an instance while its pinned version still owns a run or wait. */
export function compositeInstanceHasActiveRun(projectId: string, nodeId: string): boolean {
  return !!getDb().prepare(
    `SELECT 1 FROM composite_runs WHERE project_id=? AND instance_node_id=?
       AND status IN ('accepted','running','waiting-input') LIMIT 1`
  ).get(projectId, nodeId)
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
    const parsed = parseCompositeManifest(JSON.parse(row.manifest))
    if (!parsed.ok) throw new Error('PUBLISHED_COMPOSITE_UNREADABLE')
    const pending = [parsed.manifest]
    const versions = new Set<string>()
    while (pending.length) {
      const snapshot = pending.pop()!
      for (const dep of snapshot.dependencies ?? []) {
        if (dep.kind === 'capability' && dep.id === capabilityId) versions.add(dep.version ?? '')
      }
      for (const node of snapshot.graph.nodes) {
        if (node.nodeType !== 'composite') continue
        const binding = readCompositeInstanceConfig(node.config)
        if (!binding) throw new Error('PUBLISHED_COMPOSITE_UNREADABLE')
        const identity = binding.kind === 'inline' ? binding.manifest : binding.ref
        if (identity.capabilityId === capabilityId) versions.add(identity.version)
        if (binding.kind === 'inline') pending.push(binding.manifest)
      }
    }
    for (const refVersion of versions)
      references.push({ capabilityId: row.capability_id, version: row.version, refVersion })
  }
  return references
}

/**
 * 物理删除节点流（W3）：引用检查与删除共享同一 SQLite 写事务。
 * 发布提交在同一写事务内核对子依赖，不能同时产生孤儿版本。
 */
export function deleteCompositeCapability(
  capabilityId: string,
  checkReferences: () => void,
  failureCode: (error: unknown) => string = (error) => compositeErrorCode(error, 'DELETE_FAILED')
): boolean {
  const db = getDb()
  const traceId = newTraceId()
  const spanId = newSpanId()
  try {
    const transaction = db.transaction(() => {
      checkReferences()
      db.prepare('DELETE FROM composite_versions WHERE capability_id = ?').run(capabilityId)
      db.prepare('DELETE FROM composite_drafts WHERE capability_id = ?').run(capabilityId)
      return db.prepare('DELETE FROM composite_capabilities WHERE id = ?').run(capabilityId).changes > 0
    })
    const deleted = transaction.immediate()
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
        attributes: { code: failureCode(error), capabilityId }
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
  try {
    const record = getCompositeVersion(capabilityId, version)
    if (!record) return { ok: false, reason: '版本不存在' }
    if (!parseCompositeManifest(record.manifest).ok) return { ok: false, reason: '版本 manifest 已损坏' }
    return compositeVersionIntact(record)
      ? { ok: true }
      : { ok: false, reason: '内容摘要不一致' }
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, reason: '版本 manifest 已损坏' }
    throw error
  }
}
