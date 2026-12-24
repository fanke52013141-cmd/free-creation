import { assertLiteProject } from './lite-project-guard'
import { readCompositeCanvasBinding } from '../../shared/composite/instance-config'
import { getVerifiedCompositeVersion } from './composite.repo'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, lstatSync } from 'node:fs'
import { join } from 'node:path'
import {
  canvasDocumentRecords,
  canvasHistoryKey,
  extractSnapshotMediaIds,
  previewCanvasHistory,
  projectCanvasRestoreTarget,
  type CanvasHistoryDocument,
  type CanvasRestoreCommitInput,
  type CanvasRestoreIdentity,
  type CanvasRestorePlan,
  type CanvasRestorePreviewInput,
  type CanvasRestoreReceipt
} from '../../shared/history-restore'
import {
  GraphVersionConflictError,
  GraphWriteInProgressError
} from '../../shared/graph-snapshot-sync'
import type { HistorySnapshotRecord } from '../../shared/contracts'
import type { ProjectFile } from '../../shared/types'
import { assertProjectDeletable } from '../agent-access/project-delete-ops'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import { getDb, getDataDir } from './db'
import { listMedia } from './media.repo'
import {
  hasRecoveryCopy,
  inspectProjectForCompositeMutation,
  saveProjectRestore
} from './projects.repo'
import {
  readHistorySnapshot,
  saveHistorySnapshot,
  type HistorySnapshotDetail
} from './workspace-state.repo'

const MAX_BYTES = 8 * 1024 * 1024
const TTL = 10 * 60 * 1000

export class CanvasRestoreFailure extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

function fail(code: string, message: string): never {
  throw new CanvasRestoreFailure(code, message)
}
function validKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}
function checkIds(...ids: unknown[]): void {
  if (!ids.every(validKey)) fail('INVALID_INPUT', '恢复标识无效')
}

