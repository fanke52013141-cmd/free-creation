import { chatBodyEditIssue } from '../../shared/agent-access/chat-output-guard'
import {
  GRAPH_NODE_TEXT_MAX_CHARS,
  resolvePatchReferences,
  type CompositeResolutionMap,
  type GraphPatchOp,
  type MediaResolutionMap
} from '../../shared/agent-access/graph-ops'
import { getGraphPatchDeletionImpact, graphPatchConfirmationMessage } from '../../shared/agent-access/graph-patch-impact'
import { compileTimelineEditPlan } from '../../shared/timeline-edit-plan'
import { prepareTimelineWrite, type TimelineMediaCatalog } from '../../shared/timeline-document'
import type { ProjectFile } from '../../shared/types'
import { canonicalCompositeJson, parseCompositeManifest } from '../../shared/composite/manifest'
import { getDataDir, getDb } from '../store/db'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import * as projects from '../store/projects.repo'
import { listMedia, getMediaAbsPath, updateMediaMetadata } from '../store/media.repo'
import { probeMedia } from '../media/media-probe'
import { compositeInstanceHasActiveRun, getVerifiedCompositeVersion } from '../store/composite.repo'
import { AccessFailure, type AccessDiagnosticsContext } from './access-failure'
import { previewCompositeUpgrade } from './composite-ops'
import { DesktopAccessError, type AccessDesktop } from './desktop'
import {
  buildGraphPatchPreview,
  getGraphPatchPreview,
  precheckGraphPatchOps,
  saveGraphPatchPreview,
  updateGraphPatchPreviewState
} from './graph-patch-preview'
import { requestHumanDecision } from './human-decision'
import { assertProjectHasNoActiveTasks } from './project-delete-ops'

/**
 * 轨道线的媒体在正文 JSON，不在 op.media。提案、直接写入与宿主准入都按同一规则复核。
 * 模拟本批 ref/duplicate 的正文，避免后续 node.update 绕过校验。入参不变，幂等指纹仍取原请求。
 */
