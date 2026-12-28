import { supportsDeepSeekFlashThinkingToggle } from '../../shared/model-reasoning'
import { chatRequestSettings } from './chat-capabilities'
import { ChatAdmissionDbBusy, generationAdmission } from './generation-admission'
// 聊天链路：主进程 streamText 消费流，经 IPC 事件分片转发渲染端
// L03：请求边界发射 model.request.* 结构化事件（首片/完成/失败/取消），
// 只记录统计与错误码，不记录提示词、回复或 reasoning 正文。
import { streamText, stepCountIs, type ModelMessage } from 'ai'
import { nanoid } from 'nanoid'
import type { GatewayEvent } from '../../shared/contracts'
import type { ChatStartInput } from '../../shared/contracts'
import { emitGatewayEvent, ensureRequestId } from '../diagnostics/gateway-events'
import { createChatModel, GatewayError } from './factory'
import { runPiNode } from './pi-agent'
import { createChatImageTool, loadImageSkillInstructions } from './chat-image-skill'
import { getDb } from '../store/db'
import { listMedia, readMediaBuffer } from '../store/media.repo'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { supportsSampledVideoReview } from '../../shared/agent-flow/video-review'
import { FlowJsonModelPinSchema } from '../../shared/agent-flow/flow-json-model'
import { prepareFlowJsonChatTransport } from '../agent-flow/catalog-json-generation'
import { ScopedAgentRequestError } from '../agent-flow/scoped-model-input'

type Send = (e: GatewayEvent) => void

const active = new Map<string, AbortController>()

// Only fixed diagnostic metadata crosses the telemetry boundary. Supplier
// exceptions may put a prompt, response or credential into any free-form
// field (including code/cause). The UI receives the original error separately.
const CHAT_DIAGNOSTIC_CODES = new Set([
  'INVALID_INPUT',
  'PROVIDER_NOT_FOUND',
  'PROVIDER_NO_URL',
  'PROVIDER_NO_KEY',
  'CAPABILITY_UNAVAILABLE',
  'FLOW_JSON_MODEL_POLICY_INVALID',
  'AGENT_CONTEXT_TOO_LARGE',
  'AGENT_CONTEXT_UNSUPPORTED',
  'AGENT_CONTEXT_INVALID',
  'AGENT_MODEL_REQUEST_REPEATED',
  'AGENT_MODEL_BODY_UNMEASURABLE',
  'AGENT_MODEL_REQUEST_BUDGET_INVALID',
  'AUTH_FAILED',
  'UNAUTHORIZED',
  'RATE_LIMITED',
  'UPSTREAM_RATE_LIMIT',
  'TIMEOUT',
  'NETWORK',
  'UPSTREAM_FAILED',
  'UPSTREAM_ERROR',
  'RESPONSE_INVALID',
  'EMPTY_RESULT',
  'SKILL_LIMIT',
  'SKILL_FAILED',
  'CANCELLED',
  'ABORTED',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND'
])

function chatFailureMetadata(error: unknown): {
  code?: string
  statusCode?: number
  name?: string
} {
  const value = error as {
    code?: unknown
    status?: unknown
    statusCode?: unknown
    name?: unknown
  } | null
  const result: { code?: string; statusCode?: number; name?: string } = {}
  if (typeof value?.code === 'string' && CHAT_DIAGNOSTIC_CODES.has(value.code)) {
    result.code = value.code
  }
  const status = value?.status ?? value?.statusCode
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600) {
    result.statusCode = status
  }
  if (value?.name === 'TimeoutError' || value?.name === 'AbortError') result.name = value.name
  return result
}

