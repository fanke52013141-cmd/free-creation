import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createShapeId, useValue, type Editor, type TLShapeId } from 'tldraw'
import type { FlowAgentCollaboration, FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'
import { humanTaskOwner, isDraftOnly, prepareHumanTaskAction } from './human-task-action'
import { readHumanTaskDraft, readHumanTaskViewState } from '@shared/agent-flow/human-task-view'
import {
  HumanTaskNodeConfigSchema,
  HumanTaskInstanceSchema,
  ReviewDecisionSchema,
  type HumanTaskNodeConfig,
  type HumanTaskInstance,
  type HumanTaskValue
} from '@shared/agent-flow/node-contracts'
import { Icon } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { ModalShell } from '../components/ModalShell'
import { humanDeliveryText, pendingHumanDelivery } from './human-delivery'
import { useNodePanelStore } from '../stores/nodePanel'
import { useConfirmStore } from '../stores/confirm'
import { useSaveCoordinator } from '../stores/save-coordinator'
import { useGatewayStore } from '../stores/gateway'
import { useMediaStore } from '../stores/media'
import { toast } from '../stores/toast'
import { getNodeType, mediaUrl } from '../nodes/registry'
import { projectNodeOutputs, type NodeValue } from '../nodes/nodeValues'
import { runNodeManually } from '../engine/executor'
import { ensureCanvasSaved } from './flow-asset-actions'
import { deriveGraph } from './graph'
import { markUndoPoint } from './history'
import {
  archiveAndClearDownstreamCanvasNodes,
  collectDownstreamNodeIds,
  readArchivedDeliveries,
  restoreArchivedDelivery
} from './flow-rework-reset'
import type { NodeCardShape } from './NodeCardShape'
import {
  collaborationRevision,
  sameFlowAssetRef,
  useAgentCollaboration
} from './use-agent-collaboration'

import { ScopedInputProjection } from './ScopedInputProjection'
import { scopedInputView } from './scoped-input-view'
import { ScopedDiscussionControls, type ScopedDiscussionProblem } from './ScopedDiscussionControls'
import {
  EMPTY_DISCUSSION_CHOICE,
  scopedDiscussionError,
  scopedDiscussionKey,
  scopedDiscussionPreflight,
  shouldRefreshDiscussion,
  type DiscussionChoice,
  type DiscussionPreflight
} from './scoped-discussion-view'
import { currentPendingDecision, resumeHumanDecision } from './resume-human-decision'
import { canSubmitDecision, editableCandidate, gatePayload, parseHumanEdit } from './human-gate-choices'

type CandidatePreview = { status: 'loading' | 'error' } | { status: 'ready'; value: NodeValue }
import './agent-stage-studio.css'

interface AgentStageStudioProps {
  editor: Editor
  projectId: string
  shapeId: TLShapeId
  onClose: () => void
}

type StageMode = 'human' | 'collab' | 'ai' | 'review'

function detectStageMode(shape: NodeCardShape): StageMode {
  if (shape.props.nodeType === 'human-task') return 'human'
  if (shape.props.nodeType === 'ai-review') return 'review'
  if (shape.props.nodeType === 'agent') {
    try {
      const cfg = JSON.parse(shape.props.config || '{}') as { interactionMode?: string }
      if (cfg.interactionMode === 'collaborative') return 'collab'
    } catch {
      /* ignore */
    }
    return 'ai'
  }
  return 'ai'
}

function modeMeta(mode: StageMode): { label: string; tone: string } {
  if (mode === 'human') return { label: '人工', tone: 'is-human' }
  if (mode === 'collab') return { label: '人机协同', tone: 'is-collab' }
  if (mode === 'review') return { label: '审核', tone: 'is-review' }
  return { label: 'AI', tone: 'is-ai' }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function estimateNodeValueBytes(val: NodeValue | undefined): number {
  if (!val) return 0
  if (val.kind === 'text' || val.kind === 'markdown') return new TextEncoder().encode(val.text).byteLength
  if (val.kind === 'json' || val.kind === 'camera') {
    return new TextEncoder().encode(JSON.stringify(val.data)).byteLength
  }
  return 256
}

function parseHumanConfig(shape: NodeCardShape): HumanTaskNodeConfig {
  try {
    const parsed = HumanTaskNodeConfigSchema.safeParse(JSON.parse(shape.props.config || '{}'))
    if (parsed.success) return parsed.data
  } catch {
    /* ignore */
  }
  return { schemaVersion: 1, outputType: 'text', instructions: '' }
}

function parseHumanInstance(shape: NodeCardShape): HumanTaskInstance | null {
  const raw = (shape.meta as Record<string, unknown> | undefined)?.humanTask
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = HumanTaskInstanceSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function findCoordinatorForNode(editor: Editor, nodeId: string): string | null {
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'node-card') continue
    const card = shape as NodeCardShape
    if (card.props.nodeType !== 'agent') continue
    try {
      const cfg = JSON.parse(card.props.config || '{}') as {
        role?: string
        allowedNodeIds?: string[]
        stages?: Array<{ nodeId?: string }>
      }
      if (cfg.role !== 'coordinator') continue
      if (
        cfg.allowedNodeIds?.includes(nodeId) ||
        cfg.stages?.some((stage) => stage.nodeId === nodeId)
      ) {
        return card.id
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

/** 通用多模态产物渲染器：文本 / JSON / 图片 / 视频 / 音频 / 文件统一原生预览。 */
function MultimodalValueView({
  value,
  compact = false
}: {
  value: NodeValue
  compact?: boolean
}): React.JSX.Element {
  const mediaById = useMediaStore((s) => s.assets)
  if (value.kind === 'image') {
    const rel = value.mediaPath || mediaById.find((a) => a.id === value.mediaId)?.path
    return rel ? (
      <img
        className={`ass-media-img${compact ? ' is-compact' : ''}`}
        src={mediaUrl(rel)}
        alt="图片产物"
      />
    ) : (
      <div className="ass-media-placeholder">图片 · {value.mediaId || '未生成'}</div>
    )
  }
  if (value.kind === 'video') {
    const rel = value.mediaPath || mediaById.find((a) => a.id === value.mediaId)?.path
    return rel ? (
      <video
        className={`ass-media-video${compact ? ' is-compact' : ''}`}
        src={mediaUrl(rel)}
        controls
        preload="metadata"
      />
    ) : (
      <div className="ass-media-placeholder">视频 · {value.mediaId || '未生成'}</div>
    )
  }
  if (value.kind === 'audio') {
    const rel = value.mediaPath || mediaById.find((a) => a.id === value.mediaId)?.path
    return rel ? (
      <audio className="ass-media-audio" src={mediaUrl(rel)} controls preload="metadata" />
    ) : (
      <div className="ass-media-placeholder">音频 · {value.mediaId || '未生成'}</div>
    )
  }
  if (value.kind === 'json' || value.kind === 'camera') {
    return (
      <pre className={`ass-code-block${compact ? ' is-compact' : ''}`}>
        {JSON.stringify(value.data, null, 2)}
      </pre>
    )
  }
  if (value.kind === 'text' || value.kind === 'markdown') {
    return <pre className={`ass-text-block${compact ? ' is-compact' : ''}`}>{value.text}</pre>
  }
  return <div className="ass-media-placeholder">{value.mime || value.kind}</div>
}

const studioDrafts = new WeakMap<Editor, Map<string, string>>()

function useStageDraft(editor: Editor, key: string, initial = ''): readonly [string, Dispatch<SetStateAction<string>>] {
  const [owner, setOwner] = useState({ editor, key })
  const [value, setValue] = useState(() => studioDrafts.get(editor)?.get(key) ?? initial)
  if (owner.editor !== editor || owner.key !== key) {
    setOwner({ editor, key })
    setValue(studioDrafts.get(editor)?.get(key) ?? initial)
  }
  useEffect(() => {
    let drafts = studioDrafts.get(editor)
    if (!drafts) {
      drafts = new Map<string, string>()
      studioDrafts.set(editor, drafts)
    }
    if (value) drafts.set(key, value)
    else drafts.delete(key)
  }, [editor, key, value])
  return [value, setValue] as const
}

export function AgentStageStudio({
  editor,
  projectId,
  shapeId,
  onClose
}: AgentStageStudioProps): React.JSX.Element | null {
  const shape = useValue(
    'stage-studio-shape',
    () => {
      const current = editor.getShape<NodeCardShape>(shapeId)
      return current?.type === 'node-card' ? current : null
    },
    [editor, shapeId]
  )

  const stageList = useValue(
    'stage-studio-siblings',
    () => {
      const nodes: NodeCardShape[] = []
      for (const s of editor.getCurrentPageShapes()) {
        if (s.type !== 'node-card') continue
        const card = s as NodeCardShape
        if (['agent', 'human-task', 'ai-review'].includes(card.props.nodeType)) {
          try {
            if (
              card.props.nodeType === 'agent' &&
              (JSON.parse(card.props.config || '{}') as { role?: string }).role === 'coordinator'
            ) {
              continue
            }
          } catch {
            /* ignore */
          }
          nodes.push(card)
        }
      }
      const owner = findCoordinatorForNode(editor, shapeId)
      return owner ? nodes.filter(node => findCoordinatorForNode(editor, node.id) === owner) : nodes
    },
    [editor, shapeId]
  )

  const scopedDeclared = useValue('stage-studio-scoped-declaration', () =>
    shape?.props.nodeType === 'agent' && editor.getCurrentPageShapes().some((candidate) => {
      if (candidate.type !== 'node-card') return false
      const card = candidate as NodeCardShape
      if (card.props.nodeType !== 'agent') return false
      try {
        const cfg = JSON.parse(card.props.config || '{}')
        return cfg.role === 'coordinator' && cfg.graph?.inputProtocol === 'scoped-v2' &&
          cfg.graph.nodes?.some((stage: { nodeId: string }) => stage.nodeId === shapeId)
      } catch { return false }
    }), [editor, shapeId, shape?.props.nodeType])
  const ownerId = useValue('stage-human-owner', () =>
    shape?.props.nodeType === 'human-task' ? humanTaskOwner(editor, shapeId) : undefined,
    [editor, shapeId, shape?.props.nodeType])
  const upstreamItems = useValue(
    'stage-studio-upstreams',
    () => {
      const current = editor.getShape<NodeCardShape>(shapeId)
      if (current?.props.nodeType === 'human-task') {
        const instance = parseHumanInstance(current)
        if (ownerId || instance?.binding) {
          return readHumanTaskViewState(current.meta?.humanTaskView, instance).entries
            .map((entry, index) => ({...entry, nodeId: 'input:' + index, nodeType: entry.value.kind}))
        }
      }
      if (scopedDeclared) return []
      const graph = deriveGraph(editor)
      const incoming = graph.edges.filter((edge) => edge.to.nodeId === shapeId)
      const seen = new Set<string>()
      const items: Array<{ nodeId: string; title: string; nodeType: string; value?: NodeValue }> = []
      for (const edge of incoming) {
        if (seen.has(edge.from.nodeId)) continue
        seen.add(edge.from.nodeId)
        const src = editor.getShape<NodeCardShape>(edge.from.nodeId as TLShapeId)
        if (!src || src.type !== 'node-card') continue
        const projected = projectNodeOutputs(src)
        const val = projected[edge.from.portId] ?? Object.values(projected)[0]
        items.push({
          nodeId: src.id,
          title: src.props.title || getNodeType(src.props.nodeType)?.label || '节点',
          nodeType: src.props.nodeType,
          value: val
        })
      }
      return items
    },
    [editor, shapeId, scopedDeclared, ownerId]
  )

  const isHuman = shape?.props.nodeType === 'human-task'
  const humanCfg = isHuman ? parseHumanConfig(shape) : null
  const humanInst = isHuman ? parseHumanInstance(shape) : null
  const deliveryType = humanCfg?.outputType
  const deliveryRevision = humanInst?.revision ?? 1
  const draftOnly = isDraftOnly(ownerId, humanInst)
  const managed = Boolean(ownerId || humanInst?.binding)
  const pending = isHuman && !draftOnly ? pendingHumanDelivery(shape.meta, deliveryRevision) : null
  const savedDraft = isHuman ? readHumanTaskDraft(shape.meta?.humanTaskDraft) : undefined
  const canvasPickableNodes = useValue(
    'stage-studio-pickable-nodes',
    () => {
      const list: Array<{ id: string; title: string; value: NodeValue }> = []
      if (!deliveryType || pending || managed) return list
      for (const s of editor.getCurrentPageShapes()) {
        if (s.type !== 'node-card' || s.id === shapeId) continue
        const card = s as NodeCardShape
        const projected = projectNodeOutputs(card)
        const first = Object.values(projected).find((v) => {
          if (!v) return false
          if (deliveryType === 'text') return v.kind === 'text' || v.kind === 'markdown'
          if (deliveryType === 'json') return v.kind === 'json' || v.kind === 'camera'
          return v.kind === deliveryType && Boolean(v.mediaId)
        })
        if (first) list.push({ id: card.id, title: card.props.title || card.props.nodeType, value: first })
      }
      return list
    },
    [editor, shapeId, deliveryType, pending?.submissionId, managed]
  )

  const isCollab = Boolean(shape && detectStageMode(shape) === 'collab')
  const { load: collabLoad, reload: loadCollab, replaceView } = useAgentCollaboration(
    projectId, shapeId, isCollab || Boolean(scopedDeclared && shape?.props.nodeType === 'agent')
  )
  const collabView = collabLoad.state === 'ready' ? collabLoad.view : null
  const revision = collabView ? collaborationRevision(collabView) : ''
  const [candidatePreviews, setCandidatePreviews] = useState<{
    view: FlowAgentCollaborationView
    entries: Record<string, CandidatePreview>
  }>()
  const gate = collabView?.task.humanGate
  const decisionPending = currentPendingDecision(collabView?.task)
  const draftKey = JSON.stringify([projectId, shapeId, gate?.taskId, gate?.gateId])
  const [selectedCandidateId, setSelectedCandidateId] = useStageDraft(editor, draftKey + '/selectedCandidateId')
  // The host view identifies a frozen scoped task. Older unscoped tasks
  // keep their existing composer, even if a new graph was subsequently drafted.
  const scopedDiscussion = Boolean(
    collabView?.discussionContext || collabView?.effectiveInputs || (!collabView && scopedDeclared)
  )
  const discussionTaskKey = scopedDiscussion
    ? JSON.stringify([projectId, shapeId, collabView?.task.taskId]) + '/scopedDiscussion'
    : draftKey + '/chatInput'
  const [chatInput, setChatInput] = useStageDraft(editor, discussionTaskKey)
  const contextKey = scopedDiscussion ? scopedDiscussionKey(projectId, shapeId, collabView) : ''
  const [discussionDraft, setDiscussionDraft] = useState({
    key: contextKey,
    choice: EMPTY_DISCUSSION_CHOICE
  })
  const [discussionProblem, setDiscussionProblem] = useState<{
    key: string
    problem: ScopedDiscussionProblem
  }>()
  if (discussionDraft.key !== contextKey)
    setDiscussionDraft({ key: contextKey, choice: EMPTY_DISCUSSION_CHOICE })
  const discussionChoice = discussionDraft.key === contextKey
    ? discussionDraft.choice
    : EMPTY_DISCUSSION_CHOICE
  const currentDiscussionProblem = discussionProblem?.key === contextKey
    ? discussionProblem.problem
    : undefined
  const clearRetryableDiscussionProblem = (): void => {
    if (currentDiscussionProblem && !currentDiscussionProblem.refreshRequired)
      setDiscussionProblem(undefined)
  }
  const changeDiscussionChoice = (choice: DiscussionChoice): void => {
    setDiscussionDraft({ key: contextKey, choice })
    clearRetryableDiscussionProblem()
  }
  const [outputDraft, setOutputDraft] = useStageDraft(editor, draftKey + '/outputDraft')
  const [editCandidateId, setEditCandidateId] = useStageDraft(editor, draftKey + '/editCandidateId')
  const [draftSource, setDraftSource] = useState<FlowAgentCollaborationView | null>(null)
  if (draftSource !== collabView) {
    setDraftSource(collabView)
    if (!outputDraft && collabView?.workingDraft !== undefined)
      setOutputDraft(collabView.workingDraft)
  }
  const humanKey = JSON.stringify([projectId, shapeId, deliveryType, deliveryRevision, humanInst?.binding])
  const draftedMediaId = (savedDraft?.kind === 'image' || savedDraft?.kind === 'video') &&
    savedDraft.kind === deliveryType ? savedDraft.mediaId : ''
  const draftedMediaPath = useMediaStore((state) =>
    draftedMediaId ? state.assets.find((item) => item.id === draftedMediaId)?.path ?? '' : '')
  const [typedDraft, setHumanDraft] = useStageDraft(editor, humanKey + '/humanDraft', savedDraft?.kind === deliveryType ? humanDeliveryText(savedDraft) : '')
  const humanDraft = pending ? humanDeliveryText(pending.value) : typedDraft
  const [humanMediaId, setHumanMediaId] = useStageDraft(editor, humanKey + '/humanMediaId', draftedMediaId)
  const [humanMediaPath, setHumanMediaPath] = useStageDraft(editor, humanKey + '/humanMediaPath', draftedMediaPath)
  const [busy, setBusy] = useState(false)
  const composerRef = useRef<HTMLInputElement>(null)
  const [showHistory, setShowHistory] = useState(false)

  const collaborationScopeKey = JSON.stringify([projectId, shapeId, collabLoad.state, revision, contextKey])
  const previewOwner = useRef<{ key: string } | null>(null)
  const collabActionPending = useRef(false)
  useLayoutEffect(() => {
    previewOwner.current = { key: collaborationScopeKey }
    return () => {
      previewOwner.current = null
    }
  }, [collaborationScopeKey])
  const selectedCandidate = collabView?.candidates.find(
    (ref) => ref.versionId === selectedCandidateId
  )
  const currentPreviews =
    candidatePreviews?.view === collabView ? candidatePreviews.entries : {}
  const selectedPreview = selectedCandidate ? currentPreviews[selectedCandidate.versionId] : undefined

  useEffect(() => {
    if (!collabView) return
    const owner = previewOwner.current
    let disposed = false
    const valid = (): boolean => !disposed && previewOwner.current === owner
    const uniqueCandidates = [...new Map(collabView.candidates.map((ref) => [ref.versionId, ref])).values()]
    for (const ref of uniqueCandidates) {
      void (async () => {
        let preview: CandidatePreview = { status: 'error' }
        try {
          const asset = await window.api.readFlowAsset({ projectId, versionId: ref.versionId })
          if (asset.ok && asset.data?.ref && sameFlowAssetRef(ref, asset.data.ref))
            preview = { status: 'ready', value: asset.data.value as NodeValue }
        } catch {
          // Paint a failed preview, never an unverified asset or old candidate.
        }
        if (valid())
          setCandidatePreviews((prior) => ({
            view: collabView,
            entries: { ...(prior?.view === collabView ? prior.entries : {}), [ref.versionId]: preview }
          }))
      })()
    }
    return () => {
      disposed = true
    }
  }, [collabView, collaborationScopeKey, projectId])

  if (!shape) return null

  const mode = detectStageMode(shape)
  const meta = modeMeta(mode)
  const archived = readArchivedDeliveries(shape)
  const projectedSelf = projectNodeOutputs(shape)
  const firstSelfOutput = Object.values(projectedSelf).find((v) => v !== undefined)

  const reviewDecision = (() => {
    if (mode !== 'review') return null
    try {
      return ReviewDecisionSchema.parse(JSON.parse(String(shape.meta?.nodeResult ?? '')))
    } catch {
      return null
    }
  })()

  const exactInputs = scopedInputView(collabView)
  const showScopedInputs = scopedDeclared || exactInputs !== undefined
  const showManagedHumanInputs = isHuman && managed
  const humanInputState = showManagedHumanInputs
    ? readHumanTaskViewState(shape.meta?.humanTaskView, humanInst).status
    : undefined
  const inputBytes = exactInputs?.state === 'ready' ? exactInputs.budget.visibleBytes : upstreamItems.reduce((sum, item) => sum + estimateNodeValueBytes(item.value), 0)

  const discussWithModel =
    !decisionPending && collabView?.task.state === 'waiting' && collabView.task.waitKind === 'human'
  const collabReady = !busy && discussWithModel
  const discussionPreflight: DiscussionPreflight = scopedDiscussion && discussWithModel
    ? scopedDiscussionPreflight(collabView, discussionChoice, chatInput)
    : { additionalBytes: 0 }
  const discussionBlocked = Boolean(
    scopedDiscussion && discussWithModel &&
    (discussionPreflight.issue || currentDiscussionProblem?.refreshRequired)
  )
  const sendDiscussion = (): void => {
    if (discussionBlocked) return
    void runCollabAction(scopedDiscussion
      ? (discussWithModel ? 'discuss' : 'note')
      : (collabReady ? 'discuss' : 'note'))
  }
  const refreshDiscussionScope = (): void => {
    setDiscussionDraft({ key: contextKey, choice: EMPTY_DISCUSSION_CHOICE })
    setDiscussionProblem(undefined)
    void loadCollab()
  }
  const editable = selectedPreview?.status === 'ready' ? editableCandidate(selectedPreview.value) : undefined
  const editing = Boolean(gate && editable && selectedCandidate && editCandidateId === selectedCandidate.versionId)
  const parsedEdit = editing && editable ? parseHumanEdit(editable.kind, outputDraft) : undefined
  const editedOutput = parsedEdit && 'value' in parsedEdit ? parsedEdit.value : undefined
  const adoptDecision = editing ? 'edit' : 'approve'
  const proposalVerified = Boolean(gate?.proposalRefs.length && gate.proposalRefs.every((ref) => currentPreviews[ref.versionId]?.status === 'ready'))
  const gateCanAdopt = !gate || (canSubmitDecision(gate, adoptDecision, selectedCandidate, editedOutput) &&
    (selectedCandidate ? selectedPreview?.status === 'ready' : proposalVerified))

  // ── 协作动作（讨论 / 采纳提交 / 拒绝） ──
  const runCollabAction = async (
    actionKind: FlowAgentCollaboration['action'],
    accepted?: boolean,
    response?: 'reject' | 'respond'
  ): Promise<void> => {
    if (!collabView || busy || collabActionPending.current) return
    const boundedDiscussion = scopedDiscussion && actionKind === 'discuss'
    if (boundedDiscussion && (!discussWithModel || discussionBlocked || !chatInput.trim())) return
    if (actionKind === 'submit' && !collabReady) return
    if (actionKind === 'submit' && accepted && ((!gateCanAdopt) ||
      (selectedCandidateId && (!selectedCandidate || selectedPreview?.status !== 'ready')))) return
    if (actionKind === 'submit' && gate && !accepted && !canSubmitDecision(gate, response ?? 'reject')) return
    const owner = previewOwner.current
    collabActionPending.current = true
    setBusy(true)
    try {
      await ensureCanvasSaved(projectId)
      if (!owner || previewOwner.current !== owner) return
      const textPayload =
        actionKind === 'discuss' || actionKind === 'note'
          ? chatInput.trim()
          : gate ? (accepted ? '' : chatInput.trim()) : outputDraft.trim()
      const reply = await window.api.cooperateFlowAgent({
        projectId,
        nodeId: shape.id,
        taskId: collabView.task.taskId,
        waitRevision: collabView.task.waitRevision,
        revision: collabView.revision,
        eventId: crypto.randomUUID(),
        action: actionKind,
        text: textPayload,
        ...(boundedDiscussion && discussionPreflight.selection
          ? { discussionSelection: discussionPreflight.selection }
          : {}),
        ...(actionKind === 'submit'
          ? gate ? gatePayload(gate, accepted ? adoptDecision : response ?? 'reject', selectedCandidate, editedOutput)
            : { accepted, selectedOutputs: selectedCandidate ? [selectedCandidate] : [] }
          : {})
      })
      if (!reply.ok) {
        if (previewOwner.current === owner) {
          if (boundedDiscussion) setDiscussionProblem({
            key: contextKey,
            problem: {
              message: scopedDiscussionError(reply.error.code),
              refreshRequired: shouldRefreshDiscussion(reply.error.code)
            }
          })
          else toast(reply.error.message)
        }
        return
      }
      const current = editor.getShape(shape.id)
      if (!current || useSaveCoordinator.getState().deps?.projectId !== projectId) return
      if (previewOwner.current === owner) {
        replaceView(reply.data)
        if (actionKind === 'discuss' || actionKind === 'note') setChatInput('')
        if (boundedDiscussion) {
          setDiscussionDraft({ key: contextKey, choice: EMPTY_DISCUSSION_CHOICE })
          setDiscussionProblem(undefined)
        }
        if (scopedDiscussion && actionKind === 'note') toast('已保存笔记，没有发送给 AI')
        if (actionKind === 'submit' && accepted) {
          setSelectedCandidateId('')
          setOutputDraft('')
          setEditCandidateId('')
          toast(gate ? '决定已保存，请继续本轮任务' : '已确认交付')
        }
      }
      // A discussion receipt is not adoption, a delivery, or a new execution state.
      if (scopedDiscussion && (actionKind === 'discuss' || actionKind === 'note')) return
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        meta: { ...current?.meta, agentTask: JSON.stringify(reply.data.task) }
      })
      window.dispatchEvent(
        new CustomEvent('canvas-agent-task-updated', {
          detail: { projectId, nodeId: shape.id, task: reply.data.task }
        })
      )
      await ensureCanvasSaved(projectId)
    } catch {
      if (previewOwner.current === owner) {
        if (boundedDiscussion) setDiscussionProblem({
          key: contextKey,
          problem: { message: scopedDiscussionError('TRANSPORT_UNKNOWN'), refreshRequired: true }
        })
        else toast('操作未确认，请核对本轮协作记录')
      }
    } finally {
      collabActionPending.current = false
      setBusy(false)
      if (actionKind === 'discuss' || actionKind === 'note') {
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) composerRef.current?.focus({ preventScroll: true })
        })
      }
    }
  }

  // ── 纯人交付提交 ──
  const submitHumanDelivery = async (): Promise<void> => {
    if (!humanCfg || busy || pending) return
    setBusy(true)
    try {
      let value: HumanTaskValue
      if (humanCfg.outputType === 'image' || humanCfg.outputType === 'video') {
        if (!humanMediaId) {
          toast('请先上传或选择媒体')
          return
        }
        value = { kind: humanCfg.outputType, mediaId: humanMediaId }
      } else if (humanCfg.outputType === 'json') {
        try {
          value = { kind: 'json', data: JSON.parse(humanDraft) }
        } catch {
          toast('JSON 格式无效')
          return
        }
      } else {
        if (!humanDraft.trim()) {
          toast('请先填写交付内容')
          return
        }
        value = { kind: 'text', text: humanDraft }
      }
      const action = await prepareHumanTaskAction({
        editor, projectId, shapeId: shape.id, observed: humanInst, ownerId, value
      })
      if (!action.ok) {
        toast(action.message)
        return
      }
      if (action.kind !== 'replay') {
        markUndoPoint(editor, shape.id)
        editor.updateShape({ id: shape.id, type: 'node-card', meta: action.meta })
      }
      await ensureCanvasSaved()
      window.dispatchEvent(new Event('canvas-agent-task-updated'))
      if (action.kind === 'draft') {
        toast('草稿已保存，轮到本步骤后请核对输入并正式提交')
        return
      }
      setHumanDraft('')
      setHumanMediaId('')
      setHumanMediaPath('')
      toast('已提交交付')
    } finally {
      setBusy(false)
    }
  }

  const pickHumanMedia = async (): Promise<void> => {
    if (!humanCfg || pending || busy) return
    const targetKind = humanCfg.outputType === 'video' ? 'video' : 'image'
    const imported = await window.api.pickMedia(projectId)
    if (!imported.ok) return
    const current = editor.getShape<NodeCardShape>(shape.id)
    if (!current || current.type !== 'node-card' || parseHumanConfig(current).outputType !== targetKind ||
        (parseHumanInstance(current)?.revision ?? 1) !== deliveryRevision ||
        pendingHumanDelivery(current.meta, deliveryRevision)) return
    const asset = imported.data.assets.find((a) => a.kind === targetKind)
    if (!asset) {
      toast(`请选择${targetKind === 'video' ? '视频' : '图片'}文件`)
      return
    }
    setHumanMediaId(asset.id)
    setHumanMediaPath(asset.path)
  }

  const pickFromCanvasNode = (nodeId: string): void => {
    const found = canvasPickableNodes.find((n) => n.id === nodeId)
    if (!found) return
    const val = found.value
    if (val.kind === 'text' || val.kind === 'markdown') {
      setHumanDraft(val.text)
      toast(`已载入「${found.title}」`)
    } else if (val.kind === 'json' || val.kind === 'camera') {
      setHumanDraft(JSON.stringify(val.data, null, 2))
      toast(`已载入「${found.title}」`)
    } else if (val.kind === 'image' || val.kind === 'video') {
      if (val.mediaId) setHumanMediaId(val.mediaId)
      setHumanMediaPath(val.mediaPath ?? '')
      toast(`已引用「${found.title}」`)
    }
  }

  // ── 通用单步运行（AI 执行 / 审核） ──
  const runThisStage = async (): Promise<void> => {
    if (busy || (mode === 'collab' && ((!decisionPending && collabLoad.state !== 'empty') || collabActionPending.current)))
      return
    const owner = previewOwner.current
    if (mode === 'collab') collabActionPending.current = true
    setBusy(true)
    try {
      await ensureCanvasSaved(projectId)
      if (mode === 'collab' && (!owner || previewOwner.current !== owner)) return
      const result = decisionPending
        ? await resumeHumanDecision(editor, projectId, useGatewayStore.getState().providers, shape.id, decisionPending,
            () => previewOwner.current === owner)
        : await runNodeManually(editor, projectId, useGatewayStore.getState().providers, shape.id)
      await ensureCanvasSaved()
      if (result.waiting) toast(result.reason ?? '等待人工处理')
      else if (result.status === 'skipped') toast(result.reason ?? '条件未满足，本步未执行')
      else if (result.status === 'failed') toast(result.reason ?? '执行失败')
      else toast('本步执行完成')
      window.dispatchEvent(new Event('canvas-agent-task-updated'))
    } catch {
      toast('执行未确认')
    } finally {
      if (mode === 'collab') {
        collabActionPending.current = false
        if (previewOwner.current === owner) void loadCollab()
      }
      setBusy(false)
    }
  }

  // ── 上游撤销 / 从此步重做（先弹影响清单 → 当前态清空受影响下游 → 旧产物软归档历史） ──
  const handleUpstreamRework = async (): Promise<void> => {
    if (busy) return
    const graph = deriveGraph(editor)
    const downstreamIds = collectDownstreamNodeIds(
      graph.edges.map((e) => ({ from: e.from.nodeId, to: e.to.nodeId })),
      shape.id
    )
    const downstreamNames = downstreamIds.map((id) => {
      const s = editor.getShape<NodeCardShape>(id as TLShapeId)
      return s?.props.title || id
    })
    const coordinatorId = findCoordinatorForNode(editor, shape.id)
    let serverLines: string[] = []

    if (coordinatorId) {
      try {
        const preview = await window.api.flowAgentStageReworkPreview({
          projectId,
          nodeId: coordinatorId,
          stageKey: shape.id
        })
        if (!preview.ok || !preview.data?.canRework) {
          toast(preview.ok ? '当前阶段无法返工' : preview.error.message)
          return
        }
        serverLines = [
            `受影响阶段：${preview.data.willRerunStages.length} 个`,
            `${preview.data.staleDeliveries.length} 份旧交付将移入历史，保留上游 ${preview.data.keptDeliveries} 份`
        ]
      } catch {
        toast('返工影响尚未确认')
        return
      }
    }

    const impactLines = [
      downstreamNames.length > 0
        ? `将清空下游 ${downstreamNames.length} 个受依赖节点：${downstreamNames.join('、')}`
        : '没有下游节点需要清理。',
      ...serverLines,
      '旧产物自动归档至各节点「历史」，不物理删除；无关分支不受影响。'
    ]

    const confirmed = await useConfirmStore.getState().confirm({
      title: `从「${shape.props.title || '当前环节'}」重做？`,
      message: impactLines.join('\n'),
      confirmText: '确认重做',
      cancelText: '取消',
      danger: true
    })
    if (!confirmed) return

    setBusy(true)
    try {
      if (coordinatorId) {
        const reply = await window.api.flowAgentStageRework({
          projectId,
          nodeId: coordinatorId,
          stageKey: shape.id
        })
        if (!reply.ok) {
          toast(reply.error.message)
          return
        }
      }
      const { clearedIds, archivedCount } = archiveAndClearDownstreamCanvasNodes(editor, shape.id)
      await ensureCanvasSaved()
      window.dispatchEvent(new Event('canvas-agent-task-updated'))
      toast(
        clearedIds.length > 0
          ? `已清空 ${clearedIds.length} 个下游节点，${archivedCount} 份旧产物已归档历史`
          : '本步没有需要清理的下游节点'
      )
    } catch {
      toast('返工结果尚未确认，请核对流程状态')
    } finally {
      setBusy(false)
    }
  }

  const copyText = (text: string): void => {
    void navigator.clipboard.writeText(text).then(
      () => toast('已复制'),
      () => toast('复制失败')
    )
  }

  const adoptCandidate = (versionId: string, val?: NodeValue): void => {
    if (busy) return
    setSelectedCandidateId(versionId)
    setEditCandidateId('')
    if (val) {
      if (val.kind === 'json' || val.kind === 'camera') {
        setOutputDraft(JSON.stringify(val.data, null, 2))
      } else if (val.kind === 'text' || val.kind === 'markdown') {
        setOutputDraft(val.text)
      }
    }
    toast(gate ? '已选择候选，尚未确认交付' : '已采纳到左下角输出')
  }

  const switchStage = (targetId: string): void => {
    const id = (targetId.startsWith('shape:') ? targetId : createShapeId(targetId)) as TLShapeId
    useNodePanelStore.getState().open('stage-studio', id, 'collaboration')
  }

  const outputTypeBadge =
    mode === 'human' && humanCfg
      ? humanCfg.outputType.toUpperCase()
      : mode === 'review'
        ? '决策'
        : firstSelfOutput
          ? firstSelfOutput.kind.toUpperCase()
          : '交付物'



  return (
    <ModalShell
      size="fullscreen"
      title="环节聚焦工作台"
      ariaLabel="环节聚焦工作台"
      className="ass-overlay"
      bodyClassName="modal-shell-body--flush ass-shell-body"
      hideHeader
      onClose={onClose}
    >
      {/* 44px 极简顶栏 */}
      <header className="ass-topbar">
        <div className="ass-topbar-left">
          <button type="button" className="ass-ghost-btn" onClick={onClose}>
            <Icon name="fullscreen-exit" size={13} />
            <span>返回画布</span>
          </button>
          <span className="ass-divider" />
          <span className={`ass-dot ${meta.tone}`} />

          <h1 className="ass-stage-title">{shape.props.title || '环节工作台'}</h1>
          <span className={`ass-mode-chip ${meta.tone}`}>{meta.label}</span>
        </div>

        {/* 居中紧凑阶段切换 */}
        {stageList.length > 1 && (
          <nav className="ass-stage-switcher" aria-label="切换环节">
            {stageList.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`ass-switch-pill${item.id === shape.id ? ' is-current' : ''}`}
                onClick={() => switchStage(item.id)}
              >
                <span>{item.props.title || '环节'}</span>
              </button>
            ))}
          </nav>
        )}

        <div className="ass-topbar-right">
          {archived.length > 0 && (
            <button
              type="button"
              className={`ass-ghost-btn${showHistory ? ' is-active' : ''}`}
              onClick={() => setShowHistory((v) => !v)}
            >
              <Icon name="history" size={12} />
              <span>历史 {archived.length}</span>
            </button>
          )}
          <button
            type="button"
            className="ass-ghost-btn"
            onClick={() => useNodePanelStore.getState().open('contract', shape.id, 'settings')}
            title="高级设置"
          >
            <Icon name="settings" size={12} />
          </button>
          <button
            type="button"
            className="ass-ghost-btn"
            disabled={busy}
            onClick={() => void handleUpstreamRework()}
          >
            <Icon name="reset" size={12} />
            <span>从此步重做</span>
          </button>
        </div>
      </header>

      {/* 历史归档抽屉条（仅用户点击「历史 N」时展开） */}
      {showHistory && archived.length > 0 && (
        <div className="ass-history-bar">
          <span className="ass-history-label">历史归档（上游重做时自动保留）</span>
          <div className="ass-history-list">
            {archived.map((snap, idx) => (
              <div className="ass-history-item" key={snap.archiveId}>
                <span>
                  归档 #{archived.length - idx} ·{' '}
                  {new Date(snap.archivedAt).toLocaleString('zh-CN', {
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit'
                  })}
                </span>
                <button
                  type="button"
                  className="ass-chip-btn"
                  onClick={() => {
                    if (restoreArchivedDelivery(editor, shape.id, snap.archiveId)) {
                      toast('已恢复该历史交付')
                      setShowHistory(false)
                    }
                  }}
                >
                  恢复
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 两栏主体：左 320px（上输入 / 下输出） + 右 ~72% 主工作台 */}
      <div className="ass-body">
        {/* 左栏：契约 I/O 栏 */}
        <aside className="ass-io-rail">
          {/* 左上：输入 */}
          <section className="ass-io-half ass-io-inputs">
            <div className="ass-io-head">
              <span className="ass-io-title">
                <span className="ass-head-dot is-cyan" />
                {showScopedInputs || showManagedHumanInputs ? '输入 · 本轮固定任务包' : '输入 · 上游节点'}
              </span>
              <span className="ass-budget-text">
                {humanInputState === 'unavailable' ? '无法核对' :
                  (showScopedInputs && exactInputs?.state !== 'ready') || humanInputState === 'unassigned'
                    ? '尚未冻结' : '约 ' + formatBytes(inputBytes)}
              </span>
            </div>
            <div className="ass-io-scroll">
              {scopedDiscussion && collabView && (
                <div className="ass-io-card">
                  <div className="ass-io-card-head">本轮固定目标</div>
                  <p className="ass-instructions">{collabView.goal}</p>
                </div>
              )}
              {humanCfg?.instructions && (
                <div className="ass-io-card">
                  <div className="ass-io-card-head">任务说明</div>
                  <p className="ass-instructions">{humanCfg.instructions}</p>
                </div>
              )}
              {showScopedInputs ? <ScopedInputProjection view={collabView} scopedDeclared={scopedDeclared} /> : upstreamItems.length === 0 ? (
                <div className="ass-empty-slot">{draftOnly ? '本步骤尚未收到输入，当前仅保存草稿' :
                  humanInputState === 'unavailable' ? '本轮输入无法核对，请返回画布核对任务，当前不能正式提交。' :
                  humanInputState === 'ready' ? '本轮明确无需输入。' : '无上游输入'}</div>
              ) : (
                upstreamItems.map((item) => (
                  <div className="ass-io-card" key={item.nodeId}>
                    <div className="ass-io-card-head">
                      <span className="ass-io-card-name">{item.title}</span>
                      <span className="ass-type-chip">
                        {item.value ? item.value.kind.toUpperCase() : item.nodeType}
                      </span>
                    </div>
                    {item.value && <MultimodalValueView value={item.value} compact />}
                  </div>
                ))
              )}
            </div>
          </section>

          {/* 左下：输出 */}
          <section className="ass-io-half ass-io-outputs">
            <div className="ass-io-head">
              <span className="ass-io-title">
                <span className="ass-head-dot is-amber" />
                输出 · {outputTypeBadge}
                {pending ? ' · 已提交' : deliveryType === 'json' || deliveryType === 'text' ? ' · 与右侧同步' : ''}
              </span>
            </div>

            <div className="ass-io-scroll">
              {mode === 'human' && humanCfg ? (
                humanCfg.outputType === 'image' || humanCfg.outputType === 'video' ? (
                  humanMediaPath ? (
                    humanCfg.outputType === 'video' ? (
                      <video className="ass-media-video" src={mediaUrl(humanMediaPath)} controls />
                    ) : (
                      <img className="ass-media-img" src={mediaUrl(humanMediaPath)} alt="待交付媒体" />
                    )
                  ) : (
                    <div className="ass-empty-slot">{pending ? '已提交' : '待上传'}{humanCfg.outputType === 'video' ? '视频' : '图片'}</div>
                  )
                ) : (
                  <textarea
                    className="ass-output-editor"
                    aria-label="交付草稿（与右侧同步）"
                    readOnly={Boolean(pending)}
                    value={humanDraft}
                    placeholder={humanCfg.outputType === 'json' ? '{ }' : '输入交付内容'}
                    onChange={(e) => setHumanDraft(e.target.value)}
                  />
                )
              ) : mode === 'collab' ? (
                decisionPending ? (
                  <div className="ass-empty-slot" role="status">本轮决定已保存。{decisionPending.coordinatorNodeId ? '请继续所属主流程，系统将使用这次决定。' : '请继续当前任务，不会重复提交。'}</div>
                ) : selectedCandidateId ? (
                  selectedPreview?.status === 'ready' ? (
                    editing ? (
                      <>
                        <textarea className="ass-output-editor" aria-label="修改交付版本" value={outputDraft}
                          disabled={busy} onChange={(e) => setOutputDraft(e.target.value)} />
                        {parsedEdit && 'error' in parsedEdit && <p role="alert">{parsedEdit.error}</p>}
                        <button type="button" className="ass-chip-btn" disabled={busy} onClick={() => setEditCandidateId('')}>取消改稿</button>
                      </>
                    ) : (
                      <>
                        <MultimodalValueView value={selectedPreview.value} />
                        {gate && editable && gate.allowed.includes('edit') && <button type="button" className="ass-chip-btn" disabled={!collabReady} onClick={() => { setOutputDraft(editable.body); setEditCandidateId(selectedCandidateId) }}>编辑后采用</button>}
                      </>
                    )
                  ) : (
                    <div className="ass-empty-slot" role="status">
                      {!selectedCandidate ? '原选候选已不在本轮，请重新采纳。' :
                        selectedPreview?.status === 'error' ? '已选候选预览读取失败。' : '正在读取已选候选…'}
                      <button type="button" className="ass-chip-btn" disabled={busy} onClick={() => { setSelectedCandidateId(''); setEditCandidateId('') }}>
                        清除候选选择
                      </button>
                    </div>
                  )
                ) : gate ? (
                  <div className="ass-empty-slot" role="status">{gate.proposalRefs.length ? '本轮提案已固定，请核对右侧候选；可采用整组或选一个版本改稿。' : '本轮暂无可采用的固定成果，可先回复或拒绝。'}</div>
                ) : (
                  <textarea
                    className="ass-output-editor"
                    value={outputDraft}
                    placeholder="从右侧对话采纳或直接编辑交付物"
                    onChange={(e) => setOutputDraft(e.target.value)}
                  />
                )
              ) : mode === 'review' ? (
                reviewDecision ? (
                  <div className={`ass-verdict-card ${reviewDecision.passed ? 'is-pass' : 'is-fail'}`}>
                    <div className="ass-verdict-head">
                      <span>{reviewDecision.passed ? '✓ 通过放行' : '↩ 驳回返工'}</span>
                      <span>第 {reviewDecision.reviewRevision + 1} 轮</span>
                    </div>
                    <p className="ass-verdict-text">{reviewDecision.feedback}</p>
                  </div>
                ) : (
                  <div className="ass-empty-slot">待审核裁决</div>
                )
              ) : firstSelfOutput ? (
                <MultimodalValueView value={firstSelfOutput} />
              ) : (
                <div className="ass-empty-slot">待执行产出</div>
              )}
            </div>

            {/* 左下角固定主操作 */}
            <div className="ass-io-footer">
              {mode === 'human' && (
                <button
                  type="button"
                  className="ass-primary-cta is-cyan"
                  disabled={busy || Boolean(pending) || humanInputState === 'unavailable'}
                  onClick={() => void submitHumanDelivery()}
                >
                  {pending ? '已提交 · 返回画布运行后应用' : draftOnly ? '保存草稿 · 尚未轮到本步骤' : '确认交付 →'}
                </button>
              )}
              {mode === 'collab' && (
                <button
                  type="button"
                  className="ass-primary-cta is-cyan"
                  disabled={
                    busy ||
                    (decisionPending ? false : collabView
                      ? !collabReady || !gateCanAdopt || Boolean(selectedCandidateId && selectedPreview?.status !== 'ready')
                      : collabLoad.state !== 'empty')
                  }
                  onClick={() => void (decisionPending || !collabView ? runThisStage() : runCollabAction('submit', true))}
                >
                  {decisionPending ? decisionPending.coordinatorNodeId ? '继续所属流程 →' : '继续当前任务 →' : collabView ? editing ? '确认修改并交付 →' : gate && !selectedCandidateId ? '采用当前提案 →' : '确认交付 →' :
                    collabLoad.state === 'error' ? '协作状态未确认' :
                    collabLoad.state === 'loading' ? '正在读取协作状态…' : '启动本步对话'}
                </button>
              )}
              {mode === 'collab' && gate && collabReady && (gate.allowed.includes('reject') || gate.allowed.includes('respond')) && (
                <div className="ass-artifact-actions">
                  {gate.allowed.includes('respond') && <button type="button" className="ass-chip-btn" disabled={!chatInput.trim()} onClick={() => void runCollabAction('submit', false, 'respond')}>回复（不采用）</button>}
                  {gate.allowed.includes('reject') && <button type="button" className="ass-chip-btn" onClick={() => void runCollabAction('submit', false, 'reject')}>拒绝本轮交付</button>}
                </div>
              )}
              {mode === 'ai' && (
                <button
                  type="button"
                  className="ass-primary-cta is-cyan"
                  disabled={busy}
                  data-agent-action="run-stage"
                  onClick={() => void runThisStage()}
                >
                  {busy ? '执行中…' : '运行本步'}
                </button>
              )}
              {mode === 'review' && (
                <button
                  type="button"
                  className="ass-primary-cta is-cyan"
                  disabled={busy}
                  data-agent-action="run-stage"
                  onClick={() => void runThisStage()}
                >
                  {busy ? '审核中…' : reviewDecision ? '复审当前版本' : '执行审核'}
                </button>
              )}
            </div>
          </section>
        </aside>

        {/* 右栏：72% 超大主工作台（4 形态自适应，零冗余文案） */}
        <section className="ass-workspace">
          {mode === 'human' && humanCfg && (
            <div className="ass-ws-scroll ass-ws-human">
              <div className="ass-ws-toolbar">
                <AppSelect
                  modal
                  disabled={busy || managed || pending?.value.kind === humanCfg.outputType}
                  aria-label="交付类型"
                  value={humanCfg.outputType}
                  onChange={(e) => {
                    markUndoPoint(editor, shape.id)
                    editor.updateShape({
                      id: shape.id,
                      type: 'node-card',
                      props: {
                        config: JSON.stringify({ ...humanCfg, outputType: e.target.value })
                      }
                    })
                  }}
                >
                  <option value="text">文本</option>
                  <option value="json">JSON</option>
                  <option value="image">图片</option>
                  <option value="video">视频</option>
                </AppSelect>

                {(humanCfg.outputType === 'image' || humanCfg.outputType === 'video') && (
                  <button type="button" className="ass-ghost-btn" disabled={Boolean(pending)} onClick={() => void pickHumanMedia()}>
                    <Icon name="upload" size={13} />
                    <span>上传本地{humanCfg.outputType === 'video' ? '视频' : '图片'}</span>
                  </button>
                )}

                {canvasPickableNodes.length > 0 && (
                  <AppSelect
                    modal
                    aria-label="从画布节点拾取"
                    value=""
                    onChange={(e) => {
                      if (e.target.value) pickFromCanvasNode(e.target.value)
                    }}
                  >
                    <option value="">从画布拾取已有节点…</option>
                    {canvasPickableNodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.title} ({n.value.kind})
                      </option>
                    ))}
                  </AppSelect>
                )}
              </div>

              {humanCfg.outputType === 'image' || humanCfg.outputType === 'video' ? (
                <div className="ass-dropzone" onClick={() => void pickHumanMedia()}>
                  {humanMediaPath ? (
                    humanCfg.outputType === 'video' ? (
                      <video className="ass-stage-media" src={mediaUrl(humanMediaPath)} controls />
                    ) : (
                      <img className="ass-stage-media" src={mediaUrl(humanMediaPath)} alt="已选媒体" />
                    )
                  ) : (
                    <div className="ass-dropzone-empty">
                      <Icon name="upload" size={28} />
                      <span>{pending ? '已提交' : '点击上传'}{humanCfg.outputType === 'video' ? '视频' : '图片'}</span>
                    </div>
                  )}
                </div>
              ) : (
                <textarea
                  className="ass-ws-editor"
                  aria-label="人工交付内容"
                  readOnly={Boolean(pending)}
                  value={humanDraft}
                  placeholder={humanCfg.outputType === 'json' ? '输入或粘贴 JSON…' : '输入或粘贴内容…'}
                  onChange={(e) => setHumanDraft(e.target.value)}
                />
              )}
            </div>
          )}

          {mode === 'collab' && (
            <div className="ass-ws-chat">
              <div className="ass-chat-stream">
                {!collabView ? (
                  collabLoad.state === 'error' ? (
                    <div className="ass-chat-empty">
                      <p role="alert">未能读取协作记录：{collabLoad.message}</p>
                      <button type="button" className="ass-ghost-btn" disabled={busy} onClick={() => void loadCollab()}>
                        重试读取
                      </button>
                    </div>
                  ) : (
                    <div className="ass-chat-empty" role="status">
                      {collabLoad.state === 'empty' ? '等待启动本步对话' : '正在读取协作记录…'}
                    </div>
                  )
                ) : (
                  <>
                    {collabView.workingDraft !== undefined && (
                      <div className="ass-artifact-card">
                        <div className="ass-artifact-head">
                          <span className="ass-artifact-title">当前工作稿</span>
                          <div className="ass-artifact-actions">
                            <button
                              type="button"
                              className="ass-chip-btn"
                              onClick={() => copyText(collabView.workingDraft ?? '')}
                            >
                              复制
                            </button>
                            <button
                              type="button"
                              className="ass-chip-btn is-adopt"
                              disabled={busy}
                              onClick={() => {
                                setSelectedCandidateId('')
                                setOutputDraft(collabView.workingDraft ?? '')
                                toast('已采纳到输出')
                              }}
                            >
                              ↗ 采纳到输出
                            </button>
                          </div>
                        </div>
                        <pre className="ass-code-block">{collabView.workingDraft}</pre>
                      </div>
                    )}

                    {[...new Map(collabView.candidates.map((ref) => [ref.versionId, ref])).values()].map(({ versionId }, idx) => {
                      const item = currentPreviews[versionId]
                      if (item?.status !== 'ready') return (
                        <div className="ass-artifact-card" key={versionId}>
                          <div className="ass-artifact-head">
                            <span className="ass-artifact-title">候选 #{idx + 1}</span>
                          </div>
                          <div className="ass-artifact-body" role={item?.status === 'error' ? 'alert' : 'status'}>
                            {item?.status === 'error' ? (
                              <>
                                候选预览读取失败。
                                <button type="button" className="ass-chip-btn" disabled={busy} onClick={() => void loadCollab()}>
                                  重新读取候选
                                </button>
                              </>
                            ) : '正在读取候选…'}
                          </div>
                        </div>
                      )
                      const val = item.value
                      return (
                      <div className="ass-artifact-card" key={versionId}>
                        <div className="ass-artifact-head">
                          <span className="ass-artifact-title">
                            候选 #{idx + 1} · {val.kind.toUpperCase()}
                          </span>
                          <div className="ass-artifact-actions">
                            {(val.kind === 'text' || val.kind === 'json') && (
                              <button
                                type="button"
                                className="ass-chip-btn"
                                onClick={() =>
                                  copyText(
                                    val.kind === 'json' ? JSON.stringify(val.data, null, 2) : val.text
                                  )
                                }
                              >
                                复制
                              </button>
                            )}
                            <button
                              type="button"
                              className={`ass-chip-btn is-adopt${selectedCandidateId === versionId ? ' is-picked' : ''}`}
                              disabled={busy}
                              onClick={() => adoptCandidate(versionId, val)}
                            >
                              {gate ? selectedCandidateId === versionId ? '✓ 已选择' : '↗ 选择交付候选' : selectedCandidateId === versionId ? '✓ 已采纳' : '↗ 采纳到输出'}
                            </button>
                          </div>
                        </div>
                        <div className="ass-artifact-body">
                          <MultimodalValueView value={val} />
                        </div>
                      </div>
                      )
                    })}

                    {collabView.messages.map((msg) => (
                      <div className="ass-chat-turn" key={msg.eventId}>
                        {msg.text && (
                          <div className="ass-bubble is-user">
                            <div className="ass-bubble-text">{msg.text}</div>
                          </div>
                        )}
                        {msg.reply && (
                          <div className="ass-bubble is-ai">
                            <div className="ass-bubble-head">
                              <span>{scopedDiscussion ? 'AI 回复 · 未交付' : 'AI'}</span>
                              <div className="ass-artifact-actions">
                                <button
                                  type="button"
                                  className="ass-chip-btn"
                                  onClick={() => copyText(msg.reply ?? '')}
                                >
                                  复制
                                </button>
{!gate && (                                <button
                                  type="button"
                                  className="ass-chip-btn is-adopt"
                                  disabled={busy}
                                  onClick={() => {
                                    setSelectedCandidateId('')
                                    setOutputDraft(msg.reply ?? '')
                                    toast('已采纳到输出')
                                  }}
                                >
                                  ↗ 采纳到输出
                                </button>)}
                              </div>
                            </div>
                            <div className="ass-bubble-text">{msg.reply}</div>
                          </div>
                        )}
                      </div>
                    ))}
                  </>
                )}
              </div>

              {scopedDiscussion && collabView && (
                <ScopedDiscussionControls
                  key={contextKey}
                  view={collabView}
                  choice={discussionChoice}
                  onChange={changeDiscussionChoice}
                  preflight={discussionPreflight}
                  problem={currentDiscussionProblem}
                  askAI={discussWithModel}
                  busy={busy}
                  reload={refreshDiscussionScope}
                />
              )}
              <div className="ass-chat-composer">
                <input
                  ref={composerRef}
                  className="ass-chat-input"
                  value={chatInput}
                  placeholder="输入指令与 AI 共创…"
                  disabled={busy || !collabView}
                  onChange={(e) => {
                    setChatInput(e.target.value)
                    if (scopedDiscussion) clearRetryableDiscussionProblem()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && chatInput.trim()) {
                      e.preventDefault()
                      sendDiscussion()
                    }
                  }}
                />
                <button
                  type="button"
                  className="ass-send-btn"
                  disabled={busy || !collabView || !chatInput.trim() || discussionBlocked}
                  onClick={sendDiscussion}
                >
                  {scopedDiscussion ? (discussWithModel ? '发送给 AI' : '保存为笔记') : '发送'}
                </button>
              </div>
            </div>
          )}

          {mode === 'ai' && (
            <div className="ass-ws-scroll ass-ws-ai">
              <div className="ass-prompt-bar">
                <span className="ass-section-label">提示词 / 指令</span>
                <textarea
                  className="ass-prompt-input"
                  rows={3}
                  value={shape.props.text}
                  placeholder="描述本步处理要求…"
                  onChange={(e) =>
                    editor.updateShape({
                      id: shape.id,
                      type: 'node-card',
                      props: { text: e.target.value }
                    })
                  }
                />
              </div>
              <div className="ass-ai-stage-output">
                <span className="ass-section-label">产出预览</span>
                {firstSelfOutput ? (
                  <div className="ass-artifact-card">
                    <div className="ass-artifact-body">
                      <MultimodalValueView value={firstSelfOutput} />
                    </div>
                  </div>
                ) : (
                  <div className="ass-empty-slot">尚未执行</div>
                )}
              </div>
            </div>
          )}

          {mode === 'review' && (
            <div className="ass-ws-scroll ass-ws-review">
              <div className="ass-prompt-bar">
                <span className="ass-section-label">审核标准</span>
                <textarea
                  className="ass-prompt-input"
                  rows={2}
                  value={shape.props.text}
                  placeholder="输入通过条件…"
                  onChange={(e) =>
                    editor.updateShape({
                      id: shape.id,
                      type: 'node-card',
                      props: { text: e.target.value }
                    })
                  }
                />
              </div>

              <div className="ass-review-grid">
                {upstreamItems.map((item) => (
                  <div className="ass-artifact-card" key={item.nodeId}>
                    <div className="ass-artifact-head">
                      <span className="ass-artifact-title">{item.title}</span>
                      <span className="ass-type-chip">
                        {item.value ? item.value.kind.toUpperCase() : item.nodeType}
                      </span>
                    </div>
                    <div className="ass-artifact-body">
                      {item.value ? (
                        <MultimodalValueView value={item.value} />
                      ) : (
                        <div className="ass-empty-slot">暂无产物</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>
    </ModalShell>
  )
}