async function primeTimelineReplacementDurations(
  file: ProjectFile,
  ops: GraphPatchOp[]
): Promise<void> {
  const markers = ops.flatMap((op) =>
    op.action === 'node.update' ? (op.timelineEditPlan?.markers ?? []) : []
  )
  if (markers.length > 32)
    throw new AccessFailure('INVALID_INPUT', 'precheck', '一次最多处理 32 条轨道标记')
  const ids = new Set(markers.flatMap((m) => (m.action === 'replace' ? [m.mediaId] : [])))
  if (!ids.size) return
  const selected = listMedia(file.meta.id).filter(
    (a) => ids.has(a.id) && (a.kind === 'audio' || a.kind === 'video')
  )
  const need = selected.filter(
    (a) =>
      !(
        getDb().prepare('SELECT duration_sec FROM media WHERE id=?').get(a.id) as
          { duration_sec: number | null } | undefined
      )?.duration_sec
  )
  if (!need.length) return
  const deadline = Date.now() + 30_000,
    root = await realpath(getDataDir()),
    project = join(root, 'projects', file.meta.id, 'media')
  const found: Array<{ id: string; durationSec: number }> = []
  for (let i = 0; i < need.length; i += 2) {
    const timeout = deadline - Date.now()
    if (timeout <= 0)
      throw new AccessFailure('INVALID_INPUT', 'precheck', '替换素材探测超时，请缩小本次标记批量')
    const outcomes = await Promise.allSettled(
      need.slice(i, i + 2).map(async (a) => {
        const stored = getMediaAbsPath(a.path)
        if (!stored) throw Error()
        const full = await realpath(stored),
          rel = relative(project, full)
        if (
          !rel ||
          rel === '..' ||
          rel.startsWith('..' + sep) ||
          isAbsolute(rel) ||
          full.startsWith('\\\\') ||
          full.startsWith('//') ||
          !(await stat(full)).isFile()
        )
          throw Error()
        const probe = await probeMedia(full, 'primary', {
          registeredAVFileTimeoutMs: Math.min(12_000, timeout)
        })
        if (
          !probe.ok ||
          probe.meta.kind !== a.kind ||
          !probe.meta.durationMs ||
          probe.meta.durationMs <= 0
        )
          throw Error()
        return { id: a.id, durationSec: probe.meta.durationMs / 1000 }
      })
    )
    for (const result of outcomes) {
      if (result.status === 'rejected')
        throw new AccessFailure(
          'INVALID_INPUT',
          'precheck',
          '无法确认本项目替换素材时长，请检查素材或 FFprobe'
        )
      found.push(result.value)
    }
  }
  // Cache only successful probes, never edit graph, create media, or accept caller-supplied paths.
  for (const r of found) updateMediaMetadata(r.id, { durationSec: r.durationSec })
}
export function prepareTimelineOps(file: ProjectFile, ops: GraphPatchOp[]): GraphPatchOp[] {
  const timelines = new Map<string, string>()
  for (const node of file.nodes) {
    if (node.type === 'timeline') {
      timelines.set(node.id, node.content.kind === 'text' ? node.content.text : '')
    }
  }
  let catalog: TimelineMediaCatalog | undefined
  let markerCount = 0
  return ops.map((op, index) => {
    if (op.action === 'node.update' && op.timelineEditPlan) {
      markerCount += op.timelineEditPlan.markers.length
      if (markerCount > 32)
        throw new AccessFailure('INVALID_INPUT', 'precheck', '一次最多处理 32 条轨道标记')
      if (
        !timelines.has(op.nodeId) ||
        Object.keys(op).some((k) => !['action', 'nodeId', 'timelineEditPlan'].includes(k))
      )
        throw new AccessFailure(
          'INVALID_INPUT',
          'precheck',
          `op[${index}]:timeline edits require a standalone timeline node update`
        )
      catalog ??= new Map(listMedia(file.meta.id).map((asset) => [asset.id, asset]))
      try {
        const text = compileTimelineEditPlan(
          timelines.get(op.nodeId)!,
          op.timelineEditPlan,
          catalog,
          (mediaId) => {
            const row = getDb()
              .prepare('SELECT duration_sec FROM media WHERE id = ?')
              .get(mediaId) as { duration_sec: number | null } | undefined
            return row?.duration_sec && row.duration_sec > 0
              ? Math.round(row.duration_sec * 1000)
              : undefined
          }
        )
        // Only this compiled node.update crosses the renderer boundary; the ordinary atomic undo/save path applies.
        // Explicitly switch to manual so the next render cannot rebuild over the approved edits.
        op = { action: 'node.update', nodeId: op.nodeId, text, config: { assembleMode: 'manual' } }
      } catch (error) {
        throw new AccessFailure(
          'INVALID_INPUT',
          'precheck',
          `op[${index}]:${error instanceof Error ? error.message : '无效的剪辑标记'}`
        )
      }
    }
    if (op.action === 'node.duplicate') {
      const source = timelines.get(op.nodeId)
      if (source === undefined) return op
      if (op.ref) timelines.set(op.ref, source)
    } else if (op.action === 'node.create') {
      if (op.nodeType !== 'timeline') return op
    } else if (op.action !== 'node.update' || !timelines.has(op.nodeId)) return op

    if (op.action !== 'node.duplicate' && op.media) {
      throw new AccessFailure(
        'INVALID_INPUT',
        'precheck',
        `op[${index}]:timeline-media-in-text-only`
      )
    }
    if (op.action === 'node.update' && op.text === undefined) return op
    const text = op.action === 'node.duplicate' ? timelines.get(op.nodeId)! : (op.text ?? '')
    const previous = op.action === 'node.update' ? timelines.get(op.nodeId) : undefined
    catalog ??= new Map(listMedia(file.meta.id).map((asset) => [asset.id, asset]))
    const prepared = prepareTimelineWrite(text, catalog, previous)
    if (!prepared.ok)
      throw new AccessFailure(prepared.code, 'precheck', `op[${index}]:${prepared.reason}`)
    if (op.action === 'node.duplicate') return op
    if (prepared.text.length > GRAPH_NODE_TEXT_MAX_CHARS) {
      throw new AccessFailure('INVALID_INPUT', 'precheck', `op[${index}]:timeline-text-too-large`)
    }
    const key = op.action === 'node.update' ? op.nodeId : op.ref
    if (key) timelines.set(key, prepared.text)
    return text === prepared.text ? op : { ...op, text: prepared.text }
  })
}

