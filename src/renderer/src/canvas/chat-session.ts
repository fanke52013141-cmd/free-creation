import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type SetStateAction } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import type { ChatImageAttachment } from '@shared/types'
import {
  activeChatConversation,
  parseChat,
  sameChatSession,
  type ChatData
} from '../nodes/chatData'
import type { NodeCardShape } from './NodeCardShape'
import { readNodeRunRecord } from '../engine/runRecord'
import { useAppStore } from '../stores/app'
import { nodeLifetime } from '../engine/node-lifetime'

// Observe this card, its direct neighbours and their bindings. Unrelated streams
// do not cause either chat window to parse its entire transcript again.
export function subscribeChat(editor: Editor, id: TLShapeId, notify: () => void): () => void {
  const neighbours = (): Set<string> => {
    const ids = new Set<string>([id])
    if (!editor.getShape(id)) return ids
    for (const binding of editor.getBindingsToShape(id, 'arrow')) {
      ids.add(binding.fromId)
      for (const endpoint of editor.getBindingsFromShape(binding.fromId, 'arrow')) {
        ids.add(endpoint.id)
        if (endpoint.props.terminal === 'start') ids.add(endpoint.toId)
      }
    }
    return ids
  }
  let related = neighbours()
  return editor.store.listen(
    ({ changes }) => {
      const keys = [
        ...Object.keys(changes.added),
        ...Object.keys(changes.updated),
        ...Object.keys(changes.removed)
      ]
      const edgeChanged = keys.some((key) => key.startsWith('binding:'))
      if (edgeChanged) {
        const before = related
        related = neighbours()
        if (keys.some((key) => before.has(key))) return notify()
      }
      if (keys.some((key) => related.has(key))) notify()
    },
    { scope: 'document' }
  )
}

type Draft = { text: string; images: ChatImageAttachment[] }
type PendingEdit = { index: number; content: string }
interface ChatSession {
  draft: string
  setDraft: (text: string) => void
  draftImages: ChatImageAttachment[]
  setDraftImages: (images: SetStateAction<ChatImageAttachment[]>) => void
  editingIndex: number | null
  setEditingIndex: (index: number | null) => void
  editingText: string
  setEditingText: (text: string) => void
  pendingEdit: PendingEdit | null
  setPendingEdit: (pending: PendingEdit | null) => void
  beginEdit: (index: number) => void
  latestEditable: (requireDraft?: boolean) => ChatData | null
}
const blank: Draft = { text: '', images: [] }

// 切换工作台与悬浮窗会卸载组件。草稿仅留在当前编辑器的内存中，按项目、
// 节点实例与会话隔离；删除/撤销及快照替换不可把旧草稿带回同 ID 的新节点。
interface DraftStore {
  subscribe(listener: () => void): () => void
  read(key: string): Draft
  update(key: string, alive: () => boolean, change: (draft: Draft) => Draft): void
}
function createDraftStore(): DraftStore {
  const records = new Map<string, { draft: Draft; alive: () => boolean }>()
  const listeners = new Set<() => void>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    read(key: string) {
      const record = records.get(key)
      return record?.alive() ? record.draft : blank
    },
    update(key: string, alive: () => boolean, change: (value: Draft) => Draft) {
      if (!alive()) return
      const draft = change(this.read(key))
      if (!draft.text && !draft.images.length) records.delete(key)
      else records.set(key, { draft, alive })
      for (const notify of listeners) notify()
    }
  }
}
const editorDrafts = new WeakMap<Editor, DraftStore>()

/** Shared ownership rules for the floating and full workspaces. */
export function useChatSession(
  editor: Editor,
  shapeId: TLShapeId,
  projectId: string | undefined,
  data: ChatData | null
): ChatSession {
  const [, force] = useState(0)
  useEffect(() => subscribeChat(editor, shapeId, () => force((v) => v + 1)), [editor, shapeId])
  const session = data ? activeChatConversation(data) : null
  const key = JSON.stringify([projectId, shapeId, session?.id])
  const store = editorDrafts.get(editor) ?? createDraftStore()
  editorDrafts.set(editor, store)
  const alive = nodeLifetime(editor, shapeId)
  const selected = useSyncExternalStore(store.subscribe, () => store.read(key))
  const setDraft = (text: string): void =>
    store.update(key, alive, (draft) => ({ ...draft, text }))
  const setDraftImages = (next: SetStateAction<ChatImageAttachment[]>): void =>
    store.update(key, alive, (draft) => ({
      ...draft, images: typeof next === 'function' ? next(draft.images) : next
    }))
  const [editKey, setEditKey] = useState(key)
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [editingText, setEditingText] = useState('')
  const [pendingEdit, setPendingEdit] = useState<PendingEdit | null>(null)
  const editing = useRef<null | {
    nodeExists: () => boolean
    session: NonNullable<typeof session>
  }>(null)
  const beginEdit = (index: number): void => {
    if (!session?.messages[index]) return
    editing.current = { nodeExists: nodeLifetime(editor, shapeId), session }
    setEditingIndex(index)
    setEditingText(session.messages[index].content)
  }
  if (editKey !== key) {
    setEditKey(key)
    setEditingIndex(null)
    setEditingText('')
    setPendingEdit(null)
  }
  useLayoutEffect(
    () => () => {
      editing.current = null
    },
    [editor, key]
  )
  const latestEditable = (requireDraft = true): ChatData | null => {
    const shape = editor.getShape<NodeCardShape>(shapeId)
    const expected = requireDraft ? editing.current?.session : session
    if (
      !shape ||
      !expected ||
      (requireDraft && !editing.current?.nodeExists()) ||
      useAppStore.getState().currentProject?.id !== projectId ||
      ['queued', 'pending', 'running'].includes(shape.props.exec) ||
      readNodeRunRecord(shape.meta?.nodeRun)?.status === 'running'
    )
      return null
    const current = parseChat(shape.props.text)
    return sameChatSession(activeChatConversation(current), expected) ? current : null
  }
  return {
    draft: selected.text,
    draftImages: selected.images,
    setDraft,
    setDraftImages,
    editingIndex,
    setEditingIndex,
    editingText,
    setEditingText,
    pendingEdit,
    setPendingEdit,
    beginEdit,
    latestEditable
  }
}
