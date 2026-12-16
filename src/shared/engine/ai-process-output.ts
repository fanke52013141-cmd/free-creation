import { validateNodeSchema } from '../node-schemas'
import { nodeSchemaRegistered } from '../node-schema-registry'
import type { PortSchemaRef } from '../types'

export type AiOutputMode = 'text' | 'markdown' | 'json'

/** Compatibility default is only for omitted schemas, never an invalid explicit pin. */
export function aiOutputSchema(raw: unknown): PortSchemaRef | undefined {
  if (raw === undefined) return { id: 'json.any', version: 1 }
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('id' in raw) ||
    !('version' in raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.version !== 'number'
  )
    return undefined
  const schema = { id: raw.id, version: raw.version }
  return nodeSchemaRegistered(schema) ? schema : undefined
}

/**
 * 剥离模型输出中包裹 JSON 的 markdown 围栏与前后缀说明文字（glm 系模型高频带 ```json 围栏）。
 * 只做解析前的宽容提取，不改变失败语义：提取不出候选 JSON 时原样交给 JSON.parse 报错。
 */
export function stripJsonFences(raw: string): string {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/^```[a-zA-Z0-9]*\s*([\s\S]*?)\s*```$/)
  if (fenced) return fenced[1].trim()
  // 无围栏但前后有说明文字：取首个 { 或 [ 到最后一个 } 或 ] 的区间
  const start = trimmed.search(/[{[]/)
  if (start > 0) {
    const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
    if (end > start) return trimmed.slice(start, end + 1)
  }
  return trimmed
}

/** 把 AI 返回文本按输出模式规范化成可投影的结果；失败时走 reject，不伪装成 JSON。 */
export function normalizeResult(
  raw: string,
  mode: AiOutputMode,
  jsonSchema?: PortSchemaRef
): { kind: 'text' | 'markdown' | 'json'; text?: string; data?: unknown } {
  if (mode === 'text') return { kind: 'text', text: raw.trim() }
  if (mode === 'markdown') return { kind: 'markdown', text: raw.trim() }
  // json 模式：必须显式选 Schema；解析失败直接报错，不把普通文本伪装成 JSON。
  if (!jsonSchema) throw new Error('JSON 输出模式必须选择输出 Schema')
  let data: unknown
  try {
    data = JSON.parse(stripJsonFences(raw))
  } catch {
    throw new Error('模型返回的不是合法 JSON')
  }
  const validation = validateNodeSchema(jsonSchema, data)
  if (!validation.ok) {
    throw new Error(
      `JSON 不符合 ${jsonSchema.id}@${jsonSchema.version}：${validation.errors.join('；')}`
    )
  }
  return { kind: 'json', data }
}
