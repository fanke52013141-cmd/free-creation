import { createHash } from 'node:crypto'
import type { MediaAsset } from '../../shared/types'
import type { VideoSubmitInput } from '../../shared/contracts'
import { generationRoute, videoTimingRoute } from '../../shared/generation-timing'
import { getDb } from '../store/db'
import { recordGenerationTiming, recordImageGenerationTiming } from '../store/workspace-state.repo'

/** This path is the main-process chat tool only. Canvas requests are measured at their gateway. */
export function recordChatImageTiming(
  target: { providerId: string; modelId: string; resolution: string; projectId: string },
  asset: MediaAsset,
  startedAt: number
): void {
  try {
    const recordedAt = Date.now()
    if (
      asset.generationRecovered ||
      asset.kind !== 'image' ||
      !asset.mime?.startsWith('image/') ||
      !Number.isFinite(asset.createdAt) ||
      !asset.id ||
      !asset.path ||
      !(asset.sizeBytes > 0) ||
      asset.createdAt <= startedAt ||
      asset.createdAt > recordedAt
    )
      return
    const { providerKey, modelKey } = generationRoute(
      'image-gen',
      target.providerId,
      target.modelId
    )
    recordImageGenerationTiming({
      runId:
        'asset-' +
        createHash('sha256')
          .update(JSON.stringify([target.projectId, asset.id]))
          .digest('hex'),
      providerKey,
      modelKey,
      resolution: target.resolution,
      imageCount: 1,
      durationMs: recordedAt - startedAt,
      recordedAt
    })
  } catch {
    // Metrics are never part of the supplier transaction.
  }
}

/** Only a confirmed materialization with an original, uninterrupted stopwatch is usable.
 * Never infer elapsed time from task.updated_at or the time a project was reopened.
 */
export function recordVerifiedVideoTiming(taskId: string, asset: MediaAsset): void {
  try {
    if (
      asset.kind !== 'video' ||
      asset.mime !== 'video/mp4' ||
      !asset.id ||
      !asset.path ||
      !(asset.sizeBytes > 0) ||
      !Number.isFinite(asset.createdAt)
    )
      return
    const row = getDb()
      .prepare(
        "SELECT provider_id,model_id,input,output FROM tasks WHERE id=? AND kind='video' AND status='success'"
      )
      .get(taskId) as
      { provider_id: string; model_id: string; input: string; output: string } | undefined
    if (!row) return
    const output = JSON.parse(row.output)
    const receipt = output?.videoMaterialization
    const input = JSON.parse(row.input) as VideoSubmitInput & { cancelRequested?: boolean }
    if (
      input.cancelRequested ||
      output?.mediaId !== asset.id ||
      receipt?.phase !== 'committed' ||
      !receipt.timing ||
      receipt.size !== asset.sizeBytes ||
      !Number.isSafeInteger(receipt.timing.recordedAt) ||
      !Number.isSafeInteger(receipt.timing.durationMs) ||
      receipt.timing.recordedAt > asset.createdAt
    )
      return
    const { features, ...route } = videoTimingRoute({
      providerId: row.provider_id,
      modelId: row.model_id,
      prompt: input.prompt,
      mode: input.mode,
      // Only values known when the task ran. Do not apply today's CLI defaults
      // to a recovered legacy receipt, or rewrite the original request for replay.
      params: {
        resolution: receipt.timing.resolution ?? input.params?.resolution,
        duration: receipt.timing.targetDurationSec ?? input.params?.duration
      }
    })
    recordGenerationTiming({
      sampleId: 'video-' + createHash('sha256').update(taskId).digest('hex'),
      ...route,
      ...features,
      durationMs: receipt.timing.durationMs,
      recordedAt: receipt.timing.recordedAt
    })
  } catch {
    // A malformed old receipt or a statistics failure cannot revoke a valid result.
  }
}
