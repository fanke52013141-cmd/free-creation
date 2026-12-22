import type { FeatureBinding } from '@free-creation/model-contracts'
import { flowInitialConfig } from '@shared/agent-flow/model-defaults'
import type { NodeTypeSpec } from '../nodes/registry'

export function mergeConfig(current: string, patch: Record<string, unknown>): string {
  let base: Record<string, unknown> = {}
  if (current.trim()) {
    try {
      const parsed: unknown = JSON.parse(current)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        base = parsed as Record<string, unknown>
    } catch {
      // 旧配置不合法时按空配置处理，补丁键仍然生效（与 GUI 设置面板行为一致）
    }
  }
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key]
    else merged[key] = value
  }
  return JSON.stringify(merged)
}

/** 与 GUI 建节点同源的初始配置；agent 提供的键在其上合并（null 删除键）。 */
export function initialConfigString(spec: NodeTypeSpec, patch: Record<string, unknown> | undefined, bindings: FeatureBinding[]): string {
  const base = spec.initialConfig
    ? flowInitialConfig(spec.type, spec.initialConfig, bindings)
    : ''
  if (!patch) return base
  return mergeConfig(base, patch)
}
