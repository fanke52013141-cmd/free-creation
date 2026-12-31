import { z } from 'zod'

/**
 * 项目创作档案（项目说明书 + 视觉参考锚点）。
 *
 * 这是项目里唯一可编辑的创作档案事实源，随 project.json 一起保存。
 * Markdown 只是由结构化档案派生的查看/导出投影，不反向作为写入源。
 * 修改档案只推进独立的 creativeRevision，不推进图版本 graphVersion。
 */
export const PROJECT_CREATIVE_SCHEMA_VERSION = 1 as const
export const PROJECT_CREATIVE_ANCHOR_LIMIT = 64
export const PROJECT_CREATIVE_BRIEF_LIMITS = {
  goal: 4000,
  audience: 2000,
  style: 4000,
  mustKeep: 4000,
  mustAvoid: 4000,
  delivery: 2000
} as const
export const PROJECT_CREATIVE_NOTE_LIMIT = 500

export const PROJECT_ANCHOR_ROLES = [
  'primary-style',
  'brand-element',
  'character',
  'composition',
  'other'
] as const
export const PROJECT_ANCHOR_STATUSES = ['candidate', 'confirmed', 'disabled'] as const
export const PROJECT_ANCHOR_INTEGRITIES = ['verified', 'unverified', 'missing', 'changed'] as const
export const PROJECT_ANCHOR_ISSUES = [
  'ANCHOR_MEDIA_MISSING',
  'ANCHOR_MEDIA_CHANGED',
  'ANCHOR_MEDIA_UNVERIFIED'
] as const

export const ProjectAnchorRoleSchema = z.enum(PROJECT_ANCHOR_ROLES)
export const ProjectAnchorStatusSchema = z.enum(PROJECT_ANCHOR_STATUSES)
export const ProjectAnchorIntegritySchema = z.enum(PROJECT_ANCHOR_INTEGRITIES)
export const ProjectAnchorIssueSchema = z.enum(PROJECT_ANCHOR_ISSUES)

export const ProjectCreativeBriefSchema = z
  .object({
    goal: z.string().max(PROJECT_CREATIVE_BRIEF_LIMITS.goal),
    audience: z.string().max(PROJECT_CREATIVE_BRIEF_LIMITS.audience),
    style: z.string().max(PROJECT_CREATIVE_BRIEF_LIMITS.style),
    mustKeep: z.string().max(PROJECT_CREATIVE_BRIEF_LIMITS.mustKeep),
    mustAvoid: z.string().max(PROJECT_CREATIVE_BRIEF_LIMITS.mustAvoid),
    delivery: z.string().max(PROJECT_CREATIVE_BRIEF_LIMITS.delivery)
  })
  .strict()

export const ProjectCreativeAnchorSchema = z
  .object({
    anchorId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    mediaId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    role: ProjectAnchorRoleSchema,
    status: ProjectAnchorStatusSchema,
    note: z.string().max(PROJECT_CREATIVE_NOTE_LIMIT),
    mediaDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    confirmedAt: z.number().int().positive().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative()
  })
  .strict()

export const ProjectCreativeProfileSchema = z
  .object({
    schemaVersion: z.literal(PROJECT_CREATIVE_SCHEMA_VERSION),
    revision: z.number().int().nonnegative(),
    brief: ProjectCreativeBriefSchema,
    anchors: z.array(ProjectCreativeAnchorSchema).max(PROJECT_CREATIVE_ANCHOR_LIMIT),
    updatedAt: z.number().int().nonnegative()
  })
  .strict()

export const ProjectCreativeAnchorViewSchema = ProjectCreativeAnchorSchema.extend({
  integrity: ProjectAnchorIntegritySchema,
  issue: ProjectAnchorIssueSchema.optional()
}).strict()

export const ProjectCreativeProfileViewSchema = ProjectCreativeProfileSchema.extend({
  anchors: z.array(ProjectCreativeAnchorViewSchema).max(PROJECT_CREATIVE_ANCHOR_LIMIT)
}).strict()

export type ProjectAnchorRole = z.infer<typeof ProjectAnchorRoleSchema>
export type ProjectAnchorStatus = z.infer<typeof ProjectAnchorStatusSchema>
export type ProjectAnchorIntegrity = z.infer<typeof ProjectAnchorIntegritySchema>
export type ProjectAnchorIssue = z.infer<typeof ProjectAnchorIssueSchema>
export type ProjectCreativeBrief = z.infer<typeof ProjectCreativeBriefSchema>
export type ProjectCreativeAnchor = z.infer<typeof ProjectCreativeAnchorSchema>
export type ProjectCreativeProfile = z.infer<typeof ProjectCreativeProfileSchema>
export type ProjectCreativeAnchorView = z.infer<typeof ProjectCreativeAnchorViewSchema>
export type ProjectCreativeProfileView = z.infer<typeof ProjectCreativeProfileViewSchema>

/** 外部接入与 IPC 共用的读取/写入 DTO。 */
export interface ProjectCreativeState {
  projectId: string
  graphVersion: number
  creativeRevision: number
  profile: ProjectCreativeProfileView
  markdown: string
}

