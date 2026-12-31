import type { AccessOperationId } from '../../shared/agent-access/registry'
import { DesktopAccessError } from './desktop'
import {
  customHttpConfigIssues,
  customHttpDeclarationSummary,
  parseCustomHttpDeclaration
} from '../../shared/custom-http'
import {
  CustomHttpCurlError,
  importCustomHttpCurl,
  importedCurlForAccess
} from '../../shared/custom-http-curl'

export const CUSTOM_HTTP_OPERATION_IDS: ReadonlySet<AccessOperationId> = new Set([
  'model.customHttp.validateConfig',
  'model.customHttp.importCurl'
] as AccessOperationId[])

function refuse(code: string, detail?: string): never {
  throw new DesktopAccessError(code, false, detail)
}

/** Offline only: no network, no storage, no secret read/write. */
export function runCustomHttpOperation(
  operationId: AccessOperationId,
  input: Record<string, unknown>
): unknown {
  if (operationId === 'model.customHttp.validateConfig') {
    const declaration = input.declaration
    const issues = customHttpConfigIssues(declaration)
    if (issues.length) {
      return {
        valid: false,
        issues: issues.slice(0, 20).map((issue) => ({
          code: issue.code as 'INVALID_CUSTOM_HTTP_CONFIG' | 'UNSUPPORTED_PROTOCOL_FEATURE',
          path: issue.path.slice(0, 200),
          message: issue.message.slice(0, 400)
        }))
      }
    }
    const parsed = parseCustomHttpDeclaration(declaration)
    const summary = customHttpDeclarationSummary(parsed)
    return {
      valid: true,
      protocol: 'custom-http@1',
      mode: parsed.mode,
      auth: String(summary.auth),
      requestPath: String(summary.requestPath).slice(0, 500),
      responseImagePath: String(summary.responseImagePath).slice(0, 200),
      issues: []
    }
  }
  if (operationId === 'model.customHttp.importCurl') {
    try {
      const result = importCustomHttpCurl(input.curl as string)
      const safe = importedCurlForAccess(result)
      return {
        ...safe,
        declaration: safe.declaration as unknown as Record<string, unknown>,
        strippedSecretHeaders: safe.strippedSecretHeaders.slice(0, 30),
        warnings: safe.warnings.slice(0, 20)
      }
    } catch (error) {
      if (error instanceof CustomHttpCurlError) {
        const detail = error.message.replace(/^[A-Z_]+:\s*/, '')
        refuse(error.code, detail.slice(0, 400))
      }
      refuse('INVALID_CURL', '无法解析该 cURL 命令')
    }
  }
  refuse('UNSUPPORTED_PROTOCOL_FEATURE', '未知的自定义 HTTP 辅助操作')
}
