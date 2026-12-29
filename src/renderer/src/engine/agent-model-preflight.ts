import type { CanvasEdge, CanvasNode, ProviderSummary } from '@shared/types'
import type { GatewayClient } from '@shared/engine/gateway-client'
import { featureKeyOf, modelKeyOf, resolveFeatureOptionDetailed } from '@shared/engine/models'
import { parseAiProcess } from '@shared/engine/ai-process-policy'
import type { FormInput } from './workflow-inputs'
import { hasVerifiedChatInput } from '@free-creation/model-contracts'
import { AgentNodeConfigSchema, ReviewNodeConfigSchema } from '@shared/agent-flow/node-contracts'

const supportedProtocols = new Set(['openai', 'openai-compatible', 'openrouter', 'toapis'])

/**
 * Check configured Agent decision models through the read-only local model catalog before
 * starting a workflow or saving a node run. Missing bindings are handled by the existing
 * task-state-aware guard so an already waiting task can still be explicitly continued.
 */
export async function preflightAgentDecisionModels(
  configs: unknown[],
  mode: 'execute' | 'completed-root-readback' = 'execute'
): Promise<string | null> {
  const modelIds: string[] = []
  for (const rawConfig of configs) {
    let value = rawConfig
    if (typeof rawConfig === 'string') {
      try {
        value = JSON.parse(rawConfig)
      } catch {
        return 'Agent 配置无效，请先修复节点设置。'
      }
    }
    const parsed = AgentNodeConfigSchema.safeParse(value)
    if (!parsed.success) return 'Agent 配置无效，请先修复节点设置。'
    const modelId = parsed.data.modelDefinitionId?.trim()
    if (modelId) modelIds.push(modelId)
  }
  // An already committed host receipt needs a valid node configuration and a verified
  // fixed output version, not a provider that may have been disabled since execution.
  if (mode === 'completed-root-readback' || modelIds.length === 0) return null

  const modelApi = typeof window === 'undefined' ? undefined : window.api?.models
  // Non-Electron unit fixtures may not expose the model catalog. The packaged app and
  // browser mock both provide it; keep those lightweight executor fixtures independent.
  if (!modelApi?.listDefinitions || !modelApi.listConnections) return null

  try {
    const [definitionsReply, connectionsReply] = await Promise.all([
      modelApi.listDefinitions(),
      modelApi.listConnections()
    ])
    if (!definitionsReply.ok || !connectionsReply.ok)
      return '无法核验所选文本模型，请检查模型设置后重试。'

    const connections = connectionsReply.data
    for (const modelId of modelIds) {
      const definition = definitionsReply.data.find((item) => item.id === modelId)
      if (
        !definition?.enabled ||
        !definition.capabilities.some((capability) => capability.operation === 'text.generate')
      )
        return '所选文本模型不可用，请检查模型设置。'
      if (definition.agentToolCallingValidation?.status !== 'verified')
        return '所选文本模型尚未验证 Agent 工具调用能力，请在「模型供应商」对应模型中验证。'
      const connection = connections.find((item) => item.id === definition.connectionId)
      if (!connection?.enabled || !supportedProtocols.has(connection.protocol))
        return '所选文本模型不可用，请检查模型设置。'
    }
    return null
  } catch {
    return '无法核验所选文本模型，请检查模型设置后重试。'
  }
}

/**
 * Review execution resolves a text model too, but media review additionally requires a
 * previously verified input capability. Reject these combinations before the UI saves or
 * schedules a review run.
 */
export async function preflightReviewDecisionModels(configs: unknown[]): Promise<string | null> {
  const requirements: Array<{ modelId: string; image: boolean; audio: boolean }> = []
  for (const rawConfig of configs) {
    let value = rawConfig
    if (typeof rawConfig === 'string') {
      try {
        value = JSON.parse(rawConfig)
      } catch {
        return '审核配置无效，请先修复节点设置。'
      }
    }
    const parsed = ReviewNodeConfigSchema.safeParse(value)
    if (!parsed.success) return '审核配置无效，请先修复节点设置。'
    const modelId = parsed.data.modelDefinitionId?.trim()
    if (!modelId) return '请在审核节点设置中选择审核模型。'
    const mode = parsed.data.reviewMode ?? 'text-json'
    requirements.push({
      modelId,
      image: ['image', 'sampled-video', 'audio-video'].includes(mode),
      audio: ['audio', 'audio-video'].includes(mode)
    })
  }
  if (requirements.length === 0) return null

  const modelApi = typeof window === 'undefined' ? undefined : window.api?.models
  if (!modelApi?.listDefinitions || !modelApi.listConnections) return null

  try {
    const [definitionsReply, connectionsReply] = await Promise.all([
      modelApi.listDefinitions(),
      modelApi.listConnections()
    ])
    if (!definitionsReply.ok || !connectionsReply.ok)
      return '无法核验审核模型，请检查模型设置后重试。'

    for (const requirement of requirements) {
      const definition = definitionsReply.data.find((item) => item.id === requirement.modelId)
      if (
        !definition?.enabled ||
        !definition.capabilities.some((capability) => capability.operation === 'text.generate')
      )
        return '所选审核模型不可用，请检查模型设置。'
      const connection = connectionsReply.data.find((item) => item.id === definition.connectionId)
      if (!connection?.enabled || !supportedProtocols.has(connection.protocol))
        return '所选审核模型不可用，请检查模型设置。'
      if (requirement.image && !hasVerifiedChatInput(definition, 'image'))
        return '所选审核模型未通过图像输入能力验证，请检查模型设置。'
      if (requirement.audio && !hasVerifiedChatInput(definition, 'audio'))
        return '所选审核模型未通过音频输入能力验证，请检查模型设置。'
      if (definition.agentToolCallingValidation?.status !== 'verified')
        return '所选审核模型尚未验证 Agent 工具调用能力，请在「模型供应商」对应模型中验证。'
    }
    return null
  } catch {
    return '无法核验审核模型，请检查模型设置后重试。'
  }
}

export function preflightWorkflowImageModels(
  graph: { nodes: CanvasNode[]; edges: CanvasEdge[] },
  providers: ProviderSummary[],
  gateway: GatewayClient,
  directInputs: readonly FormInput[] = []
): Promise<string[]> | undefined {
  const candidates = graph.nodes.filter(node => node.type === 'ai-process' && (
    graph.edges.some(edge => edge.to.nodeId === node.id && edge.to.portId === 'in-images') ||
    directInputs.some(input => input.nodeId === node.id && input.portId === 'in-images')
  ))
  if (!candidates.length) return
  return checkImageModels(candidates, providers, gateway)
}

async function checkImageModels(
  candidates: CanvasNode[],
  providers: ProviderSummary[],
  gateway: GatewayClient
): Promise<string[]> {
  const resolved = new Map<string, ReturnType<typeof resolveFeatureOptionDetailed>>()
  const labels: string[] = []
  for (const node of candidates) {
    const config = parseAiProcess(typeof node.params.config === 'string' ? node.params.config : '')
    const feature = featureKeyOf(config, 'text.process')
    const modelKey = modelKeyOf(config)
    const key = JSON.stringify([feature, modelKey])
    let result = resolved.get(key)
    if (!result) {
      result = resolveFeatureOptionDetailed(gateway, providers, feature, 'text.generate', modelKey)
      resolved.set(key, result)
    }
    const { option } = await result
    if (option?.model.imageInput === false) labels.push(node.title)
  }
  return labels
}
