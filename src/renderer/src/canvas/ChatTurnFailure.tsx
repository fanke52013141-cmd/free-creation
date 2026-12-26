import type { ChatWorkbench } from './use-chat-workbench'

/** Status is separate from the transcript: never sent upstream or pinned as an assistant answer. */
export function ChatTurnFailure({ chat }: { chat: ChatWorkbench }): React.JSX.Element | null {
  const notice = chat.failureNotice
  if (!notice || chat.running) return null
  return (
    <div className="chat-turn-failure" role="alert">
      <span>{notice.text}</span>
      {notice.retryIndex >= 0 && (
        <button
          type="button"
          disabled={chat.importingAttachments || chat.editingIndex !== null}
          onClick={() => void chat.regenerateFrom(notice.retryIndex)}
        >
          重试此条消息
        </button>
      )}
    </div>
  )
}
