// 配音节点执行器：按 config.backend 选择供应商协议合成语音。
//
// 这是「模型驱动输入/输出结构」的执行侧：端口由 NodeTypeSpec.resolvePorts 按
// backend 派生，执行器同样只读取当前 backend 真正需要的输入——不按上游节点标题
// 或类型猜测，也不会把某家供应商的参数发给另一家。
import {
  SPEECH_EMOTIONS,
  VOLC_REFERENCE_AUDIO_MAX_COUNT, ARK_AUDIO_MODEL, ARK_AUDIO_PROMPT_LIMIT, arkAudioPromptPrefix,
  isSpeechEmotionSupported,
  parseSpeechConfig,
  SPEECH_TEXT_LIMITS,
  speechTextLimit,
  type SpeechConfig
} from '@shared/speech'
import { qianwenHasSystemVoice } from '@shared/qianwen-tts'
import { parseVoiceProfile } from '@shared/voice-design'
import { inputJson, inputMedia, inputText } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { mergedPrompt, parseJsonObj } from '../helpers'
import { readNodeConfig } from '../node-config'
import { appendMediaResult, serializeMediaResultCollection } from '../values'
import { featureKeyOf, resolveFeatureOption } from '../models'
import { runCancellableMedia } from '../media-cancel'

/**
 * 本地 IndexTTS 2.5：不走模型网关，调用本机运行时合成。
 * 参考音频二选一——节点内上传优先，其次连线 `in-audio`；两处都没有就明确跳过。
 */
