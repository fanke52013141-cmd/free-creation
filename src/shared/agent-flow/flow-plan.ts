import { z } from 'zod'
import { StructuredFlowPlan } from './structured-flow-plan'
import { BUILTIN_PLAN_RECIPES } from './plan-recipe-intent'

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._:-]+$/)
export const FlowPlanRequest = z
  .object({
    projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    intentId: id,
    requestId: id,
    expectedPlanRevision: z.number().int().min(0).max(100000),
    goal: z.string().trim().min(1).max(2048).optional(),
    recipe: z.enum(BUILTIN_PLAN_RECIPES).optional(),
    outline: StructuredFlowPlan.optional(),
    roleMode: z.enum(['human', 'collaborative']).optional(),
    specialistModel: id,
    processingModel: id.optional(),
    inputSource: z.literal('human-at-run'),
    maxSteps: z.number().int().min(1).max(64),
    maxActiveMs: z.number().int().min(1000).max(3600000),
    maxParallelTasks: z.number().int().min(1).max(8)
  })
  .strict()
export type FlowPlanRequest = z.infer<typeof FlowPlanRequest>
export const FlowPlanReply = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(false),
      issues: z
        .array(
          z
            .object({
              code: z.string().max(128),
              nodeId: id.optional(),
              path: z.string().max(512).optional()
            })
            .strict()
        )
        .min(1)
        .max(128)
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      buildId: id,
      revision: z.number().int().positive(),
      expiresAt: z.number(),
      state: z.enum(['preview', 'committed', 'discarded']),
      stages: z
        .array(
          z
            .object({
              id,
              title: z.string().max(200),
              goal: z.string().max(4096),
              completion: z.string().max(4096),
              executor: z.string().max(40),
              decider: z.string().max(40),
              inputs: z.array(z.string().max(300)).max(64),
              output: z.string().max(128),
              cost: z.enum(['unknown', 'none']),
              waitsForHuman: z.boolean()
            })
            .strict()
        )
        .max(64)
    })
    .strict()
])
export type FlowPlanReply = z.infer<typeof FlowPlanReply>
