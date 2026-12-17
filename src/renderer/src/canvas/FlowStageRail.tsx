import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createShapeId, useValue, type Editor, type TLShapeId } from 'tldraw'
import { HumanTaskInstanceSchema, HumanTaskNodeConfigSchema } from '@shared/agent-flow/node-contracts'
import { pendingHumanDelivery } from './human-delivery'
import { continueObservedFlow, controlFlowDispatch, flowDispatchAction, flowDispatchLabel, useFlowCoordinator, useFlowDispatchBusy } from './flow-controls'
import { useFlowRunReadout } from './use-flow-run-readout'
import { Icon } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { Tooltip } from '../components/Tooltip'
import { useNodePanelStore } from '../stores/nodePanel'
import { useFlowFocusStore } from '../stores/flowFocus'
import { useGatewayStore } from '../stores/gateway'
import { toast } from '../stores/toast'
import { runNodeManually } from '../engine/executor'
import { ensureCanvasSaved } from './flow-asset-actions'
import { deriveFlowSteps, deriveNow, flowBranchTargets, flowWaitReadout, STATE_META, type FlowStepState } from './flow-overview-model'
import { deriveGraph } from './graph'
import { nodePageIndex } from './node-page-index'
import type { NodeCardShape } from './NodeCardShape'
import './flow-stage-rail.css'

export interface RailStageItem {
  nodeId: string
  title: string
  roleTag: '人工' | '人机' | 'AI' | '审核'
  state: FlowStepState
  statusLabel?: string
  needsYou: boolean
}

interface FlowStageRailProps {
  editor: Editor
  projectId: string
  onOpenOverview?: () => void
}

function discoverFlowMeta(editor: Editor): {
  coordinators: Array<{ nodeId: string; title: string; members: Set<string> }>
  controlledNodeIds: Set<string>
  stageNodes: NodeCardShape[]
} {
  const coordinators: Array<{ nodeId: string; title: string; members: Set<string> }> = []
  const controlledNodeIds = new Set<string>()
  const stageNodes: NodeCardShape[] = []

  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'node-card') continue
    const card = shape as NodeCardShape
    const nt = card.props.nodeType
    if (nt === 'agent') {
      try {
        const cfg = JSON.parse(card.props.config || '{}') as {
          role?: string
          allowedNodeIds?: unknown
          stages?: Array<{ nodeId?: string }>
          graph?: { nodes?: Array<{ nodeId?: string }> }
        }
        if (cfg.role === 'coordinator') {
          const members = new Set<string>()
          if (Array.isArray(cfg.allowedNodeIds)) {
            for (const id of cfg.allowedNodeIds) {
              if (typeof id === 'string') members.add(id)
            }
          }
          if (Array.isArray(cfg.stages)) {
            for (const st of cfg.stages) {
              if (typeof st?.nodeId === 'string' && st.nodeId) members.add(st.nodeId)
            }
          }
          if (Array.isArray(cfg.graph?.nodes)) {
            for (const node of cfg.graph.nodes) {
              if (typeof node?.nodeId === 'string' && node.nodeId) members.add(node.nodeId)
            }
          }
          for (const member of members) controlledNodeIds.add(member)
          coordinators.push({ nodeId: card.id, title: card.props.title || '主控', members })
          continue
        }
      } catch {
        /* ignore malformed config */
      }
      stageNodes.push(card)
    } else if (nt === 'ai-review') {
      try {
        const cfg = JSON.parse(card.props.config || '{}') as { gatedNodeIds?: unknown }
        if (Array.isArray(cfg.gatedNodeIds)) {
          for (const id of cfg.gatedNodeIds) {
            if (typeof id === 'string') controlledNodeIds.add(id)
          }
        }
      } catch {
        /* ignore */
      }
      stageNodes.push(card)
    } else if (nt === 'human-task') {
      stageNodes.push(card)
    }
  }
  return { coordinators, controlledNodeIds, stageNodes }
}

function roleTagForShape(card: NodeCardShape): RailStageItem['roleTag'] {
  if (card.props.nodeType === 'human-task') return '人工'
  if (card.props.nodeType === 'ai-review') return '审核'
  if (card.props.nodeType === 'agent') {
    try {
      const cfg = JSON.parse(card.props.config || '{}') as { interactionMode?: string }
      if (cfg.interactionMode === 'collaborative') return '人机'
    } catch {
      /* ignore */
    }
  }
  return 'AI'
}

