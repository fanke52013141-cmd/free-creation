import type { PortSchemaRef } from '../types'
import type { SkillAgentConfig } from '../skill-agent'
import type { PiCapabilityBinding } from '../pi-capabilities'
import { FlowJsonModelPinSchema, type FlowJsonModelPin } from '../agent-flow/flow-json-model'
import { aiOutputSchema, type AiOutputMode } from './ai-process-output'
import { parseJsonObj } from './helpers'
import { parseRetryConfig, type RetryConfig } from './retry'
import { nodeAgentSettings } from './skill-agent'
import { AI_PROCESS_DEFAULT_OUTPUT_TOKENS } from './ai-process-limits'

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

/** Tolerant normalizer for callers reading configuration or historical output ports. */
export function parseAiProcess(text: string): AiProcessConfig {
  return parseAiProcessValue(parseJsonObj(text))
}

function parseAiProcessValue(value: Record<string, unknown> | null): AiProcessConfig {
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
    maxTokens: typeof value?.maxTokens === 'number' ? value.maxTokens : AI_PROCESS_DEFAULT_OUTPUT_TOKENS,
    retry: parseRetryConfig(value),
    result
  }
}

export const AI_PROCESS_POLICY_MESSAGES = {
  AI_PROCESS_CONFIG_INVALID: 'AI 处理配置或输出 Schema 无效',
  AI_PROCESS_CAPABILITY_INVALID: 'Agent 技能配置无效或缺少必需工具',
  FLOW_PI_CAPABILITY_FORBIDDEN: '受控流程不允许额外授权',
  FLOW_JSON_MODEL_POLICY_INVALID: 'Agent Flow 的固定模型或输出约束无效'
} as const

export type AiProcessPolicyCode = keyof typeof AI_PROCESS_POLICY_MESSAGES
type Status = { locked: boolean; retryLocked: boolean; assisted: boolean }
export type AiProcessPolicy = Status &
  (
    | {
        ok: true
        config: AiProcessConfig
        settings: ReturnType<typeof nodeAgentSettings>
        outputPort: `out-${AiOutputMode}`
        pin?: FlowJsonModelPin
      }
    | { ok: false; code: AiProcessPolicyCode }
  )

/**
 * Configuration policy only: a shape or a preview cannot authorize a tool or
 * pick an unverified model. Runtime still resolves its pinned model in main.
 */
export function aiProcessPolicy(
  raw: unknown,
  scope: 'standalone' | 'flow' = 'standalone'
): AiProcessPolicy {
  const value =
    raw === undefined || (typeof raw === 'string' && !raw.trim())
      ? {}
      : typeof raw === 'string'
        ? parseJsonObj(raw)
        : raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null
  if (!value)
    return {
      ok: false,
      locked: true,
      retryLocked: true,
      assisted: false,
      code: 'AI_PROCESS_CONFIG_INVALID'
    }
  const config = parseAiProcessValue(value)
  const locked = Object.hasOwn(value, 'flowJsonModel')
  if (config.mode === 'json' && !config.jsonSchema && !locked)
    return {
      ok: false,
      locked,
      retryLocked: true,
      assisted: false,
      code: 'AI_PROCESS_CONFIG_INVALID'
    }
  let settings: ReturnType<typeof nodeAgentSettings>
  try {
    settings = nodeAgentSettings(config)
  } catch {
    return {
      ok: false,
      locked,
      retryLocked: true,
      assisted: false,
      code: 'AI_PROCESS_CAPABILITY_INVALID'
    }
  }
  const assisted = Boolean(settings.agent.skills.length || settings.piCapabilities)
  const status = { locked, retryLocked: locked || assisted, assisted }
  const outputPort = `out-${config.mode}` as const
  if (locked) {
    const pin = FlowJsonModelPinSchema.safeParse(config.flowJsonModel)
    if (
      !pin.success ||
      config.mode !== 'json' ||
      value.jsonSchema === undefined ||
      !config.jsonSchema ||
      config.featureKey !== pin.data.featureKey ||
      config.modelKey ||
      assisted
    )
      return { ...status, ok: false, code: 'FLOW_JSON_MODEL_POLICY_INVALID' }
    return { ...status, ok: true, config, settings, outputPort, pin: pin.data }
  }
  if (scope === 'flow' && settings.piCapabilities)
    return { ...status, ok: false, code: 'FLOW_PI_CAPABILITY_FORBIDDEN' }
  return { ...status, ok: true, config, settings, outputPort }
}
