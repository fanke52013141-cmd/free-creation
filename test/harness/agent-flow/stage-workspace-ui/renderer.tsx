/* Isolated component fixture. No real database, provider, formal decisions or media generation. */
import React, { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  StageWorkspacePanel,
  type WorkspaceNavigation
} from '../../../../src/renderer/src/canvas/StageWorkspacePanel'
import type { StageWorkspaceApi } from '../../../../src/renderer/src/canvas/stage-workspace-client'
import { StageViewMemory } from '../../../../src/renderer/src/canvas/stage-view-memory'
import { ModalShell } from '../../../../src/renderer/src/components/ModalShell'
import type { WorkspaceView } from '../../../../src/shared/agent-flow/stage-workspace'
import '../../../../src/renderer/src/assets/modal-shell.css'
import '../../../../src/renderer/src/assets/scrollbars.css'
import '../../../../src/renderer/src/canvas/agent-stage-studio.css'
const studio = new Map<string, WorkspaceView>()
const key = (stage: string, branch: string) => stage + '/' + branch
const ids = (stage: string) =>
  [...studio].filter(([k]) => k.startsWith(stage + '/')).map(([, v]) => v)
const success = <T,>(data: T) => ({ ok: true as const, data: structuredClone(data) })
const empty = (id: string): WorkspaceView => ({
  branchId: id,
  name: '方向 A',
  revision: 0,
  archived: false,
  mode: 'selection',
  savedAt: null,
  parentBranchId: null,
  forkSeq: null,
  draft: '',
  input: '',
  turns: []
})
const data = { saves: 0, notes: 0, provider: 0, formal: '橙色星标 · V1' }
Object.assign(window, { observed: data })
const api: StageWorkspaceApi = {
  async flowStageFeature() {
    return success({ enabled: true })
  },
  async flowStageDiscussionScope(r) {
    return success({
      modelLabel: '本地测试替身',
      recipientHost: 'localhost',
      purpose: 'workspace-discussion' as const,
      materialFields: [{ index: 0, label: '剧本.人物设定', required: true }],
      grant:
        r.branchId === 'a' ? { materialIndexes: [0], allowDraft: false, allowHistory: true } : null
    })
  },
  async flowStageOpen(r) {
    const id = r.branchId ?? ids(r.nodeId).find((v) => !v.archived)?.branchId ?? 'a'
    return success(studio.get(key(r.nodeId, id)) ?? empty(id))
  },
  async flowStageGet(r) {
    return success(studio.get(key(r.nodeId, r.branchId))!)
  },
  async flowStageList(r) {
    return success({ branches: ids(r.nodeId) })
  },
  async flowStageSave(r) {
    const k = key(r.nodeId, r.branchId)
    const b = structuredClone(studio.get(k) ?? empty(r.branchId))
    if (r.expectedRevision !== b.revision)
      return { ok: false, error: { code: 'WORKSPACE_REVISION_CONFLICT', message: '版本变化' } }
    const { note, ...edits } = r.patch
    Object.assign(b, edits)
    b.revision++
    if (note) {
      data.notes++
      b.turns.push({
        seq: b.turns.length + 1,
        role: 'note',
        body: note,
        requestId: r.operationId,
        state: 'complete',
        scopeDigest: null,
        sourceRevision: r.expectedRevision,
        originBranchId: b.branchId,
        historyPairIds: []
      })
    }
    data.saves++
    studio.set(k, b)
    return success({ branchId: b.branchId, revision: b.revision, savedAt: Date.now() })
  },
  async flowStageFork(r) {
    const old = studio.get(key(r.nodeId, r.branchId))!
    const b = empty('b' + ids(r.nodeId).length)
    b.revision = 1
    b.name = r.name ?? '新方向'
    b.turns = old.turns.filter((t) => t.seq <= r.forkSeq && t.role !== 'note')
    studio.set(key(r.nodeId, b.branchId), b)
    return success({ branchId: b.branchId, revision: 1, savedAt: Date.now() })
  },
  async flowStageArchive(r) {
    const b = studio.get(key(r.nodeId, r.branchId))!
    b.archived = true
    return success({ branchId: b.branchId, revision: ++b.revision, savedAt: Date.now() })
  },
  async flowStageContext(r) {
    return success({
      protocol: 'workspace-v1',
      state: 'ready',
      mode: 'selection',
      previewId: 'fixture-preview',
      modelLabel: '本地测试替身',
      requestBytes: 220,
      requestBudgetBytes: 4096,
      materialIndexes: [0],
      pairIds: r.selection?.pairIds ?? [],
      omittedPairIds: [],
      draftIncluded: Boolean(r.selection?.includeCurrentDraft)
    })
  },
  async flowStageDiscuss(r) {
    const b = studio.get(key(r.nodeId, r.branchId))!
    const asksSilver = r.message === '第二个改为银色'
    const selected = new Set(r.selection?.pairIds ?? [])
    const contextContainsFirst = b.turns.some(
      (t) =>
        t.originBranchId === b.branchId &&
        t.role === 'assistant' &&
        t.body === '1 纸风车；2 月亮' &&
        selected.has(t.requestId)
    )
    if (asksSilver && !contextContainsFirst)
      return {
        ok: false,
        error: {
          code: 'FLOW_WORKSPACE_REFERENCE_REQUIRED',
          message: 'FLOW_WORKSPACE_REFERENCE_REQUIRED'
        }
      }
    data.provider++
    b.revision++
    for (const role of ['user', 'assistant'] as const)
      b.turns.push({
        seq: b.turns.length + 1,
        role,
        body:
          role === 'user' ? r.message : asksSilver ? '1 纸风车；2 银色月亮' : '1 纸风车；2 月亮',
        requestId: r.operationId,
        state: 'complete',
        scopeDigest: null,
        sourceRevision: r.expectedRevision,
        originBranchId: b.branchId,
        historyPairIds: []
      })
    return success({ requestId: r.operationId })
  }
}
const views = new Map<string, StageViewMemory>()
export function Example() {
  const [stage, setStage] = useState('角色')
  const [visible, setVisible] = useState(false)
  const nav = useRef<WorkspaceNavigation | null>(null)
  const leave = async (fn: () => void) => {
    if (!nav.current || (await nav.current.flush())) fn()
  }
  if (!views.has(stage)) views.set(stage, new StageViewMemory())
  return (
    <>
      <button onClick={() => setVisible(true)}>进入环节试稿</button>
      {visible && (
        <ModalShell
          size="fullscreen"
          title="环节试稿工作台"
          className="ass-overlay"
          bodyClassName="modal-shell-body--flush ass-shell-body"
          hideHeader
          onClose={() => void leave(() => setVisible(false))}
        >
          <nav aria-label="切换环节" className="ass-topbar">
            <b>短片设定</b>
            {['角色', '场景'].map((n) => (
              <button
                key={n}
                aria-current={n === stage ? 'step' : undefined}
                onClick={() => void leave(() => setStage(n))}
              >
                {n}
              </button>
            ))}
            <button onClick={() => void leave(() => setVisible(false))}>返回画布</button>
          </nav>
          <StageWorkspacePanel
            key={stage}
            memory={views.get(stage)!}
            api={api}
            controlRef={nav}
            target={{
              projectId: 'd3-test',
              coordinatorId: 'coordinator',
              stageKey: stage === '角色' ? 'role' : 'scene',
              nodeId: stage === '角色' ? 'role' : 'scene',
              identity: { kind: 'run', runId: 'sandbox-run' }
            }}
            formal={<p>橙色星标 · V1</p>}
            formalText="橙色星标"
            fixed={
              <p>
                剧本 · V1
                <br />
                固定输入：人物设定
              </p>
            }
          />
        </ModalShell>
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(<Example />)
