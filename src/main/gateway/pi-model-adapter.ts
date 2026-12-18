import type { AgentTool, StreamFn } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, JsonObject, Message, ToolCall } from '@earendil-works/pi-ai'
import { jsonSchema, streamText, type ModelMessage } from 'ai'
import type { ChatStartInput } from '../../shared/contracts'
import { supportsDeepSeekFlashThinkingToggle } from '../../shared/model-reasoning'
import { createChatModel } from './factory'
import { providerNetworkFetch } from './glm-request'

export class PiNodeError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly statusCode?: number
  ) {
    super(message)
  }
}

function safeTransportFailure(error: unknown, responseStatus?: number): PiNodeError {
  const value = error as { statusCode?: unknown; isRetryable?: unknown } | undefined
  const status = responseStatus && responseStatus >= 300 ? responseStatus : value?.statusCode
  if (typeof status === 'number' && Number.isInteger(status) && status >= 300 && status < 600) {
    let message = '供应商拒绝模型请求'
    let code = 'UPSTREAM_FAILED'
    if (status === 401 || status === 403) {
      message = '模型鉴权失败，请检查供应商密钥及模型访问权限'
      code = 'AUTH_FAILED'
    } else if (status === 400 || status === 422) {
      message = '供应商拒绝请求参数，请检查模型及流式、工具调用兼容性'
      code = 'INVALID_INPUT'
    } else if (status === 404) {
      message = '供应商找不到模型或接口，请检查模型 ID 与 API 地址'
    } else if (status === 402) {
      message = '供应商余额或额度不足，请检查账户'
    } else if (status === 429) {
      message = '模型请求受到限流，请检查供应商额度后重试'
      code = 'RATE_LIMITED'
    } else if (status >= 500) {
      message = '模型服务暂不可用'
    }
    return new PiNodeError(message + '（HTTP ' + status + '）', code, status)
  }
  if (value?.isRetryable === true)
    return new PiNodeError('模型网络连接失败，请检查供应商连接', 'NETWORK')
  return new PiNodeError(
    '模型请求失败，供应商未返回可识别的错误状态，请检查连接及模型兼容性',
    'RESPONSE_INVALID'
  )
}
/** Includes the SDK envelope, after GLM rewriting. Validated binary attachments
 * have their own count/size limits in chatMessages; do not memoize or re-read them. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024

function requestBudget(messages: ModelMessage[]): number {
  let bytes = MAX_TEXT_BYTES
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const part of message.content)
      if (part.type === 'file' && part.data instanceof Uint8Array)
        bytes += 4 * Math.ceil(part.data.byteLength / 3)
  }
  return bytes
}

/** The host already validated and materialized the initial history, including
 * media buffers. Only convert Pi's subsequent turns; UI/private fields never cross. */
function followUps(transcript: Message[]): ModelMessage[] {
  const result: ModelMessage[] = []
  for (const message of transcript.filter((entry) => entry.role !== 'system').slice(1)) {
    if (message.role === 'user' && typeof message.content === 'string') {
      result.push({ role: 'user', content: message.content })
    } else if (message.role === 'assistant') {
      const content: Extract<ModelMessage, { role: 'assistant' }>['content'] = []
      for (const part of message.content) {
        if (part.type === 'text' && part.text) content.push({ type: 'text', text: part.text })
        if (part.type === 'toolCall')
          content.push({
            type: 'tool-call',
            toolCallId: part.id,
            toolName: part.name,
            input: part.arguments
          })
      }
      if (content.length) result.push({ role: 'assistant', content })
    } else if (message.role === 'toolResult') {
      if (message.isError) throw new PiNodeError('工具执行失败，未重试')
      const value = message.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
      result.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: message.toolCallId,
            toolName: message.toolName,
            output: { type: 'text', value }
          }
        ]
      })
    }
  }
  return result
}

export interface PiStreamHooks {
  dispatch: (bytes: number, limit: number) => void
  assertActive: () => void
  text: (delta: string) => void
  reasoning: (delta: string) => void
  validateBatch: (calls: ToolCall[]) => void
}

/** Pi owns the turn/tool loop. The established host owns authentication, HTTP
 * policy and OpenAI-compatible SSE. Do not register a provider globally, hand
 * API keys to Pi, or give AI SDK execute() callbacks (which would dispatch twice). */
