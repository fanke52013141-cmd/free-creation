import { isCurrentHumanWait } from '@shared/agent-flow/human-task-ownership'
import { readCurrentReviewDecision } from '@shared/agent-flow/review'
import type { WorkspaceTarget } from '@shared/agent-flow/stage-workspace'
import { StageWorkspacePanel, type WorkspaceNavigation } from './StageWorkspacePanel'
import { readStageMemory } from './stage-view-memory'
import { stageWorkspaceApi } from './stage-workspace-client'
import { useFlowRunReadout } from './use-flow-run-readout'
import { StageSelectiveRefresh } from './StageSelectiveRefresh'
import { StageRefreshHistorical } from './StageRefreshHistorical'
import { selectiveRefreshApi, readRefreshLocator, type RefreshScope, type RefreshHumanWait } from './stage-selective-refresh-client'
import { useStageRefreshDiscovery } from './use-stage-refresh-discovery'
import { AgentStageHistory } from './AgentStageHistory'
import { useResourceQueue } from '../engine/resource-queue'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createShapeId, useValue, type Editor, type TLShapeId } from 'tldraw'
import type { AgentFlowAssetRef } from '@shared/agent-flow/node-contracts'
import type { FlowAgentCollaboration, FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'
import { humanTaskOwner, isDraftOnly, prepareHumanTaskAction } from './human-task-action'
import { readHumanTaskDraft, readHumanTaskViewState } from '@shared/agent-flow/human-task-view'
import {
  HumanTaskNodeConfigSchema,
  HumanTaskInstanceSchema,
  type HumanTaskNodeConfig,
  type HumanTaskInstance,
  type HumanTaskValue
} from '@shared/agent-flow/node-contracts'
import { Icon } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { ModalShell } from '../components/ModalShell'
import { humanDeliveryText, pendingHumanDelivery } from './human-delivery'
import { humanJsonDiagnostic } from './human-json-diagnostic'
import { useNodePanelStore } from '../stores/nodePanel'
import { useConfirmStore } from '../stores/confirm'
import { useSaveCoordinator } from '../stores/save-coordinator'
import { useGatewayStore } from '../stores/gateway'
import { useMediaStore } from '../stores/media'
import { toast } from '../stores/toast'
import { getNodeType, mediaUrl } from '../nodes/registry'
import {currentCanvasOutputs,outputReadScope} from '../engine/resultFreshness'
import { type NodeValue } from '../nodes/nodeValues'
import { runNodeManually } from '../engine/executor'
import { ensureCanvasSaved } from './flow-asset-actions'
import { deriveGraph } from './graph'
import { markUndoPoint } from './history'
import {
  archiveAndClearDownstreamCanvasNodes,
  collectDownstreamNodeIds,
  readArchivedDeliveries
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

import {
  agentDeliveryView,
  canDecideInWorkbench,
  canResumeInWorkbench,
  collaborationStatus,
  currentWorkbench,
  frozenAgentConfiguration,
  FROZEN_AGENT_CONFIGURATION,
  type AgentStageStatusView
} from './agent-workbench-view'
import { useFlowConfigLock } from './use-flow-config-lock'
import { DeliveryVersions, StageSection, StageStatus } from './AgentWorkbenchSections'

function previewKey(ref: AgentFlowAssetRef): string {
  return JSON.stringify([ref.assetId, ref.versionId, ref.sourceNodeId, ref.sourcePortId])
}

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
        stages?: Array<{ nodeId?: string }>; graph?: {nodes?:Array<{nodeId?:string}>}
      }
      if (cfg.role !== 'coordinator') continue
      if (
        cfg.allowedNodeIds?.includes(nodeId) ||
        cfg.stages?.some((stage) => stage.nodeId === nodeId) || cfg.graph?.nodes?.some(stage => stage.nodeId === nodeId)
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
        if (['agent', 'human-task', 'ai-review'].includes(card.props.nodeType) || findCoordinatorForNode(editor,card.id)) {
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
        const upstreamKey = JSON.stringify([edge.from.nodeId, edge.from.portId])
        if (seen.has(upstreamKey)) continue
        seen.add(upstreamKey)
        const src = editor.getShape<NodeCardShape>(edge.from.nodeId as TLShapeId)
        if (!src || src.type !== 'node-card') continue
        const projected = currentCanvasOutputs(editor,src,outputReadScope(projectId))
        const val = projected[edge.from.portId]
        items.push({
          nodeId: upstreamKey,
          title: src.props.title || getNodeType(src.props.nodeType)?.label || '节点',
          nodeType: src.props.nodeType,
          value: val
        })
      }
      return items
    },
    [editor, shapeId, scopedDeclared, ownerId, projectId]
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
        const projected = currentCanvasOutputs(editor,card,outputReadScope(projectId))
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
    [editor, shapeId, deliveryType, pending?.submissionId, managed, projectId]
  )

  const { load: collabLoad, reload: loadCollab, replaceView } = useAgentCollaboration(
    projectId, shapeId, shape?.props.nodeType === 'agent'
  )
  const collabView = collabLoad.state === 'ready' ? collabLoad.view : null
  const revision = collabView ? collaborationRevision(collabView) : ''
  const [candidatePreviews, setCandidatePreviews] = useState<{
    view: FlowAgentCollaborationView
    entries: Record<string, CandidatePreview>
  }>()
  const workbench = currentWorkbench(collabView)
  const delivery = agentDeliveryView(collabView)
  const candidates = collabView?.workbench ? workbench?.candidateRefs ?? [] : collabView?.candidates ?? []
  const gate = collabView?.task.humanGate
  const decisionPending = canResumeInWorkbench(collabView) ? currentPendingDecision(collabView?.task) : undefined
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
  const [humanCheck, setHumanCheck] = useState<{ key: string; message: string }>()
  const [humanFormError, setHumanFormError] = useState<{ key: string; detail: string }>()
  const recheckMessage = humanCheck?.key === humanKey ? humanCheck.message : undefined
  const formError = humanFormError?.key === humanKey ? humanFormError.detail : undefined
  const [launch, setLaunch] = useState<{
    key: string
    previousRevision: string
    phase: 'starting' | 'running'
  }>()
  const launchKey = JSON.stringify([projectId, shapeId])
  const composerRef = useRef<HTMLInputElement>(null)
  const chatStreamRef = useRef<HTMLDivElement>(null)
  const revealLatest = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (revealLatest.current !== shapeId || !collabView) return
    revealLatest.current = undefined
    const stream = chatStreamRef.current
    if (stream) stream.scrollTop = stream.scrollHeight
  }, [collabView, shapeId])
  const [showHistory, setShowHistory] = useState(false)
  const switcherRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const nav = switcherRef.current
    if (!nav) return
    const reveal = (): void => { nav.querySelector('[aria-current="step"]')?.scrollIntoView({ block: 'nearest', inline: 'center' }) }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(nav)
    return () => observer.disconnect()
  }, [shapeId, stageList.length])

  const collaborationScopeKey = JSON.stringify([projectId, shapeId, humanKey, collabLoad.state, revision, contextKey])
  const previewOwner = useRef<{ key: string } | null>(null)
  const collabActionPending = useRef(false)
  useLayoutEffect(() => {
    previewOwner.current = { key: collaborationScopeKey }
    return () => {
      previewOwner.current = null
    }
  }, [collaborationScopeKey])
  const selectedCandidate = candidates.find((ref) => ref.versionId === selectedCandidateId)
  const currentPreviews =
    candidatePreviews?.view === collabView ? candidatePreviews.entries : {}
  const selectedPreview = selectedCandidate ? currentPreviews[previewKey(selectedCandidate)] : undefined

  useEffect(() => {
    if (!collabView) return
    const owner = previewOwner.current
    let disposed = false
    const valid = (): boolean => !disposed && previewOwner.current === owner
    const scope = currentWorkbench(collabView)
    const refs = [
      ...(collabView.workbench ? scope?.candidateRefs ?? [] : collabView.candidates),
      ...(scope?.proposedRefs ?? []),
      ...agentDeliveryView(collabView).refs
    ]
    const uniqueCandidates = [...new Map(refs.map((ref) => [previewKey(ref), ref])).values()]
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
            entries: { ...(prior?.view === collabView ? prior.entries : {}), [previewKey(ref)]: preview }
          }))
      })()
    }
    return () => {
      disposed = true
    }
  }, [collabView, collaborationScopeKey, projectId])

  const configuration = useFlowConfigLock(editor, projectId, shapeId, shape?.props.nodeType)
  const projectedSelf = useValue<ReturnType<typeof currentCanvasOutputs>>(
    'stage-studio-current-output',()=>shape ? currentCanvasOutputs(editor,shape,outputReadScope(projectId)) : {},
    [editor,shape,projectId]
  )
  const coordinatorId = useValue('stage-workspace-coordinator', () => findCoordinatorForNode(editor,shapeId),[editor,shapeId])
  const runRead = useFlowRunReadout(projectId,coordinatorId)
  const coordinatorRun = runRead.refreshFailed ? undefined : runRead.overview
  // A graph stage uses its frozen node ID. Never infer an identity from its business name.
  const declaredStageKey=useValue('workspace-declared-stage-key',()=>{
    if(!coordinatorId)return null
    const owner=editor.getShape<NodeCardShape>(coordinatorId as TLShapeId)
    try{
      const cfg=JSON.parse(owner?.props.config||'null') as {
        executionMode?:string; allowedNodeIds?:string[]; graph?:{nodes?:{nodeId:string}[]};
        stages?:{stageKey:string;nodeId:string}[]
      }|null
      if(!cfg?.allowedNodeIds?.includes(shapeId))return null
      if(cfg.executionMode==='fixed-order')return cfg.stages?.find(s=>s.nodeId===shapeId)?.stageKey??null
      if(cfg.executionMode==='graph')return cfg.graph?.nodes?.find(s=>s.nodeId===shapeId)?.nodeId??null
      return shapeId
    }catch{return null}
  },[editor,coordinatorId,shapeId])
  const runId=coordinatorRun?.taskId
  const hasCurrentChild=coordinatorRun?.children.some(c=>c.nodeId===shapeId)
  const stageTarget=useMemo<WorkspaceTarget|null>(()=>{
    if(!coordinatorId||!declaredStageKey||!runRead.loaded||runRead.refreshFailed)return null
    return {projectId,coordinatorId,nodeId:shapeId,stageKey:declaredStageKey,identity:runId && hasCurrentChild?
      {kind:'run',runId}:{kind:'preparation',preparationId:runId?'before:'+runId:'before-first-run'}}
  },[projectId,coordinatorId,shapeId,declaredStageKey,runRead.loaded,runRead.refreshFailed,runId,hasCurrentChild])
  const wsApi=stageWorkspaceApi(), wsKey=JSON.stringify([stageTarget,workbench?.scope.taskId,workbench?.scope.definitionRevision,delivery.refs.map(ref=>ref.versionId)])
  const [workspaceEnabled,setWorkspaceEnabled]=useState('')
  const [workspaceWanted,setWorkspaceWanted]=useState(false)
  const workspaceNav=useRef<WorkspaceNavigation|null>(null)
  const stageMemory=readStageMemory(editor,wsKey)
  useEffect(()=>{
    let current=true
    if(wsApi && stageTarget){
      // Host-enforced project feature gate. Reading never creates a branch or an AI task.
      void wsApi.flowStageFeature({projectId}).then(v=>{if(current)setWorkspaceEnabled(v.ok && v.data.enabled?wsKey:'')}).catch(()=>{})
    }
    return ()=>{current=false}
  },[wsApi,wsKey,stageTarget,projectId])
  const inWorkspace=workspaceWanted && Boolean(stageTarget&&wsApi&&workspaceEnabled===wsKey)
  // A completed child can be stale after D4. Only the host's exact D5 discovery
  // authorizes displaying/selecting a stale binding; old reworkHistory is not a D5 scope.
  const refreshPorts = selectiveRefreshApi()
  const observedRun = runRead.overview
  const refreshEnabled = Boolean(workspaceEnabled)
  const observedRunId = observedRun?.taskId
  const observedProjectId = observedRun?.projectId
  const observedCoordinatorId = observedRun?.nodeId
  const refreshScope = useMemo<RefreshScope | null>(() =>
    refreshPorts && refreshEnabled && coordinatorId && observedRunId &&
      observedProjectId === projectId && observedCoordinatorId === coordinatorId
      ? { projectId, coordinatorId, runId: observedRunId } : null,
    [refreshPorts,refreshEnabled,coordinatorId,observedRunId,observedProjectId,observedCoordinatorId,projectId])
  const refreshDiscovery = useStageRefreshDiscovery(refreshScope,refreshPorts,observedRun?.revision)
  const refreshStale = refreshDiscovery.value?.selectiveRefreshNodeIds ?? []
  const historicalIds = refreshDiscovery.value?.staleStageBindings.map((b)=>b.nodeId) ?? []
  const hasRefreshLocator = (() => {
    if(!refreshScope)return false
    try{return readRefreshLocator(refreshScope)!==null}catch{return false}
  })()
  const showRefresh = Boolean(refreshScope && (refreshStale.length||refreshDiscovery.value?.receipt||
    observedRun?.code==='FLOW_STAGE_REFRESH_REQUIRED'||hasRefreshLocator))
  const staleStage = historicalIds.includes(shapeId)
  const refreshReadUnknown = Boolean(refreshScope&&!refreshDiscovery.ready&&
    (observedRun?.code==='FLOW_STAGE_REFRESH_REQUIRED'||staleStage||observedRun?.staleNodeIds?.includes(shapeId)))
  const staleOrUnverified = staleStage||refreshReadUnknown
  const staleBinding = refreshDiscovery.ready
    ?refreshDiscovery.value?.staleStageBindings.find(b=>b.nodeId===shapeId):undefined
  const leaveWorkspace=async(next:()=>void):Promise<void>=>{
    if(workspaceNav.current && !await workspaceNav.current.flush())return
    next()
  }
  if (!shape) return null

  const mode = detectStageMode(shape)
  const meta = modeMeta(mode)
  const archived = readArchivedDeliveries(shape)
  const firstSelfOutput = Object.values(projectedSelf).find((v) => v !== undefined)

  const reviewDecision = mode === 'review' ? readCurrentReviewDecision(shape) : null

  const missingScope = Boolean(collabView?.workbench && (!workbench || workbench.phase === 'stale'))
  const exactInputs = missingScope ? undefined : scopedInputView(collabView)
  const showScopedInputs = scopedDeclared || exactInputs !== undefined
  const showManagedHumanInputs = isHuman && managed
  const humanInputState = showManagedHumanInputs
    ? readHumanTaskViewState(shape.meta?.humanTaskView, humanInst).status
    : undefined
  const humanNeedsRecheck = Boolean(recheckMessage || humanInputState === 'unavailable')
  const inputProblem = missingScope || exactInputs?.state === 'unavailable' || humanNeedsRecheck
  const inputPending = !inputProblem && ((showScopedInputs && exactInputs?.state !== 'ready') || humanInputState === 'unassigned')
  const inputFixed = !inputProblem && (exactInputs?.state === 'ready' || humanInputState === 'ready')
  const reviewHasMaterial = upstreamItems.some((item) => item.value !== undefined)
  const inputBytes = exactInputs?.state === 'ready' ? exactInputs.budget.visibleBytes : upstreamItems.reduce((sum, item) => sum + estimateNodeValueBytes(item.value), 0)

  const hostStatus = collaborationStatus(collabView, collabLoad.state)
  const canvasRunning = ['pending', 'queued', 'running'].includes(shape.props.exec)
  const localLaunch = launch?.key === launchKey ? launch : undefined
  // A local launch can explain the interval before the first new receipt. It must
  // never replace host evidence about a stale, blocked, uncertain or human wait.
  const launchPrecedesHost = Boolean(localLaunch &&
    (!collabView || localLaunch.previousRevision === revision) &&
    ['no-task', 'loading', 'ready', 'finished', 'failed', 'cancelled', 'delivered'].includes(hostStatus.phase))
  const localStatus: AgentStageStatusView = {
    phase: 'running',
    label: localLaunch?.phase === 'starting' || (!localLaunch && shape.props.exec !== 'running')
      ? '正在启动任务…' : 'AI 正在执行'
  }
  const stageStatus: AgentStageStatusView = shape.props.nodeType === 'agent'
    ? launchPrecedesHost || (!localLaunch && canvasRunning && ['no-task', 'loading', 'ready'].includes(hostStatus.phase))
      ? localStatus : hostStatus
    : busy ? isHuman ? { phase: 'running', label: '正在保存本轮决定' } : localStatus
      : isHuman ? humanNeedsRecheck ? { phase: 'blocked', label: '输入待核对' }
        : pending ? { phase: 'delivery-pending', label: '已提交，待流程继续' }
        : humanInst?.status === 'completed' ? { phase: 'finished', label: '人工步骤已完成' }
        : draftOnly ? { phase: 'ready', label: '尚未轮到本步骤' }
        : { phase: 'decision-pending', label: '等待人工交付' }
      : canvasRunning ? localStatus
      : reviewDecision ? { phase: 'finished', label: '审核记录已保存' }
      : firstSelfOutput ? { phase: 'finished', label: '本地结果已保存' }
      : { phase: 'no-task', label: '尚未启动' }
  const configFrozen = configuration.locked || busy || frozenAgentConfiguration(collabView?.task) ||
    ['pending', 'queued', 'running'].includes(shape.props.exec) || (isHuman && managed)
  const discussWithModel = !inputProblem && canDecideInWorkbench(collabView)
  const collabReady = !busy && discussWithModel
  const discussionPreflight: DiscussionPreflight = scopedDiscussion && discussWithModel
    ? scopedDiscussionPreflight(collabView, discussionChoice, chatInput)
    : { additionalBytes: 0 }
  const discussionBlocked = Boolean(
    scopedDiscussion && discussWithModel &&
    (discussionPreflight.issue || currentDiscussionProblem?.refreshRequired)
  )
  const sendDiscussion = (): void => {
    if (discussionBlocked || missingScope) return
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
  const proposalVerified = Boolean(gate?.proposalRefs.length && gate.proposalRefs.every((ref) => currentPreviews[previewKey(ref)]?.status === 'ready'))
  const gateCanAdopt = !gate || (canSubmitDecision(gate, adoptDecision, selectedCandidate, editedOutput) &&
    (selectedCandidate ? selectedPreview?.status === 'ready' : proposalVerified))
  const chooseReply = Boolean(collabReady && gate?.allowed.includes('respond') &&
    !editing && (!gate.allowed.includes('approve') || (!selectedCandidate && !gate.proposalRefs.length)))
  const needsRecheck = missingScope || exactInputs?.state === 'unavailable' ||
    ['stale', 'unavailable', 'blocked', 'external-unknown'].includes(stageStatus.phase)
  const recheckAtInput = mode === 'human' ? humanNeedsRecheck
    : (mode === 'ai' || mode === 'collab') && inputProblem && needsRecheck
  const refreshCurrentTask = (): void => { void loadCollab() }

  const refreshHumanTask = async (): Promise<void> => {
    if (!humanNeedsRecheck || pending || busy) return
    const owner = previewOwner.current
    const current = editor.getShape<NodeCardShape>(shapeId)
    const instance = current ? parseHumanInstance(current) : null
    const coordinator = humanTaskOwner(editor, shapeId)
    if (!current || !instance?.binding || !coordinator ||
        readHumanTaskViewState(current.meta.humanTaskView, instance).status !== 'ready') {
      setHumanCheck({ key: humanKey, message: '当前没有可核对的本轮输入。请返回画布，从对应流程的待办打开当前任务。草稿会保留。' })
      return
    }
    setBusy(true)
    try {
      const result = await window.api.flowRunOverview({ projectId, nodeId: coordinator })
      if (!owner || previewOwner.current !== owner) return
      const latest = editor.getShape<NodeCardShape>(shapeId)
      if (result.ok && result.data.projectId === projectId &&
          result.data.overview?.nodeId === coordinator &&
          isCurrentHumanWait(result.data.overview, shapeId, instance.binding) &&
          latest?.meta.humanTaskView === current.meta.humanTaskView &&
          latest?.meta.humanTask === current.meta.humanTask &&
          humanTaskOwner(editor, shapeId) === coordinator) {
        setHumanCheck(undefined)
      } else {
        setHumanCheck({ key: humanKey, message: '当前轮次尚未匹配。请返回画布打开对应流程的当前待办，草稿仍保留。' })
      }
    } catch {
      if (previewOwner.current === owner)
        setHumanCheck({ key: humanKey, message: '暂时无法读取当前任务，草稿仍保留。请稍后重试。' })
    } finally {
      setBusy(false)
    }
  }

  // ── 协作动作（讨论 / 采纳提交 / 拒绝） ──
  const runCollabAction = async (
    actionKind: FlowAgentCollaboration['action'],
    accepted?: boolean,
    response?: 'reject' | 'respond'
  ): Promise<void> => {
    if (!collabView || missingScope || busy || collabActionPending.current) return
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
        if (actionKind === 'discuss') revealLatest.current = shapeId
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
    if (!humanCfg || busy || pending || humanNeedsRecheck) return
    setHumanFormError(undefined)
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
        } catch (error) {
          setHumanFormError({ key: humanKey, detail: humanJsonDiagnostic(humanDraft, error) })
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
        if (managed && !draftOnly) setHumanCheck({ key: humanKey, message: action.message })
        else toast(action.message)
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
    const owner = previewOwner.current
    const targetKind = humanCfg.outputType === 'video' ? 'video' : 'image'
    const imported = await window.api.pickMedia(projectId)
    if (!imported.ok || !owner || previewOwner.current !== owner) return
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
    if (staleOrUnverified || busy || (mode === 'review' && !reviewHasMaterial) || (mode === 'collab' && ((!decisionPending && collabLoad.state !== 'empty') || collabActionPending.current)) ||
        (mode === 'ai' && shape.props.nodeType === 'agent' && configFrozen)) return
    const owner = previewOwner.current
    const newRun = !decisionPending
    if (mode === 'collab') collabActionPending.current = true
    if (newRun) setLaunch({ key: launchKey, previousRevision: revision, phase: 'starting' })
    setBusy(true)
    try {
      await ensureCanvasSaved(projectId)
      if (mode === 'collab' && (!owner || previewOwner.current !== owner)) return
      if (newRun) setLaunch({ key: launchKey, previousRevision: revision, phase: 'running' })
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
      if (mode === 'collab') collabActionPending.current = false
      if (shape.props.nodeType === 'agent' && previewOwner.current === owner) await loadCollab()
      if (newRun) setLaunch((active) => active?.key === launchKey ? undefined : active)
      setBusy(false)
    }
  }

  // ── 上游撤销 / 从此步重做（先弹影响清单 → 当前态清空受影响下游 → 旧产物软归档历史） ──
  const handleUpstreamRework = async (): Promise<void> => {
    if (refreshStale.length || refreshReadUnknown || busy || stageStatus.phase === 'external-unknown') return
    const owner = previewOwner.current
    const graph = deriveGraph(editor)
    const downstreamIds = collectDownstreamNodeIds(
      graph.edges.map((e) => ({ from: e.from.nodeId, to: e.to.nodeId })),
      shape.id
    )
    const affected = new Set([shape.id, ...downstreamIds])
    const running = (): boolean => useResourceQueue.getState().tasks.some((task) =>
      task.projectId === projectId && affected.has(task.ownerNodeId as TLShapeId))
    if (running()) {
      toast('所选环节或下游正在运行，请先等待结束或停止任务。')
      return
    }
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
    if (!confirmed || !owner || previewOwner.current !== owner || running()) return
    const latestDownstreamIds = collectDownstreamNodeIds(deriveGraph(editor).edges.map((edge) => ({
      from: edge.from.nodeId, to: edge.to.nodeId
    })), shape.id)
    if (JSON.stringify(latestDownstreamIds) !== JSON.stringify(downstreamIds)) {
      toast('下游关系已变化，请重新核对返工范围。')
      return
    }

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
      if (useSaveCoordinator.getState().deps?.projectId !== projectId) return
      const { clearedIds, archivedCount } = archiveAndClearDownstreamCanvasNodes(editor, shape.id)
      await ensureCanvasSaved(projectId)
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

  const restoreArchivedDraft = async (value: HumanTaskValue): Promise<void> => {
    if (!humanCfg || busy || pending || humanCfg.outputType !== value.kind) return
    if (value.kind !== 'text' && value.kind !== 'json') return
    const next = humanDeliveryText(value)
    const owner = previewOwner.current
    if (typedDraft && typedDraft !== next) {
      const proceed = await useConfirmStore.getState().confirm({
        title: '用历史内容替换当前草稿？',
        message: '只替换本页草稿。历史审核和交付状态不会恢复。',
        confirmText: '替换草稿',
        cancelText: '取消'
      })
      if (!proceed) return
    }
    const latest = editor.getShape<NodeCardShape>(shape.id)
    if (!owner || previewOwner.current !== owner || !latest || latest.props.nodeType !== 'human-task' ||
        parseHumanConfig(latest).outputType !== value.kind ||
        JSON.stringify(parseHumanInstance(latest)?.binding) !== JSON.stringify(humanInst?.binding) ||
        pendingHumanDelivery(latest.meta, parseHumanInstance(latest)?.revision ?? 1)) return
    setHumanDraft(next)
    setShowHistory(false)
    toast('已带入草稿，请核对本轮输入后再提交')
  }

  const copyText = (text: string): void => {
    void navigator.clipboard.writeText(text).then(
      () => toast('已复制'),
      () => toast('复制失败')
    )
  }

  const adoptCandidate = (versionId: string, val?: NodeValue): void => {
    if (!collabReady) return
    setSelectedCandidateId(versionId)
    setEditCandidateId('')
    if (val) {
      if (val.kind === 'json' || val.kind === 'camera') {
        setOutputDraft(JSON.stringify(val.data, null, 2))
      } else if (val.kind === 'text' || val.kind === 'markdown') {
        setOutputDraft(val.text)
      }
    }
    toast(gate ? '已选择候选，尚未确认交付' : '已复制到交付草稿，尚未提交')
  }

  const switchStage = (targetId: string): void => {
    const id = (targetId.startsWith('shape:') ? targetId : createShapeId(targetId)) as TLShapeId
    useNodePanelStore.getState().open('stage-studio', id, 'collaboration')
  }

  const refreshNames: Record<string,string> = Object.fromEntries(stageList.map(item=>[item.id,item.props.title||item.id]))
  for(const item of observedRun?.graph?.nodes??[])refreshNames[item.nodeId]=item.title||refreshNames[item.nodeId]||item.nodeId
  const waitingRefresh = refreshDiscovery.ready&&refreshDiscovery.value?.receipt?.state==='waiting'
    ?refreshDiscovery.value.receipt.humanWait:undefined
  const submittedRefreshHuman = refreshScope&&waitingRefresh?.nodeId===shapeId&&pending?.binding&&
    pending.binding.runId===refreshScope.runId&&waitingRefresh.taskId===pending.binding.taskId&&
    waitingRefresh.waitRevision===pending.binding.waitRevision
    ?{nodeId:shapeId,taskId:pending.binding.taskId,waitRevision:pending.binding.waitRevision}:undefined
  const beforeRefreshHumanResume = async(wait:RefreshHumanWait):Promise<boolean>=>{
    const owner=previewOwner.current
    const matches=():boolean=>{
      const latest=editor.getShape<NodeCardShape>(shapeId)
      if(!owner||previewOwner.current!==owner||!refreshScope||wait.nodeId!==shapeId||
        !latest||latest.props.nodeType!=='human-task')return false
      const instance=parseHumanInstance(latest)
      const submission=instance?pendingHumanDelivery(latest.meta,instance.revision):null
      return submission?.binding?.runId===refreshScope.runId&&submission.binding.taskId===wait.taskId&&
        submission.binding.waitRevision===wait.waitRevision
    }
    if(!matches())return false
    await ensureCanvasSaved(projectId)
    return matches()
  }
  const historicalOutput = staleStage?<StageRefreshHistorical
    key={JSON.stringify([projectId,shapeId,staleBinding])} projectId={projectId} binding={staleBinding}
    names={refreshNames} renderValue={value=><MultimodalValueView value={value} compact/>}/>
    :refreshReadUnknown?<p role="alert" className="ass-context-notice">更新范围尚未核实，暂不将旧结果展示为正式交付。</p>:undefined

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
      onClose={()=>void leaveWorkspace(onClose)}
    >
      {/* 44px 极简顶栏 */}
      <header className="ass-topbar">
        <div className="ass-topbar-left">
          <button type="button" className="ass-ghost-btn" onClick={()=>void leaveWorkspace(onClose)}>
            <Icon name="fullscreen-exit" size={13} />
            <span>返回画布</span>
          </button>
          <span className="ass-divider" />
          <span className={`ass-dot ${meta.tone}`} />

          <h1 className="ass-stage-title" title={shape.props.title || '环节工作台'}>{shape.props.title || '环节工作台'}</h1>
          <span className={`ass-mode-chip ${meta.tone}`}>{meta.label}</span>
          <StageStatus status={staleOrUnverified ? {phase:'stale', label: staleStage ? '待更新' : '更新范围待核对'} : stageStatus} className="ass-task-status" />
        </div>

        {/* 居中紧凑阶段切换 */}
        {stageList.length > 1 && (
          <nav ref={switcherRef} className="ass-stage-switcher" aria-label="切换环节">
            {stageList.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-current={item.id === shape.id ? 'step' : undefined}
                title={item.props.title || '环节'}
                className={`ass-switch-pill${item.id === shape.id ? ' is-current' : ''}`}
                onClick={() => void leaveWorkspace(()=>switchStage(item.id))}
              >
                <span>{item.props.title || '环节'}</span>
                {workspaceEnabled===wsKey && (coordinatorRun?.staleNodeIds?.includes(item.id) || historicalIds.includes(item.id)) && <small>待更新</small>}
                {workspaceEnabled===wsKey && coordinatorRun?.children.some(c=>c.nodeId===item.id&&c.state==='waiting'&&c.waitKind==='human') && <small>待决定</small>}
              </button>
            ))}
          </nav>
        )}

        <div className="ass-topbar-right">
          {stageTarget && workspaceEnabled===wsKey && <button className="ass-ghost-btn" type="button" aria-pressed={inWorkspace}
            onClick={()=>void leaveWorkspace(()=>setWorkspaceWanted(!workspaceWanted))}>{inWorkspace?'返回正式工作台':'打开环节试稿'}</button>}
          {archived.length > 0 && (
            <button
              type="button"
              className={`ass-ghost-btn${showHistory ? ' is-active' : ''}`}
              aria-expanded={showHistory}
              onClick={() => setShowHistory((v) => !v)}
            >
              <Icon name="history" size={12} />
              <span>历史 {archived.length}</span>
            </button>
          )}
          <button
            type="button"
            className="ass-ghost-btn"
            disabled={configFrozen}
            onClick={() => { if (!configFrozen) void leaveWorkspace(()=>useNodePanelStore.getState().open('contract', shape.id, 'settings')) }}
            title={configFrozen ? '本轮配置不可修改' : '高级设置'}
            aria-label="高级设置"
          >
            <Icon name="settings" size={12} />
          </button>
          <button
            type="button"
            className="ass-ghost-btn"
            disabled={inWorkspace || busy || historicalIds.length > 0 || refreshReadUnknown || stageStatus.phase === 'external-unknown'}
            title={stageStatus.phase === 'external-unknown' ? '请先核对外部结果，不要重复运行。' : historicalIds.length ? '存在待更新环节，请使用选择性更新；旧重做会归档受影响结果。' : '旧式重做将归档受影响结果，需另行确认。'}
            onClick={() => void handleUpstreamRework()}
          >
            <Icon name="reset" size={12} />
            <span>从此步重做</span>
          </button>
        </div>
      </header>

      {showRefresh&&refreshScope&&refreshPorts&&<StageSelectiveRefresh key={JSON.stringify(refreshScope)}
        scope={refreshScope} api={refreshPorts} names={refreshNames} staleNodeIds={refreshStale}
        disabled={busy||!refreshDiscovery.ready} resumeAvailable={!!refreshDiscovery.value?.resumeAvailable}
        onReadRun={()=>{refreshDiscovery.reload();window.dispatchEvent(new Event('canvas-agent-task-updated'));refreshCurrentTask()}}
        onOpenHumanGate={id=>void leaveWorkspace(()=>switchStage(id))}
        submittedHumanWait={submittedRefreshHuman} beforeResumeHuman={beforeRefreshHumanResume}/>}
      {refreshDiscovery.failed&&refreshReadUnknown&&<p className="ass-config-notice" role="alert">
        {refreshDiscovery.message||'更新范围暂不可核对。'}
        <button type="button" className="ass-chip-btn" onClick={refreshDiscovery.reload}>重新读取更新范围</button>
      </p>}

      {configFrozen && (mode !== 'human' || !draftOnly) && (
        <p className="ass-config-notice" data-agent-config-frozen role="status">
          {configuration.reason === 'checking' && !frozenAgentConfiguration(collabView?.task) ? '正在核对当前任务是否可编辑。'
            : configuration.reason === 'unavailable' && !frozenAgentConfiguration(collabView?.task) ? '当前无法确认可编辑性，暂不改动配置。'
            : FROZEN_AGENT_CONFIGURATION}
        </p>
      )}

      {showHistory && archived.length > 0 && (
        <AgentStageHistory items={archived} nodeType={shape.props.nodeType}
          draftType={!pending && !busy ? deliveryType : undefined}
          onUse={(value) => void restoreArchivedDraft(value)} onForkText={inWorkspace ? text=>void workspaceNav.current?.fromHistory(text) : undefined} />
      )}

      {/* 两栏主体：左 320px（上输入 / 下输出） + 右 ~72% 主工作台 */}
      {inWorkspace && stageTarget && wsApi ? <StageWorkspacePanel key={wsKey} api={wsApi} target={stageTarget} memory={stageMemory} controlRef={workspaceNav}
        stageNames={(()=>{
          // Graph keys are node IDs; fixed-order stage keys are not necessarily node IDs.
          const names:Record<string,string>=Object.fromEntries(stageList.map(n=>[n.id,n.props.title||n.id]))
          for(const node of coordinatorRun?.graph?.nodes??[])names[node.nodeId]=node.title||names[node.nodeId]||node.nodeId
          if(coordinatorId && coordinatorRun?.executionMode==='fixed-order'){
            const owner=editor.getShape<NodeCardShape>(coordinatorId as TLShapeId)
            try{
              const stages=(JSON.parse(owner?.props.config||'{}') as {stages?:{stageKey:string;nodeId:string}[]}).stages??[]
              for(const stage of stages)if(names[stage.nodeId])names[stage.stageKey]=names[stage.nodeId]
            }catch{ /* unknown labels remain their real host keys */ }
          }
          return names
        })()}
        onReadFormal={refreshCurrentTask}
        onContinueOriginal={!staleOrUnverified&&decisionPending&&!busy?()=>void runThisStage():undefined}
        adoptionBase={(()=>{
          if(staleOrUnverified||!scopedDiscussion||!collabView)return
          const waiting=collabView.task.state==='waiting' && gate?.purpose==='adoption' && gate.allowed.includes('edit') && !decisionPending
          const refs=waiting?gate.proposalRefs:delivery.state==='confirmed'?delivery.refs:[]
          if(refs.length!==1)return
          const loaded=currentPreviews[previewKey(refs[0])]
          if(loaded?.status!=='ready'||(loaded.value.kind!=='text'&&loaded.value.kind!=='json'))return
          return {versionId:refs[0].versionId}
        })()}
        fixed={<ScopedInputProjection view={collabView} scopedDeclared/>}
        formalHeading={staleOrUnverified?'历史交付':undefined}
        formal={historicalOutput||<DeliveryVersions delivery={delivery} preview={ref=>{
          const item=currentPreviews[previewKey(ref)]
          return item?.status==='ready'?<MultimodalValueView value={item.value} compact/>:<p>正式版本正文尚未读取。</p>
        }}/>}
        formalText={(()=>{if(staleOrUnverified||delivery.state!=='confirmed'||delivery.refs.length!==1)return
          const item=currentPreviews[previewKey(delivery.refs[0])]
          if(item?.status!=='ready')return
          return item.value.kind==='text'||item.value.kind==='markdown'?item.value.text:item.value.kind==='json'?JSON.stringify(item.value.data,null,2):undefined})()}
      /> : <div className="ass-body">
        {/* 左栏：契约 I/O 栏 */}
        <aside className="ass-io-rail" data-input-room={inputFixed && !pending && delivery.state === 'none' && !firstSelfOutput ? 'expanded' : undefined}>
          {/* 左上：输入 */}
          <StageSection kind="inputs" title="本步最小必要输入" className="ass-io-half ass-io-inputs">
            <div className="ass-io-head">
              <span className="ass-io-title">
                <span className="ass-head-dot is-cyan" />
                {showScopedInputs || showManagedHumanInputs ? '本步最小输入' : '上游输入预览'}
              </span>
              <span className="ass-budget-text" data-input-state={inputProblem ? 'problem' : inputPending ? 'pending' : inputFixed ? 'fixed' : 'preview'}>
                {inputProblem ? '待核对' : inputPending ? '尚未冻结' : inputFixed ? '已固定' : '约 ' + formatBytes(inputBytes)}
              </span>
            </div>
            <div className="ass-io-scroll">
              {scopedDiscussion && collabView && !missingScope && (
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
               {missingScope ? <div className="ass-context-notice" role="alert">本轮固定输入已失效，请重新读取任务。</div>
                : humanNeedsRecheck ? <div className="ass-context-notice" role="alert">
                  {recheckMessage ?? '本轮输入无法核对，已隐藏上一次材料。请重新读取任务。'}
                </div>
                : showScopedInputs ? <ScopedInputProjection view={collabView} scopedDeclared={scopedDeclared} /> : upstreamItems.length === 0 ? (
                <div className="ass-empty-slot">{draftOnly ? '本步骤尚未收到输入，当前仅保存草稿' :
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
              {recheckAtInput && <button type="button" className="ass-chip-btn ass-recheck-input"
                data-agent-primary="recheck" disabled={busy || (mode === 'human' && Boolean(pending))}
                onClick={mode === 'human' ? () => void refreshHumanTask() : refreshCurrentTask}>
                重新读取任务
              </button>}
            </div>
          </StageSection>

          {/* 左下：正式交付，不把对话、草稿或采用决定当成交付。 */}
          <StageSection kind="delivery" title={staleOrUnverified?"历史交付":"正式交付"} className="ass-io-half ass-io-outputs">
            <div className="ass-io-head">
              <span className="ass-io-title">
                <span className="ass-head-dot is-amber" />
                {staleOrUnverified?'历史交付':'正式交付'} · {outputTypeBadge}
              </span>
            </div>

            <div className="ass-io-scroll">
              {stageStatus.phase === 'external-unknown' && <p className="ass-context-notice" role="alert">
                先核对外部结果，不要重复运行。重新读取任务只检查状态，不会重发请求。
              </p>}
              {historicalOutput||(mode === 'human' && humanCfg ? (
                <div className="agent-delivery-versions" data-agent-delivery-state={
                  humanInst?.status === 'completed' && firstSelfOutput ? 'local-result' : pending ? 'pending' : 'none'
                }>
                  <p role="status">{humanInst?.status === 'completed' && firstSelfOutput ? '人工结果已保存；由流程确认是否已交接。'
                    : pending ? '提交已保存。继续当前流程后才会应用。' : '本轮还没有正式交付。'}</p>
                  {humanInst?.status === 'completed' && firstSelfOutput && <MultimodalValueView value={firstSelfOutput} />}
                </div>
              ) : shape.props.nodeType === 'agent' ? (
                <>
                  <DeliveryVersions delivery={launchPrecedesHost
                    ? { state: 'none', message: '本轮正在启动，暂时没有可确认的正式交付。', refs: [] }
                    : recheckAtInput && delivery.state === 'unavailable'
                      ? { ...delivery, message: '本轮交付暂不可核对。' }
                      : delivery} preview={(ref) => {
                    const preview = currentPreviews[previewKey(ref)]
                    return preview?.status === 'ready' ? <MultimodalValueView value={preview.value} compact />
                      : preview?.status === 'error'
                        ? <p>版本正文暂不可读。<button type="button" className="ass-chip-btn" disabled={busy} onClick={refreshCurrentTask}>重新读取版本</button></p>
                        : <p>正在读取版本正文…</p>
                  }} />
                  {!launchPrecedesHost && !collabView?.workbench && !scopedDiscussion && !decisionPending && firstSelfOutput && (
                    <div className="ass-artifact-card">
                      <p>旧版节点已保存产出（不是本轮交付确认）</p>
                      <MultimodalValueView value={firstSelfOutput} compact />
                    </div>
                  )}
                </>
              ) : mode === 'review' ? (
                reviewDecision ? (
                  <div className={`ass-verdict-card ${reviewDecision.passed ? 'is-pass' : 'is-fail'}`}>
                    <div className="ass-verdict-head">
                      <span>{reviewDecision.passed ? '✓ 通过放行' : '↩ 驳回返工'}</span>
                      <span>第 {reviewDecision.reviewRevision + 1} 轮</span>
                    </div>
                    <p className="ass-verdict-text">{reviewDecision.feedback}</p>
                    <p>已保存审核记录，流程交接需另行确认。</p>
                  </div>
                ) : (
                  <div className="ass-empty-slot">待审核裁决</div>
                )
              ) : firstSelfOutput ? (
                <div data-agent-delivery-state="local-result">
                  <p>本地已保存结果，不是流程交付确认。</p>
                  <MultimodalValueView value={firstSelfOutput} />
                </div>
              ) : (
                <div className="ass-empty-slot">待执行产出</div>
              ))}
            </div>

            {/* 左下角固定主操作 */}
            <div className="ass-io-footer">
              {mode === 'collab' && !staleOrUnverified && !recheckAtInput && (decisionPending || needsRecheck || !collabView || collabReady) && (
                <button
                  type="button"
                  className="ass-primary-cta is-cyan"
                  data-agent-primary={needsRecheck ? 'recheck' : decisionPending ? 'continue' : !collabView ? 'start' : chooseReply ? 'respond' : editing ? 'edit' : 'approve'}
                  disabled={busy || (!decisionPending && !needsRecheck && (collabView
                    ? !collabReady || (chooseReply ? !chatInput.trim() : !gateCanAdopt || Boolean(selectedCandidateId && selectedPreview?.status !== 'ready'))
                    : collabLoad.state !== 'empty'))}
                  onClick={() => {
                    if (needsRecheck) refreshCurrentTask()
                    else if (decisionPending) void runThisStage()
                    else if (!collabView) void runThisStage()
                    else if (chooseReply) void runCollabAction('submit', false, 'respond')
                    else void runCollabAction('submit', true)
                  }}
                >
                  {needsRecheck ? '重新读取任务'
                    : decisionPending ? decisionPending.coordinatorNodeId ? '继续所属流程 →' : '继续当前任务 →'
                    : collabView ? chooseReply ? '回复（不采用）'
                      : editing ? '确认修改并交付 →'
                      : gate && !selectedCandidateId ? '采用当前提案 →' : '确认交付 →'
                    : collabLoad.state === 'empty' ? '启动本步对话' : '正在读取协作状态…'}
                </button>
              )}
              {mode === 'collab' && !staleOrUnverified && gate && collabReady && (
                <div className="ass-artifact-actions">
                  {!chooseReply && gate.allowed.includes('respond') && <button type="button" className="ass-chip-btn" disabled={!chatInput.trim()} onClick={() => void runCollabAction('submit', false, 'respond')}>回复（不采用）</button>}
                  {gate.allowed.includes('reject') && <button type="button" className="ass-chip-btn" onClick={() => void runCollabAction('submit', false, 'reject')}>拒绝本轮交付</button>}
                </div>
              )}
              {mode === 'ai' && !staleOrUnverified && !recheckAtInput && (
                <button
                  type="button"
                  className="ass-primary-cta is-cyan"
                  disabled={busy || (configFrozen && !needsRecheck)}
                  data-agent-action="run-stage"
                  data-agent-primary={needsRecheck ? 'recheck' : 'start'}
                  onClick={needsRecheck ? refreshCurrentTask : () => void runThisStage()}
                >
                  {needsRecheck ? '重新读取任务' : busy || configFrozen ? '任务进行中…' : '运行本步'}
                </button>
              )}
              {mode === 'review' && !staleOrUnverified && (
                <button
                  type="button"
                  className="ass-primary-cta is-cyan"
                  disabled={busy || !reviewHasMaterial || canvasRunning}
                  data-agent-action="run-stage"
                  data-agent-primary="review"
                  onClick={() => void runThisStage()}
                >
                  {busy || canvasRunning ? '审核中…' : !reviewHasMaterial ? '等待待审材料' : reviewDecision ? '复审当前版本' : '执行审核'}
                </button>
              )}
            </div>
          </StageSection>
        </aside>

        {/* 右栏：72% 超大主工作台（4 形态自适应，零冗余文案） */}
        <section className="ass-workspace">
          {mode === 'human' && humanCfg && (
            <StageSection kind="candidate" title="当前候选" className="ass-ws-scroll ass-ws-human">
              <h2 className="ass-section-label">当前候选 {pending ? '· 提交待应用' : '· 人工草稿'}</h2>
              <div className="ass-ws-toolbar">
                <AppSelect
                  modal
                  disabled={busy || managed || pending?.value.kind === humanCfg.outputType}
                  aria-label="交付类型"
                  className="ass-select-type"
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
                    className="ass-select-source"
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
                humanMediaPath ? (
                  <div className="ass-dropzone is-preview">
                    {humanCfg.outputType === 'video'
                      ? <video className="ass-stage-media" src={mediaUrl(humanMediaPath)} controls />
                      : <img className="ass-stage-media" src={mediaUrl(humanMediaPath)} alt="已选媒体" />}
                  </div>
                ) : (
                  <button type="button" className="ass-dropzone" disabled={busy || Boolean(pending)} onClick={() => void pickHumanMedia()}>
                    <span className="ass-dropzone-empty">
                      <Icon name="upload" size={28} />
                      <span>{pending ? '已提交' : '点击上传'}{humanCfg.outputType === 'video' ? '视频' : '图片'}</span>
                    </span>
                  </button>
                )
              ) : (
                <>
                  <textarea className="ass-ws-editor" aria-label="人工交付内容" readOnly={Boolean(pending)}
                    aria-invalid={formError ? true : undefined}
                    aria-describedby={formError ? 'stage-human-format-error' : undefined}
                    value={humanDraft}
                    placeholder={humanCfg.outputType === 'json' ? '输入或粘贴 JSON…' : '输入或粘贴内容…'}
                    onChange={(e) => { setHumanFormError(undefined); setHumanDraft(e.target.value) }} />
                  {formError && <p id="stage-human-format-error" className="ass-context-notice" role="alert">
                    <strong>JSON 格式无效</strong>。{formError}
                  </p>}
                </>
              )}
              {!humanNeedsRecheck && <div className="ass-human-submit">
                <button type="button" className="ass-primary-cta is-cyan"
                  data-agent-primary="submit-human" disabled={busy || Boolean(pending)}
                  onClick={() => void submitHumanDelivery()}>
                  {pending ? (submittedRefreshHuman ? '已提交 · 在选择性更新中继续本次任务' : '已提交 · 返回画布运行后应用') : draftOnly ? '保存草稿 · 尚未轮到本步骤' : '确认交付 →'}
                </button>
              </div>}
            </StageSection>
          )}

          {mode === 'collab' && (
            <div className="ass-ws-chat">
              <div ref={chatStreamRef} className="ass-chat-stream" tabIndex={0} aria-label="讨论消息">
                {!collabView ? (
                  collabLoad.state === 'error' ? (
                    <div className="ass-chat-empty">
                      <p role="alert">{collabLoad.message}</p>
                      <p>在左侧重新读取任务。未发送的问题会保留。</p>
                    </div>
                  ) : (
                    <div className="ass-chat-empty" role="status">
                      {collabLoad.state === 'empty' ? '等待启动本步对话' : '正在读取协作记录…'}
                    </div>
                  )
                ) : (
                  <>
                    <StageSection kind="candidate" title="当前候选" className="ass-candidate-stack">
                      <h2 className="ass-section-label">当前候选 <span>候选不是正式交付</span></h2>
                      {!candidates.length && !collabView.workingDraft && <p className="ass-empty-slot">本轮还没有候选。可以先查阅输入，或在等待人工时与 AI 讨论。</p>}
                      {(selectedCandidateId || !gate && !scopedDiscussion) && !missingScope && (
                        <div className="ass-artifact-card ass-candidate-selection">
                          {selectedCandidateId && <p role="status">{selectedCandidate
                            ? '候选已选中，尚未采用。'
                            : '原选候选已不在本轮，请重新选择。'}</p>}
                          {editing ? (
                            <textarea className="ass-output-editor" aria-label="修改交付版本" value={outputDraft}
                              disabled={busy} onChange={(e) => setOutputDraft(e.target.value)} />
                          ) : !gate && !scopedDiscussion ? (
                            <textarea className="ass-output-editor" aria-label="交付草稿" value={outputDraft}
                              placeholder="编辑交付草稿（未提交）" onChange={(e) => setOutputDraft(e.target.value)} />
                          ) : null}
                          {parsedEdit && 'error' in parsedEdit && <p role="alert">{parsedEdit.error}</p>}
                          {editing ? (
                            <button type="button" className="ass-chip-btn" disabled={busy} onClick={() => setEditCandidateId('')}>取消改稿</button>
                          ) : gate && editable && gate.allowed.includes('edit') ? (
                            <button type="button" className="ass-chip-btn" disabled={!collabReady}
                              onClick={() => { setOutputDraft(editable.body); setEditCandidateId(selectedCandidateId) }}>编辑后采用</button>
                          ) : null}
                          {selectedCandidateId && (
                            <button type="button" className="ass-chip-btn" disabled={busy}
                              onClick={() => { setSelectedCandidateId(''); setEditCandidateId('') }}>清除候选选择</button>
                          )}
                        </div>
                      )}
                      {!missingScope && collabView.workingDraft !== undefined &&
                        !candidates.some((ref) => {
                          const candidate = currentPreviews[previewKey(ref)]
                          return candidate?.status === 'ready' &&
                            (candidate.value.kind === 'text' || candidate.value.kind === 'markdown') &&
                            candidate.value.text === collabView.workingDraft
                        }) && (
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
                            {!gate && !scopedDiscussion && (
                              <button type="button" className="ass-chip-btn" disabled={!collabReady}
                                onClick={() => {
                                  setSelectedCandidateId('')
                                  setOutputDraft(collabView.workingDraft ?? '')
                                  toast('已复制到交付草稿，尚未提交')
                                }}>复制到交付草稿</button>
                            )}
                          </div>
                        </div>
                        <pre className="ass-code-block">{collabView.workingDraft}</pre>
                      </div>
                    )}

                    {[...new Map(candidates.map((ref) => [ref.versionId, ref])).values()].map((ref, idx) => {
                      const { versionId } = ref
                      const item = currentPreviews[previewKey(ref)]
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
                            <code title={versionId}> · {versionId.slice(0, 12)}</code>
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
                              disabled={!collabReady}
                              onClick={() => adoptCandidate(versionId, val)}
                            >
                              {selectedCandidateId === versionId ? '✓ 已选择' : '选择交付候选'}
                            </button>
                          </div>
                        </div>
                        <div className="ass-artifact-body">
                          <MultimodalValueView value={val} />
                        </div>
                      </div>
                      )
                    })}

                    </StageSection>
                    <h2 className="ass-section-label">讨论与笔记</h2>
                    {collabView.messages.map((msg) => (
                      <div className="ass-chat-turn" key={msg.eventId}>
                        {msg.text && (
                          <div className="ass-bubble is-user">
                            <span className="ass-bubble-head">{msg.kind === 'note' ? '我的笔记 · 未发送' : msg.kind === 'submit' ? '人工决定' : '我的消息'}</span>
                            <div className="ass-bubble-text">{msg.text}</div>
                          </div>
                        )}
                        {msg.reply && (
                          <div className="ass-bubble is-ai">
                            <div className="ass-bubble-head">
                              <span>AI 回复 · 未交付</span>
                              <div className="ass-artifact-actions">
                                <button
                                  type="button"
                                  className="ass-chip-btn"
                                  onClick={() => copyText(msg.reply ?? '')}
                                >
                                  复制
                                </button>
                                {!gate && !scopedDiscussion && (
                                  <button type="button" className="ass-chip-btn" disabled={!collabReady}
                                    onClick={() => {
                                      setSelectedCandidateId('')
                                      setOutputDraft(msg.reply ?? '')
                                      toast('已复制到交付草稿，尚未提交')
                                    }}>复制到交付草稿</button>
                                )}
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
                  placeholder={discussWithModel ? '输入问题，与 AI 讨论…' : '记录笔记（不发送给 AI）…'}
                  disabled={busy || !collabView || missingScope}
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
                  disabled={busy || !collabView || !chatInput.trim() || discussionBlocked || missingScope}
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
                <label className="ass-section-label" htmlFor="stage-prompt">提示词 / 指令</label>
                <textarea
                  className="ass-prompt-input"
                  id="stage-prompt"
                  readOnly={configFrozen}
                  rows={3}
                  value={shape.props.text}
                  placeholder="描述本步处理要求…"
                  onChange={(e) => {
                    if (!configFrozen) editor.updateShape({
                      id: shape.id,
                      type: 'node-card',
                      props: { text: e.target.value }
                    })
                  }}
                />
              </div>
              <StageSection kind="candidate" title="当前候选" className="ass-ai-stage-output">
                <h2 className="ass-section-label">当前候选</h2>
                {workbench?.candidateRefs.length ? workbench.candidateRefs.map((ref) => {
                  const preview = currentPreviews[previewKey(ref)]
                  return <div className="ass-artifact-card" key={ref.versionId}>
                    <div className="ass-artifact-body">
                      {preview?.status === 'ready' ? <MultimodalValueView value={preview.value} /> : <p>候选尚未读到。</p>}
                    </div>
                  </div>
                }) : <div className="ass-empty-slot">{staleOrUnverified ? '请核对历史交付与选择性更新。' : delivery.state === 'confirmed' ? '请在正式交付区查看已确认版本。' : 'AI 没有待人工采用的候选。'}</div>}
              </StageSection>
            </div>
          )}

          {mode === 'review' && (
            <div className="ass-ws-scroll ass-ws-review">
              <div className="ass-prompt-bar">
                <label className="ass-section-label" htmlFor="stage-review-standard">审核标准</label>
                <textarea
                  className="ass-prompt-input"
                  id="stage-review-standard"
                  readOnly={configFrozen}
                  rows={2}
                  value={shape.props.text}
                  placeholder="输入通过条件…"
                  onChange={(e) => {
                    if (!configFrozen) editor.updateShape({
                      id: shape.id,
                      type: 'node-card',
                      props: { text: e.target.value }
                    })
                  }}
                />
              </div>

              <StageSection kind="candidate" title="本轮待审材料" className="ass-review-grid">
                {!upstreamItems.length && <p className="ass-empty-slot" role="status">暂无待审材料。请返回画布连接本轮输入，再核对高级设置里的审核来源。</p>}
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
              </StageSection>
            </div>
          )}
        </section>
      </div>}
    </ModalShell>
  )
}
