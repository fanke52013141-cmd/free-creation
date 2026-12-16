import { z } from 'zod'

/** Stored compiler-produced JSON-generation policy. No credentials or custom endpoint. */
export const FlowJsonModelPinSchema = z
  .object({
    featureKey: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[a-zA-Z0-9_.:-]+$/),
    expectedModelKey: z
      .string()
      .min(4)
      .max(200)
      .refine((key) => {
        const parts = key.split('::')
        return parts.length === 2 && parts.every((part) => /^[a-zA-Z0-9_./:-]+$/.test(part))
      }),
    requestBudgetBytes: z.number().int().min(1).max(262144)
  })
  .strict()
export type FlowJsonModelPin = z.infer<typeof FlowJsonModelPinSchema>
