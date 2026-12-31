import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { nanoid } from 'nanoid'
import {
  PROJECT_CREATIVE_ANCHOR_LIMIT,
  PROJECT_CREATIVE_NOTE_LIMIT,
  ProjectAnchorRoleSchema,
  ProjectCreativeBriefSchema,
  emptyProjectCreativeProfile,
  projectCreativeProfileOf,
  renderProjectCreativeMarkdown,
  type ProjectAnchorIntegrity,
  type ProjectAnchorIssue,
  type ProjectCreativeAnchor,
  type ProjectCreativeAnchorView,
  type ProjectCreativeBrief,
  type ProjectCreativeContextSnapshot,
  type ProjectCreativeProfile,
  type ProjectCreativeProfileView,
  type ProjectCreativeState,
  type UpsertProjectCreativeAnchorInput
} from '../../shared/project-creative'
import { getMediaAbsPath, getMediaAsset } from './media.repo'
import * as projects from './projects.repo'

/** 项目创作档案的业务错误；上层入口统一转换为各自的回执。 */
export class ProjectCreativeError extends Error {
  constructor(
    readonly code: string,
    readonly detail?: string
  ) {
    super(code)
  }
}

interface DigestCacheEntry {
  size: number
  mtimeMs: number
  digest: string
}

const digestCache = new Map<string, DigestCacheEntry>()
const DIGEST_CACHE_LIMIT = 64

function sha256File(absPath: string): string {
  const info = statSync(absPath)
  const cached = digestCache.get(absPath)
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
    return cached.digest
  }
  const hash = createHash('sha256')
  const fd = openSync(absPath, 'r')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let position = 0
    while (true) {
      const read = readSync(fd, buffer, 0, buffer.length, position)
      if (read <= 0) break
      hash.update(buffer.subarray(0, read))
      position += read
    }
  } finally {
    closeSync(fd)
  }
  const digest = hash.digest('hex')
  if (digestCache.size >= DIGEST_CACHE_LIMIT) {
    const first = digestCache.keys().next().value
    if (first) digestCache.delete(first)
  }
  digestCache.set(absPath, { size: info.size, mtimeMs: info.mtimeMs, digest })
  return digest
}

/** 校验媒体属于当前项目且磁盘文件存在，返回可读绝对路径与媒体 ID。 */
function resolveProjectMedia(projectId: string, mediaId: string): { absPath: string } {
  const media = getMediaAsset(mediaId)
  if (!media) throw new ProjectCreativeError('ANCHOR_MEDIA_MISSING', '媒体索引不存在')
  const normalized = media.path.replace(/\\/g, '/')
  if (!normalized.startsWith(`projects/${projectId}/media/`)) {
    throw new ProjectCreativeError('ANCHOR_MEDIA_NOT_IN_PROJECT', '媒体不属于当前项目')
  }
  const absPath = getMediaAbsPath(media.path)
  if (!absPath) throw new ProjectCreativeError('ANCHOR_MEDIA_MISSING', '媒体路径无效')
  try {
    const info = statSync(absPath)
    if (!info.isFile()) throw new Error('NOT_FILE')
  } catch {
    throw new ProjectCreativeError('ANCHOR_MEDIA_MISSING', '媒体文件不存在')
  }
  return { absPath }
}

function anchorView(projectId: string, anchor: ProjectCreativeAnchor): ProjectCreativeAnchorView {
  if (anchor.status !== 'confirmed') {
    return { ...anchor, integrity: 'unverified' as const }
  }
  let digest: string
  try {
    digest = sha256File(resolveProjectMedia(projectId, anchor.mediaId).absPath)
  } catch (error) {
    if (error instanceof ProjectCreativeError && error.code === 'ANCHOR_MEDIA_MISSING') {
      return { ...anchor, integrity: 'missing', issue: 'ANCHOR_MEDIA_MISSING' }
    }
    throw error
  }
  if (!anchor.mediaDigest) {
    return { ...anchor, integrity: 'unverified', issue: 'ANCHOR_MEDIA_UNVERIFIED' }
  }
  if (digest !== anchor.mediaDigest) {
    return { ...anchor, integrity: 'changed', issue: 'ANCHOR_MEDIA_CHANGED' }
  }
  return { ...anchor, integrity: 'verified' }
}

