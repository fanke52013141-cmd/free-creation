import { useEffect, useMemo, useState, useSyncExternalStore, type SetStateAction } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import type { ChatImageAttachment } from '@shared/types'
import {
  activeChatConversation,
  parseChat,
  sameChatSession,
  type ChatConversation,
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

type SendMode = 'chat' | 'image'
type HistoricalEdit = { index: number; text: string; session: ChatConversation }
type Draft = {
  text: string
  images: ChatImageAttachment[]
  mode: SendMode
  importing: boolean
  edit?: HistoricalEdit
}
interface ChatSession {
  sendMode: SendMode
  setSendMode: (mode: SendMode) => void
  importingAttachments: boolean
  setImportingAttachments: (importing: boolean) => void
  draft: string
  setDraft: (text: string) => void
  draftImages: ChatImageAttachment[]
  setDraftImages: (images: SetStateAction<ChatImageAttachment[]>) => void
  editingIndex: number | null
  cancelEdit: () => void
  editingText: string
  setEditingText: (text: string) => void
  beginEdit: (index: number) => void
  latestEditable: (requireDraft?: boolean) => ChatData | null
}
const blank: Draft = { text: '', images: [], mode: 'chat', importing: false }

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
      return () => {
        listeners.delete(listener)
      }
    },
    read(key: string) {
      const record = records.get(key)
      return record?.alive() ? record.draft : blank
    },
    update(key: string, alive: () => boolean, change: (value: Draft) => Draft) {
      if (!alive()) return
      const draft = change(this.read(key))
      if (
        !draft.text &&
        !draft.images.length &&
        draft.mode === 'chat' &&
        !draft.importing &&
        !draft.edit
      )
        records.delete(key)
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
  const session = useMemo(() => (data ? activeChatConversation(data) : null), [data])
  const key = JSON.stringify([projectId, shapeId, session?.id])
  const store = editorDrafts.get(editor) ?? createDraftStore()
  editorDrafts.set(editor, store)
  const alive = nodeLifetime(editor, shapeId)
  const selected = useSyncExternalStore(store.subscribe, () => store.read(key))
  const setDraft = (text: string): void => store.update(key, alive, (draft) => ({ ...draft, text }))
  const setDraftImages = (next: SetStateAction<ChatImageAttachment[]>): void =>
    store.update(key, alive, (draft) => ({
      ...draft,
      images: typeof next === 'function' ? next(draft.images) : next
    }))
  const candidate = selected.edit
  const currentRevision = candidate?.session
  const sameRevision = useMemo(
    () =>
      Boolean(
        session &&
        currentRevision &&
        (session === currentRevision || sameChatSession(session, currentRevision))
      ),
    [session, currentRevision]
  )
  // The draft is not a persisted message. A different revision cannot reuse it
  // or silently submit it at the same numeric index in a changed conversation.
  const edit = sameRevision ? candidate : undefined
  const beginEdit = (index: number): void => {
    const target = session?.messages[index]
    if (!session || target?.role !== 'user') return
    store.update(key, alive, (draft) => ({
      ...draft,
      edit: { index, text: target.content, session }
    }))
  }
  const setEditingText = (text: string): void => {
    if (edit && store.read(key).edit === edit)
      store.update(key, alive, (draft) => ({ ...draft, edit: { ...edit, text } }))
  }
  const cancelEdit = (): void => {
    if (edit && store.read(key).edit === edit)
      store.update(key, alive, (draft) => ({ ...draft, edit: undefined }))
  }
  const latestEditable = (requireDraft = true): ChatData | null => {
    const shape = editor.getShape<NodeCardShape>(shapeId)
    const expected = requireDraft ? edit?.session : session
    if (
      !alive() ||
      !shape ||
      !expected ||
      (requireDraft && (!edit || store.read(key).edit !== edit)) ||
      useAppStore.getState().currentProject?.id !== projectId ||
      ['queued', 'pending', 'running'].includes(shape.props.exec) ||
      readNodeRunRecord(shape.meta?.nodeRun)?.status === 'running'
    )
      return null
    const current = parseChat(shape.props.text)
    return sameChatSession(activeChatConversation(current), expected) ? current : null
  }
  return {
    sendMode: selected.mode,
    setSendMode: (mode) => store.update(key, alive, (draft) => ({ ...draft, mode })),
    importingAttachments: selected.importing,
    setImportingAttachments: (importing) =>
      store.update(key, alive, (draft) => ({ ...draft, importing })),
    draft: selected.text,
    draftImages: selected.images,
    setDraft,
    setDraftImages,
    editingIndex: edit?.index ?? null,
    editingText: edit?.text ?? '',
    setEditingText,
    cancelEdit,
    beginEdit,
    latestEditable
  }
}
