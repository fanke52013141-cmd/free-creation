import { useId, type KeyboardEvent } from 'react'
import type { FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'
import {
  DISCUSSION_HISTORY_LIMIT,
  discussionCandidateText,
  readyDiscussionContext,
  sourceDiscussionSlice,
  type DiscussionChoice,
  type DiscussionDraftMode,
  type DiscussionPreflight
} from './scoped-discussion-view'

export interface ScopedDiscussionProblem {
  message: string
  refreshRequired: boolean
}

function summaryOf(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  const prefix = Array.from(compact).slice(0, 64).join('')
  return prefix + (prefix.length < compact.length ? '…' : '')
}

function readingKeys(event: KeyboardEvent<HTMLTextAreaElement>): [number, number, 'forward' | 'backward'] | undefined {
  if (event.altKey || event.nativeEvent.isComposing) return
  const { value, selectionStart, selectionEnd, selectionDirection } = event.currentTarget
  const command = event.ctrlKey || event.metaKey
  if (command && event.key.toLowerCase() === 'a') return [0, value.length, 'forward']
  if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
  if (command && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return
  const backward = selectionDirection === 'backward'
  const anchor = backward ? selectionEnd : selectionStart
  const focus = backward ? selectionStart : selectionEnd
  const range = selectionStart !== selectionEnd
  let next = focus
  if (event.key === 'Home') next = command || focus === 0 ? 0 : value.lastIndexOf('\n', focus - 1) + 1
  if (event.key === 'End') {
    const end = value.indexOf('\n', focus)
    next = command || end === -1 ? value.length : end
  }
  if (event.key === 'ArrowLeft') {
    const unit = value.charCodeAt(focus - 1)
    next = range && !event.shiftKey ? selectionStart : Math.max(0, focus - (unit >= 0xdc00 && unit <= 0xdfff ? 2 : 1))
  }
  if (event.key === 'ArrowRight')
    next = range && !event.shiftKey ? selectionEnd : Math.min(value.length, focus + ((value.codePointAt(focus) ?? 0) > 0xffff ? 2 : 1))
  return event.shiftKey ? [Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward'] : [next, next, 'forward']
}

/** This disclosure controls only what to send to the expert, never its output or adoption. */
export function ScopedDiscussionControls({
  view,
  choice,
  onChange,
  preflight,
  problem,
  askAI,
  busy,
  reload
}: {
  view: FlowAgentCollaborationView | null
  choice: DiscussionChoice
  onChange: (choice: DiscussionChoice) => void
  preflight: DiscussionPreflight
  problem?: ScopedDiscussionProblem
  askAI: boolean
  busy: boolean
  reload: () => void
}): React.JSX.Element {
  const name = useId()
  const context = readyDiscussionContext(view)
  const candidate = discussionCandidateText(view, context)
  const messages = new Map(view?.messages.map((message) => [message.eventId, message]))
  const disabled = busy || Boolean(problem?.refreshRequired)
  const eventCount = choice.eventIds.length
  const disclosureLabel = !askAI
    ? '仅保存笔记，不发送给 AI'
    : '发送范围：本条消息、当前目标、已授权输入' +
      (choice.mode === 'full' ? '、候选全文' : choice.mode === 'slice' ? '、选中的候选片段' : '') +
      (eventCount ? `、${eventCount} 条历史讨论` : '')
  const changeMode = (mode: DiscussionDraftMode): void => {
    onChange({ ...choice, mode, slice: undefined })
  }
  const updateSlice = (start: number, end: number): void => {
    if (candidate === undefined) return
    const slice = sourceDiscussionSlice(candidate, start, end)
    if (choice.slice?.start === slice?.start && choice.slice?.end === slice?.end) return
    onChange({ ...choice, slice })
  }
  const warning = askAI ? (problem?.message ?? preflight.issue) : undefined
  const refresh = askAI && Boolean(problem?.refreshRequired || (view && !context))

  return (
    <section
      className="ass-discussion-scope"
      data-scoped-discussion=""
      aria-label="专家讨论发送范围"
    >
      {askAI && context ? (
        <details>
          <summary>{disclosureLabel}
            {choice.mode === 'slice' && <span className="ass-discussion-selection-meter">
              {choice.slice ? '已选 ' + (choice.slice.end - choice.slice.start) + ' 个字符' : '未选择片段'}
            </span>}
          </summary>
          <div className="ass-discussion-options" tabIndex={0} aria-label="发送范围设置">
            <p>只发送明确选择的材料。讨论不会采用候选或推进流程。</p>
            {candidate !== undefined ? (
              <fieldset disabled={disabled}>
                <legend>附带本轮候选工作稿</legend>
                {(
                  [
                    ['none', '不发送工作稿'],
                    ['full', '发送当前候选工作稿全文'],
                    ['slice', '仅发送选中的片段']
                  ] as const
                ).map(([mode, label]) => (
                  <label key={mode}>
                    <input
                      type="radio"
                      name={name}
                      checked={choice.mode === mode}
                      onChange={() => changeMode(mode)}
                    />
                    {label}
                  </label>
                ))}
                {choice.mode === 'slice' && (
                  <label className="ass-discussion-slice">
                    在稿件中选取要发送的片段（也可按 Shift 加方向键）
                    <textarea
                      className="node-textarea"
                      aria-label="选择要发送的工作稿片段"
                      value={candidate.replace(/\r\n?/g, '\n')}
                      readOnly
                      rows={4}
                      onSelect={(event) => {
                        const { selectionStart, selectionEnd } = event.currentTarget
                        updateSlice(selectionStart, selectionEnd)
                      }}
                      onKeyDown={(event) => {
                        const range = readingKeys(event)
                        if (!range) return
                        event.preventDefault()
                        event.stopPropagation()
                        event.currentTarget.setSelectionRange(...range)
                        updateSlice(range[0], range[1])
                      }}
                    />
                    {choice.slice && (
                      <span className="ass-discussion-excerpt">
                        将发送：{summaryOf(candidate.slice(choice.slice.start, choice.slice.end))}
                      </span>
                    )}
                  </label>
                )}
              </fieldset>
            ) : (
              <p>本轮没有可核对的文本工作稿。</p>
            )}
            {context.events.length > 0 && (
              <fieldset disabled={disabled}>
                <legend>
                  附带本轮历史讨论（{eventCount}/{DISCUSSION_HISTORY_LIMIT}
                  ，含选中条目的提问与回复）
                </legend>
                {context.events.map(({ eventId }, index) => {
                  const message = messages.get(eventId)
                  const checked = choice.eventIds.includes(eventId)
                  return (
                    <label key={eventId}>
                      <input
                        type="checkbox"
                        aria-label={`附带历史讨论 ${index + 1}`}
                        checked={checked}
                        disabled={!message || (!checked && eventCount >= DISCUSSION_HISTORY_LIMIT)}
                        onChange={(event) =>
                          onChange({
                            ...choice,
                            eventIds: event.currentTarget.checked
                              ? [...choice.eventIds, eventId]
                              : choice.eventIds.filter((id) => id !== eventId)
                          })
                        }
                      />
                      <span>
                        {message
                          ? summaryOf(message.text || message.reply || '历史讨论')
                          : '内容未核对，不可附带'}
                      </span>
                    </label>
                  )
                })}
              </fieldset>
            )}
            <p>
              消息与所选附带内容约 {preflight.additionalBytes.toLocaleString()}{' '}
              B；实际请求还包含目标及已授权输入，发送前由宿主核对{' '}
              {context.requestBudgetBytes.toLocaleString()} B 上限。
            </p>
          </div>
        </details>
      ) : (
        <p>{askAI ? '发送范围尚未确认' : disclosureLabel}</p>
      )}
      {warning && (
        <p className="ass-discussion-warning" role="alert">
          {warning}
          {refresh && (
            <button type="button" className="ass-chip-btn" onClick={reload} disabled={busy}>
              重新读取发送范围
            </button>
          )}
        </p>
      )}
    </section>
  )
}
