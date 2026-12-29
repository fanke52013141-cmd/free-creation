import type { Editor, TLShapeId } from 'tldraw'
import { isCompletedChatReply, type ChatConversation } from '@shared/engine/chat-data'
import { AppSelect } from '../components/AppSelect'
import { planChatPatch } from './chat-patch'
import type { NodeCardShape } from './NodeCardShape'
import { toast } from '../stores/toast'

/** Selection belongs to the visible session. Re-read the live shape before applying
 * the same guarded operation used by graph.patch; never persist props from render. */
export function ChatOutputSettings({ session, editor, shapeId, modal = false }: {
  session: ChatConversation; editor: Editor; shapeId: TLShapeId; modal?: boolean
}): React.JSX.Element {
  const policy = session.outputPolicy
  const frozen = policy?.mode === 'frozen' ? policy : undefined
  const choices = session.messages.flatMap((m, index) =>
    isCompletedChatReply(m) ? [{ index, label: `第 ${index + 1} 条消息 · ${m.content.slice(0, 60)}` }] : [])
  return (
    <fieldset className="chat-dialog-image-settings">
      <legend>下游输出</legend>
      <AppSelect modal={modal} aria-label="下游输出" value={frozen ? 'snapshot' : 'auto'}
        disabled={!frozen && choices.length === 0}
        onChange={({ target: { value } }) => {
          if (value === 'snapshot' || (value === 'auto' && !frozen)) return
          const current = editor.getShape<NodeCardShape>(shapeId)
          if (!current || current.props.nodeType !== 'chat') return
          const plan = planChatPatch(current.props.text, [
            value === 'auto' && frozen
              ? { action: 'chat.output.auto', sessionId: session.id, expectedVersion: frozen.versionId }
              : { action: 'chat.output.freeze', sessionId: session.id, index: Number(value),
                  expectedUpdatedAt: session.updatedAt, expectedVersion: policy?.versionId ?? null }
          ])
          if (!plan.ok) { toast('会话或输出版本已变化，请重新选择。'); return }
          editor.updateShape({ id: shapeId, type: 'node-card', props: { text: plan.nextText } })
        }}>
        <option value="auto">自动：最新完成的回复</option>
        {frozen && <option value="snapshot">已固定：{frozen.content.slice(0, 60)}</option>}
        {choices.map(choice => <option key={choice.index} value={String(choice.index)}>{choice.label}</option>)}
      </AppSelect>
    </fieldset>
  )
}
