// 所有项目显示全部可创建节点，旧配置只供兼容读取。
import type { WorkspaceProfile } from '../../shared/workspace-profile'
import { allWorkspaceProfile } from '../../shared/workspace-profile'
import { DesktopAccessError } from './desktop'
import * as projects from '../store/projects.repo'

function refuse(code: string, detail?: string): never {
  throw new DesktopAccessError(code, false, `node-visibility:${detail ?? code}`)
}

/** 生效后失败：项目文件可能已改变，保守按 unknown 交由调用方重读核对。 */
function unknownFailure(code: string, detail?: string): never {
  throw new DesktopAccessError(code, true, `node-visibility:${detail ?? code}`)
}

function creatableNodeTypeIds(): string[] {
  return [...allWorkspaceProfile().visibleNodeTypeIds]
}

function projectIdOf(input: Record<string, unknown>): string {
  return input.projectId as string
}

function profileDto(profile: WorkspaceProfile): {
  presetId: WorkspaceProfile['presetId']
  visibleNodeTypeIds: string[]
  nodeSetRevision: number
} {
  return {
    presetId: profile.presetId,
    visibleNodeTypeIds: [...profile.visibleNodeTypeIds],
    nodeSetRevision: profile.nodeSetRevision ?? 0
  }
}

function getVisibility(input: Record<string, unknown>): unknown {
  const projectId = projectIdOf(input)
  const file = projects.openProject(projectId)
  if (!file) refuse('NOT_FOUND', 'project')
  const creatable = creatableNodeTypeIds()
  const creatableSet = new Set(creatable)
  const saved = file.workspaceProfile
  const base = {
    projectId,
    graphVersion: file.meta.graphVersion,
    creatableNodeTypeIds: creatable,
    creatableCount: creatable.length
  }
  // 旧项目：从未保存过可见集。运行时会话按"全部可创建节点"解释，不能伪造成 general。
  if (!saved) {
    return {
      ...base,
      profile: null,
      effectiveVisibleNodeTypeIds: creatable,
      savedButNotCreatable: [],
      visibleCount: creatable.length,
      source: 'legacy-all-visible' as const
    }
  }
  const effective = creatable
  const savedButNotCreatable = saved.visibleNodeTypeIds.filter((type) => !creatableSet.has(type))
  return {
    ...base,
    profile: profileDto(saved),
    effectiveVisibleNodeTypeIds: effective,
    savedButNotCreatable,
    visibleCount: effective.length,
    source: 'saved-profile' as const
  }
}

function setVisibility(input: Record<string, unknown>): unknown {
  const projectId = projectIdOf(input)
  const before = projects.openProject(projectId)
  if (!before) refuse('NOT_FOUND', 'project')
  const requested = input.visibleNodeTypeIds as string[]
  if (requested.length === 0) refuse('EMPTY_NODE_VISIBILITY')
  const creatable = creatableNodeTypeIds()
  const creatableSet = new Set(creatable)
  const unknown = requested.filter((type) => !creatableSet.has(type))
  if (unknown.length > 0)
    refuse('UNKNOWN_NODE_TYPE', [...new Set(unknown)].slice(0, 5).join(','))
  const seen = new Set<string>()
  const duplicates: string[] = []
  for (const type of requested) {
    if (seen.has(type)) duplicates.push(type)
    else seen.add(type)
  }
  if (duplicates.length > 0)
    refuse('DUPLICATE_NODE_TYPE', [...new Set(duplicates)].slice(0, 5).join(','))
  if (seen.size !== creatable.length) refuse('ALL_NODES_REQUIRED', 'all-creatable-nodes-required')
  const profile = allWorkspaceProfile()
  const ordered = profile.visibleNodeTypeIds
  const previous = creatable
  let meta
  try {
    // 正式保存机制：写锁 + tmp/rename + 索引更新时间；不推进 graphVersion。
    meta = projects.saveWorkspaceProfile(projectId, profile)
  } catch {
    refuse('SAVE_FAILED', 'save')
  }
  if (!meta) refuse('NOT_FOUND', 'project')
  const after = projects.openProject(projectId)
  const savedProfile = after?.workspaceProfile
  if (!after || !savedProfile)
    unknownFailure('STORAGE_INCONSISTENT', 'verify')
  const savedIds = savedProfile.visibleNodeTypeIds
  // 核对落盘结果与请求集合一致（顺序已按可创建顺序归一）。
  if (
    savedIds.length !== ordered.length ||
    savedIds.some((type, index) => type !== ordered[index])
  )
    unknownFailure('STORAGE_INCONSISTENT', 'verify')
  const previousSet = new Set(previous)
  const savedSet = new Set(savedIds)
  return {
    projectId,
    graphVersion: after.meta.graphVersion,
    saved: true as const,
    profile: profileDto(savedProfile),
    visibleCount: savedIds.length,
    added: savedIds.filter((type) => !previousSet.has(type)),
    removed: previous.filter((type) => !savedSet.has(type)),
    desktopReloadRequired: false
  }
}

/** project.nodeVisibility.* 的统一入口。 */
export function runProjectSettingsOperation(
  operation: string,
  input: Record<string, unknown>
): unknown {
  switch (operation) {
    case 'project.nodeVisibility.get':
      return getVisibility(input)
    case 'project.nodeVisibility.set':
      return setVisibility(input)
    default:
      throw new DesktopAccessError('UNSUPPORTED_OPERATION', false, 'project-settings-dispatch')
  }
}