export async function createPiModelStream(
  input: ChatStartInput,
  initial: ModelMessage[],
  system: string,
  tools: AgentTool[],
  signal: AbortSignal,
  hooks: PiStreamHooks
): Promise<StreamFn> {
  const { createAssistantMessageEventStream, validateToolCall } =
    await import('@earendil-works/pi-ai')
  const maxBytes = requestBudget(initial)
  let dispatched = false
  let responseStatus: number | undefined
  let blocked: PiNodeError | undefined
  const model = await createChatModel(input.providerId, input.modelId, async (url, init) => {
    signal.throwIfAborted()
    hooks.assertActive()
    const bytes = typeof init?.body === 'string' ? Buffer.byteLength(init.body) : -1
    if (dispatched || bytes < 0 || bytes > maxBytes) {
      blocked = new PiNodeError(
        dispatched ? '已阻止重复模型请求' : '输入超出节点上下文上限，请缩短对话或参考文档'
      )
      throw blocked
    }
    dispatched = true
    hooks.dispatch(bytes, maxBytes)
    const response = await providerNetworkFetch(url, init)
    responseStatus = response.status
    return response
  })
  const declarations = Object.fromEntries(
    tools.map((tool) => [
      tool.name,
      {
        description: tool.description,
        inputSchema: jsonSchema<Record<string, unknown>>(tool.parameters)
      }
    ])
  )
  return async (identity, transcript) => {
    signal.throwIfAborted()
    dispatched = false
    responseStatus = undefined
    blocked = undefined
    const result = streamText({
      model,
      system: system || undefined,
      messages: [...initial, ...followUps(transcript.messages)],
      ...(tools.length ? { tools: declarations } : {}),
      maxRetries: 0,
      onError: (): void => {},
      temperature: input.temperature,
      maxOutputTokens: input.maxTokens,
      providerOptions:
        input.nodeAgent?.kind === 'ai-process' &&
        supportsDeepSeekFlashThinkingToggle(input.modelId)
          ? { [input.providerId]: { thinking: { type: 'disabled' } } }
          : input.reasoningEffort
            ? { [input.providerId]: { reasoningEffort: input.reasoningEffort } }
            : undefined,
      abortSignal: signal
    })
    let text = ''
    let complete = false
    const calls: ToolCall[] = []
    for await (const part of result.fullStream) {
      signal.throwIfAborted()
      if (part.type === 'text-delta') {
        text += part.text
        hooks.text(part.text)
      } else if (part.type === 'reasoning-delta') {
        hooks.reasoning(part.text)
      } else if (part.type === 'tool-call') {
        if (
          part.invalid ||
          !part.input ||
          typeof part.input !== 'object' ||
          Array.isArray(part.input) ||
          !Object.hasOwn(declarations, part.toolName) ||
          !part.toolCallId ||
          part.toolCallId.length > 256 ||
          calls.length >= 24 ||
          Buffer.byteLength(JSON.stringify(part.input)) >
            (part.toolName === 'generate_image' ? 131072 : 8192)
        )
          throw new PiNodeError('模型请求了未绑定的工具或参数无效')
        calls.push({
          type: 'toolCall',
          id: part.toolCallId,
          name: part.toolName,
          arguments: part.input as JsonObject
        })
      } else if (part.type === 'error' || part.type === 'abort' || part.type === 'tool-error') {
        throw (
          blocked ?? safeTransportFailure('error' in part ? part.error : undefined, responseStatus)
        )
      } else if (part.type === 'finish') {
        if (part.finishReason === 'length')
          throw new PiNodeError('模型输出被截断，请提高输出上限；未执行截断的工具调用')
        complete =
          part.finishReason === 'stop' || (part.finishReason === 'tool-calls' && calls.length > 0)
      }
    }
    signal.throwIfAborted()
    if (!complete) throw blocked ?? new PiNodeError('未收到完整的模型响应')
    if (!text) {
      text = await result.text
      if (text) hooks.text(text)
    }
    // Reject the whole batch before executing the first effect. Pi normalizes
    // schema values (e.g. "1" vs 1); deduplicate the values tools actually receive.
    try {
      for (const call of calls) {
        call.arguments = validateToolCall(tools, call)
        if (
          call.name === 'generate_image' &&
          (typeof call.arguments.prompt !== 'string' || !call.arguments.prompt.trim())
        )
          throw new Error()
      }
    } catch {
      throw new PiNodeError('工具参数校验失败，未执行本轮工具')
    }
    hooks.validateBatch(calls)
    const answer: AssistantMessage = {
      role: 'assistant',
      api: identity.api,
      provider: identity.provider,
      model: identity.id,
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      },
      content: [...(text ? [{ type: 'text' as const, text }] : []), ...calls],
      stopReason: calls.length ? 'toolUse' : 'stop'
    }
    // Text and reasoning were delivered live. Pi may act only after the entire
    // SSE response (including its finish reason) has passed validation.
    const stream = createAssistantMessageEventStream()
    stream.push({ type: 'done', reason: calls.length ? 'toolUse' : 'stop', message: answer })
    stream.end()
    return stream
  }
}
