import { z } from 'zod'
import { compositeManifestSchema } from '../composite/manifest'

const shapeId = z.string().min(1).max(180)
const disposition = z.enum(['keep-fixed', 'expose-as-input'])
export const CompositeSelectionInput = z.object({
  projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  nodeIds: z.array(shapeId).min(1).max(200),
  capabilityId: compositeManifestSchema.shape.capabilityId,
  name: compositeManifestSchema.shape.name,
  version: compositeManifestSchema.shape.version,
  description: compositeManifestSchema.shape.description,
  tags: compositeManifestSchema.shape.tags,
  sources: z.array(z.object({ nodeId: shapeId, disposition }).strict()).max(200).optional(),
  exposePorts: z.array(z.string().min(1).max(280)).max(200).optional()
}).strict()

const candidates = z.object({
  sources: z.array(z.object({
    nodeId: shapeId, recommended: disposition, blockedReason: z.string().optional()
  }).strict()),
  ports: z.array(z.object({
    key: z.string(), label: z.string(), type: z.string(), requiredExposure: z.boolean(), blocked: z.boolean()
  }).strict())
}).strict()
const common = z.object({
  graphVersion: z.number().int().nonnegative(), unsaved: z.boolean(),
  candidates, warnings: z.array(z.string()),
  issues: z.array(z.object({ path: z.string(), message: z.string() }).strict())
})
export const CompositeSelectionOutput = z.discriminatedUnion('ok', [
  common.extend({ ok: z.literal(true), manifest: compositeManifestSchema }).strict(),
  common.extend({ ok: z.literal(false) }).strict()
])
export type CompositeSelectionRequest = z.infer<typeof CompositeSelectionInput>
export type CompositeSelectionResult = z.infer<typeof CompositeSelectionOutput>
