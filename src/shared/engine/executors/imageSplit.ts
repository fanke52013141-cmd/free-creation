// 图片宫格拆分节点：1 张真实输入图 → N 张已落盘图片资产 + 可连接的结构化列表。
import { inputMedia } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult, ProducedArtifact } from '../executor-types'
import { readNodeConfig } from '../node-config'
import { parseImageSplitConfig } from '@shared/image-split'
import { runCancellableMedia } from '../media-cancel'
import { mediaDisplayName, serializeMediaResultCollection } from '../values'

export const imageSplitExecutor = async (
  ctx: NodeExecutionContext
): Promise<NodeExecutionResult> => {
  const source = inputMedia(ctx.inputs, 'in-image', 'image')[0]
  if (!source) return { status: 'skipped', reason: '请连接一张图片到“原图”输入' }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  const config = parseImageSplitConfig(readNodeConfig(ctx.shape))
  const sourceName = mediaDisplayName(source, '图片')
  try {
    // 拆分在主进程逐格落盘；取消会在格子之间生效并回滚已写资产，
    // 迟到完成的整包结果同样删除，避免孤儿资产。
    const outcome = await runCancellableMedia(
      ctx,
      () =>
        ctx.gateway.splitImageGrid({
          projectId: ctx.projectId,
          sourceMediaId: source.mediaId,
          nodeId: ctx.node.id,
          ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
          config
        }),
      (envelope) => {
        if (envelope.ok && Array.isArray(envelope.data)) {
          for (const asset of envelope.data) {
            void ctx.gateway.deleteMedia?.(asset.id).catch(() => undefined)
          }
        }
      }
    )
    if (outcome.cancelled) return { status: 'skipped', reason: '已取消' }
    const response = outcome.value
    if (!response.ok) return { status: 'failed', reason: response.error.message }
    if (response.data.length === 0) return { status: 'failed', reason: '图片拆分未生成任何结果' }
    const now = Date.now()
    // 每次运行是完整的一次派生，不与上次的格子混合；失败时主进程会回滚本次已落盘资产。
    ctx.updateResult(
      serializeMediaResultCollection({
        kind: 'media-source',
        version: 1,
        nodeId: ctx.node.id,
        modelKey: 'local:image-grid-split',
        prompt: `拆图 ${sourceName} · ${config.rows}×${config.columns} · 面积 ${config.scalePercent}%`,
        at: now,
        selectedMediaId: response.data[0].id,
        results: response.data.map((asset) => ({
          mediaId: asset.id,
          mediaPath: asset.path,
          mime: asset.mime,
          createdAt: now,
          runId: ctx.runId
        }))
      })
    )
    const artifacts = response.data.map((asset, index): ProducedArtifact => ({
      kind: 'image',
      mediaId: asset.id,
      mediaPath: asset.path,
      mime: asset.mime,
      portId: 'out-images',
      // 与主进程落盘命名一致：「图N原始命名」，N 为拆分顺序（行优先）。
      title: `图${index + 1}${sourceName}`
    }))
    if (ctx.emitArtifactGrid) ctx.emitArtifactGrid(artifacts, config.columns)
    else for (const artifact of artifacts) ctx.emitArtifact?.(artifact)
    return { status: 'done' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { status: 'failed', reason: `本地图片拆分异常：${message}` }
  }
}