function checkDocument(doc: CanvasHistoryDocument): void {
  if (
    !doc?.graph ||
    !Array.isArray(doc.graph.nodes) ||
    !Array.isArray(doc.graph.edges) ||
    !Array.isArray(doc.graph.groups)
  )
    fail('SNAPSHOT_UNRESTORABLE', '快照缺少与画布一致的结构数据')
  assertLiteProject(doc.graph, doc.snapshot)
  try {
    canvasDocumentRecords(doc.snapshot)
  } catch {
    fail('SNAPSHOT_UNRESTORABLE', '快照缺少画布内容')
  }
  if (
    [doc.graph, doc.snapshot].some(
      (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_BYTES
    )
  )
    fail('SNAPSHOT_TOO_LARGE', '画布或结构超过 8MB，无法保证恢复前检查点完整')
}

function fileDocument(file: ProjectFile): CanvasHistoryDocument {
  return {
    snapshot: file.tldrawSnapshot,
    graph: { nodes: file.nodes, edges: file.edges, groups: file.groups }
  }
}

function documentDigest(doc: CanvasHistoryDocument): string {
  return createHash('sha256').update(canvasHistoryKey(doc)).digest('hex')
}

function readTarget(
  projectId: string,
  snapshotId: string
): { target: HistorySnapshotDetail; doc: CanvasHistoryDocument } {
  const target = readHistorySnapshot(projectId, snapshotId)
  if (!target?.graph) fail('SNAPSHOT_UNRESTORABLE', '此版本不存在或缺少与画布一致的结构数据')
  const doc = { snapshot: target.snapshot, graph: target.graph }
  checkDocument(doc)
  return { target, doc }
}

function isEmptyConfig(config: string): boolean {
  try {
    const value: unknown = JSON.parse(config)
    return (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0
    )
  } catch {
    return false
  }
}

function validateFixedFlows(doc: CanvasHistoryDocument): void {
  type RecordData = {
    type?: unknown
    props?: { nodeType?: unknown; config?: unknown; exec?: unknown }
    meta?: unknown
  }
  for (const raw of Object.values(canvasDocumentRecords(doc.snapshot))) {
    const shape = raw as RecordData | null
    if (!shape || shape.type !== 'node-card') continue
    if (shape.props?.nodeType !== 'composite') continue
    const config = shape.props.config
    const binding = readCompositeCanvasBinding(
      typeof config === 'string' ? config : undefined,
      shape.meta
    )
    if (
      !binding &&
      typeof config === 'string' &&
      config.trim() &&
      !isEmptyConfig(config)
    )
      fail('SNAPSHOT_UNRESTORABLE', '节点流的固定版本引用无法识别')
    if (binding?.kind !== 'reference') continue
    const ref = binding.ref
    const existing = getVerifiedCompositeVersion(ref.capabilityId, ref.version)
    if (!existing || (ref.contentHash && existing.contentHash !== ref.contentHash))
      fail('SNAPSHOT_UNRESTORABLE', '目标版本调用的固定节点流已不可用，未修改画布')
  }
}

function availableMedia(projectId: string, snapshot: unknown): Set<string> {
  const targets = new Set(extractSnapshotMediaIds(snapshot))
  const available = new Set<string>()
  for (const asset of listMedia(projectId)) {
    if (!targets.has(asset.id)) continue
    try {
      const path = join(getDataDir(), asset.path)
      const stat = lstatSync(path)
      if (stat.isFile() && (asset.kind !== 'image' || stat.size > 0)) {
        accessSync(path, constants.R_OK)
        available.add(asset.id)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR')
        fail('SNAPSHOT_UNRESTORABLE', '无法核对目标版本的素材文件，请稍后重试；未修改画布')
    }
  }
  return available
}

interface RestoreRow {
  project_id: string
  restore_id: string
  snapshot_id: string
  checkpoint_id: string
  base_version: number
  before_digest: string
  target_digest: string
  state: 'prepared' | 'applied' | 'not-applied'
}
interface Plan {
  owner: number
  projectId: string
  snapshotId: string
  before: string
  target: string
  source: string
  noChange: boolean
  expiresAt: number
}

export function captureCanvasHistoryInPlace(input: {
  projectId: string
  label: string
  current: CanvasHistoryDocument
}): HistorySnapshotRecord {
  checkIds(input?.projectId)
  if (typeof input.label !== 'string' || input.label.length > 200)
    fail('INVALID_INPUT', '版本名称无效')
  checkDocument(input.current)
  return saveHistorySnapshot(
    {
      projectId: input.projectId,
      label: input.label,
      snapshot: input.current.snapshot,
      nodeCount: input.current.graph.nodes.length
    },
    { graph: input.current.graph, requireGraph: true }
  )
}

interface CanvasRestoreService {
  preview: (input: CanvasRestorePreviewInput, owner: number) => CanvasRestorePlan
  commit: (input: CanvasRestoreCommitInput, owner: number) => CanvasRestoreReceipt
  read: (input: CanvasRestoreIdentity) => CanvasRestoreReceipt | null
}

export function createCanvasRestoreService(
  activeProject: () => string | null
): CanvasRestoreService {
  const plans = new Map<string, Plan>()
  const consumed = new Map<string, { owner: number; projectId: string; expiresAt: number }>()
  const active = (id: string): void => {
    if (activeProject() !== id) fail('RESTORE_PREVIEW_STALE', '画布已切换，请重新预览')
    if (hasRecoveryCopy(id)) fail('RESOURCE_BUSY', '请先处理此画布的恢复副本')
    try {
      assertProjectDeletable(id)
    } catch {
      fail('RESOURCE_BUSY', '画布仍有运行或等待人工输入的任务')
    }
  }
  const rowFor = (id: CanvasRestoreIdentity): RestoreRow | undefined =>
    getDb()
      .prepare('SELECT * FROM canvas_restore_receipts WHERE project_id=? AND restore_id=?')
      .get(id.projectId, id.restoreId) as RestoreRow | undefined

  // Reads never promote, retry or roll back a project file. They only reconcile facts.
  function read(input: CanvasRestoreIdentity): CanvasRestoreReceipt | null {
    checkIds(input?.projectId, input?.restoreId)
    const row = rowFor(input)
    if (!row) return null
    const version = row.base_version + (row.state === 'applied' ? 1 : 0)
    const result = {
      ...input,
      snapshotId: row.snapshot_id,
      checkpointSnapshotId: row.checkpoint_id,
      graphVersion: version
    }
    if (row.state === 'applied' || row.state === 'not-applied')
      return { ...result, outcome: row.state }
    const actual = inspectProjectForCompositeMutation(input.projectId)
    let actualDigest: string | undefined
    try {
      if (actual) actualDigest = documentDigest(fileDocument(actual))
    } catch {
      /* unknown */
    }
    const actualVersion = actual?.meta.graphVersion
    const outcome =
      actualVersion === row.base_version + 1 && actualDigest === row.target_digest
        ? 'applied'
        : actualVersion === row.base_version && actualDigest === row.before_digest
          ? 'not-applied'
          : 'unknown'
    return { ...result, outcome, graphVersion: actualVersion ?? version }
  }

  function preview(input: CanvasRestorePreviewInput, owner: number): CanvasRestorePlan {
    checkIds(input?.projectId, input?.snapshotId)
    active(input.projectId)
    checkDocument(input.current)
    const { target, doc: source } = readTarget(input.projectId, input.snapshotId)
    const doc = projectCanvasRestoreTarget(input.current, source)
    checkDocument(doc)
    validateFixedFlows(doc)
    const restoreId = randomUUID()
    const data = previewCanvasHistory(
      input.current,
      doc,
      {
        restoreId,
        snapshotId: input.snapshotId,
        label: target.label,
        createdAt: target.timestamp
      },
      availableMedia(input.projectId, doc.snapshot)
    )
    for (const [id, value] of plans) if (value.expiresAt <= Date.now()) plans.delete(id)
    for (const [id, value] of consumed) if (value.expiresAt <= Date.now()) consumed.delete(id)
    if (plans.size >= 32) plans.delete(plans.keys().next().value!)
    plans.set(restoreId, {
      owner,
      projectId: input.projectId,
      snapshotId: input.snapshotId,
      before: documentDigest(input.current),
      target: documentDigest(doc),
      source: documentDigest(source),
      expiresAt: Date.now() + TTL,
      noChange: data.noChange
    })
    return { restoreId, preview: data, target: doc }
  }

  function commit(input: CanvasRestoreCommitInput, owner: number): CanvasRestoreReceipt {
    checkIds(input?.projectId, input?.restoreId)
    const applied = consumed.get(input.restoreId)
    if (
      applied?.owner === owner &&
      applied.projectId === input.projectId &&
      applied.expiresAt > Date.now()
    ) {
      const existing = read(input)
      if (existing) return existing
    }
    const plan = plans.get(input.restoreId)
    if (
      !plan ||
      plan.owner !== owner ||
      plan.projectId !== input.projectId ||
      plan.expiresAt <= Date.now()
    )
      fail('RESTORE_PREVIEW_STALE', '确认已过期，请重新预览')
    plans.delete(input.restoreId)
    if (consumed.size >= 32) consumed.delete(consumed.keys().next().value!)
    consumed.set(input.restoreId, { owner, projectId: input.projectId, expiresAt: plan.expiresAt })
    active(input.projectId)
    const { projectId, restoreId } = input
    const view = { projectId, restoreId, snapshotId: plan.snapshotId }
    const event = (
      name: 'started' | 'checkpoint_created' | 'completed' | 'failed',
      phase: string
    ): void => {
      try {
        emitDomainEvent('project.restore.' + name, '原位恢复：' + phase, {
          context: { projectId, traceId: restoreId, correlationMissing: true },
          ...(name === 'completed'
            ? { status: 'success' as const }
            : name === 'failed'
              ? { status: 'failed' as const }
              : {})
        })
      } catch {
        /* Diagnostic storage must not change the recovery outcome. */
      }
    }
    event('started', '开始')
    try {
      if (rowFor(input)) fail('RESTORE_PREVIEW_STALE', '此恢复已处理，请查看原回执')
      const expected = input.expectedGraphVersion
      if (!Number.isSafeInteger(expected) || expected < 0) fail('INVALID_INPUT', '无效的画布版本')
      const { doc: source } = readTarget(projectId, plan.snapshotId)
      if (documentDigest(source) !== plan.source)
        fail('RESTORE_PREVIEW_STALE', '目标画布版本已变化，请重新预览')
      // Projections are computed from the actual, flushed pre-image and then checked again under CAS.
      const file = inspectProjectForCompositeMutation(projectId)
      if (!file || file.meta.graphVersion !== expected)
        fail('RESTORE_PREVIEW_STALE', '画布版本有变化，请重新预览')
      const before = fileDocument(file)
      if (documentDigest(before) !== plan.before)
        fail('RESTORE_PREVIEW_STALE', '期间画布已改动，请重新预览')
      const doc = projectCanvasRestoreTarget(before, source)
      checkDocument(doc)
      validateFixedFlows(doc)
      if (documentDigest(doc) !== plan.target)
        fail('RESTORE_PREVIEW_STALE', '期间画布已改动，请重新预览')
      const available = availableMedia(projectId, doc.snapshot)
      const missing = extractSnapshotMediaIds(doc.snapshot).filter((id) => !available.has(id))
      if (missing.length) fail('MEDIA_MISSING', '目标版本的素材文件缺失，未修改画布')
      if (plan.noChange) {
        event('completed', '画布已是目标版本，无写入')
        return { ...view, outcome: 'no-change', graphVersion: expected }
      }
      const saved = saveProjectRestore(
        {
          id: projectId,
          expectedGraphVersion: expected,
          tldrawSnapshot: doc.snapshot,
          graph: doc.graph
        },
        (before) => {
          active(projectId)
          const beforeDoc = fileDocument(before)
          checkDocument(beforeDoc)
          if (documentDigest(beforeDoc) !== plan.before)
            fail('RESTORE_PREVIEW_STALE', '期间画布已改动，请重新预览')
          saveHistorySnapshot(
            {
              projectId,
              snapshot: beforeDoc.snapshot,
              nodeCount: beforeDoc.graph.nodes.length,
              label: '恢复前检查点'
            },
            {
              graph: beforeDoc.graph,
              requireGraph: true,
              beforeSave: (checkpointId) => {
                getDb()
                  .prepare('INSERT INTO canvas_restore_receipts VALUES (?,?,?,?,?,?,?,?,?)')
                  .run(
                    projectId,
                    restoreId,
                    plan.snapshotId,
                    checkpointId,
                    expected,
                    plan.before,
                    plan.target,
                    'prepared',
                    Date.now()
                  )
              }
            }
          )
          event('checkpoint_created', '已保存恢复前检查点')
        },
        (actual) => {
          if (documentDigest(fileDocument(actual)) !== plan.target)
            throw new Error('RESTORE_VERIFICATION_FAILED')
        }
      )
      if (!saved) fail('SNAPSHOT_UNRESTORABLE', '目标画布不存在')
      getDb()
        .prepare(
          "UPDATE canvas_restore_receipts SET state='applied' WHERE project_id=? AND restore_id=?"
        )
        .run(projectId, restoreId)
      const receipt = read(input)
      if (!receipt) fail('RESTORE_UNKNOWN', '恢复回执无法确认，请勿重复提交')
      event('completed', '恢复已落盘并核对')
      return receipt
    } catch (error) {
      event('failed', '恢复未正常完成')
      const receipt = read(input)
      if (receipt) {
        if (receipt.outcome === 'not-applied') {
          getDb()
            .prepare(
              "UPDATE canvas_restore_receipts SET state='not-applied' WHERE project_id=? AND restore_id=?"
            )
            .run(projectId, restoreId)
        }
        return receipt
      }
      if (error instanceof GraphVersionConflictError)
        fail('RESTORE_PREVIEW_STALE', '画布版本有变化，请重新预览')
      if (error instanceof GraphWriteInProgressError)
        fail('RESOURCE_BUSY', '当前画布正在保存，请稍后重新预览')
      throw error
    }
  }

  return { preview, commit, read }
}