function profileView(
  projectId: string,
  profile: ProjectCreativeProfile
): ProjectCreativeProfileView {
  return { ...profile, anchors: profile.anchors.map((anchor) => anchorView(projectId, anchor)) }
}

/** 读取并投影项目创作档案（含已确认锚点的媒体摘要校验）。 */
export function getProjectCreativeView(projectId: string): ProjectCreativeState {
  const file = projects.openProject(projectId)
  if (!file) throw new ProjectCreativeError('NOT_FOUND', '项目不存在')
  const profile = projectCreativeProfileOf(file.creativeProfile)
  const view = profileView(projectId, profile)
  return {
    projectId,
    graphVersion: file.meta.graphVersion,
    creativeRevision: view.revision,
    profile: view,
    markdown: renderProjectCreativeMarkdown(view)
  }
}

/** 任务启动时冻结一份项目创作档案快照，供本次 Run 的受控阶段输入使用。 */
export function captureProjectCreativeContext(projectId: string): ProjectCreativeContextSnapshot {
  const state = getProjectCreativeView(projectId)
  return {
    projectId,
    creativeRevision: state.creativeRevision,
    capturedAt: Date.now(),
    profile: state.profile
  }
}

function checkBrief(brief: unknown): ProjectCreativeBrief {
  const parsed = ProjectCreativeBriefSchema.safeParse(brief)
  if (!parsed.success) throw new ProjectCreativeError('INVALID_INPUT', 'brief')
  return parsed.data
}

/** 更新项目说明书；调用方必须携带读取时的 creativeRevision 防覆盖。 */
export function updateProjectCreativeBrief(
  projectId: string,
  expectedCreativeRevision: number,
  brief: ProjectCreativeBrief
): ProjectCreativeState {
  const validBrief = checkBrief(brief)
  const saved = projects.saveProjectCreativeProfile(
    projectId,
    expectedCreativeRevision,
    (current) => ({
      ...current,
      brief: { ...validBrief }
    })
  )
  if (!saved) throw new ProjectCreativeError('NOT_FOUND', '项目不存在')
  return getProjectCreativeView(projectId)
}

function findAnchor(profile: ProjectCreativeProfile, anchorId: string): ProjectCreativeAnchor {
  const anchor = profile.anchors.find((item) => item.anchorId === anchorId)
  if (!anchor) throw new ProjectCreativeError('ANCHOR_NOT_FOUND', '锚点不存在')
  return anchor
}

/** 新增或修改视觉参考锚点；外部/候选不改变为已确认状态，确认必须单独由用户触发。 */
export function upsertProjectCreativeAnchor(
  projectId: string,
  expectedCreativeRevision: number,
  input: UpsertProjectCreativeAnchorInput
): { state: ProjectCreativeState; anchorId: string } {
  const roleResult = ProjectAnchorRoleSchema.safeParse(input.role)
  if (!roleResult.success) throw new ProjectCreativeError('INVALID_INPUT', 'role')
  const note = input.note ?? ''
  if (typeof note !== 'string' || note.length > PROJECT_CREATIVE_NOTE_LIMIT) {
    throw new ProjectCreativeError('INVALID_INPUT', 'note')
  }
  resolveProjectMedia(projectId, input.mediaId)

  let resolvedAnchorId = input.anchorId
  const saved = projects.saveProjectCreativeProfile(
    projectId,
    expectedCreativeRevision,
    (current) => {
      const now = Date.now()
      let index = resolvedAnchorId
        ? current.anchors.findIndex((item) => item.anchorId === resolvedAnchorId)
        : -1
      if (!resolvedAnchorId) {
        do {
          resolvedAnchorId = `anc_${nanoid(10)}`
        } while (current.anchors.some((item) => item.anchorId === resolvedAnchorId))
        index = -1
      }
      if (index < 0 && current.anchors.length >= PROJECT_CREATIVE_ANCHOR_LIMIT) {
        throw new ProjectCreativeError('CREATIVE_ANCHOR_LIMIT', '锚点数量已达上限')
      }
      const nextAnchor: ProjectCreativeAnchor = {
        anchorId: resolvedAnchorId,
        mediaId: input.mediaId,
        role: roleResult.data,
        status: 'candidate',
        note,
        createdAt: index >= 0 ? current.anchors[index].createdAt : now,
        updatedAt: now
      }
      const anchors =
        index >= 0
          ? current.anchors.map((item, i) => (i === index ? nextAnchor : item))
          : [...current.anchors, nextAnchor]
      return { ...current, anchors }
    }
  )
  if (!saved) throw new ProjectCreativeError('NOT_FOUND', '项目不存在')
  return { state: getProjectCreativeView(projectId), anchorId: resolvedAnchorId! }
}