function roleTagForOverviewStep(kind: string, participation: string): RailStageItem['roleTag'] {
  if (kind === 'human-task' || participation === 'human') return '人工'
  if (kind === 'review') return '审核'
  if (participation === 'collaborative') return '人机'
  return 'AI'
}

function toShapeId(nodeId: string): TLShapeId {
  return (nodeId.startsWith('shape:') ? nodeId : createShapeId(nodeId)) as TLShapeId
}

function directUpstreamIds(editor: Editor, nodeId: string): Set<string> {
  const graph = deriveGraph(editor)
  const upstream = new Set<string>()
  for (const edge of graph.edges) {
    if (edge.to.nodeId === nodeId) upstream.add(edge.from.nodeId)
  }
  return upstream
}

export function FlowStageRail({ editor, projectId, onOpenOverview }: FlowStageRailProps): React.JSX.Element | null {
  const hasFlowNodes = useValue(
    'flow-stage-rail-presence',
    () => {
      const counts = nodePageIndex(editor).counts
      if (counts.controlFlowNodes > 0) return true
      for (const shape of editor.getCurrentPageShapes()) {
        if (shape.type === 'node-card' && (shape as NodeCardShape).props.nodeType === 'human-task') {
          return true
        }
      }
      return false
    },
    [editor]
  )

  const resetFocus = useFlowFocusStore((s) => s.reset)
  useEffect(() => {
    if (!hasFlowNodes) resetFocus()
    return () => resetFocus()
  }, [hasFlowNodes, resetFocus])

  if (!hasFlowNodes) return null
  return <FlowStageRailContent editor={editor} projectId={projectId} onOpenOverview={onOpenOverview} />
}