async function chatMessages(input: ChatStartInput): Promise<ModelMessage[]> {
  const userImages = input.messages.flatMap((message) =>
    message.role === 'user' ? (message.images ?? []) : []
  )
  if (!userImages.length)
    return input.messages
      .filter((message) => message.content.trim())
      .map((message) => ({ role: message.role, content: message.content }))
  if (!input.projectId || userImages.length > 20)
    throw new GatewayError('INVALID_INPUT', '图片附件过多或项目未就绪')
  const host = new SqliteModelHost(getDb())
  const model = host.listModels(input.providerId).find((item) => item.modelId === input.modelId)
  const connection = host.listConnections().find((item) => item.id === input.providerId)
  if (!connection?.enabled || !model || !supportsSampledVideoReview(model))
    throw new GatewayError(
      'CAPABILITY_UNAVAILABLE',
      '当前模型尚未验证图片理解能力，请在模型设置中选择并验证支持图片输入的模型'
    )
  const assets = new Map(listMedia(input.projectId).map((asset) => [asset.id, asset]))
  const result: ModelMessage[] = []
  for (const message of input.messages) {
    if (message.role !== 'user' || !message.images?.length) {
      if (message.content.trim()) result.push({ role: message.role, content: message.content })
      continue
    }
    const parts: Extract<ModelMessage, { role: 'user' }>['content'] = [
      { type: 'text', text: message.content }
    ]
    for (const image of message.images) {
      const asset = assets.get(image.mediaId)
      if (
        !asset ||
        asset.path !== image.mediaPath ||
        !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(asset.mime) ||
        asset.sizeBytes > 10 * 1024 * 1024
      )
        throw new GatewayError('INVALID_INPUT', '图片附件不存在、不属于当前项目或格式不支持')
      const media = await readMediaBuffer(asset.id)
      if (!media || media.mime !== asset.mime || media.buf.length > 10 * 1024 * 1024)
        throw new GatewayError('INVALID_INPUT', '图片附件无法读取')
      parts.push({ type: 'file', data: media.buf, mediaType: media.mime })
    }
    result.push({ role: 'user', content: parts })
  }
  return result
}

