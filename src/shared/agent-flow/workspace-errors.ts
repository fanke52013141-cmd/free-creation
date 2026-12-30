export const WORKSPACE_ERRORS: Record<string, string> = {
  WORKSPACE_DISABLED: '当前项目未启用试稿工作区。',
  WORKSPACE_FORBIDDEN: '此客户端没有这条分支所需的权限。',
  WORKSPACE_NOT_FOUND: '工作区或分支不存在。',
  WORKSPACE_BINDING_CHANGED: '当前材料、阶段或授权已经改变，请重新打开确认。',
  WORKSPACE_BUSY: '这条分支已有请求在处理。',
  WORKSPACE_ARCHIVED: '试稿已归档，请选择其他分支。',
  WORKSPACE_ADOPTION_PENDING: '采用尚未核对，暂不能归档。',
  WORKSPACE_FORK_POINT_INVALID: '所选位置不是可访问的已完成记录。',
  WORKSPACE_INTENT_CONFLICT: '这个操作标识已用于另一项请求。',
  WORKSPACE_REVISION_CONFLICT: '已有新版本，请保留本地试稿并查看最新版本。',
  WORKSPACE_RECONCILIATION_REQUIRED: '尚有结果待核对，没有重发请求。',
  WORKSPACE_STAGE_NOT_STARTED: '该环节还没有运行记录。',
  WORKSPACE_GRANT_DECLINED: '未批准模型发送许可，未发送。',
  WORKSPACE_GRANT_FIELD_INVALID: '选择的材料与本次可授权范围不符。',
  WORKSPACE_GRANT_EXPIRED: '该次临时授权已失效，请重新申请。',
  WORKSPACE_ACCESS_DENIED: '未批准外部访问。',
  WORKSPACE_DESKTOP_REQUIRED: '此操作需要已打开的真实桌面画布。',
  FLOW_WORKSPACE_REFERENCE_REQUIRED: '缺少所指的历史记录，请明确选择材料。',
  FLOW_WORKSPACE_SEND_NOT_AUTHORIZED: '此分支未取得当前模型发送许可。',
  FLOW_WORKSPACE_PREVIEW_ONLY: '预览只允许测量请求，不进行发送。'
}
const allowed = new Set([
  ...Object.keys(WORKSPACE_ERRORS),
  'IDEMPOTENCY_EXPIRED',
  'INVALID_INPUT',
  'STORAGE_UNAVAILABLE',
  'LICENSE_REQUIRED',
  'AGENT_CONTEXT_TOO_LARGE',
  'AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH',
  'AGENT_EFFECTIVE_INPUT_UNAVAILABLE',
  'AGENT_MODEL_ACTION_INVALID',
  'AGENT_MODEL_BODY_UNMEASURABLE',
  'AGENT_MODEL_FAILED',
  'AGENT_MODEL_REQUEST_BUDGET_INVALID',
  'AGENT_MODEL_REQUEST_REPEATED',
  'AGENT_SCOPED_TRANSPORT_REQUIRED',
  'COLLABORATION_LIMIT',
  'FLOW_DISCUSSION_SELECTION_STALE',
  'FLOW_PROJECT_INACTIVE'
])
// Only stable, enumerated public codes are returned. Never serialize a provider error, body, key, or DB path.
export function workspaceFailure(code: string): string {
  return allowed.has(code) ? code : 'STORAGE_UNAVAILABLE'
}