/** Run 启动时冻结的项目创作档案上下文；后续修改项目档案不影响已启动任务。 */
export interface ProjectCreativeContextSnapshot {
  projectId: string
  creativeRevision: number
  capturedAt: number
  profile: ProjectCreativeProfileView
}

export interface ProjectCreativeWriteResult extends ProjectCreativeState {
  saved: true
}

export interface UpsertProjectCreativeAnchorResult extends ProjectCreativeWriteResult {
  anchorId: string
}

export interface SaveProjectCreativeBriefInput {
  projectId: string
  expectedCreativeRevision: number
  brief: ProjectCreativeBrief
}

export interface UpsertProjectCreativeAnchorInput {
  projectId: string
  expectedCreativeRevision: number
  anchorId?: string
  mediaId: string
  role: ProjectAnchorRole
  note?: string
}

export interface ConfirmProjectCreativeAnchorInput {
  projectId: string
  expectedCreativeRevision: number
  anchorId: string
}

export function emptyProjectCreativeBrief(): ProjectCreativeBrief {
  return { goal: '', audience: '', style: '', mustKeep: '', mustAvoid: '', delivery: '' }
}

export function emptyProjectCreativeProfile(): ProjectCreativeProfile {
  return {
    schemaVersion: PROJECT_CREATIVE_SCHEMA_VERSION,
    revision: 0,
    brief: emptyProjectCreativeBrief(),
    anchors: [],
    updatedAt: 0
  }
}

/** 读取旧项目或异常档案：不符合当前 Schema 时按空白档案解释，不伪造历史内容。 */
export function normalizeProjectCreativeProfile(value: unknown): ProjectCreativeProfile | null {
  const parsed = ProjectCreativeProfileSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function projectCreativeProfileOf(value: unknown): ProjectCreativeProfile {
  return normalizeProjectCreativeProfile(value) ?? emptyProjectCreativeProfile()
}

const ROLE_LABELS: Record<ProjectAnchorRole, string> = {
  'primary-style': '主风格',
  'brand-element': '品牌元素',
  character: '人物一致性',
  composition: '构图参考',
  other: '其他'
}

const STATUS_LABELS: Record<ProjectAnchorStatus, string> = {
  candidate: '候选',
  confirmed: '已确认',
  disabled: '已停用'
}

const INTEGRITY_LABELS: Record<ProjectAnchorIntegrity, string> = {
  verified: '已校验',
  unverified: '未校验',
  missing: '媒体缺失',
  changed: '媒体已变化'
}

const BRIEF_LABELS: Array<[keyof ProjectCreativeBrief, string]> = [
  ['goal', '创作目标'],
  ['audience', '目标受众与使用场景'],
  ['style', '风格要求'],
  ['mustKeep', '必须保留'],
  ['mustAvoid', '必须避免'],
  ['delivery', '交付说明']
]

export function projectAnchorRoleLabel(role: ProjectAnchorRole): string {
  return ROLE_LABELS[role]
}

export function projectAnchorStatusLabel(status: ProjectAnchorStatus): string {
  return STATUS_LABELS[status]
}

export function projectAnchorIntegrityLabel(integrity: ProjectAnchorIntegrity): string {
  return INTEGRITY_LABELS[integrity]
}

/** 结构化档案的可读投影；只用于查看/导出，不参与写入校验。 */
export function renderProjectCreativeMarkdown(profile: ProjectCreativeProfileView): string {
  const lines: string[] = ['# 项目创作档案', '', `- 档案修订：${profile.revision}`]
  lines.push('', '## 项目说明书', '')
  for (const [field, label] of BRIEF_LABELS) {
    const value = profile.brief[field].trim()
    lines.push(`### ${label}`, '', value || '未填写', '')
  }
  lines.push('## 视觉参考锚点', '')
  const active = profile.anchors.filter((anchor) => anchor.status !== 'disabled')
  if (active.length === 0) {
    lines.push('暂无视觉参考锚点。', '')
  } else {
    for (const anchor of active) {
      lines.push(
        `- **${projectAnchorRoleLabel(anchor.role)}**（${projectAnchorStatusLabel(anchor.status)}）`,
        `  - 锚点 ID：${anchor.anchorId}`,
        `  - 媒体 ID：${anchor.mediaId}`,
        `  - 状态：${projectAnchorIntegrityLabel(anchor.integrity)}${anchor.issue ? `（${anchor.issue}）` : ''}`
      )
      if (anchor.note.trim()) lines.push(`  - 备注：${anchor.note.trim()}`)
    }
    lines.push('')
  }
  const disabled = profile.anchors.filter((anchor) => anchor.status === 'disabled')
  if (disabled.length > 0) {
    lines.push('### 已停用锚点', '')
    for (const anchor of disabled) {
      lines.push(
        `- ${anchor.anchorId} · 媒体 ${anchor.mediaId} · ${projectAnchorRoleLabel(anchor.role)}${anchor.note.trim() ? ` · ${anchor.note.trim()}` : ''}`
      )
    }
    lines.push('')
  }
  return lines.join('\n').trimEnd() + '\n'
}
