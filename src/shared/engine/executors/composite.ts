import type { NodeExecutor, NodeExecutionContext } from '../executor-types'
import { appendMediaResult, serializeMediaResultCollection } from '../values'
import type { NodeValue } from '../values'
import { readCompositeCanvasBinding } from '../../composite/instance-config'
import { parseCompositeManifest, type CompositeManifest } from '../../composite/manifest'
import { serializeCompositeInputValues } from '../composite-run-contract'

/**
 * composite 节点的公共执行器：不直接读画布，只把固定版本 manifest 与本次输入交给宿主注入的
 * 隔离执行服务。内部节点仍由 renderer 公共 executor/模型/媒体服务执行。
 *
 * W1：公开输出按本次运行的映射结果写回自身 meta：
 * - 媒体继续写 nodeResult（缩略图/资产索引与旧行为一致）；
 * - 文本/JSON 写 nodeExtra，projectOutputs 再按公开端口投影给下游；
 * - 不把内部节点结果直接当作组合输出。
 * W3：媒体公开输出同时写 nodeExtra，下游节点可按端口直接消费媒体产物。
 */
export const compositeExecutor: NodeExecutor = async (
  ctx: NodeExecutionContext
): Promise<import('../executor-types').NodeExecutionResult> => {
  if (!ctx.runComposite) {
    return { status: 'failed', reason: '组合执行服务未注册（请在桌面宿主中运行）' }
  }
  const binding = readCompositeCanvasBinding(ctx.shape.props.config, ctx.shape.meta)
  let manifest: CompositeManifest
  if (binding?.kind === 'inline') {
    // Historical inline instances carry their exact stored execution definition.
    manifest = binding.manifest
  } else if (binding?.kind === 'reference') {
    const { ref } = binding
    const resolved = await ctx.resolveCompositeManifest?.(ref).catch(() => null)
    if (!resolved ||
      resolved.capabilityId !== ref.capabilityId || resolved.version !== ref.version ||
      !parseCompositeManifest(resolved).ok) {
      return {
        status: 'failed',
        reason: `组合固定版本引用无法解析：${ref.capabilityId}@${ref.version}`,
        diagnosticPhase: 'input'
      }
    }
    manifest = resolved
  } else {
    return { status: 'failed', diagnosticPhase: 'input', reason: '组合节点缺少有效的固定版本' }
  }
  const outcome = await ctx.runComposite({
    manifest,
    inputs: ctx.inputs,
    inputValues: serializeCompositeInputValues(ctx.inputs),
    instanceNodeId: String(ctx.node.id),
    signal: ctx.signal,
    ...(ctx.compositeRunContext ? { parentContext: ctx.compositeRunContext } : {}),
    ...(ctx.compositeRunContext?.headless ? { headless: true } : {})
  })
  if (outcome.dispatchStopped) {
    ctx.updateMeta?.({
      compositeRunId: outcome.runId,
      compositeCanvasRunId: ctx.runId ?? '',
      compositeWaiting: false,
      compositePartial: '',
      nodeExtra: ''
    })
    return { status: 'skipped', reason: outcome.reason, dispatchStopped: true }
  }
  if (outcome.status === 'failed') {
    ctx.updateMeta?.({
      compositeRunId: outcome.runId,
      compositeCanvasRunId: ctx.runId ?? '',
      compositeWaiting: false,
      compositePartial: '',
      nodeExtra: ''
    })
    const phase =
      outcome.failure?.phase === 'input'
        ? 'input'
        : outcome.failure?.phase === 'output'
          ? 'output'
          : 'execution'
    return {
      status: 'failed',
      reason: outcome.reason ?? '组合运行失败',
      diagnosticPhase: phase,
      // W4 失败定位：把内部失败节点/端口透传到执行器结果，不再在此边界丢弃。
      ...(outcome.failure?.nodeId ? { failureNodeId: outcome.failure.nodeId } : {}),
      ...(outcome.failure?.portId ? { failurePortId: outcome.failure.portId } : {}),
      ...(outcome.failure?.publicPortId ? { failurePublicPortId: outcome.failure.publicPortId } : {})
    }
  }

  if (outcome.status === 'waiting') {
    ctx.updateMeta?.({
      compositeRunId: outcome.runId,
      compositeCanvasRunId: ctx.runId ?? '',
      compositeWaiting: outcome.waitingStepKey
        ? { runId: outcome.runId, stepKey: outcome.waitingStepKey }
        : false,
      compositePartial: '',
      nodeExtra: ''
    })
    // AF-07：节点流内部停在人工等待不是失败，也不是完成——运行记录保持 waiting-input，
    // 由外部 humanTask 提交 + composite.run.resume 续跑；节点执行按暂停（skipped）记账。
    // 若落到输出投影，会把「等人」误报成「输出契约校验失败」。
    return {
      status: 'skipped',
      waiting: true,
      reason:
        outcome.reason ?? `节点流等待人工任务「${outcome.waitingStepKey ?? ''}」提交后续跑`
    }
  }

  const outputs = outcome.outputs ?? {}
  const mediaOutputs: NodeValue[] = []
  const extraOutputs: Record<string, NodeValue> = {}
  const artifacts: Array<{
    portId: string
    title: string
    kind: 'image' | 'video' | 'audio'
    mediaId: string
    mediaPath: string
    mime: string
  }> = []
  for (const output of manifest.outputs) {
    const value = outputs[output.id]
    if (!value) continue
    // W3：全部公开输出（含媒体）都写 nodeExtra，下游按公开端口投影即可消费媒体产物；
    // 媒体另写 nodeResult，保持缩略图/资产索引与旧呈现行为。
    extraOutputs[`out-${output.id}`] = value
    if (
      value.kind === 'image' ||
      value.kind === 'video' ||
      value.kind === 'audio' ||
      value.kind === 'file'
    ) {
      mediaOutputs.push(value)
    }
    if (value.kind === 'image' || value.kind === 'video' || value.kind === 'audio') {
      artifacts.push({
        portId: `out-${output.id}`,
        title: `${manifest.name} · ${output.label}`,
        kind: value.kind,
        mediaId: value.mediaId,
        mediaPath: value.mediaPath,
        mime: value.mime
      })
    }
  }

  // 本次运行没有公开输出时必须清空旧 nodeExtra，避免把上一轮结果冒充本轮结果。
  ctx.updateMeta?.({
    compositeRunId: outcome.runId,
    compositeCanvasRunId: ctx.runId ?? '',
    compositeWaiting: false,
    compositeResultStale: false,
    compositePartial: outcome.partial ? JSON.stringify(outcome.partial) : '',
    nodeExtra: Object.keys(extraOutputs).length > 0 ? JSON.stringify(extraOutputs) : ''
  })

  const media = outcome.media ?? firstMedia(mediaOutputs)
  if (media) {
    const items =
      mediaOutputs.length > 0
        ? mediaOutputs
            .filter(
              (
                value
              ): value is Extract<NodeValue, { kind: 'image' | 'video' | 'audio' | 'file' }> =>
                value.kind === 'image' ||
                value.kind === 'video' ||
                value.kind === 'audio' ||
                value.kind === 'file'
            )
            .map((value) => ({
              mediaId: value.mediaId,
              mediaPath: value.mediaPath,
              mime: value.mime
            }))
        : [media]
    let serialized = ''
    for (const item of items) {
      serialized = serializeMediaResultCollection(
        appendMediaResult(serialized, item, {
          nodeId: ctx.node.id,
          modelKey: 'composite',
          ...(ctx.runId ? { runId: ctx.runId } : {})
        })
      )
    }
    if (serialized) ctx.updateResult(serialized)
  }
  // 公开媒体产物与单节点同一套落画布机制：materialize 为独立资产节点，
  // 否则结果只留在组合 meta 里，用户在画布上看不到生成的图片/视频/音频。
  // headless 宿主可不注入 emitArtifact，nodeResult 仍供输出契约使用。
  const layoutColumns = artifacts.length <= 4 ? 2 : 3
  for (const artifact of artifacts) {
    ctx.emitArtifact?.({ ...artifact, layoutColumns })
  }
  return { status: 'done' }
}

function firstMedia(
  values: readonly NodeValue[]
): { mediaId: string; mediaPath: string; mime: string } | null {
  const first = values[0]
  if (
    first &&
    (first.kind === 'image' ||
      first.kind === 'video' ||
      first.kind === 'audio' ||
      first.kind === 'file')
  )
    return { mediaId: first.mediaId, mediaPath: first.mediaPath, mime: first.mime }
  return null
}
