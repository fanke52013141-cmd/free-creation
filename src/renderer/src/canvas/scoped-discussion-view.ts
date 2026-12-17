import type {
  FlowAgentCollaboration,
  FlowAgentCollaborationView
} from '@shared/agent-flow/desktop-tasks'
import { SCOPED_DISCUSSION_EVENT_LIMIT } from '@shared/agent-flow/scoped-discussion'
import { scopedInputView } from './scoped-input-view'

export type ScopedDiscussionContext = NonNullable<FlowAgentCollaborationView['discussionContext']>
export type ReadyDiscussionContext = Extract<ScopedDiscussionContext, { state: 'ready' }>
type DiscussionSelection = NonNullable<FlowAgentCollaboration['discussionSelection']>

export type DiscussionDraftMode = 'none' | 'full' | 'slice'
export type DiscussionSlice = { start: number; end: number }
export interface DiscussionChoice {
  mode: DiscussionDraftMode
  slice?: DiscussionSlice
  eventIds: readonly string[]
}
export const EMPTY_DISCUSSION_CHOICE: DiscussionChoice = { mode: 'none', eventIds: [] }
export const DISCUSSION_HISTORY_LIMIT = SCOPED_DISCUSSION_EVENT_LIMIT
export const DISCUSSION_TEXT_LIMIT = 4096

export const DISCUSSION_SCOPE_CHANGED = '本轮任务或发送范围已变化，未发送。请重新读取并核对勾选项。'

const discussionErrors: Record<string, string> = {
  FLOW_DISCUSSION_SELECTION_STALE: DISCUSSION_SCOPE_CHANGED,
  RESUME_CONFLICT: DISCUSSION_SCOPE_CHANGED,
  COLLABORATION_REVISION_CONFLICT: DISCUSSION_SCOPE_CHANGED,
  FLOW_REVISION_CONFLICT: DISCUSSION_SCOPE_CHANGED,
  AGENT_NOT_WAITING: '本轮已不在等待讨论，未发送。请重新读取当前协作状态。',
  FLOW_DISCUSSION_SLICE_INVALID: '选择的稿件片段已失效，未发送。请重新框选稿件片段。',
  AGENT_EFFECTIVE_INPUT_UNAVAILABLE: '未能核对本轮已授权输入，未发送。请重新读取协作记录。',
  AGENT_DISCUSSION_UNAVAILABLE: '此模型或运行方式暂不支持此轮讨论。请核对此阶段的模型设置。',
  AGENT_CONTEXT_TOO_LARGE: '这次完整请求超过字节预算，未发送。请缩短消息，或少附带一些稿件和历史。'
}

export function scopedDiscussionError(code: string): string {
  return discussionErrors[code] ?? '发送状态未确认，请重新读取本轮讨论记录；不会自动重发。'
}

export function shouldRefreshDiscussion(code: string): boolean {
  return (
    [
      'FLOW_DISCUSSION_SELECTION_STALE',
      'FLOW_DISCUSSION_SLICE_INVALID',
      'RESUME_CONFLICT',
      'COLLABORATION_REVISION_CONFLICT',
      'FLOW_REVISION_CONFLICT',
      'AGENT_NOT_WAITING',
      'AGENT_EFFECTIVE_INPUT_UNAVAILABLE'
    ].includes(code) || !Object.hasOwn(discussionErrors, code)
  )
}

export function readyDiscussionContext(
  view: FlowAgentCollaborationView | null
): ReadyDiscussionContext | undefined {
  const frozen = scopedInputView(view)
  const context = view?.discussionContext
  return context?.protocol === 'scoped-v2' &&
    context.state === 'ready' &&
    frozen?.state === 'ready' &&
    frozen.planHash === context.planHash
    ? context
    : undefined
}

export function scopedDiscussionKey(
  projectId: string,
  nodeId: string,
  view: FlowAgentCollaborationView | null
): string {
  const context = view?.discussionContext
  return JSON.stringify([
    projectId,
    nodeId,
    view?.task.taskId,
    view?.task.waitRevision,
    view?.revision,
    scopedInputView(view)?.state,
    context?.state === 'ready'
      ? [context.planHash, context.definitionRevision, context.round, context.draft, context.events]
      : context
  ])
}

