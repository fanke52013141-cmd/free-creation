// JSON 节点执行器：优先取上游 JSON，否则尝试解析文本，最终格式化回 props.text。
import { inputJson, inputText } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'

export const jsonExecutor = (ctx: NodeExecutionContext): NodeExecutionResult => {
  const jsonInputs = inputJson(ctx.inputs, 'in-json')
  // 结构化输入的数据包已经是 JSON 值；字符串也是原生 JSON 类型，不能按内容再猜一次。
  // 文本输入/本地正文才需要解析。多包仍按连接顺序聚合，不摊平嵌套数组。
  if (jsonInputs.length > 0) {
    const value = jsonInputs.length === 1 ? jsonInputs[0] : jsonInputs
    ctx.updateProps({ text: JSON.stringify(value, null, 2) })
    return { status: 'done' }
  }
  const candidate = inputText(ctx.inputs, 'in-text').trim() || ctx.shape.props.text
  try {
    const value: unknown = JSON.parse(candidate)
    // JSON 数字字面量会静默改型（"0012" → 12、"1e3" → 1000）：仅当解析结果是 number
    // 且与原文不一致时显式失败，提示加引号保留原样；对象 / 数组 / 布尔 / null /
    // 可精确往返的普通数字不受影响（R-17）。
    if (
      typeof value === 'number' &&
      String(value) !== candidate.trim()
    ) {
      return {
        status: 'failed',
        reason: `数字文本解析后会改写原文；如需保留原样请加引号作为字符串`
      }
    }
    ctx.updateProps({ text: JSON.stringify(value, null, 2) })
    return { status: 'done' }
  } catch {
    return { status: 'failed', reason: 'JSON 输入格式无效' }
  }
}
