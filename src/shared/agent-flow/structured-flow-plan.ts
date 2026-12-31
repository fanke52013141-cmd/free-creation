import { z } from 'zod'
/** External planners can suggest business steps, never canvas JSON, grants, sender or run flags.
 * V1 supports a bounded single-input text pipeline. Unknown types, missing inputs and cycles fail
 * closed; all project input is provided by a human at execution, never harvested at plan time. */
const key = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
export const StructuredFlowPlan = z
  .object({
    version: z.literal(1),
    name: z.string().trim().min(1).max(80),
    steps: z
      .array(
        z
          .object({
            key,
            title: z.string().trim().min(1).max(80),
            instruction: z.string().trim().min(1).max(600),
            completion: z.string().trim().min(1).max(200),
            input: key,
            mode: z.enum(['human', 'ai', 'ai-with-human-review', 'extract-text'])
          })
          .strict()
      )
      .min(1)
      .max(6)
  })
  .strict()
export type StructuredFlowPlan = z.infer<typeof StructuredFlowPlan>
export function structuredPlanIssues(draft: StructuredFlowPlan): { code: string; nodeId: string; path: string; }[] {
  const seen = new Set(['source']),
    consumed = new Set<string>()
  const issues: { code: string; nodeId: string; path: string }[] = []
  for (const [i, s] of draft.steps.entries()) {
    if (seen.has(s.key))
      issues.push({
        code: 'FLOW_PLAN_DUPLICATE_STEP',
        nodeId: s.key,
        path: 'outline.steps.' + i + '.key'
      })
    if (!seen.has(s.input) || s.key === s.input)
      issues.push({
        code: 'FLOW_PLAN_INPUT_NOT_UPSTREAM',
        nodeId: s.key,
        path: 'outline.steps.' + i + '.input'
      })
    seen.add(s.key)
    consumed.add(s.input)
  }
  for (const s of draft.steps.slice(0, -1))
    if (!consumed.has(s.key))
      issues.push({ code: 'FLOW_PLAN_OUTPUT_UNUSED', nodeId: s.key, path: 'outline.steps' })
  return issues
}