export function discussionCandidateText(
  view: FlowAgentCollaborationView | null,
  context: ReadyDiscussionContext | undefined
): string | undefined {
  const text = view?.workingDraft
  const draft = context?.draft
  if (!draft || typeof text !== 'string' || !text.length || text.length !== draft.length)
    return undefined
  return text
}

function utf8(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function isBoundary(text: string, offset: number): boolean {
  const from = text.charCodeAt(offset - 1)
  const to = text.charCodeAt(offset)
  return !(from >= 0xd800 && from <= 0xdbff && to >= 0xdc00 && to <= 0xdfff)
}

/** Browser textarea normalizes CRLF, while the host slices the frozen UTF-16 source. */
export function sourceDiscussionSlice(
  original: string,
  displayStart: number,
  displayEnd: number
): DiscussionSlice | undefined {
  if (
    !Number.isSafeInteger(displayStart) ||
    !Number.isSafeInteger(displayEnd) ||
    displayStart < 0 ||
    displayStart >= displayEnd
  )
    return undefined
  let display = 0
  let source = 0
  let start: number | undefined
  while (display <= displayEnd && source <= original.length) {
    if (display === displayStart) start = source
    if (display === displayEnd && start !== undefined)
      return isBoundary(original, start) && isBoundary(original, source)
        ? { start, end: source }
        : undefined
    if (source === original.length) return undefined
    source += original[source] === '\r' && original[source + 1] === '\n' ? 2 : 1
    display++
  }
  return undefined
}

export interface DiscussionPreflight {
  selection?: DiscussionSelection
  additionalBytes: number
  issue?: string
}

export function scopedDiscussionPreflight(
  view: FlowAgentCollaborationView | null,
  choice: DiscussionChoice,
  text: string
): DiscussionPreflight {
  const additionalBytes = utf8(text.trim())
  const context = readyDiscussionContext(view)
  if (!context)
    return {
      additionalBytes,
      issue:
        view?.discussionContext?.state === 'unavailable'
          ? scopedDiscussionError(view.discussionContext.code)
          : '尚未核对本轮发送范围。请重新读取协作记录后再发给 AI。'
    }
  if (text.trim().length > DISCUSSION_TEXT_LIMIT)
    return { additionalBytes, issue: '消息最多 4096 字符，请缩短后再发送。' }
  let selectedBytes = additionalBytes
  let draft: DiscussionSelection['draft']
  if (choice.mode !== 'none') {
    const pinned = context.draft
    const candidate = discussionCandidateText(view, context)
    if (!pinned || !candidate)
      return { additionalBytes, issue: '本轮候选无法核实。请取消附带，或重新读取协作记录。' }
    const slice = choice.mode === 'slice' ? choice.slice : undefined
    if (
      choice.mode === 'slice' &&
      (!slice ||
        !Number.isSafeInteger(slice.start) ||
        !Number.isSafeInteger(slice.end) ||
        slice.start < 0 ||
        slice.start >= slice.end ||
        slice.end > candidate.length ||
        !isBoundary(candidate, slice.start) ||
        !isBoundary(candidate, slice.end))
    )
      return { additionalBytes, issue: '请在工作稿预览中用鼠标或键盘选取要附带的片段。' }
    draft = { ref: pinned.ref, digest: pinned.digest, ...(slice ? { slice } : {}) }
    selectedBytes += slice ? utf8(candidate.slice(slice.start, slice.end)) : pinned.bytes
  }
  const selected = new Set(choice.eventIds)
  const events = context.events.filter((event) => selected.has(event.eventId))
  if (
    selected.size !== choice.eventIds.length ||
    selected.size > DISCUSSION_HISTORY_LIMIT ||
    events.length !== selected.size
  )
    return { additionalBytes: selectedBytes, issue: DISCUSSION_SCOPE_CHANGED }
  selectedBytes += events.reduce((sum, item) => sum + item.bytes, 0)
  if (selectedBytes > context.requestBudgetBytes)
    return {
      additionalBytes: selectedBytes,
      issue: '仅消息与所选附带内容就已超出预算。请缩短消息或减少附带项。'
    }
  if (!draft && !events.length) return { additionalBytes: selectedBytes }
  const selection: DiscussionSelection = {
    protocol: 'scoped-v2',
    planHash: context.planHash,
    definitionRevision: context.definitionRevision,
    round: context.round,
    ...(draft ? { draft } : {}),
    ...(events.length ? { eventIds: events.map((item) => item.eventId) } : {})
  }
  return { additionalBytes: selectedBytes, selection }
}
