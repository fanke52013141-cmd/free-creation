import { isLegacyArchivedExecutionResult } from '../engine/archived-execution-result'
import { readStoredNodeRunStatus } from '../engine/run-status'
import { z } from 'zod'
import { ReviewDecisionSchema, type ReviewDecision } from './node-contracts'
import type { NodeShape } from '../engine/executor-types'
import type { ExecStatus } from '../types'
import type { RawNodeOutputs } from '../engine/values'
import type { FlowAssetValue } from './assets'
import type { VideoReviewSamples } from './video-review'
import type { AudioReviewInput, AudioVideoReviewInput, ImageReviewInput } from './media-review'
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const ReviewRequestSchema = z
  .object({ projectId: id, nodeId: id, requestId: id, traceId: id, spanId: id })
  .strict()
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>
export const ReviewModelVerdictSchema = z
  .object({
    passed: z.boolean(),
    feedback: z.string().trim().min(1).max(16384),
    issues: z
      .array(
        z
          .object({
            subjectIndex: z.number().int().nonnegative(),
            feedback: z.string().trim().min(1).max(4096)
          })
          .strict()
      )
      .max(128)
  })
  .strict()
export type ReviewModelVerdict = z.infer<typeof ReviewModelVerdictSchema>
export interface ReviewContext {
  /** Set only by a persisted coordinator grant, not by the public review request. */
  scopedRequestBudgetBytes?: number
  criteria: string
  subjects: FlowAssetValue[]
  videoSamples?: VideoReviewSamples
  imageInput?: ImageReviewInput
  audioInput?: AudioReviewInput
  audioVideoInput?: AudioVideoReviewInput
}
const REVIEW_EXEC_STATES = {
  idle: true,
  pending: true,
  queued: true,
  running: true,
  success: true,
  failed: true,
  cancelled: true,
  cached: true
} satisfies Record<ExecStatus, true>

export function readCurrentReviewDecision(shape: NodeShape): ReviewDecision | null {
  if (shape.props?.nodeType !== 'ai-review') return null
  const exec = shape.props.exec
  if (exec === undefined) {
    // Headless legacy snapshots can omit the display state but must have a successful run.
    // Without an explicit current state, an exact archived copy can never be the live verdict.
    if (readStoredNodeRunStatus(shape.meta?.nodeRun) !== 'success' ||
        isLegacyArchivedExecutionResult({ props: { exec: 'idle' }, meta: shape.meta })) return null
  } else if (typeof exec !== 'string' || !Object.hasOwn(REVIEW_EXEC_STATES, exec) ||
      isLegacyArchivedExecutionResult(shape)) {
    return null
  }
  try {
    return ReviewDecisionSchema.parse(JSON.parse(shape.meta?.nodeResult ?? ''))
  } catch {
    return null
  }
}

export function projectReviewOutputs(shape: NodeShape): RawNodeOutputs {
  const decision = readCurrentReviewDecision(shape)
  return decision ? {
    'out-review': { kind: 'json', data: decision },
    'out-feedback': { kind: 'text', text: decision.feedback }
  } : {}
}
