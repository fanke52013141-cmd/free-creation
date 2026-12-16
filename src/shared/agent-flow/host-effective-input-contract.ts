import { z } from 'zod'
import { EffectiveInputPlanReceiptSchema } from './effective-input-contract'

const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/)
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)

/** Strict immutable, non-body input evidence persisted by the main-process host only. */
export const HostedEffectiveInputPlanReceiptSchema = z.object({
  hash: digest,
  receipt: EffectiveInputPlanReceiptSchema,
  bindings: z.array(z.object({
    entryIndex: z.number().int().nonnegative(),
    sourceNodeId: id,
    targetNodeId: id,
    edgeId: id.optional(),
    targetPortId: id.optional()
  }).strict()).max(128),
  targetNodeIds: z.array(id).max(128),
  material: z.object({
    targetNodeId: id,
    targetPortId: id,
    contentHash: digest,
    bytes: z.number().int().nonnegative()
  }).strict().optional()
}).strict().superRefine((hosted, context) => {
  if (hosted.receipt.entries.length !== hosted.bindings.length ||
      new Set(hosted.targetNodeIds).size !== hosted.targetNodeIds.length ||
      (hosted.material && !hosted.targetNodeIds.includes(hosted.material.targetNodeId)) ||
      hosted.bindings.some((binding, index) => {
        if (binding.entryIndex !== index) return true
        const receiver = hosted.receipt.entries[index]?.consumer
        if (!receiver) return true
        if (receiver.kind === 'model') return !!binding.edgeId !== !!binding.targetPortId
        return !binding.edgeId ||
          binding.targetNodeId !== receiver.nodeId ||
          binding.targetPortId !== receiver.targetPortId ||
          !hosted.targetNodeIds.includes(receiver.nodeId)
      }))
    context.addIssue({ code: 'custom', message: 'Invalid hosted effective-input receiver or binding' })
})
export type HostedEffectiveInputPlanReceipt = z.infer<typeof HostedEffectiveInputPlanReceiptSchema>
