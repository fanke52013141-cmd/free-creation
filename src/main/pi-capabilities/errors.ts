import { createHash } from 'node:crypto'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { newSpanId, newTraceId } from '../../shared/observability'
import type { PiCapabilityScope } from '../../shared/pi-capabilities'
import { emitGatewayEvent } from '../diagnostics/gateway-events'

const messages = {
  PI_INVALID_INPUT: '能力请求无效，请重新选择技能或工具',
  PI_PROJECT_INACTIVE: '请打开并保存当前节点后重试',
  PI_SENDER_REJECTED: '此窗口不能管理节点能力',
  PI_CONFIRM_REQUIRED: '未获本机用户授权，操作未执行',
  PI_CAPABILITY_MISSING: '该版本或服务不存在，请刷新能力列表',
  PI_REVISION_MISMATCH: '能力版本已变更，请重新测试并授权',
  PI_NOT_GRANTED: '当前节点没有此授权，请重新选择能力并确认',
  PI_DISABLED: '能力尚未安装、未启用或已被停用',
  PI_SKILL_INVALID: '技能不符合内容包规范，请检查版本、类型和资源路径',
  PI_LIMIT: '能力清单、参数或结果超过限制，请减少数量和内容',
  PI_SECRET_UNAVAILABLE: '系统密钥保护不可用，请检查本机密钥库',
  PI_ENDPOINT_INVALID: '仅支持 HTTPS 或本机回环 HTTP；不要在地址中包含凭据、查询参数或片段',
  PI_LOCAL_INVALID: '请选择可信的独立 .mjs、.cjs 或 .js 文件，不支持链接、脚本命令或外部依赖',
  PI_TEST_REQUIRED: '请先测试连接并确认至少一项可用工具',
  PI_MCP_FAILED: 'MCP 服务连接或工具描述验证失败，请检查服务并重新测试',
  PI_MCP_RESULT_UNKNOWN: '外部工具可能已执行，结果尚未确认；请先核对，不会自动重试',
  PI_ALREADY_CALLED: '同一运行中已执行此工具请求，禁止重复提交',
  PI_CANCELLED: '操作已取消',
  PI_STORAGE_FAILED: '无法读写本机能力库，请检查存储状态'
} as const
export type PiErrorCode = keyof typeof messages
export class PiCapabilityError extends Error {
  constructor(readonly code: PiErrorCode) {
    super(messages[code])
  }
}
export function fail(code: PiErrorCode): never {
  throw new PiCapabilityError(code)
}
export function normalizeError(
  error: unknown,
  fallback: PiErrorCode = 'PI_STORAGE_FAILED'
): PiCapabilityError {
  return error instanceof PiCapabilityError ? error : new PiCapabilityError(fallback)
}
export function digest(value: unknown): string {
  return 'sha256:' + createHash('sha256').update(canonicalFlowJson(value)).digest('hex')
}
export async function observe<T>(
  scope: PiCapabilityScope | undefined,
  phase: string,
  action: () => Promise<T>,
  fallback: PiErrorCode = 'PI_STORAGE_FAILED'
): Promise<T> {
  const context = {
    traceId: newTraceId(),
    spanId: newSpanId(),
    projectId: scope?.projectId,
    nodeId: scope?.nodeId
  }
  emitGatewayEvent('pi.capabilities.started', '节点能力操作开始', context, {
    attributes: { phase }
  })
  try {
    const result = await action()
    emitGatewayEvent('pi.capabilities.completed', '节点能力操作完成', context, {
      status: 'success',
      attributes: { phase }
    })
    return result
  } catch (error) {
    const safe = normalizeError(error, fallback)
    emitGatewayEvent('pi.capabilities.failed', '节点能力操作未完成', context, {
      status: 'failed',
      attributes: { phase, code: safe.code }
    })
    throw safe
  }
}
