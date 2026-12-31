import type {
  WorkspaceTarget,
  WorkspacePatch,
  WorkspaceReceipt,
  WorkspaceView,
  WorkspaceSummary
} from '@shared/agent-flow/stage-workspace'
import type {
  DiscussionGrantScope,
  WorkspaceDiscussionIntent,
  WorkspaceDiscussionPreview
} from '@shared/agent-flow/workspace-discussion'
import type { DraftRecord, WriteIntent } from './use-stage-workspace'

type Result<T> = { ok: true; data: T } | { ok: false; error: { code?: string; message: string } }
type Token = Pick<WriteIntent, 'branchId' | 'expectedRevision' | 'operationId'>
export type WorkspaceSelection = NonNullable<WorkspaceDiscussionIntent['selection']>
export type ContextRequest = WorkspaceDiscussionIntent
export type ContextPreview = WorkspaceDiscussionPreview
export type DiscussionScope = DiscussionGrantScope
export interface StageWorkspaceApi {
  flowStageFeature: (v: { projectId: string }) => Promise<Result<{ enabled: boolean }>>
  flowStageRevokeAccess?: (v: WorkspaceTarget & Token) => Promise<Result<{ revoked: boolean }>>

  flowStageDiscussionScope?: (
    v: WorkspaceTarget & { branchId: string }
  ) => Promise<Result<DiscussionScope>>
  flowStageAuthorizeDiscussion?: (
    v: WorkspaceTarget &
      Token & { materialIndexes: number[]; allowHistory: boolean; allowDraft: boolean }
  ) => Promise<Result<DiscussionScope>>
  flowStageRevokeDiscussion?: (v: WorkspaceTarget & Token) => Promise<Result<{ revoked: boolean }>>

  flowStageOpen: (v: WorkspaceTarget & { branchId?: string }) => Promise<Result<WorkspaceView>>
  flowStageGet: (v: WorkspaceTarget & { branchId: string }) => Promise<Result<WorkspaceView>>
  flowStageList: (
    v: WorkspaceTarget & { limit?: number; after?: string }
  ) => Promise<Result<{ branches: WorkspaceSummary[]; after?: string }>>
  flowStageSave: (
    v: WorkspaceTarget & Token & { patch: WorkspacePatch }
  ) => Promise<Result<WorkspaceReceipt>>
  flowStageFork: (
    v: WorkspaceTarget & Token & { forkSeq: number; name?: string }
  ) => Promise<Result<WorkspaceReceipt>>
  flowStageArchive: (v: WorkspaceTarget & Token) => Promise<Result<WorkspaceReceipt>>
  flowStageContext?: (v: WorkspaceTarget & ContextRequest) => Promise<Result<ContextPreview>>
  flowStageDiscuss?: (
    v: WorkspaceTarget & ContextRequest & { previewId: string; operationId: string }
  ) => Promise<Result<unknown>>
}
export function stageWorkspaceApi(): StageWorkspaceApi | undefined {
  // Node-side fixture typechecks do not load the desktop-specific Window augmentation.
  // Presence of a typed capability port is verified below, so missing preload remains closed.
  const api = (window as Window & { api?: Partial<StageWorkspaceApi> }).api
  if (
    api &&
    [
      api.flowStageFeature,
      api.flowStageOpen,
      api.flowStageGet,
      api.flowStageList,
      api.flowStageSave,
      api.flowStageFork,
      api.flowStageArchive
    ].every((fn) => typeof fn === 'function')
  )
    return api as StageWorkspaceApi
  return undefined
}
export function unwrap<T>(r: Result<T>): T {
  if (!r.ok) {
    const reason = r.error.message || r.error.code || '操作未完成。'
    const labels: Record<string, string> = {
      WORKSPACE_REVISION_CONFLICT: '方向已在其他窗口修改，你的文字仍已保留。',
      WORKSPACE_ARCHIVED: '此方向已归档。请另开方向，不会覆盖原稿。',
      WORKSPACE_BUSY: '此分支已有一项未结操作，请先核对原记录。',
      WORKSPACE_DISABLED: '此项目未启用环节试稿。',
      WORKSPACE_BINDING_CHANGED: '任务或固定版本已变化，原稿未发送。',
      WORKSPACE_GRANT_REQUIRED: '尚未取得本分支的模型发送许可。请到输入栏申请。',
      FLOW_DISCUSSION_SELECTION_STALE: '材料或问答授权已变化，请重新选择并查看范围。',
      FLOW_WORKSPACE_REFERENCE_REQUIRED:
        '缺少你指的编号。请选择本分支已授权的回答、已授权的编号材料，或主动附带含编号的试稿，再查看发送范围。不会自动读取整图或改动正式输入。',
      FLOW_WORKSPACE_SEND_NOT_AUTHORIZED:
        '尚未取得本分支对当前模型的发送许可，请到输入栏核对并申请。',
      WORKSPACE_GRANT_DECLINED: '本次没有授权，未发送；仍可记笔记。',
      WORKSPACE_RECONCILIATION_REQUIRED:
        '上次发送的结果尚未核清，请先重新读取本分支，不会自动重发。',
      AGENT_CONTEXT_TOO_LARGE: '选择的内容超出本次预算，请减少材料后重新查看发送范围。'
    }
    throw Object.assign(new Error(labels[r.error.code ?? ''] ?? labels[reason] ?? reason), {
      code: labels[reason] ? reason : (r.error.code ?? reason)
    })
  }
  return r.data
}
export function toDraftRecord(v: WorkspaceView): DraftRecord {
  return {
    ...v,
    turns: v.turns.map((t) => ({
      seq: t.seq,
      role: t.role,
      text: t.body,
      status: t.state,
      requestId: t.requestId,
      originBranchId: t.originBranchId
    }))
  }
}
