import { aiProcessPolicy } from '@shared/engine/ai-process-policy'

export interface ProcessPolicy {
  locked: boolean
  retryLocked: boolean
  expectedModelKey?: string
  issue?: string
}

const flowJsonIssue =
  'Agent Flow 固定的模型、JSON 格式或节点能力不匹配。请在流程定义中修正，并发布新版本。'
const bindingIssue =
  '此节点绑定了独立运行的 Skill 或 MCP 能力，Agent Flow 暂不能使用。保留原授权；请移出控制范围后独立运行，或改用不带这些授权的流程节点。'

/** Display-only projection. Configuration/transport admission is shared with the executor. */
export function processPolicy(
  config: Record<string, unknown> | null,
  scope: 'standalone' | 'flow' = 'standalone'
): ProcessPolicy {
  const policy = aiProcessPolicy(config, scope)
  const { locked, retryLocked } = policy
  if (policy.ok)
    return {
      locked,
      retryLocked,
      ...(policy.pin ? { expectedModelKey: policy.pin.expectedModelKey } : {})
    }
  const issue =
    policy.code === 'FLOW_PI_CAPABILITY_FORBIDDEN'
      ? bindingIssue
      : locked && config && Object.hasOwn(config, 'flowJsonModel')
        ? flowJsonIssue
        : policy.code === 'AI_PROCESS_CAPABILITY_INVALID'
          ? '节点能力无效，请检查技能和 MCP 工具。'
          : config?.mode === 'json'
            ? 'JSON 格式无效，请重新选择。'
            : '节点配置无法读取，已保留原始数据。'
  return { locked, retryLocked, issue }
}