/**
 * Resolve only from this project's trusted media registry; no caller path/MIME is accepted.
 * Proposals and direct writes resolve every item before the desktop is touched, and again
 * at admission. Only the dedicated image/video asset nodes require a matching kind.
 */
function resolveNodeMedia(file: ProjectFile, ops: readonly GraphPatchOp[]): MediaResolutionMap {
  const resolutions: MediaResolutionMap = Object.create(null)
  const chatIssue = chatBodyEditIssue(file.nodes, ops)
  if (chatIssue !== undefined) throw new AccessFailure('INVALID_INPUT', 'precheck', `op[${chatIssue}]: chat.patch required`)
  if (!ops.some((op) => (op.action === 'node.create' || op.action === 'node.update') && op.media))
    return resolutions
  const catalog = new Map(listMedia(file.meta.id).map((asset) => [asset.id, asset]))
  const types = new Map<string, string>(file.nodes.map((node) => [node.id, node.type]))
  for (const [index, op] of ops.entries()) {
    if (op.action === 'node.duplicate') {
      const type = types.get(op.nodeId)
      if (type && op.ref) types.set(op.ref, type)
      continue
    }
    if (op.action !== 'node.create' && op.action !== 'node.update') continue
    const type = op.action === 'node.create' ? op.nodeType : types.get(op.nodeId)
    if (op.action === 'node.create' && op.ref) types.set(op.ref, op.nodeType)
    if (!op.media) continue
    const asset = catalog.get(op.media.mediaId)
    if (!asset) throw new AccessFailure('MEDIA_NOT_FOUND', 'precheck', `op[${index}]`)
    if (
      (type === 'image' && asset.kind !== 'image') ||
      (type === 'video-asset' && asset.kind !== 'video')
    ) {
      throw new AccessFailure('INVALID_INPUT', 'precheck', `op[${index}]:asset-kind-mismatch`)
    }
    resolutions[asset.id] = {
      mediaId: asset.id,
      mediaPath: asset.path,
      mediaMime: asset.mime,
      ...(asset.name ? { name: asset.name.slice(0, 200) } : {})
    }
  }
  return resolutions
}

export interface GraphPatchOpsContext {
  activeProjectId: () => string | null
  desktop?: AccessDesktop
}

/**
 * W3 实例升级：与 GUI 同一份 previewCompositeUpgrade 预检；阻断则拒绝且原实例不变。
 * 目标必须是已发布快照（摘要核对），通过后复用 graph.patch 的同一权威应用路径，
 * 不另建画布编辑路径。
 */
