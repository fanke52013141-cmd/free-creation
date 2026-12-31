import { z } from 'zod'
import { VIDU_GIF_PRESETS } from '../vidu-models'
import { nodeSchemaRegistered } from '../node-schema-registry'
import type { AiProcessPolicyCode } from '../engine/ai-process-policy'
import { AI_PROCESS_MAX_OUTPUT_TOKENS } from '../engine/ai-process-limits'
import { FlowJsonModelPinSchema } from './flow-json-model'
import { ProfessionalSchemaRefSchema } from './professional-contract'

/**
 * BL-11 / G7：FlowGraph 节点的 `params` 公开配置子集。
 *
 * 这里只登记执行链能够兑现的字段。兼容别名在编译期转换为执行器真正读取的配置；
 * 无法无损转换的字段或枚举必须在 validate/compile 阶段以 CAPABILITY_PARAMS_UNSUPPORTED
 * 拒绝，不能留给 parser 静默丢弃或收敛成另一种操作。
 *
 * 约定：
 * - 未登记的类型/字段不接受 params（CAPABILITY_PARAMS_UNSUPPORTED）；
 * - 值类型、范围或字段组合错误使用 CAPABILITY_PARAMS_INVALID；
 * - 不接收正文（用户提示词走 props.text / FlowNode.goal），不接收密钥。
 */
const featureKey = z.string().trim().min(1).max(80)
const modelKey = z.string().trim().min(1).max(200)

/** speech/tts 的旧 modelKey 只有在能唯一拆成 providerId/modelId 时才兼容。 */
const bindingModelKey = modelKey.refine((value) => {
  const parts = value.split('::')
  return parts.length === 2 && parts.every((part) => part.length > 0)
}, 'modelKey must have exactly one :: separator and non-empty provider/model ids')

const imageOutputFields = {
  resolution: z.enum(['1k', '1.5k', '2k', '4k']).optional(),
  outputFormat: z.enum(['png', 'gif']).optional(),
  gifPreset: z.enum(VIDU_GIF_PRESETS).optional()
}

const imageGeneration = z
  .object({
    requireReference: z.boolean().optional(),
    featureKey: featureKey.optional(),
    modelKey: modelKey.optional(),
    size: z.string().trim().min(1).max(40).optional(),
    aspectRatio: z.string().trim().min(1).max(20).optional(),
    ...imageOutputFields,
    background: z.enum(['transparent']).optional(),
    count: z.number().int().min(1).max(9).optional()
    // providerKey / seed / retry：当前生图执行链不能逐项兑现，明确拒绝。
  })
  .strict()

const videoGeneration = z
  .object({
    featureKey: featureKey.optional(),
    modelKey: modelKey.optional(),
    mode: z.enum(['text', 'first-frame', 'first-last-frame', 'reference']).optional(),
    params: z
      .object({
        ratio: z.string().trim().min(1).max(20).optional(),
        sourceOperation: z.enum(['edit', 'extend']).optional(),
        duration: z.union([z.literal(-1), z.number().positive().max(120)]).optional(),
        resolution: z.string().trim().min(1).max(20).optional(),
        generateAudio: z.boolean().optional(),
        seed: z.number().int().optional(),
        watermark: z.boolean().optional()
      })
      .strict()
      .optional()
    // providerKey：视频执行器不按供应商 ID 选择模型，明确拒绝。
  })
  .strict()

const imageEdit = z
  .object({
    featureKey: featureKey.optional(),
    modelKey: modelKey.optional(),
    size: z.string().trim().min(1).max(40).optional(),
    aspectRatio: z.string().trim().min(1).max(20).optional(),
    ...imageOutputFields,
    instruction: z.string().max(4000).optional()
    // providerKey：P 图执行器只按 featureKey/modelKey 解析，明确拒绝。
  })
  .strict()

