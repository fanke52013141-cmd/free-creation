// 语音复刻节点执行器（MiniMax / 千问，按供应商协议分流，GUI 与 Agent node.execute 共用）。
import { inputMedia } from '../inputs'
import type { GatewayModelInfo, ProviderSummary } from '../../types'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { readNodeConfig } from '../node-config'
import { MINIMAX_VOICE_CLONE_MODELS, parseTtsConfig } from '@shared/tts'
import { qianwenSupportsClone } from '@shared/qianwen-tts'

export function cloneVoiceOption(providers: NodeExecutionContext['providers'], config: ReturnType<typeof parseTtsConfig>):
  { provider: ProviderSummary; model: GatewayModelInfo } | undefined {
  const qianwen = config.backend === 'qianwen'
  const specId = qianwen ? 'qianwen' : 'minimax'
  const candidates = providers
    .filter((provider) => provider.specId === specId)
    .flatMap((provider) => provider.models.map((model) => ({ provider, model })))
    .filter(({ model }) => qianwen
      ? model.modality === 'audio' && qianwenSupportsClone(model.id) && (!model.operations || model.operations.includes('voice.clone'))
      : model.modality === 'audio' && MINIMAX_VOICE_CLONE_MODELS.includes(model.id))
  return candidates.find(({ provider, model }) =>
      provider.id === config.providerId &&
      model.id === config.modelId
    ) ?? (!config.providerId ? candidates[0] : undefined)
}

export const ttsExecutor = async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
  const trace = ctx.trace ?? (() => undefined)
  trace('execution', 'info', '语音克隆节点开始执行')
  const config = parseTtsConfig(readNodeConfig(ctx.shape))
  // 优先使用上游连接传入的参考音频；否则从节点配置中手动上传的参考音频获取。
  const refAudio = inputMedia(ctx.inputs, 'in-audio', 'audio')[0]
  const referenceAudioId = refAudio?.mediaId ?? config.refMediaId
  if (!referenceAudioId) {
    trace('input', 'error', '输入校验失败：未找到连接或配置的参考音频')
    return { status: 'skipped', reason: '缺少参考语音', diagnosticPhase: 'input' }
  }
  trace(
    'input',
    'info',
    `输入校验通过：参考音频来自${refAudio ? '上游连接' : '节点配置'}`
  )

  const effectiveConfig = { ...config }
  const option = cloneVoiceOption(ctx.providers, config)
  const providerLabel = config.backend === 'qianwen' || option?.provider.specId === 'qianwen' ? '千问' : 'MiniMax'
  if (!option) {
    const reason = `当前 ${providerLabel} 语音模型不可用（未通过 voice.clone 验证或不在复刻支持列表），请在节点中重新选择已验证的模型`
    trace('capability', 'error', reason)
    return { status: 'skipped', reason, diagnosticPhase: 'capability' }
  }
  if (option.provider.hasApiKey === false) {
    const reason = `${providerLabel} API Key 未保存或无法解密，请到模型管理中重新填写`
    trace('capability', 'error', reason)
    return { status: 'skipped', reason, diagnosticPhase: 'capability' }
  }
  effectiveConfig.backend = option.provider.specId === 'qianwen' ? 'qianwen' : 'minimax'
  effectiveConfig.providerId = option.provider.id
  effectiveConfig.modelId = option.model.id
  ctx.setDiagnosticTarget?.({
    operation: 'voice.clone',
    featureKey: 'voice.clone',
    providerId: option.provider.id,
    providerName: option.provider.name,
    modelId: option.model.id,
    modelName: option.model.name || option.model.id
  })
  trace('capability', 'info', `使用 ${providerLabel} 模型：${option.provider.name} / ${option.model.id}`)

  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }

  try {
    const requestStartedAt = Date.now()
    trace(
      'request',
      'info',
      '开始调用语音克隆服务；参考音频已就绪'
    )
    const result = await ctx.gateway.ttsGenerate({
      projectId: ctx.projectId,
      runId: ctx.runId,
      nodeId: ctx.node.id,
      // P1-B：把运行根 trace 传给主进程，语音克隆阶段事件不再标记关联缺失。
      ...(ctx.diagnostics?.traceId ? { traceId: ctx.diagnostics.traceId } : {}),
      referenceAudioId,
      config: effectiveConfig
    })
    const requestDurationMs = Date.now() - requestStartedAt
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    if (!result.ok) {
      trace('request', 'error', `语音克隆请求失败（${requestDurationMs} ms）：${result.error.message}`)
      return { status: 'failed', reason: result.error.message, diagnosticPhase: 'request' }
    }

    const { voiceId } = result.data
    if (!voiceId) return { status: 'failed', reason: `${providerLabel} 未返回音色 ID`, diagnosticPhase: 'request' }
    trace('result', 'info', `语音克隆请求成功（${requestDurationMs} ms）；音色 ID 已登记`)
    const providerId = option.provider.id
    const targetModel = result.data.targetModel ?? option.model.id
    // 复刻出的音色本身是可复用结果：以结构化音色档案暴露给下游配音节点。
    ctx.updateMeta?.({
      nodeExtra: JSON.stringify({
            'out-json': effectiveConfig.backend === 'qianwen'
              ? {
                  voice_id: voiceId,
                  provider: 'qianwen',
                  provider_id: providerId,
                  target_model: targetModel,
                  ...(result.data.voiceStatus ? { status: result.data.voiceStatus } : {}),
                  source: 'voice_clone',
                  label: effectiveConfig.voiceId.trim() || voiceId,
                }
              : {
                  voice_id: voiceId,
                  provider: 'minimax',
                  source: 'voice_clone',
                  label: effectiveConfig.voiceId.trim() || voiceId,
                }
          })
    })
    return { status: 'done' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === '已取消') return { status: 'skipped', reason: '已取消' }
    trace('request', 'error', `语音克隆调用异常：${message}`)
    return { status: 'failed', reason: `语音复刻异常：${message}`, diagnosticPhase: 'request' }
  }
}