function FlowStageRailContent({ editor, projectId, onOpenOverview }: FlowStageRailProps): React.JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  const focusedNodeId = useFlowFocusStore((s) => s.focusedNodeId)
  const spotlightEnabled = useFlowFocusStore((s) => s.spotlightEnabled)
  const showControlRelations = useFlowFocusStore((s) => s.showControlRelations)
  const setFocusedNode = useFlowFocusStore((s) => s.setFocusedNode)
  const setFlowContext = useFlowFocusStore((s) => s.setFlowContext)
  const toggleSpotlight = useFlowFocusStore((s) => s.toggleSpotlight)
  const toggleControlRelations = useFlowFocusStore((s) => s.toggleControlRelations)

  const canvasMeta = useValue('flow-stage-rail-meta', () => discoverFlowMeta(editor), [editor])
  const track = useRef<HTMLDivElement>(null)
  const selection = useFlowCoordinator(editor, projectId, canvasMeta.coordinators)
  const coordinatorId = selection.coordinator?.nodeId ?? null
  const coordinator = canvasMeta.coordinators.find((item) => item.nodeId === coordinatorId)
  const { loaded, refreshFailed, overview: activeOverview } = useFlowRunReadout(projectId, coordinatorId)
  const dispatching = useFlowDispatchBusy(projectId, coordinatorId)
  const dispatchAction = flowDispatchAction(activeOverview)
  const scopeRef = useRef({ editor, projectId, coordinatorId })
  useEffect(() => {
    scopeRef.current = { editor, projectId, coordinatorId }
    return () => { scopeRef.current = { editor, projectId: '', coordinatorId: null } }
  }, [editor, projectId, coordinatorId])
  const isCurrentFlow = (): boolean => scopeRef.current.editor === editor &&
    scopeRef.current.projectId === projectId && scopeRef.current.coordinatorId === coordinatorId

  const derivedActiveSteps = useMemo(() => activeOverview ? deriveFlowSteps(activeOverview) : [], [activeOverview])
  const steps = useMemo<RailStageItem[]>(() => {
    if (activeOverview) {
      const derived = derivedActiveSteps
      if (derived.length > 0) {
        return derived.map((step) => ({
          nodeId: step.nodeId,
          title: step.title,
          roleTag: roleTagForOverviewStep(step.kind, step.participation),
          state: step.state,
          needsYou: step.needsYou
        }))
      }
    }
    // Card-only tasks have a separate draft state; an old completed executor cannot
    // establish completion of a newly configured or newly submitted human delivery.
    const sorted = coordinator
      ? canvasMeta.stageNodes.filter(node => coordinator.members.has(node.id))
      : canvasMeta.stageNodes
    return sorted.map((card): RailStageItem => {
      const state = card.props.exec === 'success' ? 'completed'
        : card.props.exec === 'running' ? 'running' : card.props.exec === 'error' ? 'failed' : 'idle'
      const base: RailStageItem = { nodeId: card.id, title: card.props.title || '未命名',
        roleTag: roleTagForShape(card), state, needsYou: false }
      if (card.props.nodeType !== 'human-task') return base
      try {
        const config = HumanTaskNodeConfigSchema.safeParse(JSON.parse(card.props.config || '{}'))
        const instance = HumanTaskInstanceSchema.safeParse(JSON.parse(String(card.meta?.humanTask || 'null')))
        const pending = pendingHumanDelivery(card.meta, instance.success ? instance.data.revision : 1)
        if (config.success && pending?.value.kind === config.data.outputType)
          return { ...base, state: 'waiting-execution', statusLabel: '已提交，待运行' }
        if (state === 'completed' && (!instance.success || !config.success ||
            instance.data.status !== 'completed' || instance.data.result?.kind !== config.data.outputType))
          return { ...base, state: 'idle', statusLabel: '待交付' }
        if (state === 'completed') return { ...base, statusLabel: '上次已交付' }
      } catch { /* Keep the rail useful with malformed legacy metadata. */ }
      return state === 'completed' ? { ...base, state: 'idle', statusLabel: '待交付' } : base
    })
  }, [activeOverview, derivedActiveSteps, canvasMeta.stageNodes, coordinator])

  const now = useMemo(
    () => (activeOverview ? deriveNow(activeOverview, derivedActiveSteps) : null),
    [activeOverview, derivedActiveSteps]
  )

  const branchEdges = activeOverview?.graph?.edges
  const branchTargets = useMemo(() => flowBranchTargets(branchEdges), [branchEdges])

  const attentionNodeId = useMemo(() => {
    const waiting = steps.find((s) => s.needsYou)
    if (waiting) return waiting.nodeId
    if (now?.tone === 'human' && now.nodeId) return now.nodeId
    return null
  }, [steps, now])

  // 同步受控集合与当前待处理卡点到全局 flowFocus store
  useEffect(() => {
    setFlowContext({
      attentionNodeId,
      controlledNodeIds: canvasMeta.controlledNodeIds
    })
  }, [attentionNodeId, canvasMeta.controlledNodeIds, setFlowContext])

  // 当出现明确待人工处理卡点且当前未手动选中其他节点时，自动聚光到卡点
  useEffect(() => {
    if (attentionNodeId && !focusedNodeId) {
      setFocusedNode(attentionNodeId, directUpstreamIds(editor, attentionNodeId))
    }
  }, [attentionNodeId, focusedNodeId, editor, setFocusedNode])

  const focusStage = useCallback(
    (nodeId: string) => {
      if (focusedNodeId === nodeId) {
        setFocusedNode(null)
        return
      }
      const shapeId = toShapeId(nodeId)
      const exists = editor.getShape(shapeId)
      setFocusedNode(nodeId, directUpstreamIds(editor, nodeId))
      if (exists) {
        const bounds = editor.getShapePageBounds(shapeId)
        if (bounds) editor.centerOnPoint(bounds.center, { animation: { duration: 220 } })
      }
    },
    [editor, focusedNodeId, setFocusedNode]
  )

  const openStudio = useCallback((nodeId: string) => {
    useNodePanelStore.getState().open('stage-studio', toShapeId(nodeId), 'collaboration')
  }, [])

  const activeStageId = steps.some((item) => item.nodeId === focusedNodeId)
    ? focusedNodeId : attentionNodeId ?? steps[0]?.nodeId ?? null
  const waitReadout = activeOverview ? flowWaitReadout(activeOverview, derivedActiveSteps) : null
  const action = !coordinatorId ? 'workspace'
    : !loaded || refreshFailed ? 'refresh'
    : activeOverview?.state === 'blocked' ? 'recheck'
    : activeOverview?.state === 'ready' ? 'overview'
    : activeOverview?.paused && dispatchAction ? 'dispatch'
    : activeOverview?.contextMaterialWait ? 'material'
    : activeOverview?.state === 'waiting' && activeOverview.code === 'HUMAN_ADOPTION_REQUIRED' ? 'adoption'
    : attentionNodeId ? 'workspace'
    : waitReadout ? 'recheck'
    : activeOverview?.state === 'running' ? 'dispatch'
    : activeOverview?.state === 'waiting' ? 'continue'
    : 'start'
  const primaryLabel = dispatching || (busy && action !== 'dispatch') ? '处理中…'
    : action === 'workspace' ? '进入工作台 →'
    : action === 'dispatch' ? (dispatchAction ? flowDispatchLabel(dispatchAction, activeOverview) : '等待状态确认')
    : action === 'continue' ? '继续流程'
    : action === 'material' ? '补充材料'
    : action === 'adoption' ? '查看待采用产出'
    : action === 'refresh' ? (refreshFailed ? '读取失败 · 查看总览' : '读取流程…')
    : action === 'recheck' ? '核对状态'
    : action === 'overview' ? '查看启动状态'
    : activeOverview ? '运行新一轮' : '启动流程'

  const showRunRecord = (target: string): void =>
    useNodePanelStore.getState().open('contract', toShapeId(target), 'run')

  const runPrimaryAction = async (): Promise<void> => {
    if (action === 'workspace') {
      const target = attentionNodeId ?? activeStageId
      if (target) openStudio(target)
      return
    }
    if (action === 'material' || action === 'adoption' || action === 'refresh' || action === 'overview') {
      if (onOpenOverview) onOpenOverview()
      else if (coordinatorId) showRunRecord(coordinatorId)
      return
    }
    if (!coordinatorId || dispatching) return
    if (action === 'recheck') {
      showRunRecord(waitReadout?.nodeId ?? coordinatorId)
      return
    }
    const shapeId = toShapeId(coordinatorId)
    if (action === 'dispatch' && activeOverview && dispatchAction) {
      const result = await controlFlowDispatch(projectId, coordinatorId, activeOverview, () =>
        continueObservedFlow(editor, projectId, shapeId, activeOverview, isCurrentFlow, { dispatchOnly: true }))
      if (result && isCurrentFlow()) toast(result.message)
      return
    }
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      if (action === 'continue' && activeOverview) {
        const result = await continueObservedFlow(editor, projectId, shapeId, activeOverview, isCurrentFlow)
        if (!result.ok && isCurrentFlow()) toast(result.message ?? '继续未确认，请核对流程状态。')
        return
      }
      if (action !== 'start') return
      await ensureCanvasSaved()
      const current = await window.api.inspectFlowAgent({ projectId, nodeId: coordinatorId })
      if (!isCurrentFlow()) return
      if (!current.ok || (current.data && (!activeOverview || current.data.taskId !== activeOverview.taskId ||
        current.data.state !== activeOverview.state || !['completed', 'failed', 'cancelled'].includes(current.data.state)))) {
        toast('任务状态已变化，请核对流程总览。')
        return
      }
      const result = await runNodeManually(editor, projectId, useGatewayStore.getState().providers, shapeId)
      if (result.status === 'failed' && isCurrentFlow()) toast(result.reason ?? '启动失败')
    } catch {
      if (isCurrentFlow()) toast('操作未确认，请检查流程状态')
    } finally {
      busyRef.current = false
      setBusy(false)
      window.dispatchEvent(new Event('canvas-agent-task-updated'))
    }
  }

  const selectedButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const strip = track.current, button = selectedButton.current
    if (!strip || !button) return
    const visible = strip.getBoundingClientRect(), item = button.getBoundingClientRect()
    if (item.left < visible.left) strip.scrollLeft -= visible.left - item.left
    if (item.right > visible.right) strip.scrollLeft += item.right - visible.right
  }, [focusedNodeId, coordinatorId])

  if (!steps.length && !coordinatorId) return null
  const studioTarget = action === 'workspace' ? attentionNodeId ?? activeStageId : null
  const studioTitle = steps.find((step) => step.nodeId === studioTarget)?.title
  return (
    <div className="flow-stage-rail" role="region" aria-label="流程阶段轨">
      {canvasMeta.coordinators.length > 1 && (
        <AppSelect
          aria-label="当前流程"
          className="flow-stage-rail-select"
          value={coordinatorId ?? ''}
          onChange={(event) => selection.select(event.target.value)}
        >
          {canvasMeta.coordinators.map((item) => (
            <option key={item.nodeId} value={item.nodeId}>{item.title}</option>
          ))}
        </AppSelect>
      )}
      <div className="flow-stage-rail-track" ref={track}>
        {steps.map((step) => {
          const isSelected = step.nodeId === focusedNodeId
          const toneClass =
            step.needsYou
              ? 'is-attention'
              : step.state === 'completed' || step.state === 'review-passed'
                ? 'is-done'
                : step.state === 'rejected' || step.state === 'failed' || step.state === 'blocked'
                  ? 'is-danger'
                  : step.state === 'running' || step.state === 'review-pending'
                    ? 'is-running'
                    : ''
          return (
            <div className="flow-stage-rail-item" key={step.nodeId}>
              <button
                type="button"
                className={`flow-stage-pill ${toneClass}${isSelected ? ' is-selected' : ''}`}
                ref={isSelected ? selectedButton : undefined}
                onClick={() => focusStage(step.nodeId)}
                onDoubleClick={() => openStudio(step.nodeId)}
                title={`${step.title}（单击聚光，双击进入工作台）`}
              >
                {branchTargets.has(step.nodeId) && <span>分支</span>}
                <span className="flow-stage-name">{step.title}</span>
                <span className="flow-stage-role">{step.roleTag}</span>
                <span className={`flow-stage-glyph${step.needsYou || step.state === 'running' ? ' is-pulse' : ''}`}>
                  {step.statusLabel ?? STATE_META[step.state].label}
                </span>
              </button>

            </div>
          )
        })}
      </div>

      <div className="flow-stage-rail-actions">
        {steps.length > 1 && <>
          <button type="button" className="flow-rail-icon-btn" aria-label="向前查看阶段" onClick={() => track.current?.scrollBy({ left: -track.current.clientWidth * 0.8 })}>‹</button>
          <span>{steps.length} 个环节</span>
          <button type="button" className="flow-rail-icon-btn" aria-label="向后查看阶段" onClick={() => track.current?.scrollBy({ left: track.current.clientWidth * 0.8 })}>›</button>
        </>}
        {coordinatorId && activeStageId && !attentionNodeId && (
          <Tooltip label="进入当前环节工作台">
            <button
              type="button"
              className="flow-rail-icon-btn"
              aria-label="进入环节工作台"
              onClick={() => openStudio(activeStageId)}
            >
              <Icon name="fullscreen" size={13} />
            </button>
          </Tooltip>
        )}
        <Tooltip label={spotlightEnabled ? '关闭聚光' : '聚光当前步'}>
          <button
            type="button"
            className={`flow-rail-icon-btn${spotlightEnabled && focusedNodeId ? ' is-active' : ''}`}
            aria-label="切换聚光当前步"
            aria-pressed={spotlightEnabled}
            onClick={() => {
              if (!spotlightEnabled && !focusedNodeId && activeStageId) {
                setFocusedNode(activeStageId, directUpstreamIds(editor, activeStageId))
              }
              toggleSpotlight()
            }}
          >
            <Icon name="target" size={13} />
          </button>
        </Tooltip>
        <Tooltip label={showControlRelations ? '隐藏编排虚线' : '显示编排虚线'}>
          <button
            type="button"
            className={`flow-rail-icon-btn${showControlRelations ? ' is-active' : ''}`}
            aria-label="切换编排虚线"
            aria-pressed={showControlRelations}
            onClick={toggleControlRelations}
          >
            <Icon name="state-machine" size={13} />
          </button>
        </Tooltip>
        <button
          type="button"
          className="flow-rail-cta"
          title={studioTitle ? '进入「' + studioTitle + '」工作台'
            : coordinator ? coordinator.title + ' · ' + primaryLabel : undefined}
          disabled={(busy && action !== 'dispatch') || dispatching || Boolean(coordinatorId && !loaded && !refreshFailed) || (action === 'dispatch' && !dispatchAction)}
          onClick={() => void runPrimaryAction()}
        >
          {primaryLabel}
        </button>
      </div>
    </div>
  )
}
