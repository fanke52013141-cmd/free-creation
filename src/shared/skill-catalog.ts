import { z } from 'zod'

const CatalogIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const SkillCatalogSourceSchema = z.enum(['flow', 'pi'])
export type SkillCatalogSource = z.infer<typeof SkillCatalogSourceSchema>

/** A registry pointer. Neither an installed package nor a grant. */
export const SkillCatalogPinSchema = z
  .object({
    source: SkillCatalogSourceSchema,
    id: CatalogIdSchema,
    version: CatalogIdSchema,
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/)
  })
  .strict()
export type SkillCatalogPin = z.infer<typeof SkillCatalogPinSchema>

export function sameSkillCatalogPin(left: SkillCatalogPin, right: SkillCatalogPin): boolean {
  return (
    left.source === right.source &&
    left.id === right.id &&
    left.version === right.version &&
    left.contentHash === right.contentHash
  )
}

export const SkillCatalogRequestSchema = z
  .object({
    projectId: CatalogIdSchema,
    offset: z.number().int().min(0).max(1_000_000).default(0),
    limit: z.number().int().min(1).max(1000).default(256)
  })
  .strict()

export type SkillCatalogRequest = z.input<typeof SkillCatalogRequestSchema>

export const SkillCatalogEntrySchema = z
  .object({
    pin: SkillCatalogPinSchema,
    name: z.string().min(1).max(120),
    installed: z.boolean(),
    enabled: z.boolean(),
    /** Ready means installed and enabled, never granted for execution. */
    availability: z.enum(['ready', 'disabled', 'pending-install']),
    resourceCount: z.number().int().min(0).max(32)
  })
  .strict()
export type SkillCatalogEntry = z.infer<typeof SkillCatalogEntrySchema>

export const SkillCatalogSourceErrorSchema = z.enum([
  'SKILL_CATALOG_SOURCE_CORRUPT',
  'SKILL_CATALOG_SOURCE_UNAVAILABLE'
])
export type SkillCatalogSourceError = z.infer<typeof SkillCatalogSourceErrorSchema>
export const SkillCatalogSchema = z
  .object({
    skills: z.array(SkillCatalogEntrySchema).max(1000),
    total: z.number().int().nonnegative(),
    errors: z
      .array(
        z
          .object({ source: SkillCatalogSourceSchema, errorCode: SkillCatalogSourceErrorSchema })
          .strict()
      )
      .max(2)
  })
  .strict()
export type SkillCatalog = z.infer<typeof SkillCatalogSchema>