export async function applyCompositeUpgradeOp(
  ctx: GraphPatchOpsContext,
  input: Record<string, unknown>,
  markCommitted: () => void,
  markRolledBack?: () => void
): Promise<unknown> {
  const projectId = String(input.projectId ?? '')
  const nodeId = String(input.nodeId ?? '')
  const preview = previewCompositeUpgrade(projectId, nodeId, input.nextManifest)
  if (!preview.ok) {
    const detail =
      (preview.impact?.breaking ?? [])
        .map((item) => item.portId)
        .slice(0, 8)
        .join(',') ||
      preview.issues?.[0]?.code ||
      'invalid-next-manifest'
    throw new AccessFailure('UPGRADE_BLOCKED', 'precheck', detail)
  }
  const next = preview.nextManifest
  const record = getVerifiedCompositeVersion(next.capabilityId, next.version)
  if (!record) throw new AccessFailure('NOT_FOUND', 'precheck', 'published-version')
  const requested = parseCompositeManifest(next)
  const stored = parseCompositeManifest(record.manifest)
  if (
    !requested.ok ||
    !stored.ok ||
    canonicalCompositeJson(requested.manifest) !== canonicalCompositeJson(stored.manifest)
  )
    throw new AccessFailure('INVALID_INPUT', 'precheck', 'next-manifest-not-published-snapshot')
  let admissionWitness: string | null = null
  let patch: { graphVersion: number }
  try {
    patch = (await executeGraphPatchOp(
    ctx,
    projectId,
    ctx.activeProjectId(),
    {
      projectId,
      expectedGraphVersion: input.expectedGraphVersion,
      ops: [
        {
          action: 'node.update',
          nodeId,
          config: {
            capabilityId: next.capabilityId,
            version: next.version,
            contentHash: record.contentHash
          }
        }
      ]
    },
    markCommitted,
    () => {
      // The original preview is read-only; a durable runner can claim this
      // instance while the desktop validates the patch, without editing the graph.
      if (compositeInstanceHasActiveRun(projectId, nodeId))
        throw new AccessFailure('UPGRADE_BLOCKED', 'patch-admission', 'RESOURCE_BUSY')
      admissionWitness = projects.captureProjectRollbackWitness(projectId, input.expectedGraphVersion as number)
    },
    nodeId
  )) as { graphVersion: number }
  } catch (error) {
    // An explicit sender-bound renderer report is a necessary but insufficient
    // rollback witness. Never reinterpret a lost/late reply or an unchanged
    // fallback projection as a definitive failure. Only this operation owns
    // the admission snapshot and a non-retryable, verified rollback code.
    if (error instanceof DesktopAccessError && error.unknownOutcome &&
        error.code === 'COMPOSITE_REBIND_ROLLBACK_CANDIDATE' && admissionWitness &&
        ctx.activeProjectId() === projectId && markRolledBack) {
      const after = projects.captureProjectRollbackWitness(projectId, input.expectedGraphVersion as number)
      if (after !== null && after === admissionWitness) {
        markRolledBack()
        throw new AccessFailure('COMPOSITE_UPGRADE_ROLLED_BACK', 'patch-verify', 'original-snapshot-and-index-verified')
      }
    }
    throw error
  }
  const observed = projects.openProject(projectId)?.nodes.find(node => node.id === nodeId)
  let config: { capabilityId?: unknown; version?: unknown; contentHash?: unknown } | undefined
  try { config = JSON.parse(String(observed?.params?.config ?? '')) } catch { /* unknown */ }
  if (!observed || config?.capabilityId !== next.capabilityId || config?.version !== next.version || config?.contentHash !== record.contentHash)
    throw new AccessFailure('STORAGE_INCONSISTENT', 'patch-verify', 'fixed-binding-not-observed')
  return {
    projectId,
    nodeId,
    previousVersion: preview.previousVersion,
    version: next.version,
    graphVersion: patch.graphVersion
  }
}

