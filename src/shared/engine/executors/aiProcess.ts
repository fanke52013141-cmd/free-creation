// AI 处理节点执行器（路线图 R3 / 契约规范 P3）
//
// 做「一次性、可复跑」的工作流转换：把上游文本/JSON 交给文本模型，按输出模式
// 产出 text / markdown / 指定 Schema 的 json。与对话节点不同，它不保留多轮历史，
// 只做单次转换，输出可验证、可单独调试，不把普通文本伪装成 JSON。
//
// 配置存储在 shape.props.config（JSON 字符串）：
//   { modelKey, system, mode: 'text'|'markdown'|'json', jsonSchema?, temperature, maxTokens,
//     result?: { kind, text?/data? } }
import { inputJson, inputText } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { aiOutputSchema, normalizeResult, type AiOutputMode } from '../ai-process-output'
import type { PortSchemaRef } from '../../types'
import { featureKeyOf, modelKeyOf, resolveFeatureOptionDetailed } from '../models'
import { parseJsonObj, waitForChat } from '../helpers'
import { readNodeConfig } from '../node-config'
import { parseRetryConfig, withRetry, type RetryConfig } from '../retry'
import { nodeAgentSettings } from '../skill-agent'
import type { SkillAgentConfig } from '../../skill-agent'
import type { PiCapabilityBinding } from '../../pi-capabilities'
import { gatewayDiagnostics } from '../executor-diagnostics'
import { envelopeSystemSuffix, envelopeUserPrefix } from '../../agent-flow/execution-envelope'
import { FlowJsonModelPinSchema } from '../../agent-flow/flow-json-model'
import { nodeSchemaRegistered } from '../../node-schema-registry'

export { stripJsonFences, type AiOutputMode } from '../ai-process-output'

export interface AiProcessConfig {
  agent?: SkillAgentConfig
  piCapabilities?: PiCapabilityBinding
  modelKey: string
  /** Selected verified model profile; raw provider/model are never execution inputs. */
  featureKey?: string
  /** Host-validated Graph JSON capability; undecoded here so malformed markers cannot fall back. */
  flowJsonModel?: unknown
  system: string
  mode: AiOutputMode
  /**
   * json 模式的输出 Schema；未显式选择时默认 json.any（宽容校验），用户可换
   * storyboard.shots 等业务 Schema 收紧。text/markdown 模式忽略。
   */
  jsonSchema?: PortSchemaRef
  temperature: number
  maxTokens: number
  /** 供应商波动（空返回 / 坏 JSON / 瞬时网络错误）的自动重试配置（W1）。 */
  retry: RetryConfig
  /** 上次运行结果，供输出投影读取。 */
  result?: { kind: 'text' | 'markdown' | 'json'; text?: string; data?: unknown }
}

export function parseAiProcess(text: string): AiProcessConfig {
  const value = parseJsonObj(text)
  const mode: AiOutputMode =
    value?.mode === 'json' || value?.mode === 'markdown' ? value.mode : 'text'
  const jsonSchema =
    mode === 'json' || value?.jsonSchema !== undefined
      ? aiOutputSchema(value?.jsonSchema)
      : undefined
  const rawResult = value?.result as Record<string, unknown> | undefined
  const result =
    rawResult && typeof rawResult.kind === 'string'
      ? ({
          ...rawResult,
          kind: rawResult.kind,
          ...(typeof rawResult.text === 'string' ? { text: rawResult.text } : {}),
          ...('data' in rawResult ? { data: rawResult.data } : {})
        } as AiProcessConfig['result'])
      : undefined
  return {
    ...(value?.piCapabilities !== undefined
      ? { piCapabilities: value.piCapabilities as PiCapabilityBinding }
      : {}),
    ...(value?.agent !== undefined ? { agent: value.agent as SkillAgentConfig } : {}),
    modelKey: typeof value?.modelKey === 'string' ? value.modelKey : '',
    ...(typeof value?.featureKey === 'string' ? { featureKey: value.featureKey } : {}),
    ...(value && Object.hasOwn(value, 'flowJsonModel')
      ? { flowJsonModel: value.flowJsonModel }
      : {}),
    system: typeof value?.system === 'string' ? value.system : '',
    mode,
    jsonSchema,
    temperature: typeof value?.temperature === 'number' ? value.temperature : 0.7,
    maxTokens: typeof value?.maxTokens === 'number' ? value.maxTokens : 4096,
    retry: parseRetryConfig(value),
    result
  }
}

