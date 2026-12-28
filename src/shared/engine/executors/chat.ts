import { TEXT_MERGE_SEPARATOR } from '../helpers'
// 对话节点执行器：把显式输入端口或已持久化的待发送消息作为本轮用户消息。
import { chatTextInputs, currentChatRequest } from '../chat-text-inputs'
import { chatPromptWindow } from '../chat-prompt-window'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { gatewayDiagnostics } from '../executor-diagnostics'
import {
  activeChatConversation,
  parseChat,
  serializeChat,
  updateActiveChatConversation
} from '../chat-data'
import {
  CHAT_FEATURE_KEY,
  featureKeyOf,
  findTextModel,
  modelKeyOf,
  resolveFeatureOption
} from '../models'
import { waitForChat } from '../helpers'
import { buildChatCompressionPrompt, splitChatForCompression } from '../chat-memory'
import { isReasoningModelId } from '../../model-reasoning'
import type { ChatImageAttachment, ChatMessage } from '../../types'
import { chatImageInput, resolveChatImageTarget } from '../chat-image'
import { nodeAgentSettings } from '../skill-agent'
import { skillAgentInstructions } from '../../skill-agent'

function effectiveSystem(data: ReturnType<typeof parseChat>): string {
  const sections = [data.system.trim()]
  if (data.documents?.length) {
    sections.push(
      `以下是用户提供的参考文档：\n\n${data.documents
        .map((document) => `【文档：${document.name}】\n${document.content}`)
        .join(TEXT_MERGE_SEPARATOR)}`
    )
  }
  if (data.summary?.trim()) sections.push(`[对话历史摘要]\n${data.summary.trim()}`)
  return sections.filter(Boolean).join('\n\n')
}

/** Explicit image mode uses a text-to-image endpoint, so include the active
 * conversation as text rather than relying on a tool-calling model to do it. */
function imagePromptWithContext(
  data: ReturnType<typeof parseChat>,
  instructions: string,
  limit = 32000
): string | null {
  const current = data.messages.at(-1)?.content.trim() ?? ''
  const base = [instructions, current].filter(Boolean).join('\n\n')
  if (base.length > limit) return null
  const history = data.messages
    .slice(0, -1)
    .filter((message) => message.content.trim())
    .map((message) => `${message.role === 'user' ? '用户' : 'AI'}：${message.content.trim()}`)
    .join('\n\n')
  const context = [effectiveSystem(data), history].filter(Boolean).join('\n\n')
  if (!context) return base
  const prefix = '以下是当前会话的背景，结合背景理解本次绘图要求：\n'
  const suffix = '\n\n本次绘图要求：\n'
  const available = limit - base.length - prefix.length - suffix.length
  if (available <= 0) return base
  return `${prefix}${context.slice(-available)}${suffix}${base}`
}