/** 方案 A：外部 Agent 全 34 节点画布变更提案（校验并持久化为幽灵预览，零画布写入）。 */
export async function proposeGraphPatchOp(
  ctx: GraphPatchOpsContext,
  id: string,
  activeId: string | null | undefined,
  input: Record<string, unknown>
): Promise<unknown> {
  if (id !== activeId || !ctx.desktop)
    throw new AccessFailure(
      'ACTIVE_PROJECT_REQUIRED',
      'desktop-ownership',
      'project.open the target canvas first, then retry graph.patch.propose'
    )
  const current = projects.openProject(id)
  if (!current) throw new AccessFailure('NOT_FOUND', 'read')
  const expectedGraphVersion = input.expectedGraphVersion as number
  if (current.meta.graphVersion !== expectedGraphVersion) {
    throw new AccessFailure('REVISION_CONFLICT', 'precheck', undefined, current.meta.graphVersion)
  }
  if (
    (input.ops as GraphPatchOp[]).some((op) => op.action === 'node.update' && op.timelineEditPlan)
  ) {
    await primeTimelineReplacementDurations(current, input.ops as GraphPatchOp[])
    if (
      ctx.activeProjectId() !== id ||
      projects.openProject(id)?.meta.graphVersion !== current.meta.graphVersion
    )
      throw new AccessFailure('REVISION_CONFLICT', 'precheck', 'canvas changed while preparing')
  }
  const patchOps = prepareTimelineOps(current, input.ops as GraphPatchOp[])
  const resolved = resolvePatchReferences(patchOps, {
    nodes: current.nodes,
    edges: current.edges
  })
  if (!resolved.ok)
    throw new AccessFailure(
      'PATCH_REFERENCE_INVALID',
      'precheck',
      resolved.errors
        .slice(0, 5)
        .map((e) => `op[${e.index}]:${e.code}`)
        .join(',')
    )
  const chatOpCount = patchOps.filter((op) => op.action === 'chat.patch').length
  if (chatOpCount > 0 && chatOpCount !== patchOps.length)
    throw new AccessFailure(
      'MIXED_PATCH_UNSUPPORTED',
      'precheck',
      'chat.patch must be submitted in its own batch'
    )
  resolveNodeMedia(current, patchOps)
  for (const op of patchOps) {
    if (op.action === 'chat.patch') {
      const chatNode = current.nodes.find((candidate) => candidate.id === op.nodeId)
      if (!chatNode || chatNode.type !== 'chat')
        throw new AccessFailure('CHAT_NODE_REQUIRED', 'precheck', op.nodeId.slice(0, 60))
    }
    if (op.action === 'node.create' || op.action === 'node.update') {
      const cfg = op.config as Record<string, unknown> | undefined
      if (
        cfg &&
        !cfg.manifest &&
        typeof cfg.capabilityId === 'string' &&
        typeof cfg.version === 'string'
      ) {
        const isComposite =
          op.action === 'node.create'
            ? op.nodeType === 'composite'
            : current.nodes.find((node) => node.id === op.nodeId)?.type === 'composite'
        if (!isComposite)
          throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-ref-on-non-composite')
        const record = getVerifiedCompositeVersion(cfg.capabilityId, cfg.version)
        if (!record) throw new AccessFailure('NOT_FOUND', 'precheck', 'published-version')
        if (typeof cfg.contentHash === 'string' && cfg.contentHash !== record.contentHash)
          throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-content-hash-mismatch')
      }
    }
  }
  const precheck = precheckGraphPatchOps({
    ops: patchOps,
    currentFile: current,
    resolveCompositeManifest: (capabilityId, version) =>
      getVerifiedCompositeVersion(capabilityId, version)?.manifest
  })
  if (!precheck.ok) {
    throw new AccessFailure(precheck.issue.code, 'precheck', precheck.issue.detail)
  }
  const preview = buildGraphPatchPreview({
    projectId: id,
    name: typeof input.name === 'string' ? input.name : undefined,
    expectedGraphVersion,
    autoLayout: input.autoLayout === true,
    ops: patchOps,
    currentFile: current
  })
  const markers = (input.ops as GraphPatchOp[]).flatMap((op) =>
    op.action === 'node.update' && op.timelineEditPlan
      ? op.timelineEditPlan.markers.map((m) => {
          const target = `${m.trackId} / ${m.clipId}`
            .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
            .slice(0, 80)
          return m.action === 'replace'
            ? `${target}：${m.startMs}–${m.endMs}ms 换为 ${m.mediaId} 从 ${m.sourceInMs}ms，${m.audio === 'mute' ? '静音' : '使用替换素材原声'}`
            : `${target}：移至 ${m.startMs}ms`
        })
      : []
  )
  if (markers.length) {
    preview.summary.timelineMarkers = markers
    preview.markerSourceOps = input.ops as GraphPatchOp[]
  }
  saveGraphPatchPreview(getDb(), preview)
  return {
    projectId: id,
    previewId: preview.buildId,
    name: preview.name,
    state: 'preview' as const,
    expectedGraphVersion: preview.expectedGraphVersion,
    autoLayout: preview.autoLayout,
    summary: preview.summary,
    nodeCount: preview.nodes.length,
    edgeCount: preview.edges.length
  }
}

