import { FlowJsonModelPinSchema } from '@shared/agent-flow/flow-json-model'
import { aiOutputSchema } from '@shared/engine/ai-process-output'
import { nodeAgentSettings } from '@shared/engine/skill-agent'

export interface ProcessPolicy {
  locked: boolean
  retryLocked: boolean
  expectedModelKey?: string
  issue?: string
}

/** Preflight only: the executor remains the authority. A malformed Flow marker
 * must not silently turn into a regular, editable task with an arbitrary model. */
export function processPolicy(config: Record<string, unknown> | null): ProcessPolicy {
  if (!config || Array.isArray(config))
    return { locked: true, retryLocked: true, issue: '节点配置无法读取，已保留原始数据。' }
  const locked = Object.hasOwn(config, 'flowJsonModel')
  let assisted: boolean
  try {
    const { agent, piCapabilities } = nodeAgentSettings(config)
    assisted = Boolean(agent.skills.length || piCapabilities)
  } catch {
    return {
      locked,
      retryLocked: true,
      issue: locked
        ? 'Agent Flow 的节点能力无效，请在流程定义中修正。'
        : '节点能力无效，请检查技能和 MCP 工具。'
    }
  }
  const retryLocked = locked || assisted
  if (locked) {
    const pin = FlowJsonModelPinSchema.safeParse(config.flowJsonModel)
    if (
      !pin.success ||
      config.mode !== 'json' ||
      !aiOutputSchema(config.jsonSchema) ||
      config.featureKey !== pin.data.featureKey ||
      config.modelKey ||
      assisted
    )
      return { locked, retryLocked, issue: 'Agent Flow 的模型或输出约束无效，请在流程定义中修正。' }
    return { locked, retryLocked, expectedModelKey: pin.data.expectedModelKey }
  }
  if (config.mode === 'json' && !aiOutputSchema(config.jsonSchema))
    return { locked, retryLocked, issue: 'JSON 格式无效，请重新选择。' }
  return { locked, retryLocked }
}