export function startChat(send: Send, input: ChatStartInput): string {
  if (!input.providerId || !input.modelId) {
    throw new GatewayError('INVALID_INPUT', '未选择模型')
  }
  const flowJson =
    input.flowJsonModel === undefined
      ? undefined
      : FlowJsonModelPinSchema.safeParse(input.flowJsonModel)
  if (
    flowJson &&
    (!flowJson.success ||
      `${input.providerId}::${input.modelId}` !== flowJson.data.expectedModelKey ||
      input.nodeAgent !== undefined ||
      input.imageSkill ||
      input.reasoningEffort ||
      !Array.isArray(input.messages) ||
      input.messages.length !== 1 ||
      input.messages[0].role !== 'user' ||
      input.messages[0].images?.length)
  )
    throw new GatewayError(
      'FLOW_JSON_MODEL_POLICY_INVALID',
      '专业 JSON 生成必须使用已绑定的单轮纯文本请求'
    )
  const taskId = nanoid(10)
  const ctrl = new AbortController()
  active.set(taskId, ctrl)
  const diagnostics = input.diagnostics
  const requestId = ensureRequestId(diagnostics)
  const startedAt = Date.now()
  emitGatewayEvent(
    'model.request.started',
    '对话请求开始',
    { ...diagnostics, requestId },
    {
      attributes: {
        operation: 'chat.generate',
        providerId: input.providerId,
        modelId: input.modelId
      }
    }
  )

  void (async () => {
    let firstChunkAt: number | null = null
    let outputChars = 0
    let reasoningChars = 0
    let generatedImages = 0
    let attempt = 0
    let toolCallCount = 0
    try {
      // Compatibility settings use the original provider ID, while verification
      // is stored against the migrated catalog connection.
      let capabilityInput = input
      if (!flowJson) {
        const host = new SqliteModelHost(getDb())
        const connections = host.listConnections()
        if (!connections.some(c => c.id === input.providerId) &&
            connections.some(c => c.id === 'legacy-' + input.providerId)) {
          const { resolveChatCatalogId } = await import('./providers.repo')
          const providerId = await resolveChatCatalogId(input.providerId, input.modelId)
          capabilityInput = { ...input, providerId }
        }
      }
      const transport = flowJson?.success
        ? await prepareFlowJsonChatTransport(getDb(), flowJson.data)
        : undefined
      const acceptText = (text: string): void => {
        outputChars += text.length
        if (firstChunkAt === null) {
          firstChunkAt = Date.now()
          emitGatewayEvent(
            'model.request.first_chunk',
            '收到首个流式分片',
            { ...diagnostics, requestId },
            {
              durationMs: firstChunkAt - startedAt,
              attributes: {
                operation: 'chat.generate',
                providerId: input.providerId,
                modelId: input.modelId
              }
            }
          )
        }
        send({ kind: 'chat-delta', taskId, text })
      }
      const acceptReasoning = (text: string): void => {
        reasoningChars += text.length
        send({ kind: 'chat-reasoning', taskId, text })
      }
      const acceptImage = (image: import('../../shared/types').ChatImageAttachment): void => {
        generatedImages += 1
        send({ kind: 'chat-image', taskId, image })
      }
      const consume = async (): Promise<void> => {
        if (input.nodeAgent !== undefined) {
          await runPiNode(input, await chatMessages(capabilityInput), taskId, ctrl.signal, {
            dispatch: (requestBytes, requestLimitBytes) => {
              emitGatewayEvent(
                'model.request.attempt_started',
                '节点 Agent 发起模型请求',
                { ...diagnostics, requestId },
                {
                  attempt: ++attempt,
                  attributes: {
                    operation: 'chat.generate',
                    providerId: input.providerId,
                    modelId: input.modelId,
                    requestBytes,
                    requestLimitBytes,
                    toolCallCount
                  }
                }
              )
            },
            text: acceptText,
            reasoning: acceptReasoning,
            image: acceptImage,
            next: () => send({ kind: 'chat-next-turn', taskId }),
            tool: (name, status) => {
              if (status === 'running') toolCallCount += 1
              send({ kind: 'chat-tool', taskId, name, status })
            }
          }, capabilityInput.providerId)
          return
        }
        const settings = flowJson?.success ? {
          maxOutputTokens: input.maxTokens,
          providerOptions: supportsDeepSeekFlashThinkingToggle(input.modelId)
            ? { [input.providerId]: { thinking: { type: 'disabled' } } } : undefined
        } : chatRequestSettings(input, !!input.imageSkill, false, capabilityInput.providerId)
        const result = streamText({
          model: transport?.model ?? (await createChatModel(
            input.providerId, input.modelId, undefined, capabilityInput.providerId
          )),
          maxRetries: 0,
          ...(transport ? { onError: (): void => {} } : {}),
          system:
            [input.system?.trim(), input.imageSkill ? loadImageSkillInstructions() : '']
              .filter(Boolean)
              .join('\n\n') || undefined,
          ...(input.imageSkill
            ? {
                tools: {
                  generate_image: createChatImageTool(
                    input.imageSkill,
                    diagnostics,
                    ctrl.signal,
                    acceptImage
                  )
                },
                stopWhen: stepCountIs(
                  Number.isInteger(input.toolStepLimit)
                    ? Math.min(12, Math.max(1, input.toolStepLimit!))
                    : 3
                ),
              }
            : {}),
          messages: await chatMessages(capabilityInput),
          temperature: input.temperature,
          maxOutputTokens: settings.maxOutputTokens,
          providerOptions: settings.providerOptions,
          abortSignal: ctrl.signal
        })
        let hasVisibleText = false
        for await (const part of result.fullStream) {
          if (part.type === 'text-delta') {
            if (part.text.trim()) hasVisibleText = true
            acceptText(part.text)
          } else if (part.type === 'reasoning-delta') {
            acceptReasoning(part.text)
          } else if (part.type === 'error') {
            // 上游/网络错误以 error 分片出现在流中。此前直接忽略，真实原因被吞掉，
            // 兜底的 result.text 只会抛出笼统的「No output generated」（2026-10-05 排查）。
            throw part.error instanceof Error ? part.error : new Error(String(part.error))
          } else if (part.type === 'tool-error') {
            // A rejected sibling tool call must not abort the valid one, whose
            // image may still be waiting for credentials or an upstream receipt.
            if (part.error instanceof GatewayError && part.error.code === 'SKILL_LIMIT') continue
            throw part.error instanceof Error ? part.error : new Error('生图工具执行失败')
          }
        }
        // 部分 OpenAI 兼容中转站只在最终聚合结果中给出正文，不发送 text-delta。
        // 若不回退，模型实际已回答，节点却只会收到 chat-done 并显示空白回复。
        if (!hasVisibleText) {
          const finalText = await result.text
          if (finalText.trim()) {
            hasVisibleText = true
            acceptText(finalText)
          }
        }
        if (!hasVisibleText && generatedImages) {
          send({ kind: 'chat-delta', taskId, text: '已生成图片。' })
          outputChars += 6
        }
        // A provider can terminate an otherwise valid stream without a visible
        // text part. Treat that as a failed request instead of reporting
        // chat-done: the executor would otherwise leave the user with only
        // their image/question and no explanation of why no reply appeared.
        if (!hasVisibleText && !generatedImages)
          throw new GatewayError(
            'EMPTY_RESULT',
            '模型没有返回可显示的内容，请检查图片输入能力和供应商响应'
          )
      }
      const budgetBytes = flowJson?.success ? flowJson.data.requestBudgetBytes : undefined
      const measured = await generationAdmission.run({
        diagnostics: { ...diagnostics, requestId },
        projectId: input.projectId,
        providerId: input.providerId,
        signal: ctrl.signal,
        imageTool: input.imageSkill,
        queuePhase: (phase) => send({ kind: 'chat-queue', taskId, phase })
      }, async () => {
        if (transport && budgetBytes) return transport.withBudget(budgetBytes, consume)
        await consume()
        return undefined
      })
      emitGatewayEvent(
        'model.request.completed',
        '对话请求完成',
        { ...diagnostics, requestId },
        {
          status: 'success',
          durationMs: Date.now() - startedAt,
          attributes: {
            operation: 'chat.generate',
            providerId: input.providerId,
            modelId: input.modelId,
            outputChars,
            reasoningChars,
            ...(input.nodeAgent ? { toolCallCount } : {}),
            ...(measured
              ? { requestBytes: measured.requestBytes, requestLimitBytes: budgetBytes }
              : {})
          }
        }
      )
      send({ kind: 'chat-done', taskId })
    } catch (e) {
      // SDK 在「流以错误收场且零正文输出」时抛 AI_NoOutputGeneratedError，真实原因挂在
      // cause（HTTP 状态/响应体/网络错误）。必须解包，否则节点只看到笼统的
      // No output generated。按错误名识别而非 instanceof：ai 包在测试里可能被整体 mock。
      const realError =
        e instanceof Error && e.name === 'AI_NoOutputGeneratedError' && e.cause instanceof Error
          ? e.cause
          : e
      if (ctrl.signal.aborted) {
        // 用户取消：远端是否真正停止未知，不得声称已远端取消。
        emitGatewayEvent(
          'model.request.cancelled',
          '对话请求已取消，远端结果未知',
          { ...diagnostics, requestId },
          {
            status: 'cancelled',
            durationMs: Date.now() - startedAt,
            attributes: {
              operation: 'chat.generate',
              providerId: input.providerId,
              modelId: input.modelId
            }
          }
        )
      } else {
        emitGatewayEvent(
          'model.request.failed',
          '对话请求失败',
          { ...diagnostics, requestId },
          {
            status: 'failed',
            durationMs: Date.now() - startedAt,
            error: chatFailureMetadata(realError),
            attributes: {
              operation: 'chat.generate',
              providerId: input.providerId,
              modelId: input.modelId,
              ...(input.nodeAgent ? { toolCallCount } : {}),
              ...(realError instanceof ScopedAgentRequestError
                ? {
                    requestLimitBytes: realError.requestLimitBytes,
                    requestBytes: realError.requestBytes
                  }
                : {})
            }
          }
        )
      }
      send({
        kind: 'chat-error',
        taskId,
        ...(e instanceof ChatAdmissionDbBusy ? { dispatchEvidence: 'local-not-sent' as const } : {}),
        error: realError instanceof Error ? realError.message : String(realError)
      })
    } finally {
      active.delete(taskId)
    }
  })()

  return taskId
}

export function cancelChat(taskId: string): boolean {
  const ctrl = active.get(taskId)
  if (!ctrl) return false
  ctrl.abort()
  active.delete(taskId)
  return true
}