/** 方案 A：经 BL-01 桌面人工确认后，将已持久化的幽灵预览通过 executeGraphPatchOp 原子落盘。 */
export async function confirmGraphPatchOp(
  ctx: GraphPatchOpsContext,
  id: string,
  activeId: string | null | undefined,
  input: Record<string, unknown>,
  diagnostics: AccessDiagnosticsContext,
  markCommitted: () => void
): Promise<unknown> {
  const previewId = String(input.previewId ?? '')
  const preview = getGraphPatchPreview(getDb(), id, previewId)
  if (!preview) throw new AccessFailure('NOT_FOUND', 'read', 'preview-not-found')
  if (preview.state === 'discarded')
    throw new AccessFailure('INVALID_INPUT', 'precheck', 'preview-discarded')
  if (preview.state === 'committed')
    throw new AccessFailure('INVALID_INPUT', 'precheck', 'preview-already-committed')

  // 在弹出桌面人工确认前先检查画布版本，避免用户点击允许后再遭遇版本冲突。
  const current = projects.openProject(id)
  if (!current) throw new AccessFailure('NOT_FOUND', 'read')
  if (current.meta.graphVersion !== preview.expectedGraphVersion) {
    throw new AccessFailure(
      'REVISION_CONFLICT',
      'precheck',
      `expected ${preview.expectedGraphVersion}, current ${current.meta.graphVersion}; re-propose with currentGraphVersion`,
      current.meta.graphVersion
    )
  }

  if (preview.markerSourceOps) await primeTimelineReplacementDurations(current,preview.markerSourceOps)
  if (preview.markerSourceOps && JSON.stringify(prepareTimelineOps(current, preview.markerSourceOps)) !== JSON.stringify(preview.ops)) {
    throw new AccessFailure('REVISION_CONFLICT', 'precheck', 'timeline-source-changed: re-propose')
  }
  const impact = getGraphPatchDeletionImpact(current, preview.ops)
  const summary = { ...preview.summary, edgeDeleted: impact.edges.length }
  const decision = await requestHumanDecision({
    operation: 'graph.patch.confirm',
    desktop: ctx.desktop,
    projectId: id,
    activeProjectId: activeId ?? null,
    prompt: {
      title: '允许外部画布变更落盘？',
      message: graphPatchConfirmationMessage(preview.name, summary, impact),
      confirmText: '允许落画布'
    },
    diagnostics
  })
  if (!decision.ok) {
    throw new AccessFailure(decision.code, 'human-decision', decision.detail)
  }

  const applied = (await executeGraphPatchOp(
    ctx,
    id,
    activeId,
    {
      expectedGraphVersion: preview.expectedGraphVersion,
      ops: preview.markerSourceOps ?? preview.ops,
      autoLayout: preview.autoLayout
    },
    markCommitted
  )) as Record<string, unknown>

  updateGraphPatchPreviewState(getDb(), id, previewId, 'committed')
  return {
    ...applied,
    previewId,
    state: 'committed' as const
  }
}

/** 方案 A：取消待确认的画布变更幽灵预览（已落盘则幂等返回 committed）。 */
export function discardGraphPatchOp(id: string, input: Record<string, unknown>): unknown {
  const previewId = String(input.previewId ?? '')
  const updated = updateGraphPatchPreviewState(getDb(), id, previewId, 'discarded')
  if (!updated) throw new AccessFailure('NOT_FOUND', 'read', 'preview-not-found')
  return {
    projectId: id,
    previewId,
    state: updated.state
  }
}

