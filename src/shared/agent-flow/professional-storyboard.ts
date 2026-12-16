import { z } from 'zod'
import { ProfessionalIdSchema } from './professional-contract'

export const UPPER_SHOT_DURATION_MS = 120_000
const UPPER_SHOT_COUNT = 64
const shotIds = z.array(ProfessionalIdSchema).max(16)
const panel = ProfessionalIdSchema.nullable()
const storyboardShot = z
  .object({
    id: ProfessionalIdSchema,
    sceneId: ProfessionalIdSchema,
    action: z
      .string()
      .max(2000)
      .refine((text) => Boolean(text.trim())),
    durationMs: z.number().int().min(1).max(UPPER_SHOT_DURATION_MS),
    assetIds: shotIds
  })
  .strict()
const storyboardBoard = z
  .object({
    id: ProfessionalIdSchema,
    layout: z.literal('2x2'),
    orientation: z.literal('landscape'),
    slots: z.tuple([panel, panel, panel, panel])
  })
  .strict()

export const ProfessionalStoryboardSchema = z
  .object({
    shots: z.array(storyboardShot).min(1).max(UPPER_SHOT_COUNT),
    boards: z
      .array(storyboardBoard)
      .min(1)
      .max(UPPER_SHOT_COUNT / 4)
  })
  .strict()
