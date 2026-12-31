import { StageRevisionPreviewOutputSchema } from '@shared/agent-flow/stage-revision'
import type { WorkspaceTarget, WorkspaceReceipt } from '@shared/agent-flow/stage-workspace'
import type {
  StageRevisionHistoryListInput,
  StageRevisionHistoryListOutput,
  StageRevisionCloneInput,
  StageRevisionIntent,
  StageRevisionPreviewInput,
  StageRevisionPreviewOutput,
  StageRevisionReceipt
} from '@shared/agent-flow/stage-revision'
type Result<T> = { ok: true; data: T } | { ok: false; error: { code?: string; message: string } }
export type RevisionAPI = {
  flowStagePreviewAdoption: (
    v: StageRevisionPreviewInput
  ) => Promise<Result<StageRevisionPreviewOutput>>
  flowStageInspectAdoption: (
    v: StageRevisionIntent | (WorkspaceTarget & { branchId?: string })
  ) => Promise<Result<StageRevisionReceipt | null>>
  flowStageApplyAdoption: (v: StageRevisionIntent) => Promise<Result<StageRevisionReceipt>>
  flowStageRecoverAdoption: (v: StageRevisionIntent) => Promise<Result<StageRevisionReceipt>>
  flowStageCancelAdoption: (v: StageRevisionIntent) => Promise<Result<StageRevisionReceipt>>
}
export function stageRevisionApi(): RevisionAPI | undefined {
  const api = (window as Window & { api?: Partial<RevisionAPI> }).api
  if (
    !api ||
    ![
      api.flowStagePreviewAdoption,
      api.flowStageInspectAdoption,
      api.flowStageApplyAdoption,
      api.flowStageRecoverAdoption,
      api.flowStageCancelAdoption
    ].every((fn) => typeof fn === 'function')
  )
    return
  return api as RevisionAPI
}
export type RevisionBase = { versionId: string }
export type ReviewPair = Extract<StageRevisionPreviewOutput, { before: unknown }>
export function checkReceipt(r: StageRevisionReceipt, stage: string, id?: string): void {
  if (
    !StageRevisionPreviewOutputSchema.safeParse(r).success ||
    ((r.state === 'projected' || r.state === 'published') && !r.versionId) ||
    r.stageKey !== stage ||
    !r.revisionId ||
    (id !== undefined && r.revisionId !== id) ||
    !['current_gate', 'revision'].includes(r.route)
  )
    throw Error('采用回执与当前操作不一致。')
}
export function formatDraft(value: ReviewPair['before']): string {
  return value.kind === 'text' ? value.text : JSON.stringify(value.data, null, 2)
}
export function revisionMessage(error: unknown): string {
  const code =
    error instanceof Error ? ((error as Error & { code?: string }).code ?? error.message) : ''
  return (
    (
      {
        WORKSPACE_HISTORY_SCOPE_INVALID: '当前正式版本或分支范围已变化，请重新核对本环节。',
        WORKSPACE_HISTORY_UNVERIFIED: '没有可核实的本环节历史来源，未创建试稿。',
        WORKSPACE_HISTORY_LIMIT: '历史记录超出当前读取范围，未展示不完整清单。',
        FLOW_STAGE_REVISION_PROJECTION_CONFLICT:
          '画布另有修改，未确认本次发布或同步。请先核对原回执；不要重新采用或生成。',
        FLOW_STAGE_REVISION_BUSY: '已有未结操作，请先核对原回执。',
        FLOW_STAGE_REVISION_INPUT_CHANGED:
          '固定输入或定义已变化，请重新载入本次流程。试稿仍会保留。',
        FLOW_STAGE_REVISION_PROJECTION_PENDING:
          '正式新版已保存，但尚未确认画布同步。核对原回执后只重试同步。',
        FLOW_STAGE_REVISION_CANCEL_UNAVAILABLE: '当前状态不能撤销；请核对原回执及已保存决定。',
        FLOW_STAGE_REVISION_EXPIRED: '预览已过期。取消旧预览，再核对最新试稿。',
        FLOW_STAGE_REVISION_CONFLICT:
          '试稿、正式版本或采用条件已变。请重新核对，不会覆盖你的试稿。',
        WORKSPACE_REVISION_CONFLICT: '试稿修订已变化，请重新读取当前方向。',
        WORKSPACE_FORBIDDEN: '此操作没有当前有效的访问许可。',
        WORKSPACE_ACCESS_DENIED: '本次访问或确认已被拒绝，没有替你批准。',
        WORKSPACE_ADOPTION_PENDING: '本环节已有未结采用操作，请先核对原回执。',
        FLOW_STAGE_REVISION_UNSUPPORTED: '此环节不支持采用单项文字或 JSON 新版。请使用原流程。',
        FLOW_STAGE_REVISION_INVALID_DRAFT: '试稿不符合当前输出合同。请修改文字或 JSON 后再预览。',
        FLOW_STAGE_REVISION_UNVERIFIED: '无法核实本次采用的来源或决定，请核对当前版本。',
        WORKSPACE_BUSY: '本环节尚有未结决定，请先核对原回执。'
      } as Record<string, string>
    )[code] ?? (error instanceof Error ? error.message : '未收到有效回执。')
  )
}

export type HistoryAPI = {
  flowStageListRevisionHistory: (
    v: StageRevisionHistoryListInput
  ) => Promise<Result<StageRevisionHistoryListOutput>>
  flowStageCloneRevisionHistory: (v: StageRevisionCloneInput) => Promise<Result<WorkspaceReceipt>>
}
export function stageHistoryApi(): HistoryAPI | undefined {
  const a = (window as Window & { api?: Partial<HistoryAPI> }).api
  return a &&
    typeof a.flowStageListRevisionHistory === 'function' &&
    typeof a.flowStageCloneRevisionHistory === 'function'
    ? (a as HistoryAPI)
    : undefined
}
