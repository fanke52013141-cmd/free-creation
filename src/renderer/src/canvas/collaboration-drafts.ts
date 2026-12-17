import { useStore } from 'zustand'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type { Editor } from 'tldraw'
import type { AgentFlowAssetRef } from '@shared/agent-flow/node-contracts'
import type { FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'

export type CollaborationEdit = { kind: 'text' | 'json'; body: string }
export type CollaborationDraft = {
  text: string
  handoffNote: string
  goal?: string
  output: string
  outputKey: string
  inputs: Record<string, string>
  edits: Record<string, CollaborationEdit>
}
const blank: CollaborationDraft = {
  text: '', handoffNote: '', output: '', outputKey: '', inputs: {}, edits: {}
}
type DraftStore = StoreApi<ReadonlyMap<string, CollaborationDraft>>
const stores = new WeakMap<Editor, DraftStore>()
const MAX_SCOPES = 96

export function collaborationDraftScope(
  projectId: string, nodeId: string, view: FlowAgentCollaborationView | null
): string | null {
  if (!view) return null
  const { task } = view
  const gate = task.humanGate
  if (gate && (gate.taskId !== task.taskId || gate.waitRevision !== task.waitRevision)) return null
  return JSON.stringify([projectId, nodeId, task.taskId, task.waitRevision, gate?.gateId ?? null])
}

export function collaborationRefKey(ref: AgentFlowAssetRef): string {
  return JSON.stringify([ref.assetId, ref.versionId, ref.sourceNodeId, ref.sourcePortId])
}
function editorDrafts(editor: Editor): DraftStore {
  const existing = stores.get(editor)
  if (existing) return existing
  const store = createStore<ReadonlyMap<string, CollaborationDraft>>(() => new Map())
  stores.set(editor, store)
  return store
}

/** Renderer memory only; never publishes automatically into a project, asset, or IPC. */
export function writeCollaborationDraft(
  editor: Editor, key: string | null, update: (previous: CollaborationDraft) => CollaborationDraft
): void {
  if (!key) return
  editorDrafts(editor).setState((previous) => {
    const existing = previous.get(key) ?? blank
    const change = update(existing)
    if (change === existing) return previous
    const next = new Map(previous)
    next.delete(key)
    if (change !== blank) next.set(key, change)
    const oldest = next.keys().next().value
    if (next.size > MAX_SCOPES && oldest !== undefined) next.delete(oldest)
    return next
  }, true)
}

export function clearCollaborationDraft(editor: Editor, key: string | null): void {
  writeCollaborationDraft(editor, key, () => blank)
}

export function setCollaborationEdit(
  previous: CollaborationDraft, key: string, edit?: CollaborationEdit
): CollaborationDraft {
  const entries = Object.entries(previous.edits).filter(([ref]) => ref !== key)
  if (edit) entries.push([key, edit])
  return { ...previous, edits: Object.fromEntries(entries) }
}

export function useCollaborationDraft(editor: Editor, key: string | null): CollaborationDraft {
  return useStore(editorDrafts(editor), (current) => (key ? current.get(key) ?? blank : blank))
}