/** F2 画布编辑的权威应用：dispatch 与 composite.upgrade.apply 共用同一条准入/应用/核对路径。 */
export async function executeGraphPatchOp(
  ctx: GraphPatchOpsContext,
  id: string,
  activeId: string | null | undefined,
  input: Record<string, unknown>,
  markCommitted: () => void,
  validateAdmission?: () => void,
  upgradeNodeId?: string
): Promise<unknown> {
  if (id !== activeId || !ctx.desktop)
    throw new AccessFailure(
      'ACTIVE_PROJECT_REQUIRED',
      'desktop-ownership',
      'project.open the target canvas first, then retry graph.patch'
    )
  const current = projects.openProject(id)
  if (!current) throw new AccessFailure('NOT_FOUND', 'read')
  if (current.meta.graphVersion !== input.expectedGraphVersion) throw new AccessFailure('REVISION_CONFLICT','precheck',undefined,current.meta.graphVersion)
  const resolved = resolvePatchReferences(input.ops as GraphPatchOp[], {
    nodes: current.nodes,
    edges: current.edges
  })
  if (!resolved.ok)
    throw new AccessFailure(
      'PATCH_REFERENCE_INVALID',
      'precheck',
      resolved.errors
        .slice(0, 5)
        .map((e) => `op[${e.index}]:${e.code}`)
        .join(',')
    )
  const mediaResolutions = resolveNodeMedia(current, input.ops as GraphPatchOp[])
  const chatMediaResolutions: MediaResolutionMap = Object.create(null)
  if((input.ops as GraphPatchOp[]).some(op=>op.action==='node.update' && op.timelineEditPlan)){
    await primeTimelineReplacementDurations(current,input.ops as GraphPatchOp[])
    if(ctx.activeProjectId()!==id || projects.openProject(id)?.meta.graphVersion!==current.meta.graphVersion)
      throw new AccessFailure('REVISION_CONFLICT','precheck', 'canvas changed while preparing')
  }
  const patchOps = prepareTimelineOps(current, input.ops as GraphPatchOp[])
  const chatOpCount = patchOps.filter((op) => op.action === 'chat.patch').length
  if (chatOpCount > 0 && chatOpCount !== patchOps.length)
    throw new AccessFailure(
      'MIXED_PATCH_UNSUPPORTED',
      'precheck',
      'chat.patch must be submitted in its own graph.patch batch'
    )
  for (const op of patchOps) {
    if (op.action !== 'chat.patch') continue
    const chatNode = current.nodes.find((candidate) => candidate.id === op.nodeId)
    if (!chatNode || chatNode.type !== 'chat')
      throw new AccessFailure('CHAT_NODE_REQUIRED', 'precheck', op.nodeId.slice(0, 60))
    for (const chatOp of op.ops) {
      if (chatOp.action !== 'chat.message.append' || !chatOp.message.images) continue
      for (const image of chatOp.message.images) {
        const asset = listMedia(id).find((candidate) => candidate.id === image.mediaId)
        if (!asset) throw new AccessFailure('MEDIA_NOT_FOUND', 'precheck', image.mediaId)
        chatMediaResolutions[image.mediaId] = {
          mediaId: asset.id,
          mediaPath: asset.path,
          mediaMime: asset.mime,
          ...(asset.name ? { name: asset.name.slice(0, 200) } : {})
        }
      }
    }
  }
  const compositeResolutions: CompositeResolutionMap = {}
  for (const [opIndex, op] of patchOps.entries()) {
    if (op.action !== 'node.create' && op.action !== 'node.update') continue
    const cfg = op.config as Record<string, unknown> | undefined
    if (
      !cfg ||
      cfg.manifest ||
      typeof cfg.capabilityId !== 'string' ||
      typeof cfg.version !== 'string'
    )
      continue
    const isComposite =
      op.action === 'node.create'
        ? op.nodeType === 'composite'
        : current.nodes.find((node) => node.id === op.nodeId)?.type === 'composite'
    if (!isComposite)
      throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-ref-on-non-composite')
    const record = getVerifiedCompositeVersion(cfg.capabilityId, cfg.version)
    if (!record) throw new AccessFailure('NOT_FOUND', 'precheck', 'published-version')
    if (typeof cfg.contentHash === 'string' && cfg.contentHash !== record.contentHash)
      throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-content-hash-mismatch')
    const key =
      op.action === 'node.create'
        ? op.ref
          ? `ref:${op.ref}`
          : `index:${opIndex}`
        : `node:${op.nodeId}`
    compositeResolutions[key] = { manifest: record.manifest, contentHash: record.contentHash }
  }
  const patchResult = await ctx.desktop.run(
    {
      action: 'graph-patch',
      projectId: id,
      ops: patchOps,
      expectedGraphVersion: input.expectedGraphVersion as number,
      ...(input.autoLayout ? { autoLayout: true } : {}),
      ...(Object.keys(mediaResolutions).length ? { mediaResolutions } : {}),
      ...(Object.keys(chatMediaResolutions).length ? { mediaResolutions: chatMediaResolutions } : {}),
      ...(Object.keys(compositeResolutions).length ? { compositeResolutions } : {})
    },
    (version) => {
      if (ctx.activeProjectId() !== id)
        throw new AccessFailure('RESOURCE_BUSY', 'desktop-ownership')
      assertProjectHasNoActiveTasks(id, upgradeNodeId ? { nodeId: upgradeNodeId, phase: 'patch-admission' } : undefined)
      const admitted = projects.openProject(id)
      if (!admitted || admitted.meta.graphVersion !== version)
        throw new AccessFailure('REVISION_CONFLICT', 'patch-admission')
      const rechecked = prepareTimelineOps(admitted,input.ops as GraphPatchOp[])
      if (JSON.stringify(rechecked)!==JSON.stringify(patchOps)) throw new AccessFailure('REVISION_CONFLICT','patch-admission','timeline-source-changed')
      resolveNodeMedia(admitted, patchOps)
      validateAdmission?.()
      markCommitted()
      return admitted.meta
    }
  )
  const savedFile = projects.openProject(id)
  if (!savedFile || savedFile.meta.graphVersion !== patchResult.graphVersion)
    throw new AccessFailure('REVISION_CONFLICT', 'patch-verify')
  const payload = (patchResult.result ?? {}) as {
    created?: Array<{ ref?: string; nodeId?: string }>
    groups?: Array<{ ref?: string; groupId?: string }>
    counts?: Partial<
      Record<
        'nodeCreated' | 'nodeUpdated' | 'nodeDeleted' | 'edgeCreated' | 'edgeDeleted',
        number
      >
    >
    layout?: { mode?: string; moved?: number }
  }
  const createdNodes = (payload.created ?? []).filter(
    (c): c is { ref?: string; nodeId: string } => typeof c.nodeId === 'string'
  )
  for (const created of createdNodes) {
    const persisted =
      savedFile.nodes.some((n) => n.id === created.nodeId) ||
      savedFile.edges.some((e) => e.id === created.nodeId)
    if (!persisted)
      throw new AccessFailure('STORAGE_INCONSISTENT', 'patch-verify', created.nodeId.slice(0, 60))
  }
  const zero = { nodeCreated: 0, nodeUpdated: 0, nodeDeleted: 0, edgeCreated: 0, edgeDeleted: 0 }
  const counts = { ...zero, ...(payload.counts ?? {}) }
  return {
    projectId: id,
    graphVersion: patchResult.graphVersion,
    saved: true,
    created: createdNodes.map((c) => ({ ...(c.ref ? { ref: c.ref } : {}), nodeId: c.nodeId })),
    groups: (payload.groups ?? []).filter(
      (group): group is { ref?: string; groupId: string } =>
        typeof (group as { groupId?: unknown }).groupId === 'string'
    ),
    applied: counts,
    ...(payload.layout &&
    (payload.layout.mode === 'flow' ||
      payload.layout.mode === 'lanes' ||
      payload.layout.mode === 'grid')
      ? { layout: { mode: payload.layout.mode, moved: payload.layout.moved ?? 0 } }
      : {})
  }
}

