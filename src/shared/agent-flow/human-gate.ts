import { z } from 'zod'
import { AgentFlowAssetRefSchema } from './node-contracts'

export const HumanDecisionActionSchema = z.enum(['approve', 'edit', 'reject', 'respond'])
export type HumanDecisionAction = z.infer<typeof HumanDecisionActionSchema>
export const HumanGateIdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)
function isEditedJson(value: unknown, ancestors = new Set<object>(), depth = 0): boolean {
  if (depth > 64) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (!value || typeof value !== 'object' || ancestors.has(value)) return false
  const isArray = Array.isArray(value)
  const proto: unknown = Object.getPrototypeOf(value)
  if (!isArray && proto !== Object.prototype && proto !== null) return false
  const items = Object.values(value)
  if (isArray && items.length !== value.length) return false
  ancestors.add(value)
  try {
    return items.every((item) => isEditedJson(item, ancestors, depth + 1))
  } finally {
    ancestors.delete(value)
  }
}

export const HumanEditedOutputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().max(1024 * 1024) }).strict(),
  z.object({ kind: z.literal('json'), data: z.unknown() }).strict()
]).superRefine((value, context) => {
  try {
    if ((value.kind === 'text' ? value.text.trim().length > 0 : isEditedJson(value.data)) &&
        new TextEncoder().encode(JSON.stringify(value)).byteLength <= 1024 * 1024) return
  } catch {
    // Invalid JSON or an object that cannot be serialized.
  }
  context.addIssue({ code: 'custom', message: 'Expected a non-empty text or a valid JSON edit of at most 1 MiB' })
})
export const HumanGateViewSchema = z
  .object({
    gateId: HumanGateIdSchema,
    taskId: z.string(),
    waitRevision: z.number().int().positive(),
    roleId: z.string(),
    allowed: z.array(HumanDecisionActionSchema).max(4),
    /** All committed candidates in this wait; never reflects a live canvas value. */
    candidates: z.array(AgentFlowAssetRefSchema).max(128),
    /** Exact output set proposed for adoption, a subset of candidates. */
    proposalRefs: z.array(AgentFlowAssetRefSchema).max(128),
    purpose: z.enum(['adoption', 'discussion'])
  })
  .strict()
export type HumanGateView = z.infer<typeof HumanGateViewSchema>

/** A durable decision exists on the exact active wait. This view never contains the draft. */
export const HumanDecisionPendingSchema = z.object({
  gateId: HumanGateIdSchema,
  action: HumanDecisionActionSchema,
  taskId: z.string(),
  waitRevision: z.number().int().positive(),
  coordinatorNodeId: z.string().optional(),
  coordinatorTaskId: z.string().optional(),
  /** A resume receipt may exist before its checkpoint transition settles. */
  state: z.enum(['pending-resume', 'resume-recorded'])
}).strict()
export type HumanDecisionPending = z.infer<typeof HumanDecisionPendingSchema>

/** Internal policy pinned at admission (never provided by the model or the client). */
export const HumanGatePolicySchema = z
  .object({
    allowed: z.array(HumanDecisionActionSchema).min(1).max(4),
    /** Compatibility only: the old, explicit GUI continue at a voluntary wait. */
    legacyVoluntaryContinue: z.boolean().optional()
  })
  .strict()
export type HumanGatePolicy = z.infer<typeof HumanGatePolicySchema>

export const StoredHumanGateSchema = HumanGateViewSchema.extend({
  legacyContinue: z.boolean().optional()
}).strict()
export type StoredHumanGate = z.infer<typeof StoredHumanGateSchema>

export const HumanGateDecisionSchema = z
  .object({
    gateId: HumanGateIdSchema,
    action: HumanDecisionActionSchema,
    outputRefs: z.array(AgentFlowAssetRefSchema).max(128),
    sourceEventId: z.string().min(1).max(128).optional(),
    /** Trusted internal adapter for a previously supported visible GUI wait. */
    legacyContinue: z.literal(true).optional()
  })
  .strict()
export type HumanGateDecision = z.infer<typeof HumanGateDecisionSchema>