/** 真人确认后绑定当前媒体 SHA-256；确认状态不自动产生。 */
export function confirmProjectCreativeAnchor(
  projectId: string,
  expectedCreativeRevision: number,
  anchorId: string
): ProjectCreativeState {
  const before = getProjectCreativeView(projectId)
  const existingView = before.profile.anchors.find((item) => item.anchorId === anchorId)
  if (!existingView) throw new ProjectCreativeError('ANCHOR_NOT_FOUND', '锚点不存在')
  if (existingView.status === 'disabled') {
    throw new ProjectCreativeError('ANCHOR_DISABLED', '已停用锚点不能确认')
  }
  const resolved = resolveProjectMedia(projectId, existingView.mediaId)
  const digest = sha256File(resolved.absPath)
  if (existingView.status === 'confirmed' && existingView.mediaDigest) {
    if (existingView.mediaDigest !== digest) {
      throw new ProjectCreativeError(
        'ANCHOR_MEDIA_CHANGED',
        '媒体内容已变化，请重新添加为候选锚点后再确认'
      )
    }
    if (before.creativeRevision !== expectedCreativeRevision) {
      throw new projects.ProjectCreativeRevisionConflictError(
        expectedCreativeRevision,
        before.creativeRevision
      )
    }
    return before
  }
  const saved = projects.saveProjectCreativeProfile(
    projectId,
    expectedCreativeRevision,
    (current) => {
      const target = findAnchor(current, anchorId)
      if (target.status === 'disabled') {
        throw new ProjectCreativeError('ANCHOR_DISABLED', '已停用锚点不能确认')
      }
      const now = Date.now()
      return {
        ...current,
        anchors: current.anchors.map((item) =>
          item.anchorId === anchorId
            ? {
                ...item,
                status: 'confirmed' as const,
                mediaDigest: digest,
                confirmedAt: now,
                updatedAt: now
              }
            : item
        )
      }
    }
  )
  if (!saved) throw new ProjectCreativeError('NOT_FOUND', '项目不存在')
  return getProjectCreativeView(projectId)
}

/** 停用锚点：保留记录但不再作为有效参考。 */
export function disableProjectCreativeAnchor(
  projectId: string,
  expectedCreativeRevision: number,
  anchorId: string
): ProjectCreativeState {
  const saved = projects.saveProjectCreativeProfile(
    projectId,
    expectedCreativeRevision,
    (current) => {
      const target = findAnchor(current, anchorId)
      if (target.status === 'disabled') return current
      const now = Date.now()
      return {
        ...current,
        anchors: current.anchors.map((item) =>
          item.anchorId === anchorId
            ? { ...item, status: 'disabled' as const, updatedAt: now }
            : item
        )
      }
    }
  )
  if (!saved) throw new ProjectCreativeError('NOT_FOUND', '项目不存在')
  return getProjectCreativeView(projectId)
}

export { emptyProjectCreativeProfile }
export type { ProjectAnchorIntegrity, ProjectAnchorIssue }
