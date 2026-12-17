import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { NodeSettingsProps } from '../registry'
import type { TLShapeId } from 'tldraw'
import type { NodeCardShape } from '../../canvas/NodeCardShape'
import type { FlowAgentCollaboration, FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'
import type { FlowAssetSummary } from '@shared/agent-flow/assets'
import { AppSelect } from '../../components/AppSelect'
import { useSaveCoordinator } from '../../stores/save-coordinator'
import { ensureCanvasSaved } from '../../canvas/flow-asset-actions'
import { markUndoPoint } from '../../canvas/history'
import {
  collaborationRevision,
  sameFlowAssetRef,
  useAgentCollaboration
} from '../../canvas/use-agent-collaboration'

import { ScopedInputProjection } from '../../canvas/ScopedInputProjection'
import {
  EMPTY_DISCUSSION_CHOICE,
  scopedDiscussionError,
  scopedDiscussionKey,
  scopedDiscussionPreflight,
  shouldRefreshDiscussion,
  type DiscussionPreflight
} from '../../canvas/scoped-discussion-view'
import { currentPendingDecision, resumeHumanDecision } from '../../canvas/resume-human-decision'
import { canSubmitDecision, editableCandidate, gatePayload, parseHumanEdit } from '../../canvas/human-gate-choices'

import { DeliveryVersions, StageSection, StageStatus } from '../../canvas/AgentWorkbenchSections'
import { agentDeliveryView, canDecideInWorkbench, canResumeInWorkbench,
  collaborationStatus, currentWorkbench, frozenAgentConfiguration, FROZEN_AGENT_CONFIGURATION } from '../../canvas/agent-workbench-view'
import { useNodePanelStore } from '../../stores/nodePanel'
import {
  clearCollaborationDraft, collaborationDraftScope, collaborationRefKey, setCollaborationEdit,
  useCollaborationDraft, writeCollaborationDraft, type CollaborationDraft, type CollaborationEdit
} from '../../canvas/collaboration-drafts'

const HANDOFF_LIMIT_BYTES = 4096
type CandidatePreview = {
  key: string
  state: 'loading' | 'ready' | 'error'
  text?: string
  editable?: { kind: 'text' | 'json'; body: string }
}

export function AgentCollaborationPanel({
  shape,
  editor,
  projectId
}: NodeSettingsProps): React.JSX.Element {
  const { load, reload, replaceView } = useAgentCollaboration(projectId, shape.id)
  const view = load.state === 'ready' ? load.view : null
  const workbench = currentWorkbench(view)
  const status = collaborationStatus(view, load.state)
  const missingScope = Boolean(view?.workbench && (!workbench || workbench.phase === 'stale'))
  const needsRecheck = ['blocked', 'external-unknown', 'stale', 'unavailable'].includes(status.phase)
  const scopedDiscussion = Boolean(view?.discussionContext || view?.effectiveInputs ||
    (workbench && workbench.inputs.state !== 'legacy'))
  const visibleCandidates = view?.workbench ? workbench?.candidateRefs ?? [] : view?.candidates ?? []
  const delivery = agentDeliveryView(view)
  const scopeKey = scopedDiscussion ? scopedDiscussionKey(projectId, shape.id, view) : ''
  const [blockedDiscussionKey, setBlockedDiscussionKey] = useState('')
  const draftScope = collaborationDraftScope(projectId, shape.id, view)
  const draft = useCollaborationDraft(editor, draftScope)
  const patchDraft = (change: Partial<CollaborationDraft>): void =>
    writeCollaborationDraft(editor, draftScope, (previous) => ({ ...previous, ...change }))
  const { text, handoffNote, output, inputs } = draft
  const goal = draft.goal ?? shape.props.text
  const [materialVersions, setMaterialVersions] = useState<{
    projectId: string
    view: FlowAgentCollaborationView
    versions: FlowAssetSummary[]
    error: boolean
  }>()
  const currentMaterials =
    materialVersions?.view === view && materialVersions.projectId === projectId ? materialVersions : undefined
  const versions = currentMaterials?.versions ?? []
  const versionsError = currentMaterials?.error ?? false
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [feedbackArea, setFeedbackArea] = useState<'discussion' | 'delivery' | 'other'>('other')
  const errorNotice = useRef<HTMLParagraphElement>(null)
  const candidateSection = useRef<HTMLHeadingElement>(null)
  const deliverySection = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (error) errorNotice.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error, feedbackArea])
  const [preview, setPreview] = useState<CandidatePreview>()
  const gate = view?.task.humanGate
  const decisionPending = canResumeInWorkbench(view) ? currentPendingDecision(view?.task) : undefined
  const candidate = visibleCandidates.find((ref) =>
    ref.versionId === output && collaborationRefKey(ref) === draft.outputKey
  )
  const candidateNumber = [...new Set(visibleCandidates.map((ref) => ref.versionId))].indexOf(output) + 1
  const revision = view ? collaborationRevision(view) : ''
  // A note advances the view revision, not the immutable candidate or the wait.
  const candidateKey = JSON.stringify([draftScope,
    candidate ? collaborationRefKey(candidate) : gate?.proposalRefs.map(collaborationRefKey) ?? [],
    output
  ])
  const shownPreview = preview?.key === candidateKey ? preview : undefined
  const editing = gate && candidate ? draft.edits[candidateKey] : undefined
  const setEdit = (value?: CollaborationEdit): void => writeCollaborationDraft(
    editor, draftScope, (previous) => setCollaborationEdit(previous, candidateKey, value)
  )
  const parsedEdit = editing ? parseHumanEdit(editing.kind, editing.body) : undefined
  const editedOutput = parsedEdit && 'value' in parsedEdit ? parsedEdit.value : undefined
  const adoptionDecision = editing ? 'edit' : 'approve'
  const [proposalPreview, setProposalPreview] = useState<{ key: string; state: 'loading' | 'ready' | 'error'; outputs: string[] }>()
  const shownProposal = proposalPreview?.key === candidateKey ? proposalPreview : undefined
  const gateCanAdopt = !gate || (canSubmitDecision(gate, adoptionDecision, candidate, editedOutput) &&
    (candidate ? shownPreview?.state === 'ready' : shownProposal?.state === 'ready'))
  const previewRequest = useRef(0)
  const previewOwner = useRef('')
  const actionOwner = useRef<{ revision: string; candidateKey: string } | null>(null)
  const writing = useRef(false)
  useLayoutEffect(() => {
    previewOwner.current = candidateKey
    return () => { previewOwner.current = ''; previewRequest.current++ }
  }, [candidateKey])
  useLayoutEffect(() => {
    actionOwner.current = { revision, candidateKey }
    return () => { actionOwner.current = null }
  }, [revision, candidateKey, scopeKey])
  const noteBytes = new TextEncoder().encode(handoffNote.trim()).length
  const noteOverLimit = noteBytes > HANDOFF_LIMIT_BYTES
  const selectionUnavailable = Boolean(output && !candidate)
  const previewUnconfirmed =
    shownPreview?.state === 'loading' || shownPreview?.state === 'error'

  useEffect(() => {
    if (!view || scopedDiscussion || missingScope) return
    let disposed = false
    const unique = new Map(
      view.inputs.map((ref) => [JSON.stringify([ref.sourceNodeId, ref.sourcePortId]), ref])
    )
    void Promise.allSettled(
      [...unique.values()].map((ref) =>
        window.api.listFlowAssets({
          projectId,
          nodeId: ref.sourceNodeId,
          portId: ref.sourcePortId
        })
      )
    ).then((summaries) => {
      if (disposed) return
      setMaterialVersions({
        projectId,
        view,
        versions: summaries.flatMap((r) =>
          r.status === 'fulfilled' && r.value.ok ? r.value.data : []
        ),
        error: summaries.some((r) => r.status === 'rejected' || !r.value.ok)
      })
    })
    return () => {
      disposed = true
    }
  }, [projectId, view, scopedDiscussion, missingScope])

  const readCandidate = async (): Promise<void> => {
    if (!candidate) return
    const request = ++previewRequest.current
    const apply = (change: CandidatePreview): void => {
      if (previewRequest.current === request && previewOwner.current === candidateKey)
        setPreview(change)
    }
    apply({ key: candidateKey, state: 'loading' })
    try {
      const reply = await window.api.readFlowAsset({ projectId, versionId: candidate.versionId })
      if (!reply.ok || !reply.data?.ref || !sameFlowAssetRef(reply.data.ref, candidate)) {
        apply({ key: candidateKey, state: 'error' })
        return
      }
      const value = reply.data.value
      const summary =
        value.kind === 'video' || value.kind === 'image' || value.kind === 'audio'
          ? '媒体成果已保存，可通过成果节点预览'
          : value.kind === 'json'
            ? JSON.stringify(value.data, null, 2)
            : value.text
      apply({ key: candidateKey, state: 'ready', text: summary, editable: editableCandidate(value) })
    } catch {
      apply({ key: candidateKey, state: 'error' })
    }
  }
  const readProposal = async (): Promise<void> => {
    if (!gate || candidate || !gate.proposalRefs.length) return
    const request = ++previewRequest.current
    const apply = (state: 'loading' | 'ready' | 'error', outputs: string[] = []): void => {
      if (previewRequest.current === request && previewOwner.current === candidateKey)
        setProposalPreview({ key: candidateKey, state, outputs })
    }
    apply('loading')
    try {
      const outputs: string[] = []
      for (const ref of gate.proposalRefs) {
        const reply = await window.api.readFlowAsset({ projectId, versionId: ref.versionId })
        if (previewRequest.current !== request || previewOwner.current !== candidateKey) return
        if (!reply.ok || !reply.data?.ref || !sameFlowAssetRef(reply.data.ref, ref)) { apply('error'); return }
        const value = reply.data.value
        const text = editableCandidate(value)?.body ?? (value.kind === 'markdown' ? value.text : '媒体成果已保存，可通过成果节点预览')
        outputs.push(text)
      }
      apply('ready', outputs)
    } catch { apply('error') }
  }
  const ready = Boolean(draftScope && !busy && canDecideInWorkbench(view))
  const chooseReply = Boolean(ready && gate?.allowed.includes('respond') && !editing &&
    (!gate.allowed.includes('approve') || (!candidate && !gate.proposalRefs.length)))
  const canRevise = !missingScope && !scopedDiscussion &&
    (ready || (!busy && view?.task.state === 'blocked' && view.task.code === 'HUMAN_REJECTED'))
  const preflight: DiscussionPreflight = scopedDiscussion
    ? scopedDiscussionPreflight(view, EMPTY_DISCUSSION_CHOICE, text)
    : { additionalBytes: 0 }
  const blockedScopedDiscussion = scopedDiscussion && blockedDiscussionKey === scopeKey
  const refreshDiscussion = (): void => {
    setBlockedDiscussionKey('')
    setError('')
    void reload()
  }
  const action = async (
    kind: FlowAgentCollaboration['action'],
    accepted?: boolean,
    response?: 'reject' | 'respond'
  ): Promise<void> => {
    if (!view || !draftScope || missingScope || writing.current ||
        (kind === 'submit' && !ready) || (kind === 'revise' && !canRevise)) return
    const boundedDiscussion = scopedDiscussion && kind === 'discuss'
    if (boundedDiscussion && (!ready || preflight.issue || blockedScopedDiscussion)) return
    if (kind === 'submit' && gate && !accepted && !canSubmitDecision(gate, response ?? 'reject')) return
    if (kind === 'submit' && accepted && (selectionUnavailable || previewUnconfirmed || noteOverLimit || !gateCanAdopt))
      return
    writing.current = true
    const scope = actionOwner.current
    setBusy(true)
    setError('')
    setFeedbackArea(kind === 'discuss' || kind === 'note' ? 'discussion' : kind === 'submit' ? 'delivery' : 'other')
    try {
      if (kind === 'revise') {
        markUndoPoint(editor, '采用 Agent 新要求')
        editor.updateShape({ id: shape.id, type: 'node-card', props: { text: goal } })
      }
      await ensureCanvasSaved(projectId)
      if (!scope || scope !== actionOwner.current) return
      const result = await window.api.cooperateFlowAgent({
        projectId,
        nodeId: shape.id,
        taskId: view.task.taskId,
        waitRevision: view.task.waitRevision,
        revision: view.revision,
        eventId: crypto.randomUUID(),
        action: kind,
        text: kind === 'revise' ? goal : text,
        ...(kind === 'submit'
          ? {
              ...(gate ? gatePayload(gate, accepted ? adoptionDecision : response ?? 'reject', candidate, editedOutput)
                : { accepted, selectedOutputs: candidate ? [candidate] : [] }),
              ...(accepted && handoffNote.trim() ? { handoffNote: handoffNote.trim() } : {})
            }
          : {}),
        ...(kind === 'revise'
          ? {
              selectedInputs: versions
                .filter((version) => Object.values(inputs).includes(version.ref.versionId))
                .map((version) => version.ref)
            }
          : {})
      })
      if (!result.ok) {
        if (scope === actionOwner.current) {
          if (boundedDiscussion) {
            setError(scopedDiscussionError(result.error.code))
            if (shouldRefreshDiscussion(result.error.code)) setBlockedDiscussionKey(scopeKey)
          } else setError(result.error.message)
        }
        return
      }
      const current = editor.getShape(shape.id)
      // The existing bridge records the real result; do not write it into another canvas.
      if (!current || useSaveCoordinator.getState().deps?.projectId !== projectId) return
      const isDiscussion = kind === 'discuss' || kind === 'note'
      if (isDiscussion) {
        writeCollaborationDraft(editor, draftScope, (current) =>
          current.text === text ? { ...current, text: '' } : current)
      } else if (kind === 'revise' || (kind === 'submit' && response !== 'respond')) {
        clearCollaborationDraft(editor, draftScope)
      }
      if (scope === actionOwner.current) replaceView(result.data)
      if (scopedDiscussion && isDiscussion) return
      window.dispatchEvent(
        new CustomEvent('canvas-agent-task-updated', {
          detail: { projectId, nodeId: shape.id, task: result.data.task }
        })
      )
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        meta: { ...current?.meta, agentTask: JSON.stringify(result.data.task) }
      })
      await ensureCanvasSaved(projectId)
    } catch {
      if (scope === actionOwner.current) {
        if (boundedDiscussion) setBlockedDiscussionKey(scopeKey)
        setError('操作未确认，请重新打开协作记录核对，勿重复执行。')
      }
    } finally {
      writing.current = false
      if (actionOwner.current) setBusy(false)
    }
  }
  const continueDecision = async (): Promise<void> => {
    if (!decisionPending || !draftScope || writing.current) return
    const scope = actionOwner.current
    writing.current = true
    setBusy(true)
    setError('')
    setFeedbackArea('delivery')
    try {
      const result = await resumeHumanDecision(editor, projectId, [], shape.id, decisionPending,
        () => scope !== null && scope === actionOwner.current)
      if (scope === actionOwner.current) {
        if (result.status !== 'done' && !result.waiting) setError(result.reason ?? '继续未确认')
        void reload()
      }
    } catch {
      if (scope === actionOwner.current) setError('继续未确认，请核对本轮决定。')
    } finally {
      writing.current = false
      setBusy(false)
    }
  }
  const feedback = error ? <p role="alert" ref={errorNotice}>{error}</p> : null
  const uniqueInputs = [
    ...new Map(
      view?.inputs.map((ref) => [JSON.stringify([ref.sourceNodeId, ref.sourcePortId]), ref])
    ).values()
  ]
  return (
    <section className="agent-flow-settings agent-collaboration" aria-label="Agent 节点协作">
      {!view ? (
        load.state === 'loading' ? (
          <p role="status">正在读取协作记录…</p>
        ) : load.state === 'error' ? (
          <div className="contract-section">
            <p role="alert">未能读取协作记录：{load.message}</p>
            <button type="button" onClick={() => void reload()}>重试读取</button>
          </div>
        ) : (
          <p>{shape.props.nodeType === 'state-machine'
            ? '状态机不需要开启人机协作。提交卡片上的事件后，可到「运行」查看结果。'
            : shape.props.nodeType === 'ai-review'
              ? '暂无关联的复审待办。可打开「流程」查看审核和返工进度。'
              : '暂无任务。可从 Agent 卡片启动协作任务，再回来查看本轮协作。'}</p>
        )
      ) : (
        <>
          <div className="agent-collaboration-summary">
            <StageStatus status={status} className="agent-collaboration-current" />
            {(ready || decisionPending) && (
              <button type="button" className="agent-collaboration-jump" onClick={() => {
                const section = decisionPending ? deliverySection.current : candidateSection.current
                section?.focus({ preventScroll: true })
                section?.scrollIntoView?.({ block: 'start' })
              }}>{decisionPending ? '前往交付' : '核对候选与交付'}</button>
            )}
          </div>
          {(editing || handoffNote) && <p className="contract-settings-hint" role="status">
            改稿和交接说明保留在本次画布会话，尚未正式交付。
          </p>}
          {frozenAgentConfiguration(view.task) && <p className="contract-settings-hint" data-agent-config-frozen role="status">{FROZEN_AGENT_CONFIGURATION}</p>}
          <StageSection kind="inputs" title="本步最小必要输入" className="agent-collaboration-block">
            <h3>本步输入 {scopedDiscussion ? '· 已固定范围' : ''}</h3>
            {!missingScope && <p>当前目标：{view.goal}</p>}
            {missingScope ? <p role="alert">输入不属于当前任务，请重新读取。</p>
              : scopedDiscussion ? <ScopedInputProjection view={view} scopedDeclared />
              : <p>旧版任务未记录固定字段或消息预算。</p>}
          </StageSection>
          <section className="agent-collaboration-block" aria-label="讨论与笔记">
            <h3>讨论与笔记 · 不交付</h3>
          {view.messages.map((message) => (
            <div className="contract-section" key={message.eventId}>
              <p>
                {message.kind === 'submit'
                  ? '人工意见'
                  : message.kind === 'revise'
                    ? '新要求'
                    : message.kind === 'note' ? '笔记（未发送）' : '讨论'}
                {message.actor && ` · ${message.actor.kind === 'user'
                  ? message.actor.roleId === 'owner' ? '我' : message.actor.roleId
                  : `外部 Agent · ${message.actor.clientId}`}`}
                ：{message.text}
              </p>
              {message.handoffNote && <p>交接说明 · {message.handoffNote}</p>}
              {message.reply && <p>AI 回复（未交付）：{message.reply}</p>}
            </div>
          ))}
          <label>
            讨论或反馈
            <textarea
              aria-label="讨论或反馈"
              maxLength={4096}
              disabled={busy || missingScope || !draftScope}
              value={text}
              onChange={(event) => patchDraft({ text: event.target.value })}
            />
          </label>
          {scopedDiscussion && (
            <p className="contract-settings-hint">
              此处只发送本条消息、当前目标与本轮已授权输入。不附带工作稿或历史；需要选择附带材料时，请在环节工作台发送。
            </p>
          )}
          {scopedDiscussion && ready && preflight.issue && <p role="status">{preflight.issue}</p>}
          {scopedDiscussion && (blockedScopedDiscussion || (ready && view.discussionContext?.state !== 'ready')) && (
            <button type="button" disabled={busy} onClick={refreshDiscussion}>
              重新读取发送范围
            </button>
          )}
          <button disabled={busy || missingScope || !text.trim()} onClick={() => void action('note')}>
            {scopedDiscussion ? '保存为笔记（不发送）' : '保存讨论'}
          </button>
          <button disabled={!ready || !text.trim() || Boolean(preflight.issue) || blockedScopedDiscussion} onClick={() => void action('discuss')}>
            {scopedDiscussion ? '发送给 AI' : '与 Agent 讨论'}
          </button>
          {feedbackArea === 'discussion' && feedback}
          </section>
          <StageSection kind="candidate" title="当前候选" className="agent-collaboration-block">
          <h3 ref={candidateSection} tabIndex={-1}>当前候选 · 未正式交付</h3>
          {!missingScope && view.workingDraft !== undefined && (
            <div className="contract-section">
              <p>{scopedDiscussion ? '当前工作稿（不会自动发送给 AI）：' : '旧版工作稿（讨论仍可围绕它进行）：'}</p>
              <pre className="agent-flow-output">{view.workingDraft}</pre>
            </div>
          )}
          {(!view.workbench || ready || decisionPending) && !missingScope && (
            <>
          <label>
            选择交付版本
            <AppSelect
              aria-label="选择交付版本"
              value={candidate ? output : ''}
              disabled={busy || Boolean(decisionPending)}
              onChange={(event) => {
                previewRequest.current++
                setPreview(undefined)
                setProposalPreview(undefined)
                const next = visibleCandidates.find((ref) => ref.versionId === event.target.value)
                patchDraft({ output: next?.versionId ?? '', outputKey: next ? collaborationRefKey(next) : '' })
              }}
            >
              <option value="">{gate ? '采用本轮固定提案' : '由 Agent 检查真实回执'}</option>
              {[...new Map(visibleCandidates.map((ref) => [ref.versionId, ref])).values()].map(
                (ref, index) => (
                  <option key={ref.versionId} value={ref.versionId}>
                    候选 {index + 1} ·{' '}
                    {editor.getShape<NodeCardShape>(ref.sourceNodeId as TLShapeId)?.props.title ??
                      '处理结果'}
                  </option>
                )
              )}
            </AppSelect>
          </label>
          <button
            type="button"
            disabled={!candidate || busy || Boolean(decisionPending) || shownPreview?.state === 'loading'}
            onClick={() => void readCandidate()}
          >
            查看所选版本
          </button>
          {candidate && <p>已选择候选 {candidateNumber}，尚未交付。</p>}
          {selectionUnavailable && (
            <p role="alert">原选版本已不在本轮候选中，请重新选择。</p>
          )}
          {shownPreview?.state === 'loading' && <p role="status">正在读取候选 {candidateNumber}…</p>}
          {shownPreview?.state === 'error' && (
            <p role="alert">候选 {candidateNumber} 读取失败，请重试或另选版本。</p>
          )}
          {editing && (
            <>
              <textarea aria-label="修改交付版本" value={editing.body} disabled={busy} onChange={(event) => setEdit({ ...editing, body: event.target.value })} />
              {shownPreview?.state !== 'ready' && <p role="status">已保留本轮改稿。交付前请重新查看所选版本。</p>}
              {parsedEdit && 'error' in parsedEdit && <p role="alert">{parsedEdit.error}</p>}
              <button type="button" disabled={busy} onClick={() => setEdit(undefined)}>取消改稿</button>
            </>
          )}
          {!editing && shownPreview?.state === 'ready' && (
            <>
              <pre>{shownPreview.text}</pre>
              {gate?.allowed.includes('edit') && shownPreview.editable && <button type="button" disabled={!ready}
                onClick={() => setEdit(shownPreview.editable)}>编辑后采用</button>}
            </>
          )}
          {gate && !candidate && !selectionUnavailable && (
            <>
              <p>本轮固定提案：{gate.proposalRefs.length} 项成果</p>
              {gate.proposalRefs.length > 0 && <button type="button" disabled={busy || shownProposal?.state === 'loading'}
                onClick={() => void readProposal()}>核对本轮提案</button>}
              {shownProposal?.state === 'loading' && <p role="status">读取固定提案…</p>}
              {shownProposal?.state === 'error' && <p role="alert">提案读取失败，请重试后再确认。</p>}
              {shownProposal?.state === 'ready' && shownProposal.outputs.map((text, index) => <pre key={index}>{text}</pre>)}
            </>
          )}
            </>
          )}
          {!visibleCandidates.length && !view.workingDraft && <p>本轮暂无候选。</p>}
          </StageSection>
          <StageSection kind="delivery" title="正式交付" className="agent-collaboration-block">
          <h3 ref={deliverySection} tabIndex={-1}>正式交付</h3>
          <DeliveryVersions delivery={delivery} />
          {ready && !chooseReply && (
            <>
          <label>
            交接说明（可选）
            <textarea
              value={handoffNote}
              onChange={(event) => patchDraft({ handoffNote: event.target.value })}
              maxLength={4096}
              disabled={busy}
              aria-describedby="collaboration-handoff-limit"
              aria-invalid={noteOverLimit}
            />
          </label>
          <p id="collaboration-handoff-limit" role={noteOverLimit ? 'alert' : undefined}>
            {noteBytes} / {HANDOFF_LIMIT_BYTES} 字节
            {noteOverLimit && '，请缩短交接说明后再提交。'}
          </p>
            </>
          )}
          {decisionPending ? (
            <button className="agent-flow-accept" data-agent-primary="continue" disabled={busy} onClick={() => void continueDecision()}>
              {decisionPending.coordinatorNodeId ? '继续所属流程' : '继续当前任务'}
            </button>
          ) : needsRecheck ? (
            <button type="button" className="agent-flow-accept" data-agent-primary="recheck" disabled={busy} onClick={refreshDiscussion}>
              重新读取任务
            </button>
          ) : ready ? chooseReply ? (
            <button type="button" className="agent-flow-accept" data-agent-primary="respond" disabled={!text.trim()}
              onClick={() => void action('submit', false, 'respond')}>回复（不采用）</button>
          ) : (
            <button
              className="agent-flow-accept"
              data-agent-primary={editing ? 'edit' : 'approve'}
              disabled={selectionUnavailable || previewUnconfirmed || noteOverLimit || !gateCanAdopt}
              onClick={() => void action('submit', true)}
            >
              {editing ? '确认修改并交付' : gate ? '确认采用并交付' : '提交意见与选择'}
            </button>
          ) : null}
          {ready && (!gate || gate.allowed.includes('reject')) && (
            <button className="agent-flow-decline" disabled={!gate && selectionUnavailable} onClick={() => void action('submit', false, 'reject')}>
              提交拒绝意见
            </button>
          )}
          {ready && !chooseReply && gate?.allowed.includes('respond') && <button type="button" disabled={!text.trim()} onClick={() => void action('submit', false, 'respond')}>回复（不采用）</button>}
          {workbench?.declarations.length ? <details><summary>交付要求</summary>
            {workbench.declarations.map((item) => <p key={item.portId}>{item.portId} · {item.kind} · {item.minCount}–{item.maxCount} 项{item.schemaRef ? ` · ${item.schemaRef.id}@${item.schemaRef.version}` : ''}</p>)}
          </details> : null}
          {feedbackArea === 'delivery' && feedback}
          </StageSection>
          {scopedDiscussion ? (
            <button type="button" onClick={() => useNodePanelStore.getState().open('stage-studio', shape.id, 'collaboration')}>
              打开环节工作台
            </button>
          ) : !missingScope && (
            <details className="agent-collaboration-block">
              <summary>旧版任务：新要求与材料</summary>
          <label>
            新目标
            <textarea
              aria-label="新目标"
              maxLength={4096}
              value={goal}
              onChange={(event) => patchDraft({ goal: event.target.value })}
            />
          </label>
          {versionsError && <p role="alert">部分材料版本暂未读到，可继续使用当前已保存材料。</p>}
          {uniqueInputs.map((ref) => {
            const key = JSON.stringify([ref.sourceNodeId, ref.sourcePortId])
            return (
              <label key={key}>
                材料版本 ·{' '}
                {editor.getShape<NodeCardShape>(ref.sourceNodeId as TLShapeId)?.props.title ??
                  '输入材料'}
                <AppSelect
                  aria-label={`材料版本 ${ref.sourceNodeId}`}
                  value={inputs[key] ?? ''}
                  onChange={(event) => patchDraft({ inputs: { ...inputs, [key]: event.target.value } })}
                >
                  <option value="">采用当前已保存材料</option>
                  {versions
                    .filter(
                      (version) =>
                        version.ref.sourceNodeId === ref.sourceNodeId &&
                        version.ref.sourcePortId === ref.sourcePortId
                    )
                    .map((version) => (
                      <option key={version.ref.versionId} value={version.ref.versionId}>
                        版本 {version.ordinal}
                      </option>
                    ))}
                </AppSelect>
              </label>
            )
          })}
          <button disabled={!canRevise || !goal.trim()} onClick={() => void action('revise')}>采用为新要求</button>
          </details>
          )}
        </>
      )}
      {feedbackArea === 'other' && feedback}
    </section>
  )
}
