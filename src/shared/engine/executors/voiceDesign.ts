// 音色设计节点执行器：用一段自然语言描述设计音色。
//
// 一次运行产生两种声明过的输出：
//   out-audio 试听音频（媒体结果集合，与其他音频节点同一种语义）
//   out-json  音色档案 {voice_id, ...}，供下游配音节点 in-voice 直接引用
import { parseVoiceDesignConfig } from '@shared/voice-design'
import { isValidQianwenPrefix, qianwenSupportsDesign } from '@shared/qianwen-tts'
import { inputText } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { mergedPrompt } from '../helpers'
import { readNodeConfig } from '../node-config'
import { appendMediaResult, serializeMediaResultCollection } from '../values'
import { featureKeyOf, resolveFeatureOption } from '../models'

export const voiceDesignExecutor = async (
  ctx: NodeExecutionContext
): Promise<NodeExecutionResult> => {
  const config = parseVoiceDesignConfig(readNodeConfig(ctx.shape))
  // 音色描述是用户正文（可由上游文本合并）；试听文本属于固定参数，存在 config。
  const prompt = mergedPrompt(ctx.shape.props.text, inputText(ctx.inputs, 'in-text')).trim()
  if (!prompt) return { status: 'skipped', reason: '无音色描述' }
  const option = ctx.gateway.resolveModelFeature
    ? await resolveFeatureOption(ctx.gateway, ctx.providers, featureKeyOf(config, 'voice.design'), 'voice.design', config.providerId && config.modelId ? `${config.providerId}::${config.modelId}` : undefined)
    : null
  if (ctx.gateway.resolveModelFeature && !option) return { status: 'skipped', reason: '功能 voice.design 尚未绑定已验证音色设计模型' }
  if (!ctx.gateway.resolveModelFeature && !config.providerId) return { status: 'skipped', reason: '未选择音色设计供应商' }
  if (option && option.provider.specId !== 'minimax' && option.provider.specId !== 'qianwen') {
    return { status: 'failed', reason: '音色设计功能仅支持 MiniMax 或千问模型' }
  }
  const providerId = option?.provider.id ?? config.providerId
  const modelId = option?.model.id ?? config.modelId
  const providerSpecId = option?.provider.specId ?? ctx.providers.find(p => p.id === providerId)?.specId ?? 'minimax'
  if (providerSpecId === 'qianwen') {
    if (!qianwenSupportsDesign(modelId)) {
      return {
        status: 'failed',
        reason: '千问音色设计需在节点中选择一个支持设计的目标模型（如 cosyvoice-v3.5-plus、cosyvoice-v3-plus、qwen-audio-3.1-tts-flash；cosyvoice-v2 与 qwen-audio-4-tts 不支持设计）',
        diagnosticPhase: 'input'
      }
    }
    const previewLen = config.previewText.length
    if (previewLen < 15 || previewLen > 200) {
      return {
        status: 'failed',
        reason: `千问音色设计的试听文本须为 15–200 字符（当前 ${previewLen} 字）`,
        diagnosticPhase: 'input'
      }
    }
    if (prompt.length > 500) {
      return {
        status: 'failed',
        reason: `千问音色描述最多 500 字符（当前 ${prompt.length} 字）`,
        diagnosticPhase: 'input'
      }
    }
    if (config.voiceId.trim() && !isValidQianwenPrefix(config.voiceId.trim())) {
      return {
        status: 'failed',
        reason: '千问音色设计的前缀须为 1–10 位字母或数字',
        diagnosticPhase: 'input'
      }
    }
  }

  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }

  try {
    const result = await ctx.gateway.voiceDesign({
      projectId: ctx.projectId,
      providerId,
      prompt,
      config: { ...config, providerId, modelId }
    })
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    if (!result.ok) return { status: 'failed', reason: result.error.message }

    const { asset, voiceId } = result.data
    ctx.updateResult(
      serializeMediaResultCollection(
        appendMediaResult(
          typeof ctx.shape.meta?.nodeResult === 'string' ? ctx.shape.meta.nodeResult : '',
          { mediaId: asset.id, mediaPath: asset.path, mime: asset.mime },
          { nodeId: ctx.node.id, prompt: prompt.slice(0, 80), runId: ctx.runId, voiceId }
        )
      )
    )
    ctx.updateMeta?.({
      nodeExtra: JSON.stringify({
        'out-json': {
          voice_id: voiceId,
          provider: providerSpecId,
          ...(providerSpecId === 'qianwen'
            ? {
                provider_id: providerId,
                target_model: result.data.targetModel ?? modelId
              }
            : {}),
          ...(result.data.voiceStatus ? { status: result.data.voiceStatus } : {}),
          source: 'voice_design',
          label: prompt.slice(0, 40),
          preview_media_id: asset.id
        }
      })
    })
    ctx.emitArtifact?.({
      kind: 'audio',
      mediaId: asset.id,
      mediaPath: asset.path,
      mime: asset.mime,
      portId: 'out-audio',
      title: asset.name || '音色试听'
    })
    return { status: 'done' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === '已取消') return { status: 'skipped', reason: '已取消' }
    return { status: 'failed', reason: `音色设计异常：${message}` }
  }
}
