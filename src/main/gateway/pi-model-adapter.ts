import type { AgentTool, StreamFn } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, JsonObject, Message, ToolCall } from '@earendil-works/pi-ai'
import { jsonSchema, streamText, type ModelMessage } from 'ai'
import type { ChatStartInput } from '../../shared/contracts'
import { createChatModel } from './factory'
import { providerNetworkFetch } from './glm-request'

export class PiNodeError extends Error {}

function safeTransportFailure(error: unknown): PiNodeError {
  if (error && typeof error === 'object') {
    if (
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      [429, 500, 502, 503, 504].includes(error.statusCode)
    )
      return new PiNodeError('模型服务暂不可用（' + error.statusCode + '）')
    if ('isRetryable' in error && error.isRetryable === true)
      return new PiNodeError('模型服务暂不可用（network error）')
  }
  return new PiNodeError('模型请求失败，请检查模型连接及工具调用能力')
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
    return providerNetworkFetch(url, init)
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
    const result = streamText({
      model,
      system: system || undefined,
      messages: [...initial, ...followUps(transcript.messages)],
      ...(tools.length ? { tools: declarations } : {}),
      maxRetries: 0,
      onError: (): void => {},
      temperature: input.temperature,
      maxOutputTokens: input.maxTokens,
      providerOptions: input.reasoningEffort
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
        throw blocked ?? safeTransportFailure('error' in part ? part.error : undefined)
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
