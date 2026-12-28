import type { streamText } from 'ai'
import { chatControls, hasVerifiedChatInput, type ModelDefinition, type ReasoningEffort } from '@free-creation/model-contracts'
import type { ChatStartInput } from '../../shared/contracts'
import { reasoningParameters, supportsDeepSeekFlashThinkingToggle } from '../../shared/model-reasoning'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { getDb } from '../store/db'
import { GatewayError } from './gateway-error'

export function assertChatImageInput(
  definition: ModelDefinition | undefined,
  nodeAgent: ChatStartInput['nodeAgent'],
  source: 'current' | 'history' = 'current'
): void {
  if (!definition?.enabled || !definition.capabilities.some(capability =>
    capability.operation === 'text.generate' && capability.acceptedAssetKinds.includes('image')
  )) {
    throw new GatewayError('CAPABILITY_UNAVAILABLE', source === 'current'
      ? '当前连接未启用图片输入，本条消息含图片。请改选支持识图的对话模型。请求未发送。'
      : '历史消息含图片，当前模型无法读取这段历史。请切换到支持识图的模型，或新建会话继续纯文本对话。请求未发送。')
  }
  if (nodeAgent?.kind === 'ai-process' && !hasVerifiedChatInput(definition, 'image')) {
    throw new GatewayError('CAPABILITY_UNAVAILABLE', 'AI 处理节点的图片输入尚未验证。')
  }
}

export function chatRequestSettings(input: Pick<ChatStartInput,
  'providerId' | 'modelId' | 'reasoningEffort' | 'maxTokens' | 'messages' | 'nodeAgent'>, useTools = false, json = false,
  catalogId = input.providerId): {
  maxOutputTokens?: number
  contextWindow?: number
  providerOptions?: Parameters<typeof streamText>[0]['providerOptions']
} {
  const definition = new SqliteModelHost(getDb()).listModels(catalogId)
    .find(model => model.enabled && model.modelId === input.modelId)
  const capability = definition?.capabilities.find(item => item.operation === 'text.generate')
  const controls = chatControls(capability)
  const hasImages = input.messages.some(message => message.role === 'user' && message.images?.length)
  if (hasImages) assertChatImageInput(definition, input.nodeAgent,
    input.messages.at(-1)?.role === 'user' && !!input.messages.at(-1)?.images?.length ? 'current' : 'history')
  if (useTools && controls?.toolCalling === false)
    throw new GatewayError('CAPABILITY_UNAVAILABLE', '当前模型已关闭工具调用，请选择允许工具调用的模型。')

  const requested = input.reasoningEffort ?? controls?.defaultReasoning
  const verified = (effort: ReasoningEffort): boolean =>
    controls?.reasoningEfforts.includes(effort) === true &&
    definition?.chatValidation?.[effort]?.status === 'verified'
  const effort = requested && verified(requested) ? requested : undefined
  const legacyEffort = !controls && input.reasoningEffort === 'high'
  const wire = effort ? reasoningParameters(input.modelId, effort) : undefined
  const reasoning = wire ? typeof wire.reasoning_effort === 'string'
    ? { reasoningEffort: wire.reasoning_effort }
    : { thinking: wire.thinking }
    : !controls && json && supportsDeepSeekFlashThinkingToggle(input.modelId)
      ? reasoningParameters(input.modelId, 'off')
      : legacyEffort ? { reasoningEffort: 'high' } : {}
  const options = {
    ...reasoning,
    ...(json && controls?.structuredOutput && definition?.chatValidation?.structured?.status === 'verified'
      ? { response_format: { type: 'json_object' } } : {})
  }
  const maxOutputTokens = controls?.maxOutputTokens === undefined
    ? input.maxTokens
    : Math.min(input.maxTokens ?? controls.maxOutputTokens, controls.maxOutputTokens)
  return {
    maxOutputTokens,
    contextWindow: controls?.contextWindow,
    providerOptions: Object.keys(options).length ? { [input.providerId]: options } : undefined
  }
}
