import { z } from 'zod'
import { SkillCatalogPinSchema } from '../skill-catalog'

const id = SkillCatalogPinSchema.shape.id
const hash = SkillCatalogPinSchema.shape.contentHash
export const FlowPiSkillPinSchema = SkillCatalogPinSchema.extend({ source: z.literal('pi') })
export const FlowPiSkillResourcePathSchema = z.string().min(1).max(300).refine((path) => {
  const parts = path.split('/')
  return path === path.normalize('NFC') &&
    parts.length <= 6 &&
    (parts.length === 1 || ['references', 'assets'].includes(parts[0])) &&
    parts.every((part) => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}$/u.test(part) && !/[. ]$/.test(part)) &&
    /\.(md|json|txt|csv)$/i.test(path)
})
export const FlowPiSkillMethodSchema = z.object({
  protocol: z.literal('pi-fixed-content-v1'),
  bindings: z.array(z.object({
    pin: FlowPiSkillPinSchema,
    /** Omitted = core only. Paths are exact inert manifest keys, never host filesystem access. */
    resources: z.array(FlowPiSkillResourcePathSchema).min(1).max(8)
      .refine((values) => new Set(values).size === values.length).optional()
  }).strict()).min(1).max(4)
}).strict().refine((value) => new Set(value.bindings.map(({ pin }) => pin.id)).size === value.bindings.length)
export type FlowPiSkillMethod = z.infer<typeof FlowPiSkillMethodSchema>

export const FlowPiSkillGrantScopeSchema = z.object({
  projectId: id,
  coordinatorNodeId: id,
  nodeId: id
}).strict().refine(({ coordinatorNodeId, nodeId }) => coordinatorNodeId !== nodeId)
export type FlowPiSkillGrantScope = z.infer<typeof FlowPiSkillGrantScopeSchema>

export const FlowPiSkillTaskPinSchema = z.object({
  grantRevision: id,
  methodHash: hash,
  coordinatorNodeId: id,
  /** Optional for reading pre-pin local candidates; admission refuses missing proof. */
  recipientFingerprint: hash.optional()
}).strict()
export type FlowPiSkillTaskPin = z.infer<typeof FlowPiSkillTaskPinSchema>

export const FlowPiSkillRequestSchema = z.object({
  projectId: id,
  coordinatorNodeId: id,
  nodeId: id,
  action: z.enum(['inspect', 'authorize', 'revoke'])
}).strict().refine(({ coordinatorNodeId, nodeId }) => coordinatorNodeId !== nodeId)
export type FlowPiSkillRequest = z.infer<typeof FlowPiSkillRequestSchema>

export interface FlowPiSkillGrantView {
  state: 'not-declared' | 'authorization-required' | 'authorized' | 'unavailable'
  method?: FlowPiSkillMethod
  recipient?: { origin: string; connectionId: string; modelId: string }
  errorCode?: FlowPiSkillErrorCode
}
export const FLOW_PI_SKILL_ERRORS = {
  FLOW_PI_SKILL_SCOPE_INVALID: '未找到这个项目中由所选主控管理的专业环节。',
  FLOW_PI_SKILL_REQUEST_INVALID: '固定内容技能请求无效。',
  FLOW_PI_SKILL_RECIPIENT_UNAVAILABLE: '目标模型暂未验证或不是可安全发送的直达地址，请核对模型设置。',
  FLOW_PI_SKILL_RECIPIENT_CHANGED: '团队配置中的实际接收模型或连接已变化。未向新收件人发送 Pi 内容，请核对后重新批准。',
  FLOW_PI_SKILL_SCOPE_CHANGED: '流程或技能授权已变化，请核对并重新确认。',
  FLOW_PI_SKILL_SCOPE_BUSY: '当前流程还在运行，请完成或停止后再修改授权。',
  FLOW_PI_SKILL_NOT_AUTHORIZED: '请在工作台明确批准本阶段使用这些版本的 Pi 技能正文。',
  FLOW_PI_SKILL_NOT_AVAILABLE: '所选 Pi 技能未安装、未启用，或固定版本与摘要不符；不会改用别的版本。',
  FLOW_PI_SKILL_UNSUPPORTED: '本阶段仅允许固定文本内容，不支持要求工具的 Pi 技能。',
  FLOW_PI_SKILL_RESOURCE_MISSING: '选择的固定资源不在该技能版本中，请重新选择。',
  FLOW_PI_SKILL_CANCELLED: '未确认授权，现有授权保持不变。',
  FLOW_PI_SKILL_STORAGE_FAILED: '固定内容授权暂时不可用。'
} as const
export type FlowPiSkillErrorCode = keyof typeof FLOW_PI_SKILL_ERRORS