export const aiProcessExecutor = async (
  ctx: NodeExecutionContext
): Promise<NodeExecutionResult> => {
  const raw = readNodeConfig(ctx.shape)
  const config = parseAiProcess(raw)
  if (
    (raw?.trim() && !parseJsonObj(raw)) ||
    (config.mode === 'json' && !config.jsonSchema && !Object.hasOwn(config, 'flowJsonModel'))
  )
    return {
      status: 'failed',
      reason: 'AI 处理配置或输出 Schema 无效',
      diagnosticPhase: 'capability'
    }
  let settings: ReturnType<typeof nodeAgentSettings>
  try {
    settings = nodeAgentSettings(config)
  } catch {
    return {
      status: 'failed',
      reason: 'Agent 技能配置无效或缺少必需工具',
      diagnosticPhase: 'capability'
    }
  }
  const declaredPin = Object.hasOwn(config, 'flowJsonModel')
    ? FlowJsonModelPinSchema.safeParse(config.flowJsonModel)
    : undefined
  if (
    declaredPin &&
    (!declaredPin.success ||
      config.mode !== 'json' ||
      !config.jsonSchema ||
      !nodeSchemaRegistered(config.jsonSchema) ||
      config.modelKey ||
      settings.agent.skills.length ||
      settings.piCapabilities ||
      !ctx.gateway.resolveModelFeature ||
      config.featureKey !== declaredPin.data.featureKey)
  )
    return {
      status: 'failed',
      reason: 'FLOW_JSON_MODEL_POLICY_INVALID',
      diagnosticPhase: 'capability'
    }
  if (ctx.flowCommand && settings.piCapabilities)
    return { status: 'failed', reason: '受控流程不允许额外授权', diagnosticPhase: 'capability' }
  const pin = declaredPin?.success ? declaredPin.data : undefined
  // 组装一次性的用户消息：优先用上游文本；上游 JSON 作为补充上下文注入。
  const textInput = inputText(ctx.inputs, 'in-text').trim()
  const jsonInputs = inputJson(ctx.inputs, 'in-json')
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
  if (!userContent) {
    return { status: 'skipped', reason: 'AI 处理节点没有输入文本或 JSON' }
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
  if (pin && option.key !== pin.expectedModelKey)
    return {
      status: 'failed',
      reason: 'FLOW_JSON_MODEL_BINDING_CHANGED',
      diagnosticPhase: 'capability'
    }
  // AF-03：固定阶段职责/方法/输出约束追加到 system（不覆盖节点原 system 安全边界）。
  const envelopeSuffix = envelopeSystemSuffix(ctx.executionEnvelope)

  // W1：模型调用与输出规范化整体纳入重试。可重试错误（空返回 / 坏 JSON / Schema
  // 校验不过 / 瞬时网络错误）按指数退避重试；配置类错误立即失败。取消随时生效。
  let result: AiProcessConfig['result']
  try {
    // A tool turn may have external effects: never replay the whole task automatically.
    const assisted = Boolean(settings.agent.skills.length || settings.piCapabilities)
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
            messages: [{ role: 'user', content: userContent }],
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
                  diagnostics: gatewayDiagnostics(ctx)
                }),
            temperature: config.temperature,
            maxTokens: config.maxTokens
          },
          ctx.signal
        )
        if (ctx.signal.cancelled) throw new Error('已取消')
        // text/markdown 模式空回复不得标成功：零输出会把错误推迟到下游 skipped，
        // 难以定位（R-19）；json 模式的空回复会在 normalizeResult 里报「不是合法 JSON」。
        // 两者都属可重试的模型随机性失败，交给 withRetry 分类处理。
        if (config.mode !== 'json' && !reply.trim()) throw new Error('模型返回为空')
        return { reply, result: normalizeResult(reply, config.mode, config.jsonSchema) }
      },
      {
        retry: pin || assisted ? { ...config.retry, maxRetries: 0 } : config.retry,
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