const speech = z
  .object({
    featureKey: featureKey.optional(),
    modelKey: bindingModelKey.optional(),
    backend: z.enum(['minimax', 'qianwen']).optional(),
    voice: z.string().trim().min(1).max(200).optional(),
    speed: z.number().min(0.5).max(2).optional(),
    qianwenVolume: z.number().int().min(0).max(100).optional(),
    qianwenPitch: z.number().min(0.5).max(2).optional(),
    qianwenSampleRate: z.number().int().refine(
      (value) => value === 8000 || value === 12000 || value === 16000 || value === 22050 || value === 24000 || value === 44100 || value === 48000,
      'invalid Qianwen sample_rate'
    ).optional(),
    qianwenLanguageHint: z.string().trim().max(20).optional(),
    qianwenLanguageType: z.enum(['Auto', 'Chinese', 'English', 'German', 'Italian', 'Portuguese', 'Spanish', 'Japanese', 'Korean', 'French', 'Russian']).optional(),
    qianwenInstruction: z.string().max(500).optional()
  })
  .strict()

const tts = z
  .object({
    modelKey: bindingModelKey.optional(),
    backend: z.enum(['minimax', 'qianwen']).optional(),
    qianwenLanguageHint: z.string().trim().max(20).optional()
    // featureKey：克隆执行器不使用功能绑定，明确拒绝。
  })
  .strict()

// Only the JSON-producing, single verified model path is currently a Graph capability.
const aiProcessJson = FlowJsonModelPinSchema.extend({
  mode: z.literal('json'),
  jsonSchema: ProfessionalSchemaRefSchema.refine(nodeSchemaRegistered, 'Unregistered output schema'),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(AI_PROCESS_MAX_OUTPUT_TOKENS).optional()
}).strict()

// Expose only parameters that survive the local executors' parsers unchanged.
const localAsr = z.object({
  backend: z.literal('local').optional(),
  language: z.enum(['auto', 'zh', 'en', 'yue', 'ja', 'ko']).optional(),
  maxCharsPerLine: z.number().int().min(6).max(60).optional(),
  maxDurationMs: z.number().int().min(1000).max(15000).optional()
}).strict()
const renderSide = z.number().int().min(64).max(7680).multipleOf(2)
const autoTimeline = z.object({
  assembleMode: z.literal('auto').optional(),
  render: z.object({ width: renderSide, height: renderSide }).strict().optional()
}).strict()

const processor = z
  .object({
    operation: z.enum(['pass', 'template', 'field']).optional(),
    field: z.string().trim().min(1).max(200).optional(),
    template: z.string().max(4096).optional()
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation === 'field' && !value.field)
      context.addIssue({
        code: 'custom',
        path: ['field'],
        message: 'field operation requires a non-empty field'
      })
    if (value.field !== undefined && value.operation !== 'field')
      context.addIssue({
        code: 'custom',
        path: ['field'],
        message: 'field requires operation=field'
      })
  })

/** 载体类型 → 公开参数 Schema（只登记已验收的媒体/文本能力）。 */
export const NODE_PARAMS_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'image-gen': imageGeneration,
  video: videoGeneration,
  'image-edit': imageEdit,
  'ai-process': aiProcessJson,
  'asr-subtitle': localAsr,
  timeline: autoTimeline,
  speech,
  tts,
  processor
}

export type NodeParamsErrorCode = 'CAPABILITY_PARAMS_INVALID' | 'CAPABILITY_PARAMS_UNSUPPORTED'
export type NodeParamsFailure = {
  ok: false
  code: NodeParamsErrorCode
  reasonCode?: AiProcessPolicyCode
  message: string
}
export type NodeParamsValidation = { ok: true } | NodeParamsFailure
export type NodeParamsResolution = { ok: true; params: Record<string, unknown> } | NodeParamsFailure

function splitBindingModelKey(value: string): { providerId: string; modelId: string } {
  const [providerId, modelId] = value.split('::')
  return { providerId: providerId!, modelId: modelId! }
}

/**
 * 校验并生成执行器配置补丁。返回新对象，不修改公开 params。
 * 只有下列无损别名会保留兼容：
 * - processor operation=field + field → operation=pick + path；
 * - speech/tts modelKey → providerId + modelId；
 * - speech voice → voiceId。
 */
