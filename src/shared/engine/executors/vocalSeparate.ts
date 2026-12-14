import { inputMedia } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { readNodeConfig } from '../node-config'
import { parseVocalSeparationConfig } from '@shared/video-transform'
import type { VocalMode } from '@shared/video-transform'
import { capabilityFailure, unavailableLocalCapability } from '../preflight'
import { runCancellableMedia } from '../media-cancel'

export interface VocalSeparationNodeResult {
  kind: 'vocal-separation'
  version: 2
  vocals: { mediaId: string; mediaPath: string; mime: string }
  /** 仅当 config.outputAccompaniment=true 时存在。 */
  accompaniment?: { mediaId: string; mediaPath: string; mime: string }
  mode: VocalMode
  sourceMediaId: string
  /** 手动局部执行可能没有工作流 runId；不能伪造一个来源 ID。 */
  runId?: string
  at: number
}

export function parseVocalSeparationResult(text: string): VocalSeparationNodeResult | null {
  try {
    const raw = JSON.parse(text) as Partial<VocalSeparationNodeResult>
    if (
      raw.kind !== 'vocal-separation' ||
      raw.version !== 2 ||
      !raw.vocals?.mediaId ||
      !raw.vocals.mediaPath ||
      !raw.vocals.mime ||
      !raw.mode
    ) {
      return null
    }
    // 校验可选伴奏字段
    if (raw.accompaniment) {
      if (!raw.accompaniment.mediaId || !raw.accompaniment.mediaPath || !raw.accompaniment.mime) {
        return null
      }
    }
    return raw as VocalSeparationNodeResult
  } catch {
    return null
  }
}

export async function vocalSeparateExecutor(
  ctx: NodeExecutionContext
): Promise<NodeExecutionResult> {
  const source = inputMedia(ctx.inputs, 'in-audio', 'audio')[0]
  if (!source) return { status: 'skipped', reason: '请连接一段音频到"源音频"输入' }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  const config = parseVocalSeparationConfig(readNodeConfig(ctx.shape))
  const capabilityKeys =
    config.mode === 'quality' ? (['ffmpeg', 'audioSeparator'] as const) : (['ffmpeg'] as const)
  for (const key of capabilityKeys) {
    const capabilityReason = await unavailableLocalCapability(ctx.gateway, key)
    if (capabilityReason)
      return { status: 'failed', reason: capabilityFailure(key, capabilityReason) }
  }
  try {
    // 取消立即请求主进程终止 audio-separator/ffmpeg；迟到完成的人声/伴奏删除，不留孤儿。
    const outcome = await runCancellableMedia(
      ctx,
      () =>
        ctx.gateway.separateVocals({
          projectId: ctx.projectId,
          sourceMediaId: source.mediaId,
          nodeId: ctx.node.id,
          ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
          config
        }),
      (envelope) => {
        if (envelope?.ok) {
          void ctx.gateway.deleteMedia?.(envelope.data.vocals.id).catch(() => undefined)
          if (envelope.data.accompaniment) {
            void ctx.gateway.deleteMedia?.(envelope.data.accompaniment.id).catch(() => undefined)
          }
        }
      }
    )
    if (outcome.cancelled) return { status: 'skipped', reason: '已取消' }
    const result = outcome.value
    if (!result.ok) return { status: 'failed', reason: result.error.message }

    const value: VocalSeparationNodeResult = {
      kind: 'vocal-separation',
      version: 2,
      vocals: {
        mediaId: result.data.vocals.id,
        mediaPath: result.data.vocals.path,
        mime: result.data.vocals.mime
      },
      mode: config.mode,
      sourceMediaId: source.mediaId,
      ...(ctx.runId ? { runId: ctx.runId } : {}),
      at: Date.now()
    }

    // 伴奏仅在 config.outputAccompaniment=true 时由主进程产出
    if (result.data.accompaniment) {
      value.accompaniment = {
        mediaId: result.data.accompaniment.id,
        mediaPath: result.data.accompaniment.path,
        mime: result.data.accompaniment.mime
      }
    }

    ctx.updateResult(JSON.stringify(value))
    ctx.emitArtifact?.({
      kind: 'audio',
      ...value.vocals,
      portId: 'out-audio',
      title: config.mode === 'quality' ? '分离人声（高质量）' : '增强人声（快速）'
    })
    if (value.accompaniment) {
      ctx.emitArtifact?.({
        kind: 'audio',
        ...value.accompaniment,
        // 伴奏不是第二个同类型输出口；它是本次操作派生的独立资产节点。
        portId: 'artifact-accompaniment',
        title: '分离伴奏'
      })
    }
    return { status: 'done' }
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}