/**
 * L2 智能整理：与 graph.patch 同一权威宿主握手（版本核对 → 准入 → 原子应用 →
 * 保存屏障 → 落盘核对）。
 */
export async function executeGraphLayoutOp(
  ctx: GraphPatchOpsContext,
  id: string,
  activeId: string | null | undefined,
  input: Record<string, unknown>,
  markCommitted: () => void
): Promise<unknown> {
  if (id !== activeId || !ctx.desktop)
    throw new AccessFailure(
      'ACTIVE_PROJECT_REQUIRED',
      'desktop-ownership',
      'project.open the target canvas first, then retry graph.layout'
    )
  const current = projects.openProject(id)
  if (!current) throw new AccessFailure('NOT_FOUND', 'read')
  const nodeIds = input.nodeIds as string[] | undefined
  if (nodeIds) {
    const known = new Set(current.nodes.map((node) => node.id))
    const missing = nodeIds.filter((nodeId) => !known.has(nodeId))
    if (missing.length > 0)
      throw new AccessFailure('NODE_NOT_FOUND', 'precheck', missing[0]!.slice(0, 60))
  }
  const layoutResult = await ctx.desktop.run(
    {
      action: 'graph-layout',
      projectId: id,
      layoutMode: (input.mode as 'auto' | 'flow' | 'lanes' | 'grid' | undefined) ?? 'auto',
      ...(nodeIds ? { nodeIds } : {}),
      expectedGraphVersion: input.expectedGraphVersion as number
    },
    (version) => {
      if (ctx.activeProjectId() !== id)
        throw new AccessFailure('RESOURCE_BUSY', 'desktop-ownership')
      assertProjectHasNoActiveTasks(id)
      const admitted = projects.openProject(id)
      if (!admitted || admitted.meta.graphVersion !== version)
        throw new AccessFailure('REVISION_CONFLICT', 'layout-admission')
      markCommitted()
      return admitted.meta
    }
  )
  const savedFile = projects.openProject(id)
  if (!savedFile || savedFile.meta.graphVersion !== layoutResult.graphVersion)
    throw new AccessFailure('REVISION_CONFLICT', 'layout-verify')
  const payload = (layoutResult.result ?? {}) as { mode?: string; moved?: number }
  const mode =
    payload.mode === 'flow' || payload.mode === 'lanes' || payload.mode === 'grid'
      ? payload.mode
      : 'grid'
  return {
    projectId: id,
    graphVersion: layoutResult.graphVersion,
    saved: true,
    mode,
    moved: payload.moved ?? 0
  }
}