export function resolveNodeParams(
  typeId: string,
  params: unknown,
  carrierConfig?: string
): NodeParamsResolution {
  const schema = NODE_PARAMS_SCHEMAS[typeId]
  if (!schema)
    return {
      ok: false,
      code: 'CAPABILITY_PARAMS_UNSUPPORTED',
      message: `node type ${typeId} does not accept params`
    }
  const parsed = schema.safeParse(params)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const unsupported = issue?.code === 'unrecognized_keys' || issue?.code === 'invalid_value'
    return {
      ok: false,
      code: unsupported ? 'CAPABILITY_PARAMS_UNSUPPORTED' : 'CAPABILITY_PARAMS_INVALID',
      ...(typeId === 'ai-process' ? { reasonCode: 'FLOW_JSON_MODEL_POLICY_INVALID' as const } : {}),
      message: `${issue?.path.join('.') ?? 'params'}: ${issue?.message ?? 'invalid'}`
    }
  }
  const value = parsed.data as Record<string, unknown>
  if (typeId === 'ai-process') {
    const { expectedModelKey, requestBudgetBytes, ...rest } = value
    const config = {
      ...rest,
      flowJsonModel: { featureKey: value.featureKey, expectedModelKey, requestBudgetBytes }
    }
    // The strict graph parameter schema has already validated the pin, explicit registered
    // JSON schema and allowed keys. Execution/host admission still checks shared policy.
    // Do not import executor policy here: FlowGraph constructs Zod schemas during module load.
    return { ok: true, params: config }
  }
  if (typeId === 'image-gen' || typeId === 'image-edit') {
    if (value.gifPreset !== undefined && value.outputFormat !== 'gif') {
      return {
        ok: false,
        code: 'CAPABILITY_PARAMS_INVALID',
        message: 'gifPreset requires outputFormat=gif'
      }
    }
    if (value.outputFormat === 'gif') {
      if (
        (value.resolution !== undefined && value.resolution !== '1k') ||
        (value.aspectRatio !== undefined && value.aspectRatio !== '1:1') ||
        (value.size !== undefined && value.size !== '1:1')
      )
        return { ok: false, code: 'CAPABILITY_PARAMS_INVALID', message: 'GIF requires 1:1 and 1k' }
      return { ok: true, params: { ...value, aspectRatio: '1:1', resolution: '1k' } }
    }
  }
  if (typeId === 'processor' && value.template !== undefined && value.operation !== 'template') {
    let defaultOperation: unknown
    try {
      defaultOperation = (JSON.parse(carrierConfig ?? '{}') as Record<string, unknown>).operation
    } catch {
      defaultOperation = undefined
    }
    // text-template 的载体默认就是 template，单独覆盖模板是既有有效路径；
    // text-pass 或其他操作下该字段会被忽略，必须在编译前拒绝。
    if (value.operation !== undefined || defaultOperation !== 'template')
      return {
        ok: false,
        code: 'CAPABILITY_PARAMS_INVALID',
        message: 'template: template requires operation=template (or a template carrier default)'
      }
  }
  if (typeId === 'processor' && value.operation === 'field') {
    const { field, ...rest } = value
    return { ok: true, params: { ...rest, operation: 'pick', path: field } }
  }
  if (typeId === 'speech' || typeId === 'tts') {
    const mapped = { ...value }
    if (typeof value.modelKey === 'string') {
      Object.assign(mapped, splitBindingModelKey(value.modelKey))
      delete mapped.modelKey
    }
    if (typeId === 'speech' && typeof value.voice === 'string') {
      mapped.voiceId = value.voice
      delete mapped.voice
    }
    return { ok: true, params: mapped }
  }
  return { ok: true, params: value }
}

/** 按载体类型校验 params；不改变既有调用方的成功返回形状。 */
export function validateNodeParams(
  typeId: string,
  params: unknown,
  carrierConfig?: string
): NodeParamsValidation {
  const resolved = resolveNodeParams(typeId, params, carrierConfig)
  return resolved.ok ? { ok: true } : resolved
}