export const chatExecutor = async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
  const savedData = parseChat(ctx.shape.props.text)
  let settings: ReturnType<typeof nodeAgentSettings>
  try {
    settings = nodeAgentSettings(JSON.parse(ctx.shape.props.config || '{}'))
    if (settings.piCapabilities && ctx.flowCommand) throw new Error('受控流程不允许额外授权')
  } catch {
    return {
      status: 'failed',
      reason: 'Agent 技能配置无效或缺少必需工具',
      diagnosticPhase: 'capability'
    }
  }
  // The executor has one unambiguous source of context: the active session
  // mirrored in props.text. It never scans a different conversation or calls
  // the model from a React component.
  const activeConversation = activeChatConversation(savedData)
  const data = {
    ...savedData,
    messages: activeConversation.messages,
    summary:
      activeConversation.summary ??
      (savedData.conversations?.length ? '' : (savedData.summary ?? ''))
  }
  const { text: upstream, refs } = ctx.inputs?.get('in-text')?.length
    ? await chatTextInputs(ctx.inputs)
    : { text: '', refs: [] }
  const last = data.messages.at(-1)
  const portOnly = last?.role !== 'user'
  if (portOnly && !upstream) return { status: 'skipped', reason: '请输入消息或连接“文本输入”端口' }
  if (
    last?.role === 'user' &&
    last.inputRefs?.length &&
    (last.inputRefs.length !== refs.length ||
      last.inputRefs.some(
        (ref, i) =>
          ref.nodeId !== refs[i].nodeId ||
          ref.portId !== refs[i].portId ||
          ref.contentHash !== refs[i].contentHash ||
          ref.assetId !== refs[i].assetId ||
          ref.versionId !== refs[i].versionId
      ))
  ) {
    return {
      status: 'failed',
      reason: '上游引用已变更，请确认当前输入后重新发送',
      diagnosticPhase: 'input'
    }
  }
  const messages: ChatMessage[] = portOnly
    ? [...data.messages, { role: 'user', content: '使用已连接的上游文本', inputRefs: refs }]
    : refs.length && last
      ? [...data.messages.slice(0, -1), { ...last, inputRefs: refs }]
      : data.messages
  const promptMessages = currentChatRequest(messages, upstream, portOnly ? 'port' : 'user')
  const pendingImage = last?.role === 'user' && last.intent === 'image'
  // Explicit skill entry works even when the text provider lacks tool calling.
  if (pendingImage) {
    if (data.messages.at(-1)?.images?.length)
      return {
        status: 'failed',
        reason: '生图模式暂不支持图片附件，请先用对话模式分析图片',
        diagnosticPhase: 'input'
      }
    const resolved = await resolveChatImageTarget(ctx, data)
    if (!resolved) return { status: 'skipped', reason: '请启用生图技能并选择已验证图片模型' }
    const { target, option: imageOption } = resolved
    const prompt = imagePromptWithContext(
      { ...data, messages: promptMessages },
      skillAgentInstructions(settings.agent)
    )
    if (!prompt)
      return { status: 'failed', reason: '生图要求过长，请缩短后重试', diagnosticPhase: 'input' }
    const input = chatImageInput(target, imageOption, prompt)
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    ctx.setDiagnosticTarget?.({
      operation: 'image.generate',
      featureKey: 'image.generate',
      providerId: target.providerId,
      modelId: target.modelId
    })
    ctx.trace?.('capability', 'info', '已解析对话生图技能与图片模型')
    const result = await ctx.gateway.imageGenerate({
      ...input,
      generation: { nodeId: ctx.node.id, iteration: ctx.iteration },
      diagnostics: gatewayDiagnostics(ctx)
    })
    if (!result.ok) return { status: 'failed', reason: result.error.message }
    const image = result.data
    // Persist an accepted result before checking local cancellation; paid output must not disappear.
    const next = updateActiveChatConversation(savedData, [
      ...messages,
      {
        role: 'assistant',
        completion: 'complete',
        content: '已生成图片。',
        images: [
          {
            mediaId: image.id,
            mediaPath: image.path,
            mime: image.mime,
            name: image.name || '生成图片'
          }
        ]
      }
    ])
    ctx.updateProps({ text: serializeChat(next) })
    ctx.trace?.('result', 'info', '对话图片已保存为独立项目资产')
    return ctx.signal.cancelled
      ? { status: 'skipped', reason: '已取消；已完成的图片已保留' }
      : { status: 'done' }
  }
  const option = ctx.gateway.resolveModelFeature
    ? await resolveFeatureOption(
        ctx.gateway,
        ctx.providers,
        featureKeyOf(data, CHAT_FEATURE_KEY),
        'text.generate',
        modelKeyOf(data)
      )
    : findTextModel(ctx.providers, data.modelKey)
  if (!option)
    return { status: 'skipped', reason: `功能 ${CHAT_FEATURE_KEY} 尚未绑定已验证文本模型` }
  // L03：能力解析阶段与目标身份；只记 provider/model 标识，不读对话正文。
  ctx.trace?.('capability', 'info', '已解析对话模型能力')
  ctx.setDiagnosticTarget?.({
    operation: 'chat.generate',
    featureKey: featureKeyOf(data, CHAT_FEATURE_KEY),
    providerId: option.provider.id,
    providerName: option.provider.name,
    modelId: option.model.id,
    modelName: option.model.name
  })
  const requestDiagnostics = gatewayDiagnostics(ctx)
  let steps: ChatMessage['agentSteps']
  let streamedText = ''
  let streamedReasoning = ''
  let streamedImages: ChatImageAttachment[] = []
  const persistStreamingReply = (): void => {
    const next = updateActiveChatConversation(savedData, [
      ...messages,
      {
        role: 'assistant' as const,
        content: streamedText,
        completion: 'streaming',
        ...(steps?.length ? { agentSteps: steps } : {}),
        ...(streamedImages.length ? { images: streamedImages } : {}),
        ...(streamedReasoning ? { reasoning: streamedReasoning } : {})
      }
    ])
    ctx.updateProps({
      text: serializeChat(next)
    })
  }
  const imageSkill = ctx.providers.some((provider) =>
    provider.models.some((model) => model.modality === 'image')
  )
    ? await resolveChatImageTarget(ctx, data)
    : null
  let reply: string
  try {
    reply = await waitForChat(
      ctx.gateway,
      {
        providerId: option.provider.id,
        modelId: option.model.id,
        projectId: ctx.projectId,
        system: effectiveSystem(data),
        messages: chatPromptWindow(promptMessages, !!(data.autoCompress && data.summary)),
        temperature: data.temperature,
        maxTokens: data.maxTokens,
        reasoningEffort:
          data.reasoningEffort && data.reasoningEffort !== 'default' &&
          (option.model.reasoningEfforts?.includes(data.reasoningEffort) === true ||
            (option.model.reasoningEfforts === undefined && data.reasoningEffort === 'high' && isReasoningModelId(option.model.id)))
            ? data.reasoningEffort : undefined,
        diagnostics: requestDiagnostics,
        nodeAgent: {
          kind: 'chat',
          nodeId: ctx.node?.id,
          sessionId: activeConversation.id,
          ...settings
        },
        ...(imageSkill
          ? {
              imageSkill: {
                ...imageSkill.target,
                generation: { nodeId: ctx.node.id, iteration: ctx.iteration }
              }
            }
          : {})
      },
      ctx.signal,
      (progress) => {
        streamedText = progress.text
        streamedReasoning = progress.reasoning
        streamedImages = progress.images ?? streamedImages
        steps = progress.agentSteps
        persistStreamingReply()
      }
    )
  } catch (error) {
    if (steps?.some((item) => item.status === 'running')) {
      steps = steps.map((item) =>
        item.status === 'running' ? { ...item, status: 'failed' } : item
      )
      persistStreamingReply()
    }
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    return { status: 'failed', reason: error instanceof Error ? error.message : '节点对话失败' }
  }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  if (!reply.trim() && !streamedImages.length) return { status: 'failed', reason: '模型返回为空' }
  const completedMessages = [
    ...messages,
    {
      role: 'assistant' as const,
      content: reply,
      completion: 'complete' as const,
      ...(steps?.length ? { agentSteps: steps } : {}),
      ...(streamedImages.length ? { images: streamedImages } : {}),
      ...(streamedReasoning ? { reasoning: streamedReasoning } : {})
    }
  ]
  let summary = data.summary ?? ''
  let persistedMessages = completedMessages
  // 第 21 轮完成后才开始压缩：此前最多 40 条原始 user / assistant 消息完全保留。
  const compression = data.autoCompress ? splitChatForCompression(completedMessages) : null
  if (compression && !ctx.signal.cancelled) {
    try {
      const nextSummary = await waitForChat(
        ctx.gateway,
        {
          providerId: option.provider.id,
          modelId: option.model.id,
          // Compression is a second request in the same project, so it must
          // enter the same project admission gate as the primary answer.
          projectId: ctx.projectId,
          messages: [
            {
              role: 'user',
              content: buildChatCompressionPrompt(
                summary,
                currentChatRequest(compression.earlier, upstream, 'summary')
              )
            }
          ],
          temperature: 0,
          maxTokens: Math.min(data.maxTokens, 2048),
          // 摘要是第二次独立逻辑请求：requestId 由帮手重新生成。
          diagnostics: gatewayDiagnostics(ctx)
        },
        ctx.signal
      )
      // A transport may finish without a usable summary. Keep the previous summary
      // and all messages until we have a non-empty replacement; the main reply
      // already succeeded and must not be discarded or automatically replayed.
      if (!nextSummary.trim()) throw new Error('模型返回空摘要')
      summary = nextSummary
      // Keep generated images visible even when older text history is summarized.
      persistedMessages = [
        ...compression.earlier.filter((message) => message.images?.length),
        ...compression.recent
      ]
    } catch (error) {
      // 取消落在摘要阶段不能被吞掉（否则本轮取消被记成 done）；先于「不丢历史」
      // 兜底处理：确属取消则本节点标 skipped（R-14）。
      const message = error instanceof Error ? error.message : String(error)
      if (ctx.signal.cancelled || message === '已取消') {
        return { status: 'skipped', reason: '已取消' }
      }
      // 主回复已经成功；摘要失败时绝不丢历史，下一轮可重试压缩。
    }
  }
  const next = updateActiveChatConversation(savedData, persistedMessages, summary)
  ctx.updateProps({ text: serializeChat(next) })
  return { status: 'done' }
}
