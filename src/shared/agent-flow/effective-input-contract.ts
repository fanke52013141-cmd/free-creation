import { z } from 'zod'
import { AgentFlowAssetRefSchema } from './asset-ref'

/** Shared scoped-input DTOs; intentionally no Node imports or asset content. */
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const round = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)

export const EffectiveInputScopeSchema = z
  .object({
    projectId: id,
    runId: id,
    taskId: id,
    stageKey: id,
    round,
    definitionRevision: digest
  })
  .strict()
export type EffectiveInputScope = z.infer<typeof EffectiveInputScopeSchema>

export const EffectiveInputConsumerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('model') }).strict(),
  z.object({ kind: z.literal('tool'), nodeId: id, targetPortId: id }).strict(),
  z.object({ kind: z.literal('human'), nodeId: id, targetPortId: id }).strict()
])
export type EffectiveInputConsumer = z.infer<typeof EffectiveInputConsumerSchema>

export const EffectiveInputProjectionKindSchema = z.enum(['native', 'text', 'json'])
const reservedPathSegments = new Set(['__proto__', 'constructor', 'prototype'])
export const EffectiveInputFieldPathSchema = z
  .string()
  .max(256)
  .refine(
    (value) =>
      value === '' ||
      value.split('.').every((segment) => segment.length > 0 && !reservedPathSegments.has(segment)),
    'Use a safe own-property path, or empty string for a separately granted whole value'
  )

export const EffectiveInputSelectorSchema = z
  .object({
    sourceStageKey: id,
    sourcePortId: id,
    path: EffectiveInputFieldPathSchema,
    consumer: EffectiveInputConsumerSchema,
    required: z.boolean(),
    /** Do not implicitly stringify JSON; 'text' admits a string only. */
    as: EffectiveInputProjectionKindSchema.optional(),
    purpose: z.string().max(256).optional()
  })
  .strict()
export type EffectiveInputSelector = z.infer<typeof EffectiveInputSelectorSchema>

const kinds = ['text', 'markdown', 'json', 'image', 'audio', 'video'] as const
export const EffectiveInputSlotSchema = z
  .object({
    consumer: EffectiveInputConsumerSchema,
    cardinality: z.enum(['one', 'many']),
    required: z.boolean(),
    kinds: z.array(z.enum(kinds)).min(1).max(kinds.length)
  })
  .strict()
export type EffectiveInputSlot = z.infer<typeof EffectiveInputSlotSchema>

export const EffectiveInputGrantSchema = z
  .object({
    scopeHash: digest,
    consumer: EffectiveInputConsumerSchema,
    sourceStageKey: id,
    sourcePortId: id,
    path: EffectiveInputFieldPathSchema,
    deliveryId: id,
    sourceRound: round,
    ref: AgentFlowAssetRefSchema
  })
  .strict()
export type EffectiveInputGrant = z.infer<typeof EffectiveInputGrantSchema>

export const EffectiveInputIssueCodeSchema = z.enum([
  'SLOT_UNDECLARED',
  'SOURCE_NOT_GRANTED',
  'SOURCE_AMBIGUOUS',
  'DELIVERY_MISSING',
  'FIELD_MISSING',
  'VALUE_NOT_SERIALIZABLE',
  'PROJECTION_TYPE_MISMATCH',
  'SLOT_TYPE_MISMATCH',
  'SLOT_CARDINALITY',
  'SLOT_REQUIRED',
  'BUDGET_REQUIRED_EXCEEDED',
  'BUDGET_DROPPED'
])
export type EffectiveInputIssueCode = z.infer<typeof EffectiveInputIssueCodeSchema>

export const EffectiveInputIssueSchema = z
  .object({
    code: EffectiveInputIssueCodeSchema,
    blocking: z.boolean(),
    consumer: EffectiveInputConsumerSchema.optional(),
    sourceStageKey: id.optional(),
    sourcePortId: id.optional(),
    path: EffectiveInputFieldPathSchema.optional()
  })
  .strict()
export type EffectiveInputIssue = z.infer<typeof EffectiveInputIssueSchema>

const bytes = z.number().int().nonnegative()
export const EffectiveInputBudgetSchema = z
  .object({
    limitBytes: bytes,
    requiredBytes: bytes,
    usedBytes: bytes,
    exceeded: z.boolean()
  })
  .strict()
export type EffectiveInputBudget = z.infer<typeof EffectiveInputBudgetSchema>

export const EffectiveInputEntryReceiptSchema = EffectiveInputSelectorSchema.extend({
  deliveryId: id,
  sourceRound: round,
  ref: AgentFlowAssetRefSchema,
  contentHash: digest,
  bytes,
  /** A required receiving slot can promote one otherwise optional selector. */
  requiredBySlot: z.literal(true).optional()
}).strict()
export type EffectiveInputEntryReceipt = z.infer<typeof EffectiveInputEntryReceiptSchema>

/** Public/persisted evidence, deliberately has no projected value, raw material or provider request. */
export const EffectiveInputPlanReceiptSchema = z
  .object({
    schemaVersion: z.literal(2),
    scope: EffectiveInputScopeSchema,
    scopeHash: digest,
    hash: digest,
    blocking: z.boolean(),
    entries: z.array(EffectiveInputEntryReceiptSchema).max(128),
    issues: z.array(EffectiveInputIssueSchema).max(384),
    budget: EffectiveInputBudgetSchema
  })
  .strict()
  .superRefine((receipt, context) => {
    const budget = receipt.budget
    const selected = receipt.entries.reduce((total, entry) => total + entry.bytes, 0)
    const mandatory = receipt.entries.reduce(
      (total, entry) => total + (entry.required || entry.requiredBySlot ? entry.bytes : 0),
      0
    )
    if (
      (receipt.blocking && receipt.entries.length !== 0) ||
      receipt.blocking !== receipt.issues.some((issue) => issue.blocking) ||
      budget.exceeded !== budget.requiredBytes > budget.limitBytes ||
      (budget.exceeded && !receipt.blocking) ||
      (!receipt.blocking && budget.requiredBytes !== mandatory) ||
      budget.usedBytes !== selected ||
      budget.usedBytes > budget.limitBytes
    )
      context.addIssue({ code: 'custom', message: 'Invalid effective-input receipt totals' })
  })
export type EffectiveInputPlanReceipt = z.infer<typeof EffectiveInputPlanReceiptSchema>
