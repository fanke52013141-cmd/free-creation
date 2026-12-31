import { z } from 'zod'
const kind = z.enum(['image', 'video', 'audio'])
const identifier = z.string().min(1).max(160)
const target = z
  .object({
    nodeId: identifier,
    portId: z.string().min(1).max(100),
    kind,
    expected: z.number().int().min(1).max(200)
  })
  .strict()
export const verifyInput = z
  .object({
    projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    taskId: z.string().regex(/^[a-zA-Z0-9_:-]{1,160}$/),
    targets: z.array(target).min(1).max(50)
  })
  .strict()
export type VerifyInput = z.infer<typeof verifyInput>
export function validTargets({ targets }: VerifyInput): boolean {
  return (
    targets.reduce((n, t) => n + t.expected, 0) <= 200 &&
    new Set(targets.map((t) => JSON.stringify([t.nodeId, t.portId]))).size === targets.length
  )
}
const count = z.number().int().nonnegative().nullable()
const item = z
  .object({
    index: z.number().int().nonnegative(),
    mediaId: identifier.optional(),
    status: z.enum([
      'verified',
      'duplicate',
      'file_missing',
      'empty',
      'changed',
      'decode_failed',
      'type_mismatch',
      'probe_timeout',
      'unavailable'
    ])
  })
  .strict()
export type ItemStatus = z.infer<typeof item>['status']
export const verifyOutput = z
  .object({
    projectId: identifier,
    taskId: identifier,
    state: z.enum([
      'accepted',
      'running',
      'cancel-requested',
      'completed',
      'failed',
      'cancelled',
      'handed-off'
    ]),
    verdict: z.enum([
      'pending',
      'verified',
      'incomplete',
      'failed',
      'cancelled',
      'handed_off',
      'unknown'
    ]),
    complete: z.boolean(),
    checkedAt: z.number().int(),
    expectedCount: count,
    committedCount: count,
    verifiedCount: count,
    shortfallCount: count,
    extraCount: count,
    reason: z.string().max(100).optional(),
    handoffNodeId: identifier.optional(),
    results: z
      .array(
        target.extend({ committed: count, verified: count, items: z.array(item).max(200) }).strict()
      )
      .max(50)
  })
  .strict()
export type VerifyOutput = z.infer<typeof verifyOutput>
// Iteration histories are capped in the editor. Retain narrow references from the
// authoritative executor until its host confirms that the save barrier succeeded.
const iterationMedia = z.object({ portId: identifier, kind, mediaId: identifier }).strict()
export const runWitness = z
  .object({
    nodeId: identifier,
    runId: identifier,
    iteration: z
      .object({
        startedAt: z.number().int().positive(),
        outputs: z.array(iterationMedia).min(1).max(200)
      })
      .strict()
      .optional()
  })
  .strict()
export type RecordExternalCommit = (
  nodeId: string,
  runId: string,
  iteration?: { startedAt: number; outputValues: Record<string, unknown[]> }
) => void
export type RunWitness = z.infer<typeof runWitness>
export function collectWitnesses(): {
  record: RecordExternalCommit
  snapshot: () => RunWitness[] | undefined
} {
  const runs = new Map<string, RunWitness>()
  return {
    record(nodeId, runId, iteration) {
      if (runs.size > 500) return
      const witness: RunWitness = { nodeId, runId }
      if (iteration) {
        const outputs: z.infer<typeof iterationMedia>[] = []
        for (const [portId, values] of Object.entries(iteration.outputValues)) {
          for (const value of values) {
            const list =
              portId === 'out-images' &&
              typeof value === 'object' &&
              value &&
              'data' in value &&
              Array.isArray(value.data)
                ? value.data
                : [value]
            for (const item of list) {
              if (!item || typeof item !== 'object' || !('kind' in item) || !('mediaId' in item))
                continue
              const parsed = iterationMedia.safeParse({
                portId,
                kind: item.kind,
                mediaId: item.mediaId
              })
              if (parsed.success) outputs.push(parsed.data)
            }
          }
        }
        if (outputs.length) witness.iteration = { startedAt: iteration.startedAt, outputs }
      }
      runs.set(JSON.stringify([nodeId, runId]), witness)
    },
    snapshot() {
      return runs.size > 500 ? undefined : [...runs.values()]
    }
  }
}
