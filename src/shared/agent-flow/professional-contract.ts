import { z } from 'zod'
import type { PortSchemaRef } from '../types'
import { nodeSchemaRegistered } from '../node-schema-registry'

/** Optional node contract. Import-safe for the FlowGraph schema; contains no host dependencies. */
export const PROFESSIONAL_FLOW_PROFILE = 'professional-v1' as const
export const ProfessionalHashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)

export const ProfessionalIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const ProfessionalOutputPortSchema = z
  .string()
  .max(128)
  .regex(/^out-[a-zA-Z0-9_.:-]+$/)

export const ProfessionalSkillRefSchema = z
  .object({
    id: ProfessionalIdSchema,
    version: ProfessionalIdSchema,
    contentHash: ProfessionalHashSchema,
    load: z.literal('required-core')
  })
  .strict()
export type ProfessionalSkillRef = z.infer<typeof ProfessionalSkillRefSchema>

export const ProfessionalMethodSchema = z
  .object({
    instructions: z
      .string()
      .max(8192)
      .refine((text) => Boolean(text.trim()))
      .optional(),
    skills: z.array(ProfessionalSkillRefSchema).min(1).max(4).optional()
  })
  .strict()
  .superRefine((value, context) => {
    if (!value.instructions && !value.skills?.length)
      context.addIssue({ code: 'custom', message: 'The method must declare at least one source' })
    if (value.skills && value.skills.length !== new Set(value.skills.map((skill) => skill.id)).size)
      context.addIssue({ code: 'custom', path: ['skills'], message: 'Duplicate required Skill' })
  })

export const ProfessionalSchemaRefSchema = z
  .object({ id: ProfessionalIdSchema, version: z.number().int().min(1).max(10000) })
  .strict()

export const PROFESSIONAL_STORYBOARD_SCHEMA = { id: 'storyboard.shots', version: 2 } as const
export const PROFESSIONAL_STORYBOARD_RULE = { id: 'storyboard.matches-brief', version: 1 } as const

export function isProfessionalStoryboardSchema(ref: PortSchemaRef): boolean {
  return (
    ref.id === PROFESSIONAL_STORYBOARD_SCHEMA.id &&
    ref.version === PROFESSIONAL_STORYBOARD_SCHEMA.version
  )
}

export function professionalSchemaRegistered(ref: PortSchemaRef): boolean {
  return isProfessionalStoryboardSchema(ref) || nodeSchemaRegistered(ref)
}

// A bounded, code-owned rule, not an evaluator, arbitrary script, or model prompt.
export const ProfessionalRuleRefSchema = z
  .object({
    id: z.literal(PROFESSIONAL_STORYBOARD_RULE.id),
    version: z.literal(PROFESSIONAL_STORYBOARD_RULE.version)
  })
  .strict()
export type ProfessionalRuleRef = z.infer<typeof ProfessionalRuleRefSchema>

export const ProfessionalOutputContractSchema = z
  .object({
    portId: ProfessionalOutputPortSchema,
    kind: z.enum(['text', 'markdown', 'json', 'image', 'audio', 'video']),
    minCount: z.number().int().min(0).max(128),
    maxCount: z.number().int().min(1).max(128),
    schemaRef: ProfessionalSchemaRefSchema.optional(),
    ruleRefs: z.array(ProfessionalRuleRefSchema).min(1).max(1).optional()
  })
  .strict()
  .superRefine((value, context) => {
    if (value.minCount > value.maxCount)
      context.addIssue({ code: 'custom', path: ['maxCount'], message: 'minCount exceeds maxCount' })
    if ((value.kind === 'json') !== Boolean(value.schemaRef))
      context.addIssue({
        code: 'custom',
        path: ['schemaRef'],
        message: 'Exactly JSON outputs require a schema'
      })
    const storyboard =
      value.schemaRef?.id === PROFESSIONAL_STORYBOARD_SCHEMA.id &&
      value.schemaRef.version === PROFESSIONAL_STORYBOARD_SCHEMA.version
    if (Boolean(value.ruleRefs?.length) !== storyboard)
      context.addIssue({
        code: 'custom',
        path: ['ruleRefs'],
        message: 'storyboard.shots@2 must be paired with its deterministic brief rule'
      })
  })
export type ProfessionalOutputContract = z.infer<typeof ProfessionalOutputContractSchema>

export const ProfessionalApprovalKindSchema = z.enum(['human', 'ai-review'])
export type ProfessionalApprovalKind = z.infer<typeof ProfessionalApprovalKindSchema>

export const ProfessionalStageContractSchema = z
  .object({
    profile: z.literal(PROFESSIONAL_FLOW_PROFILE),
    method: ProfessionalMethodSchema.optional(),
    outputs: z.array(ProfessionalOutputContractSchema).min(1).max(8),
    /** Omit when structure/rules are sufficient; actual decisions come from saved gates. */
    approval: ProfessionalApprovalKindSchema.optional()
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.outputs.map((output) => output.portId)).size !== value.outputs.length)
      context.addIssue({ code: 'custom', path: ['outputs'], message: 'Duplicate output port' })
    if (!value.outputs.some((output) => output.minCount > 0))
      context.addIssue({ code: 'custom', path: ['outputs'], message: 'No required output' })
    if (value.outputs.reduce((sum, output) => sum + output.maxCount, 0) > 128)
      context.addIssue({ code: 'custom', path: ['outputs'], message: 'Exceeds output budget' })
  })
export type ProfessionalStageContract = z.infer<typeof ProfessionalStageContractSchema>
