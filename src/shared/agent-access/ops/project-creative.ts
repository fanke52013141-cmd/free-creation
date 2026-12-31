import { z } from 'zod'
import { identifier, project } from './common'
import {
  PROJECT_CREATIVE_ANCHOR_LIMIT,
  PROJECT_CREATIVE_BRIEF_LIMITS,
  PROJECT_CREATIVE_NOTE_LIMIT,
  ProjectAnchorRoleSchema,
  ProjectCreativeBriefSchema,
  ProjectCreativeProfileViewSchema
} from '../../project-creative'

/**
 * 项目创作档案 + 视觉参考锚点（project-creative 族）。
 *
 * 结构化档案保存在 project.json 的 creativeProfile 字段，写入只推进
 * expectedCreativeRevision 对应的 creativeRevision，不推进图版本。
 * Agent 可读取、编辑说明书、提议候选锚点；确认锚点必须由桌面真人确认。
 * markdown 只是同一份结构化档案的只读投影，不是第二份可写状态。
 */
const creativeRevision = z.number().int().nonnegative()
const anchorId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const mediaId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)

const stateOutput = z
  .object({
    projectId: identifier,
    graphVersion: z.number().int().nonnegative(),
    creativeRevision,
    profile: ProjectCreativeProfileViewSchema,
    markdown: z.string().max(120_000)
  })
  .strict()

const writeOutput = stateOutput.extend({ saved: z.literal(true) }).strict()

export const PROJECT_CREATIVE_OPERATIONS = {
  'project.creative.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取项目的创作档案（项目说明书与视觉参考锚点）及派生 Markdown；已确认锚点会核对当前媒体摘要，不修改档案',
    input: project
  },
  'project.creative.update': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '按 expectedCreativeRevision 保存项目说明书；只推进档案修订，不推进画布图版本，不修改锚点确认状态',
    input: project
      .extend({
        expectedCreativeRevision: creativeRevision,
        brief: ProjectCreativeBriefSchema
      })
      .strict()
  },
  'project.creativeAnchor.upsert': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '新增或修改候选视觉参考锚点（媒体须属于当前项目）；修改已确认锚点会退回候选并清空摘要，等待用户重新确认',
    input: project
      .extend({
        expectedCreativeRevision: creativeRevision,
        anchorId: anchorId.optional(),
        mediaId,
        role: ProjectAnchorRoleSchema,
        note: z.string().max(PROJECT_CREATIVE_NOTE_LIMIT).default('')
      })
      .strict()
  },
  'project.creativeAnchor.confirm': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    interactive: true,
    description:
      '确认视觉参考锚点并绑定当前媒体 SHA-256；外部调用必须经桌面真人确认，媒体缺失/已变化或锚点已停用会拒绝',
    input: project
      .extend({
        expectedCreativeRevision: creativeRevision,
        anchorId
      })
      .strict()
  },
  'project.creativeAnchor.disable': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '停用视觉参考锚点，保留历史记录但不再作为有效参考；不删除媒体文件',
    input: project
      .extend({
        expectedCreativeRevision: creativeRevision,
        anchorId
      })
      .strict()
  }
} as const

export const PROJECT_CREATIVE_OUTPUTS = {
  'project.creative.get': stateOutput,
  'project.creative.update': writeOutput,
  'project.creativeAnchor.upsert': writeOutput.extend({ anchorId }).strict(),
  'project.creativeAnchor.confirm': writeOutput,
  'project.creativeAnchor.disable': writeOutput
} as const

export const PROJECT_CREATIVE_LIMITS = {
  anchors: PROJECT_CREATIVE_ANCHOR_LIMIT,
  brief: PROJECT_CREATIVE_BRIEF_LIMITS,
  note: PROJECT_CREATIVE_NOTE_LIMIT
} as const