async function runLocalIndexTts(
  ctx: NodeExecutionContext,
  config: ReturnType<typeof parseSpeechConfig>,
  text: string
): Promise<NodeExecutionResult> {
  const limit = SPEECH_TEXT_LIMITS.indextts
  if (text.length > limit) {
    return { status: 'failed', reason: `朗读文本超过 ${limit} 字符上限（当前 ${text.length}）` }
  }
  const uploadedReference =
    config.referenceAudioId && config.referenceAudioPath ? config.referenceAudioId : ''
  const connectedReference = inputMedia(ctx.inputs, 'in-audio', 'audio')[0]?.mediaId ?? ''
  const referenceAudioId = uploadedReference || connectedReference
  if (!referenceAudioId) {
    return {
      status: 'skipped',
      reason: '本地 IndexTTS 需要一段参考音频：在节点内上传，或连接一段音频到「参考音频」'
    }
  }
  if (!ctx.gateway.indexttsSynthesize) {
    return { status: 'failed', reason: '当前运行环境不支持本地 IndexTTS（缺少本地合成通道）' }
  }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  ctx.trace?.('request', 'info', '开始本地 IndexTTS 合成')
  try {
    const outcome = await runCancellableMedia(
      ctx,
      () =>
        ctx.gateway.indexttsSynthesize!({
          projectId: ctx.projectId,
          nodeId: ctx.node.id,
          ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
          text,
          referenceAudioId,
          pythonPath: config.localPythonPath,
          modelDir: config.localModelDir,
          device: config.localDevice,
          fp16: config.localFp16,
          durationFactor: config.durationFactor,
          lang: config.localLang
        }),
      (envelope) => {
        // 停止后迟到的音频属于孤儿，直接删掉。
        if (envelope?.ok) void ctx.gateway.deleteMedia?.(envelope.data.id).catch(() => undefined)
      }
    )
    if (outcome.cancelled) return { status: 'skipped', reason: '已取消' }
    const result = outcome.value
    if (!result.ok) return { status: 'failed', reason: result.error.message }
    const asset = result.data
    ctx.updateResult(
      serializeMediaResultCollection(
        appendMediaResult(
          typeof ctx.shape.meta?.nodeResult === 'string' ? ctx.shape.meta.nodeResult : '',
          { mediaId: asset.id, mediaPath: asset.path, mime: asset.mime },
          {
            nodeId: ctx.node.id,
            modelKey: 'local:indextts',
            // 只留短前缀，完整正文不进诊断与结果溯源。
            prompt: `本地 IndexTTS 2.5 · ${text.slice(0, 40)}`,
            runId: ctx.runId
          }
        )
      )
    )
    ctx.updateMeta?.({ nodeExtra: undefined })
    ctx.emitArtifact?.({
      kind: 'audio',
      mediaId: asset.id,
      mediaPath: asset.path,
      mime: asset.mime,
      portId: 'out-audio',
      title: asset.name || '本地配音'
    })
    ctx.trace?.('result', 'info', '本地 IndexTTS 合成完成')
    return { status: 'done' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.trace?.('request', 'error', `本地 IndexTTS 合成异常：${message}`)
    if (message === '已取消') return { status: 'skipped', reason: '已取消' }
    return { status: 'failed', reason: `本地配音失败：${message}` }
  }
}

export const speechExecutor = async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
  const config = parseSpeechConfig(readNodeConfig(ctx.shape))
  // 固定参数归 config，用户正文归 props.text；与节点契约和保存模型一致。
  const text = mergedPrompt(ctx.shape.props.text, inputText(ctx.inputs, 'in-text')).trim()
  if (!text) return { status: 'skipped', reason: '无朗读文本' }

  // 本地引擎不经过模型网关：先分流，避免被「未绑定已验证语音模型」拦下。
  if (config.backend === 'indextts') return runLocalIndexTts(ctx, config, text)

  const option = ctx.gateway.resolveModelFeature
    ? await resolveFeatureOption(ctx.gateway, ctx.providers, featureKeyOf(config, 'speech.synthesize'), 'speech.synthesize', config.providerId && config.modelId ? `${config.providerId}::${config.modelId}` : undefined)
    : null
  if (ctx.gateway.resolveModelFeature && !option) return { status: 'skipped', reason: '功能 speech.synthesize 尚未绑定已验证语音模型' }
  if (!ctx.gateway.resolveModelFeature && !config.providerId) return { status: 'skipped', reason: '未选择语音模型' }
  // config.modelId 为空（按功能绑定解析模型）时，parseSpeechConfig 只能拿默认模型猜
  // emotion 是否被支持；这里按配置里的合法原始值 + 解析到的真实模型再确认一次，避免绑定到
  // 2.6 系列（唯一声明 emotional 的模型）时把用户填的情绪参数静默丢掉。
  const rawEmotion = ((): SpeechConfig['emotion'] => {
    const emotion = parseJsonObj(readNodeConfig(ctx.shape))?.emotion
    return SPEECH_EMOTIONS.some((item) => item.value === emotion)
      ? (emotion as SpeechConfig['emotion'])
      : config.emotion
  })()
  const effectiveConfig = option ? {
    ...config,
    backend: option.provider.specId === 'minimax' ? 'minimax' : option.provider.specId === 'volc-speech' ? 'volc' : option.provider.specId === 'qianwen' ? 'qianwen' : config.backend,
    emotion: isSpeechEmotionSupported(option.model.id, rawEmotion) ? rawEmotion : ''
  } : config

  const resolvedModel = option?.model.id ?? config.modelId
  const isArk = effectiveConfig.backend === 'volc' && resolvedModel === ARK_AUDIO_MODEL
  const refLimit = isArk ? 6 - Number(Boolean(config.voiceId.trim())) : VOLC_REFERENCE_AUDIO_MAX_COUNT
  const limit = isArk ? ARK_AUDIO_PROMPT_LIMIT : speechTextLimit(effectiveConfig.backend, resolvedModel)
  const units = isArk ? [...text].length : text.length
  if (units > limit) {
    return { status: 'failed', reason: `朗读文本超过 ${limit} 字符上限（当前 ${units}）` }
  }

  // 音色优先级：上游「音色设计 / 音色复刻」节点的音色档案 > 节点内填写的 Voice ID。
  const profile =
    effectiveConfig.backend === 'minimax' || effectiveConfig.backend === 'qianwen'
      ? inputJson(ctx.inputs, 'in-voice')
          .map((value) => parseVoiceProfile(value))
          .find((value): value is NonNullable<typeof value> => value !== null)
      : undefined
  // 连线音频按连线顺序排列，节点上传项追加在末尾；两种来源合并后共同受三段上限约束。
  const connectedAudio =
    effectiveConfig.backend === 'volc' ? inputMedia(ctx.inputs, 'in-audio', 'audio') : []
  const referenceAudioIds = [
    ...connectedAudio.map((item) => item.mediaId),
    ...(effectiveConfig.backend === 'volc' && config.referenceAudioId && config.referenceAudioPath
      ? [config.referenceAudioId]
      : [])
  ]
  if (
    effectiveConfig.backend === 'volc' &&
    referenceAudioIds.length > refLimit
  ) {
    return {
      status: 'failed',
      reason: `所选火山模型最多可接 ${refLimit} 段参考音频，当前连接了 ${referenceAudioIds.length} 段`
    }
  }

  if (isArk) {
    const prefix = arkAudioPromptPrefix(effectiveConfig.arkMode, referenceAudioIds.length + Number(Boolean(config.voiceId.trim())))
    if (units + [...prefix].length > ARK_AUDIO_PROMPT_LIMIT) {
      return { status: 'failed', reason: '方舟提示词连同音色指令不能超过 10000 字符', diagnosticPhase: 'input' }
    }
  }

  if (
    effectiveConfig.backend === 'minimax' &&
    referenceAudioIds.length === 0 &&
    (profile?.provider === 'volc-speech' || profile?.provider === 'qianwen')
  ) {
    return {
      status: 'failed',
      reason: profile?.provider === 'qianwen'
        ? '千问音色 ID 不能用于 MiniMax 合成；请将配音后端切换为千问，或改用 MiniMax 音色'
        : '火山 speaker ID 不能用作 MiniMax voice_id；请连接 MiniMax 音色设计/克隆结果或填写 MiniMax voice_id'
    }
  }

  // 千问跨供应商 / 跨连接 / 跨目标模型防护（官方要求：同地域同账号，合成 model == 创建时 target_model）。
  if (effectiveConfig.backend === 'qianwen' && profile) {
    if (profile.provider && profile.provider !== 'qianwen') {
      return {
        status: 'failed',
        reason: `上游音色由 ${profile.provider} 创建，不能用于千问语音合成；请连接千问的音色设计/复刻结果`,
        diagnosticPhase: 'input'
      }
    }
    const currentProviderId = option?.provider.id ?? config.providerId
    if (profile.provider_id && currentProviderId && profile.provider_id !== currentProviderId) {
      return {
        status: 'failed',
        reason: '上游音色由另一个千问连接创建；千问要求创建与合成使用同一账号同一地域的连接，请统一连接后再执行',
        diagnosticPhase: 'input'
      }
    }
    if (profile.target_model && profile.target_model !== resolvedModel) {
      return {
        status: 'failed',
        reason: `上游音色绑定的目标模型是 ${profile.target_model}，与当前合成模型 ${resolvedModel || '未选择'} 不一致（千问要求两者相同）；请把合成模型切换为 ${profile.target_model} 或断开音色档案连线`,
        diagnosticPhase: 'input'
      }
    }
  }

  // 火山 speaker 在节点参数中填写，音色档案只会进入对应供应商的音色参数。
  const voiceId =
    effectiveConfig.backend === 'minimax' || effectiveConfig.backend === 'qianwen'
      ? profile?.voice_id ?? config.voiceId.trim()
      : config.voiceId.trim()

  if (effectiveConfig.backend === 'qianwen' && !voiceId && !qianwenHasSystemVoice(resolvedModel)) {
    return {
      status: 'failed',
      reason: `千问模型 ${resolvedModel || '未选择'} 不支持系统音色，请填写复刻/设计的音色 ID，或连接上游音色档案`,
      diagnosticPhase: 'input'
    }
  }

  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }

  try {
    const requestStartedAt = Date.now()
    ctx.trace?.('request', 'info', `开始请求${effectiveConfig.backend === 'minimax' ? 'MiniMax 异步' : effectiveConfig.backend === 'qianwen' ? '千问' : '火山'}语音合成`)
    const result = await ctx.gateway.speechGenerate({
      generation: { nodeId: ctx.node.id, iteration: ctx.iteration },
      projectId: ctx.projectId,
      providerId: option?.provider.id ?? config.providerId,
      modelId: option?.model.id ?? config.modelId,
      text,
      voiceId,
      ...(referenceAudioIds.length ? { referenceAudioIds } : {}),
      config: effectiveConfig
    })
    ctx.trace?.('request', result.ok ? 'info' : 'error',
      result.ok
        ? `语音合成请求完成，耗时 ${Date.now() - requestStartedAt} ms`
        : `语音合成请求失败：${result.error.message}`)
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    if (!result.ok) return { status: 'failed', reason: result.error.message }

    const asset = result.data.asset
    const subtitle = result.data.subtitle
    ctx.updateResult(
      serializeMediaResultCollection(
        appendMediaResult(
          typeof ctx.shape.meta?.nodeResult === 'string' ? ctx.shape.meta.nodeResult : '',
          { mediaId: asset.id, mediaPath: asset.path, mime: asset.mime },
          {
            nodeId: ctx.node.id,
            modelKey: option?.key ?? config.modelId,
            prompt: text.slice(0, 80),
            runId: ctx.runId,
            // 溯源只记网关确认「实际发出去」的音色：MiniMax 留空时网关会兜底成系统音色，
            // 节点上的原值是空的；火山留空时服务端用了谁我们不知道，那就宁可不写。
            voiceId: result.data.voiceId
          }
        )
      )
    )
    // 字幕只在本次运行真的产出时存在；没有就清空，避免上一次的字幕继续暴露给下游。
    ctx.updateMeta?.({
      nodeExtra: subtitle ? JSON.stringify({ 'out-subtitle': subtitle }) : undefined
    })
    ctx.emitArtifact?.({
      kind: 'audio',
      mediaId: asset.id,
      mediaPath: asset.path,
      mime: asset.mime,
      portId: 'out-audio',
      title: asset.name || '配音结果'
    })
    return { status: 'done' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.trace?.('request', 'error', `语音合成请求异常：${message}`)
    if (message === '已取消') return { status: 'skipped', reason: '已取消' }
    return { status: 'failed', reason: `配音异常：${message}` }
  }
}
