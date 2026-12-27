// AI 处理节点执行器（路线图 R3 / 契约规范 P3）
//
// 做「一次性、可复跑」的工作流转换：把上游文本/JSON 交给文本模型，按输出模式
// 产出 text / markdown / 指定 Schema 的 json。与对话节点不同，它不保留多轮历史，
// 只做单次转换，输出可验证、可单独调试，不把普通文本伪装成 JSON。
//
// 配置存储在 shape.props.config（JSON 字符串）：
//   { modelKey, system, mode: 'text'|'markdown'|'json', jsonSchema?, temperature, maxTokens,
//     result?: { kind, text?/data? } }
import { inputJson, inputMedia, inputText } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { normalizeResult } from '../ai-process-output'
import { aiProcessPolicy, AI_PROCESS_POLICY_MESSAGES, type AiProcessConfig } from '../ai-process-policy'
import { featureKeyOf, modelKeyOf, resolveFeatureOptionDetailed } from '../models'
import { waitForChat } from '../helpers'
import { readNodeConfig } from '../node-config'
import { ChatRetryFact, withRetry } from '../retry'
import { gatewayDiagnostics } from '../executor-diagnostics'
import { envelopeSystemSuffix, envelopeUserPrefix } from '../../agent-flow/execution-envelope'

export { stripJsonFences, type AiOutputMode } from '../ai-process-output'

export { parseAiProcess, type AiProcessConfig } from '../ai-process-policy'

export const aiProcessExecutor = async (
  ctx: NodeExecutionContext
): Promise<NodeExecutionResult> => {
  const policy = aiProcessPolicy(readNodeConfig(ctx.shape), ctx.flowCommand ? 'flow' : 'standalone')
  if (!policy.ok)
    return {
      status: 'failed',
      reason: policy.code === 'FLOW_JSON_MODEL_POLICY_INVALID'
        ? policy.code
        : AI_PROCESS_POLICY_MESSAGES[policy.code],
      diagnosticPhase: 'capability'
    }
  const { config, settings, pin, assisted } = policy
  if (pin && !ctx.gateway.resolveModelFeature)
    return {
      status: 'failed',
      reason: 'FLOW_JSON_MODEL_POLICY_INVALID',
      diagnosticPhase: 'capability'
    }
  // 组装一次性的用户消息：优先用上游文本；上游 JSON 作为补充上下文注入。
  const textInput = inputText(ctx.inputs, 'in-text').trim()
  const jsonInputs = inputJson(ctx.inputs, 'in-json')
  const images = inputMedia(ctx.inputs, 'in-images', 'image').map((image) => ({
    mediaId: image.mediaId,
    mediaPath: image.mediaPath,
    mime: image.mime,
    name: image.name || '图片'
  }))
  if (pin && images.length) {
    return { status: 'failed', reason: '固定 JSON 流程模型暂不接受图片输入，请使用独立 AI 处理节点', diagnosticPhase: 'capability' }
  }
  // AF-03：已采用人工意见/返工反馈置于业务输入之前（必须落实/修正）。
  const envelopePrefix = envelopeUserPrefix(ctx.executionEnvelope)
  const userContent = [
    envelopePrefix,
    textInput,
    ...(jsonInputs.length > 0
      ? [`上下文 JSON：\n${JSON.stringify(jsonInputs.length === 1 ? jsonInputs[0] : jsonInputs)}`]
      : [])
  ]
    .filter(Boolean)
    .join('\n\n')
  if (!userContent && !images.length) {
    return { status: 'skipped', reason: 'AI 处理节点没有输入文本、JSON 或图片' }
  }
  // Compatibility for offline executor tests only. Desktop always provides the feature resolver
  // and therefore ignores legacy node-level modelKey values.
  if (!ctx.gateway.resolveModelFeature && !config.modelKey) {
    return { status: 'skipped', reason: '未选择可用文本模型' }
  }
  const resolution = await resolveFeatureOptionDetailed(
    ctx.gateway,
    ctx.providers,
    featureKeyOf(config, 'text.process'),
    'text.generate',
    modelKeyOf(config)
  )
  if (!resolution.option)
    return {
      status: 'skipped',
      reason: `功能 text.process 尚未绑定已验证文本模型${resolution.reason ? `：${resolution.reason}` : ''}`
    }
  const option = resolution.option
  if (images.length && option.model.imageInput === false)
    return {
      status: 'failed',
      reason: '所选 AI 处理模型未通过图片输入验证。请在「模型供应商」对应模型的「高级」中验证识图能力，或更换绑定的模型。',
      diagnosticPhase: 'capability'
    }
  if (pin && option.key !== pin.expectedModelKey)
    return {
      status: 'failed',
      reason: 'FLOW_JSON_MODEL_BINDING_CHANGED',
      diagnosticPhase: 'capability'
    }
  // AF-03：固定阶段职责/方法/输出约束追加到 system（不覆盖节点原 system 安全边界）。
  const envelopeSuffix = envelopeSystemSuffix(ctx.executionEnvelope)

  // V2：入站事件、同任务终态和当次授权决定能否再提交，不能根据错误字符串推断远端未受理。
  const standalone = !pin && !assisted && !ctx.iteration && !ctx.compositeRunContext && !ctx.flowCommand
  const logical = gatewayDiagnostics(ctx)
  let result: AiProcessConfig['result']
  try {
    // A tool turn may have external effects: never replay the whole task automatically.
    const normalized = await withRetry(
      async () => {
        const reply = await waitForChat(
          ctx.gateway,
          {
            providerId: option.provider.id,
            modelId: option.model.id,
            system:
              [
                config.system,
                envelopeSuffix,
                assisted ? '直接完成本次处理，只交付最终结果，不向用户要求确认。' : undefined,
                config.mode === 'json' && config.jsonSchema
                  ? `只输出符合 ${config.jsonSchema.id}@${config.jsonSchema.version} 的 JSON。`
                  : assisted
                    ? '最终输出格式：' + config.mode
                    : undefined
              ]
                .filter(Boolean)
                .join('\n') || undefined,
            messages: [{ role: 'user', content: userContent || '请根据系统指令处理输入图片。', ...(images.length ? { images } : {}) }],
            ...(pin
              ? { flowJsonModel: pin }
              : {
                  nodeAgent: {
                    kind: 'ai-process',
                    nodeId: ctx.node?.id,
                    ...settings,
                    mode: config.mode,
                    ...(config.mode === 'json' && config.jsonSchema
                      ? { jsonSchema: config.jsonSchema }
                      : {})
                  },
                  projectId: ctx.projectId,
                  diagnostics: logical
                }),
            temperature: config.temperature,
            maxTokens: config.maxTokens
          },
          ctx.signal
        ).catch((error: unknown) => {
          if (error instanceof ChatRetryFact && error.fact === 'local-not-sent') ctx.onChatReceipt?.('CHAT_NOT_DISPATCHED')
          throw error
        })
        if (ctx.signal.cancelled) throw new Error('已取消')
        // waitForChat returns only on a terminal event matched to THIS task ID.
        let normalized: AiProcessConfig['result']
        // Keep bookkeeping out of the parsing boundary. A failed receipt write is never
        // evidence of invalid model output, and must not offer a new paid generation.
        const receipt = (fact: 'CHAT_COMPLETED' | 'CHAT_COMPLETED_INVALID'): void => {
          try { ctx.onChatReceipt?.(fact) } catch { throw new Error('CHAT_RECEIPT_RECORD_FAILED') }
        }
        try {
          if (config.mode !== 'json' && !reply.trim()) throw new Error('模型返回为空')
          normalized = normalizeResult(reply, config.mode, config.jsonSchema)
        } catch (cause) {
          receipt('CHAT_COMPLETED_INVALID')
          throw new ChatRetryFact('completed-invalid', cause instanceof Error ? cause.message : '模型输出格式不符合要求')
        }
        receipt('CHAT_COMPLETED')
        return { reply, result: normalized }
      },
      {
        retry: standalone ? config.retry : { ...config.retry, maxRetries: 0 },
        authorizeRegeneration: standalone && ctx.confirmCompletedChatRegeneration ? async attempt => {
          const grant = ctx.confirmCompletedChatRegeneration!
          const approved = await grant({ attempt, providerId: option.provider.id, modelId: option.model.id })
          if (!approved || ctx.signal.cancelled) return false
          // A model binding may have changed while the modal was visible.
          const now = await resolveFeatureOptionDetailed(ctx.gateway, ctx.providers,
            featureKeyOf(config, 'text.process'), 'text.generate', modelKeyOf(config))
          return now.option?.key === option.key && !ctx.signal.cancelled
        } : undefined,
        signal: ctx.signal,
        onRetry: (attempt, reason, delayMs) =>
          ctx.trace?.(
            'request',
            'info',
            `第 ${attempt} 次尝试失败（${reason}），${delayMs}ms 后自动重试`
          )
      }
    )
    result = normalized.result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === '已取消' || ctx.signal.cancelled) {
      return { status: 'skipped', reason: '已取消' }
    }
    return { status: 'failed', reason: message }
  }

  // 写回运行结果到 meta（配置/结果分离）；props.config 不再混入 result。
  // 输出投影（nodeValues.ts）据此产出对应端口输出。
  ctx.updateResult(JSON.stringify(result))
  const outputPort = `out-${config.mode}`
  return {
    status: 'done',
    artifactOutputPorts: ctx.outgoing?.some((edge) => edge.fromPortId === outputPort)
      ? []
      : [outputPort]
  }
}
