import { usePlanFeature } from './use-plan-feature'
import {FlowPlanComposer} from './FlowPlanComposer'
import { FlowMethodTransfer } from './FlowMethodTransfer'
import { contextMaterialBudget } from '../../../shared/agent-flow/material-budget'
import { publishFlowGraphFromCanvas, restoreFlowGraph } from './flow-build-actions'
import { continueObservedFlow, controlFlowDispatch, flowDispatchAction, flowDispatchLabel, useFlowCoordinator, useFlowDispatchBusy } from './flow-controls'
import { useFlowRunReadout } from './use-flow-run-readout'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createShapeId, type Editor, type TLShapeId } from 'tldraw'
import { Icon, type IconName } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { useNodePanelStore } from '../stores/nodePanel'
import { recoverAdoptionBookmark } from './adoption-receipt'
import { useConfirmStore } from '../stores/confirm'
import { toast } from '../stores/toast'
import { declaredFlowPiIssues } from './flow-pi-readiness'
import { useComputedValue } from './use-computed-value'
import {
  deriveFlowSteps,
  deriveNow,
  eventLabel,
  eventTone,
  flowProgress,
  flowRunStatus,
  flowWaitReadout,
  STATE_META,
  type FlowStep
} from './flow-overview-model'
import './flow-overview.css'

interface FlowOverviewPanelProps {
  editor: Editor | null
  projectId: string
  onClose: () => void
}

interface CoordinatorRef {
  nodeId: string
  title: string
}

const KIND_ICON: Record<string, IconName> = {
  agent: 'agent',
  review: 'ai-review',
  'human-task': 'edit',
  capability: 'play',
  'state-machine': 'state-machine'
}

const KIND_COLOR: Record<string, string> = {
  agent: '#59D4CD',
  review: '#00AEBD',
  'human-task': '#E0A458',
  capability: '#C97152',
  'state-machine': '#49D2EA'
}

/** 从画布节点里发现主控 Agent（role=coordinator），作为总览的根。 */
function discoverCoordinators(editor: Editor | null): CoordinatorRef[] {
  if (!editor) return []
  const found: CoordinatorRef[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'node-card') continue
    const props = shape.props as { nodeType?: string; title?: string; config?: string }
    if (props.nodeType !== 'agent') continue
    try {
      const config = JSON.parse(props.config ?? '{}') as { role?: string }
      if (config.role === 'coordinator') {
        found.push({ nodeId: shape.id, title: props.title || '主 Agent' })
      }
    } catch {
      /* 配置损坏的节点跳过，不阻断总览。 */
    }
  }
  return found
}

function ProgressRing({ percent }: { percent: number }): React.JSX.Element {
  return (
    <div className="fo-ring" role="img" aria-label={`完成 ${percent}%`}>
      <svg viewBox="0 0 36 36" className="fo-ring-svg">
        <path
          className="fo-ring-bg"
          strokeWidth="3.2"
          fill="none"
          d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
        />
        <path
          className="fo-ring-value"
          strokeWidth="3.2"
          strokeLinecap="round"
          fill="none"
          strokeDasharray={`${percent}, 100`}
          d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
        />
      </svg>
      <span className="fo-ring-text">{percent}%</span>
    </div>
  )
}

const BOARD_LANES = ['人工', 'AI', '人机协作'] as const

function boardLane(step: FlowStep): number {
  if (step.kind === 'human-task' || step.participation === 'human') return 0
  return step.participation === 'collaborative' ? 2 : 1
}

function StepCard({
  step,
  onLocate,
  onRework,
  reworkDisabled
}: {
  step: FlowStep
  onLocate: (nodeId: string) => void
  onRework?: () => void
  reworkDisabled: boolean
}): React.JSX.Element {
  const meta = STATE_META[step.state]
  const color = KIND_COLOR[step.kind] ?? '#59D4CD'
  const attention = step.needsYou
  return (
    <div className={`fo-step ${attention ? 'is-attention' : ''} is-${step.state}`}>
      <button
        type="button"
        className="fo-step-card"
        onClick={() => onLocate(step.nodeId)}
        title={`在画布中定位 ${step.title}`}
      >
        <div className="fo-step-head">
          <span className="fo-step-kind" style={{ color, borderColor: `${color}66`, background: `${color}1f` }}>
            <Icon name={KIND_ICON[step.kind] ?? 'agent'} size={12} />
          </span>
          <span className="fo-step-title">{step.title}</span>
          <span className="fo-board-role">{BOARD_LANES[boardLane(step)]}</span>
          {step.humanRole && <span className="fo-board-owner">{step.humanRole.name}</span>}
          <span className="fo-state" style={{ color: meta.color, borderColor: `${meta.color}55`, background: `${meta.color}14` }}>
            <span className={`fo-state-glyph ${step.state === 'running' ? 'is-pulse' : ''}`}>{meta.glyph}</span>
            {meta.label}
          </span>
        </div>
        {step.review && step.kind === 'review' && (
          <div className={`fo-rework ${step.state === 'rejected' ? 'is-fail' : ''}`}>
            <span className="fo-rework-label">
              {step.state === 'rejected' ? '返工中' : '审核门禁'} · 轮次 {step.review.round}/{step.review.maxReworks}
            </span>
            {step.review.feedback && <span className="fo-rework-reason">{step.review.feedback}</span>}
          </div>
        )}
        {step.state === 'gated' && step.gatedBy && (
          <div className="fo-gated-note">🔒 被「{step.gatedBy}」拦截</div>
        )}
        {step.detail && step.kind !== 'review' && step.state !== 'gated' && (
          <div className="fo-step-detail">{step.detail}</div>
        )}
      </button>
      {onRework && (
        <button
          type="button"
          className="fo-btn fo-step-action"
          aria-label={`从「${step.title}」返工`}
          disabled={reworkDisabled}
          onClick={onRework}
        >
          从这里返工
        </button>
      )}
    </div>
  )
}

export function FlowOverviewPanel({ editor, projectId, onClose }: FlowOverviewPanelProps): React.JSX.Element {
  const planEnabled = usePlanFeature(projectId)
  const coordinators = useComputedValue('flow overview coordinators', () => discoverCoordinators(editor),
    (a, b) => a.length === b.length && a.every((item, i) => item.nodeId === b[i].nodeId && item.title === b[i].title),
    [editor])
  const selection = useFlowCoordinator(editor, projectId, coordinators)
  const selected = selection.coordinator?.nodeId ?? null
  const { overview, canvasVersion, loaded, refreshFailed } = useFlowRunReadout(projectId, selected)
  const [continuing, setContinuing] = useState(false)
  useEffect(()=>{
    if(!selected)return
    let current=true
    void recoverAdoptionBookmark(projectId,selected).then(result=>{
      if(!current)return
      if(result==='returned')toast('已恢复原采用事件的只读回执，不重复执行。')
      if(result==='unknown')toast('原采用事件结果待核对，不要重复提交。')
    })
    return ()=>{current=false}
  },[projectId,selected])
  const [materialDraft, setMaterialDraft] = useState({ key: '', text: '' })
  const working = useRef(false)
  const scopeRef = useRef({ editor, projectId, selected })
  useEffect(() => {
    scopeRef.current = { editor, projectId, selected }
    return () => { scopeRef.current = { editor: null, projectId: '', selected: null } }
  }, [editor, projectId, selected])
  const isCurrent = (): boolean => scopeRef.current.editor === editor &&
    scopeRef.current.projectId === projectId && scopeRef.current.selected === selected
  const dispatching = useFlowDispatchBusy(projectId, selected)
  const dispatchAction = flowDispatchAction(overview)
  const piIssues = useComputedValue(
    'flow overview capability preflight',
    () => editor && selected ? declaredFlowPiIssues(editor, selected) : [],
    (left, right) => left.length === right.length && left.every((item, i) =>
      item.nodeId === right[i].nodeId && item.nodeTitle === right[i].nodeTitle && item.message === right[i].message
    ),
    [editor, selected]
  )
  const locate = useCallback(
    (nodeId: string) => {
      if (!editor) return
      const shapeId = (nodeId.startsWith('shape:') ? nodeId : createShapeId(nodeId)) as TLShapeId
      if (!editor.getShape(shapeId)) {
        toast('当前画布中找不到该节点')
        return
      }
      editor.select(shapeId)
      const bounds = editor.getShapePageBounds(shapeId)
      if (bounds) editor.centerOnPoint(bounds.center, { animation: { duration: 220 } })
    },
    [editor]
  )

  const collaborate = useCallback(
    (nodeId: string) => {
      onClose()
      const id = (nodeId.startsWith('shape:') ? nodeId : createShapeId(nodeId)) as TLShapeId
      useNodePanelStore.getState().open('stage-studio', id, 'collaboration')
    },
    [onClose]
  )

  const steps = useMemo(() => (overview ? deriveFlowSteps(overview) : []), [overview])
  const now = useMemo(() => (overview ? deriveNow(overview, steps) : null), [overview, steps])
  const bodyRef = useRef<HTMLDivElement>(null)
  const currentStepRef = useRef<HTMLDivElement>(null)
  const positionedFlow = useRef<string | null>(null)
  const [offscreenStep, setOffscreenStep] = useState<{ nodeId: string; element: HTMLElement } | null>(null)
  const currentNodeId = steps.some((step) => step.nodeId === now?.nodeId) ? now?.nodeId : undefined

  useEffect(() => {
    const body = bodyRef.current
    const current = currentStepRef.current
    if (!body || !current || !selected || !currentNodeId) return
    const observer = new IntersectionObserver(([entry]) => {
      setOffscreenStep(entry.isIntersecting ? null : { nodeId: currentNodeId, element: current })
    }, { root: body })
    observer.observe(current)
    const key = JSON.stringify([projectId, selected, overview?.taskId])
    if (positionedFlow.current !== key) {
      positionedFlow.current = key
      const viewport = body.getBoundingClientRect()
      const item = current.getBoundingClientRect()
      if (item.top < viewport.top || item.bottom > viewport.bottom) {
        body.scrollTop += item.top - viewport.top - 48
      }
    }
    return () => observer.disconnect()
  }, [projectId, selected, currentNodeId, overview?.taskId])
  const materialWait = overview?.contextMaterialWait
  const materialKey = materialWait
    ? JSON.stringify([projectId, selected, overview.taskId, materialWait.waitRevision, materialWait.stageKey])
    : ''
  const materialText = materialKey && materialDraft.key === materialKey ? materialDraft.text : ''
  const retainedBytes = materialWait?.retainedBytes ?? 0
  const budget = contextMaterialBudget(materialText, retainedBytes, materialWait?.limitBytes ?? Infinity)
  const materialTooLarge = budget.exceeded || new TextEncoder().encode(budget.text).byteLength > 4096
  const progress = useMemo(() => flowProgress(steps), [steps])
  const [eventPage, setEventPage] = useState({ key: '', count: 8 })
  const historyKey = JSON.stringify([projectId, selected, overview?.taskId])
  const visibleCount = eventPage.key === historyKey ? eventPage.count : 8
  const events = useMemo(() => (overview ? overview.events.slice(-visibleCount).reverse() : []), [overview, visibleCount])
  const waitReadout = overview ? flowWaitReadout(overview, steps) : null
  const adoptionStep = steps.find((step) => Boolean(step.adoptionTaskId))
  const adoption = adoptionStep?.adoptionTaskId
    ? { nodeId: adoptionStep.nodeId, taskId: adoptionStep.adoptionTaskId }
    : undefined
  const adoptionUnconfirmed = overview?.code === 'HUMAN_ADOPTION_REQUIRED' && !adoption
  const overall = overview ? flowRunStatus(overview, steps) : null

  const runOperation = async (execute: () => Promise<void>, failure: string): Promise<void> => {
    if (!isCurrent() || working.current || refreshFailed || dispatching) return
    working.current = true
    setContinuing(true)
    try {
      await execute()
    } catch {
      if (isCurrent()) toast(failure)
    } finally {
      working.current = false
      setContinuing(false)
      window.dispatchEvent(new Event('canvas-agent-task-updated'))
    }
  }

  const rework = async (step: FlowStep): Promise<void> => {
    if (!selected || !overview) return
    const input = { projectId, nodeId: selected, stageKey: step.nodeId }
    await runOperation(async () => {
      const preview = await window.api.flowAgentStageReworkPreview(input)
      if (!isCurrent()) return
      if (!preview.ok || !preview.data?.canRework) {
        toast('无法返工：' + (preview.ok ? preview.data?.blockedReason ?? '流程不支持返工' : preview.error.message))
        return
      }
      const impact = preview.data
      const titles = impact.willRerunStages.map(({ nodeId }) =>
        steps.find((item) => item.nodeId === nodeId)?.title ?? nodeId
      )
      const confirmed = await useConfirmStore.getState().confirm({
        title: '从「' + step.title + '」返工？',
        message: '重新执行：' + titles.join('、') + '。\n' +
          impact.staleDeliveries.length + ' 份交付移入历史，保留 ' + impact.keptDeliveries + ' 份交付。',
        confirmText: '确认返工',
        cancelText: '取消',
        danger: true
      })
      if (!confirmed || !isCurrent()) return
      const result = await window.api.flowAgentStageRework(input)
      if (!isCurrent()) return
      if (!result.ok || !result.data) {
        toast(result.ok ? '未确认返工结果，请核对流程状态。' : '返工失败：' + result.error.message)
        return
      }
      toast('返工已准备，继续流程后将重新执行受影响步骤')
    }, '暂时无法返工，请刷新流程状态。')
  }

  const restoreDefinition = async (): Promise<void> => {
    if (!editor || !canvasVersion) return
    const { buildId } = canvasVersion
    await runOperation(async () => {
      const confirmed = await useConfirmStore.getState().confirm({
        title: '恢复原流程定义？',
        message: '将还原此流程的节点定义和输入连线。你可以在画布中撤销这次恢复。',
        confirmText: '恢复原定义', cancelText: '取消', danger: true
      })
      if (!confirmed || !isCurrent()) return
      try {
        await restoreFlowGraph(editor, projectId, buildId)
        if (isCurrent()) toast('已恢复原流程定义')
      } catch (error) {
        if (isCurrent()) toast(error instanceof Error ? error.message : '流程定义恢复失败')
      }
    }, '流程定义恢复失败')
  }

  const publishDefinition = async (saveMethod = false): Promise<void> => {
    if (!editor || !canvasVersion) return
    const { buildId } = canvasVersion
    await runOperation(async () => {
      const confirmed = await useConfirmStore.getState().confirm({
        title: saveMethod ? '保存为我的流程？' : '发布画布定义为新版本？',
        message: '发布会校验当前节点和连线，并将这个版本用于下一次运行。',
        confirmText: saveMethod ? '保存流程' : '发布新版本', cancelText: '取消'
      })
      if (!confirmed || !isCurrent()) return
      try {
        const published = await publishFlowGraphFromCanvas(editor, projectId, buildId)
        if (isCurrent()) toast((saveMethod?'已保存我的流程 v':'已发布 v') + (published.sourceGraph?.version ?? 1))
      } catch (error) {
        if (isCurrent()) toast(error instanceof Error ? error.message : '流程定义发布失败')
      }
    }, '流程定义发布失败')
  }

  const continueFlow = async (): Promise<void> => {
    if (!editor || !selected || overview?.state !== 'waiting' || overview.paused || adoptionUnconfirmed ||
        (materialKey && (!materialText.trim() || materialTooLarge))) return
    await runOperation(async () => {
      const result = await continueObservedFlow(editor, projectId, selected as TLShapeId, overview, isCurrent,
        materialKey ? { material: budget.text, materialWaitRevision: materialWait?.waitRevision } : { adoption })
      if (!result.ok && isCurrent()) toast(result.message ?? '继续流程失败，请核对运行状态。')
    }, '继续流程失败，请核对运行状态。')
  }

  const toggleDispatch = async (): Promise<void> => {
    if (!editor || !selected || !overview || !dispatchAction || refreshFailed || working.current) return
    const result = await controlFlowDispatch(projectId, selected, overview,
      () => continueObservedFlow(editor, projectId, selected as TLShapeId, overview, isCurrent, { dispatchOnly: true }))
    if (result && isCurrent()) toast(result.message)
  }

  const actionsDisabled = continuing || dispatching || refreshFailed
  const openRunRecord = (nodeId: string): void => {
    if (!editor) return
    const shapeId = (nodeId.startsWith('shape:') ? nodeId : createShapeId(nodeId)) as TLShapeId
    if (!editor.getShape(shapeId)) {
      toast('当前画布中找不到该节点')
      return
    }
    useNodePanelStore.getState().open('contract', shapeId, 'run')
    onClose()
  }
  const flowSelector = (
    coordinators.length > 1 && (
      <div className="fo-header-top">
        <AppSelect
          className="fo-flow-select"
          value={selected ?? ''}
          onChange={(event) => selection.select(event.target.value)}
          aria-label="选择流程"
        >
          {coordinators.map((ref) => (
            <option key={ref.nodeId} value={ref.nodeId}>
              {ref.title}
            </option>
          ))}
        </AppSelect>
      </div>
    )
  )
  const versionNotice = (
    canvasVersion?.diverged && (
      <div className="fo-gated-note">
        <span role="status">画布已修改，当前定义与落画布时的版本存在差异</span>
        <button type="button" className="fo-btn" disabled={actionsDisabled} onClick={() => void restoreDefinition()}>
          恢复原定义
        </button>
        <button type="button" className="fo-btn" disabled={actionsDisabled} onClick={() => void publishDefinition()}>
          发布新版本
        </button>
      </div>
    )
  )
  const pin=canvasVersion?.sourceGraph
  const idleMethod=Boolean(loaded && !refreshFailed && (!overview || ['failed','completed','cancelled'].includes(overview.state)))
  const runSavedMethod=async():Promise<void>=>{
    if(!editor || !selected || !pin || !idleMethod || canvasVersion?.diverged)return
    await runOperation(async()=>{
      const accepted=await useConfirmStore.getState().confirm({
        title:'换一份素材再做一次？',
        message:'将在当前画布按 v'+pin.version+' 开始独立运行，不续接旧任务。请先更换画布输入；若流程以人工输入开始，请在新任务中提交素材。',
        confirmText:'开始新一次',cancelText:'取消'
      })
      if(!accepted || !isCurrent())return
      const {startSavedMethod}=await import('./flow-method-actions')
      if(!isCurrent())return
      const result=await startSavedMethod(editor,projectId,selected as TLShapeId,pin,isCurrent)
      if(!result)return
      if(isCurrent())toast(result.status==='done'?'本次运行已完成':result.reason??'请查看本次运行状态')
    },'启动新一次流程失败，请核对当前版本。')
  }
  const [methodFeature,setMethodFeature]=useState('')
  useEffect(()=>{
    let current=true
    const check=(): void=>{const api=window.api;if(!api?.flowStageFeature)return
      void api.flowStageFeature({projectId}).then(r=>{if(current)setMethodFeature(r.ok&&r.data.enabled?projectId:'')}).catch(()=>{if(current)setMethodFeature('')})}
    check();window.addEventListener('focus',check);return()=>{current=false;window.removeEventListener('focus',check)}
  },[projectId])
  const methodsEnabled=methodFeature===projectId
  const methodActions=methodsEnabled && canvasVersion && !canvasVersion.diverged && (
    <div className="fo-method-actions" aria-label="我的流程">
      {!pin && <button type="button" className="fo-btn" disabled={actionsDisabled||!idleMethod} onClick={()=>void publishDefinition(true)}>保存为我的流程</button>}
      {pin && <><span>我的流程 · v{pin.version}</span><button type="button" className="fo-btn" disabled={actionsDisabled||!idleMethod} onClick={()=>void runSavedMethod()}>换一份素材再做一次</button></>}
    </div>
  )
  const transfer=methodsEnabled && editor ? <FlowMethodTransfer key={JSON.stringify([projectId,selected,pin?.contentHash])} projectId={projectId} pin={canvasVersion?.diverged?undefined:pin}/> : null
  const reviewingLiveDefinition = !overview || ['failed', 'completed', 'cancelled'].includes(overview.state)
  const capabilityNotice = reviewingLiveDefinition && piIssues.length > 0 && (
    <details className="fo-gated-note" data-flow-pi-preflight="" open={piIssues.length === 1}>
      <summary>下一次运行前检查 · {piIssues.length} 个不兼容节点</summary>
      <div className="fo-preflight-list" role="region" aria-label="不兼容节点检查结果" tabIndex={0}>
        {piIssues.map((issue) => (
          <div key={issue.nodeId}>
            <span>{issue.nodeTitle}：{issue.message}</span>
            <button type="button" className="fo-btn" onClick={() => locate(issue.nodeId)}>
              定位{issue.nodeTitle}
            </button>
          </div>
        ))}
      </div>
    </details>
  )
  if (coordinators.length && !overview) {
    return (
      <div className="flow-overview">
        {flowSelector && <header className="fo-header">{flowSelector}</header>}
        <div className="fo-body">
          {planEnabled && <FlowPlanComposer key={projectId} projectId={projectId}/>}
          {methodActions}
          {transfer}
          {versionNotice}
          {capabilityNotice}
          <p role="status">{!loaded ? '正在读取流程总览…' : refreshFailed ? '读取流程失败，正在重试…' : '流程尚未运行'}</p>
        </div>
      </div>
    )
  }
  if (!coordinators.length || !overview || !overall) {
    return (
      <div className="flow-overview fo-empty">
        <Icon name="agent" size={30} />
        <p>画布上还没有主控 Agent。</p>
        {planEnabled && <FlowPlanComposer key={projectId} projectId={projectId}/>}
        {transfer}
        <span>将 Agent 节点设为主控并运行，即可在此跟踪进度与待办。</span>
      </div>
    )
  }

  const currentAction = now && (
    <div className={`fo-now is-${now.tone}`}>
      <div className="fo-now-text">
        {!currentNodeId && <div className="fo-now-title">{now.title}</div>}
        {now.detail && now.detail !== steps.find((step) => step.nodeId === currentNodeId)?.detail && (
          <p className="fo-now-detail">{now.detail}</p>
        )}
        {adoptionUnconfirmed && <p className="fo-now-detail" role="status">暂时无法核对待采用的产出；请查看当前运行记录。</p>}
        {materialKey && (
          <textarea
            aria-label="替代上下文材料"
            className="fo-context-material"
            placeholder="请输入精简后的材料"
            maxLength={4096}
            value={materialText}
            aria-describedby="flow-material-budget"
            disabled={continuing || dispatching}
            onChange={(event) => setMaterialDraft({ key: materialKey, text: event.target.value })}
          />
        )}
        {materialWait?.limitBytes !== undefined && (
          <p id="flow-material-budget" className={'fo-now-detail' + (materialTooLarge ? ' fo-material-over' : '')}>
            {materialText.trim() ? budget.totalBytes + ' / ' : '上限 '}{materialWait.limitBytes} 字节
            {retainedBytes > 0 ? '（含其他输入 ' + retainedBytes + ' 字节）' : '（含材料格式开销）'}
            {materialTooLarge && '，请精简后提交。'}
          </p>
        )}
      </div>
      <div className="fo-now-actions">
        {now.nodeId && (waitReadout ? (
          <button type="button" className="fo-now-cta" onClick={() => openRunRecord(waitReadout.nodeId)}>
            查看运行记录
          </button>
        ) : now.action && (
          <button type="button" className={'fo-now-cta' + (now.tone === 'human' ? '' : ' fo-now-cta-secondary')}
            onClick={() => (now.action === 'collaborate' ? collaborate(now.nodeId!) : locate(now.nodeId!))}>
            {now.action === 'collaborate' ? '去处理' : now.tone === 'human' ? '定位待办' : '定位'}
          </button>
        ))}
        {overview.state === 'waiting' && !overview.paused && (
          <button type="button" className={'fo-now-cta' + (!materialKey && (waitReadout || (now.action && now.tone === 'human')) ? ' fo-now-cta-secondary' : '')}
            data-flow-continue-action={materialKey ? 'supply-material' : adoption ? 'adopt-output' : waitReadout ? 'check-result' : 'continue'}
            disabled={actionsDisabled || adoptionUnconfirmed || overview.waitRevision === undefined || materialTooLarge || Boolean(materialKey && !materialText.trim())}
            onClick={() => void continueFlow()}>
            {continuing ? '处理中…' : materialKey ? '提交材料并继续' : adoption ? '采用产出并继续' : waitReadout ? '核对后继续' : '继续流程'}
          </button>
        )}
      </div>
    </div>
  )

  return (
    <div className="flow-overview">
      <header className="fo-header">
        {planEnabled && <FlowPlanComposer key={projectId} projectId={projectId}/>}
        {flowSelector}
        <div className="fo-header-main">
          <div className="fo-header-title">
            <h1 title={overview.graph?.name || selection.coordinator?.title || '流程'}>
              {overview.graph?.name || selection.coordinator?.title || '流程'}
            </h1>
          </div>
          <div className="fo-progress">
            <ProgressRing percent={progress.percent} />
            <div className="fo-progress-meta">
              <span className="fo-progress-count">
                  {progress.done}/{progress.total} 必需步骤
              </span>
              <span className="fo-overall" style={{ color: overall.color }}>
                <span className={`fo-dot ${overview.state === 'running' ? 'is-pulse' : ''}`} style={{ background: overall.color }} />
                {overall.label}
              </span>
            </div>
          </div>
        </div>
      </header>

      {offscreenStep && offscreenStep.nodeId === currentNodeId && (
        <div className="fo-current-shortcut">
          <span>{now?.title}</span>
          <button type="button" className="fo-btn" onClick={() => offscreenStep.element.scrollIntoView({ block: 'start' })}>
            回到当前步骤
          </button>
        </div>
      )}

      <div className="fo-body" ref={bodyRef} tabIndex={0} role="region" aria-label="流程步骤与事件">
        {overview.sourceGraph && (
          <details className="fo-run-source">
            <summary title={overview.sourceGraph.definitionId}>本次运行来源 v{overview.sourceGraph.version} · {overview.sourceGraph.definitionId}</summary>
            <div className="fo-source-full">{overview.sourceGraph.definitionId}</div>
          </details>
        )}
        {methodActions}
        {transfer}
        {versionNotice}
        {capabilityNotice}
        {overview.goal && (
          <details className="fo-task-goal">
            <summary>任务目标<span className="fo-goal-preview">{overview.goal}</span></summary>
            <p>{overview.goal}</p>
          </details>
        )}
        {overview.children.filter((child) => child.compositeWait).map((child) => (
          <p className="fo-composite-wait" key={child.taskId}>等待人工提交 · {child.goal} / {child.compositeWait?.stepKey}</p>
        ))}
        {!currentNodeId && currentAction}
        <section className="fo-section">
          <div className="fo-section-head">
            <span className="fo-section-title">
              <Icon name="state-machine" size={13} /> 流程步骤
            </span>
            <span className="fo-section-meta">{steps.length} 节点</span>
          </div>
          <div className="fo-board">
              {steps.map((step, index) => (
                <div
                  key={step.nodeId}
                  className="fo-board-column"
                  ref={step.nodeId === currentNodeId ? currentStepRef : undefined}
                >
                  <h2
                    className={`fo-board-heading ${step.nodeId === currentNodeId ? 'fo-now-title' : ''}`}
                    aria-current={step.nodeId === currentNodeId ? 'step' : undefined}
                  >
                    <span>{String(index + 1).padStart(2, '0')}</span> {step.title}
                  </h2>
                  <div className="fo-board-task">
                    <StepCard
                      step={step}
                      onLocate={locate}
                      reworkDisabled={actionsDisabled}
                      onRework={overview.executionMode === 'graph' &&
                        ['waiting', 'blocked', 'completed'].includes(overview.state) &&
                        ['completed', 'review-passed'].includes(step.state)
                        ? () => void rework(step)
                        : undefined}
                    />
                    {step.nodeId === currentNodeId && currentAction}
                    {step.kind === 'review' && index < steps.length - 1 && (
                      <div className={`fo-gate ${step.state === 'review-passed' ? 'is-open' : ''}`}>
                        <Icon name="ai-review" size={11} />
                        <span>{step.state === 'review-passed' ? '已放行' : '待放行'}</span>
                      </div>
                    )}
                  </div>
                </div>
              ))}
          </div>
        </section>

        <section className="fo-section">
          <div className="fo-section-head">
            <span className="fo-section-title">
              <Icon name="history" size={13} /> 事件时间线
            </span>
            {overview.events.length > 0 && <span className="fo-section-meta">显示 {events.length} / {overview.events.length} 条</span>}
          </div>
          <div className="fo-timeline">
            {events.length === 0 && <div className="fo-timeline-empty">暂无协调事件</div>}
            {events.map((event) => {
              const tone = eventTone(event.event, event.source)
              return (
                <div key={event.eventId} className={`fo-event is-${tone}`}>
                  <span className="fo-event-dot" />
                  <div className="fo-event-body">
                    <div className="fo-event-head">
                      <span className="fo-chip fo-event-source">
                        {event.actorSource === 'system' ? '系统'
                          : event.actorSource === 'agent:external' ? '外部 Agent'
                          : event.actorSource?.startsWith('agent:external:')
                            ? `外部 Agent · ${event.actorSource.slice('agent:external:'.length)}`
                          : event.actorSource?.startsWith('user:')
                            ? overview.graph?.roles?.find((role) => `user:${role.roleId}` === event.actorSource)?.name
                              ?? (event.actorSource === 'user:owner' ? '我' : event.actorSource.slice(5))
                            : tone === 'review' ? '审核' : 'Agent'}
                      </span>
                      <span className="fo-event-label">{eventLabel(event.event)}</span>
                      <span className="fo-event-revision" aria-label={'修订 ' + event.revision}>#{event.revision}</span>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          {events.length < overview.events.length && (
            <button type="button" className="fo-btn fo-older-events"
              onClick={() => setEventPage({ key: historyKey, count: visibleCount + 16 })}>
              查看更早记录
            </button>
          )}
        </section>
      </div>

      <footer className="fo-footer">
        <div className="fo-footer-actions">
          {dispatchAction && (
            <button type="button" disabled={actionsDisabled} className="fo-btn" onClick={() => void toggleDispatch()}>
              <Icon name={overview.paused ? 'play' : 'pause'} size={12} />
              {dispatching ? '处理中…' : flowDispatchLabel(dispatchAction, overview)}
            </button>
          )}
          <button type="button" className="fo-btn" onClick={() => selected && locate(selected)}>
            <Icon name="target" size={12} /> 定位主控
          </button>
        </div>
        <div className="fo-footer-meta" role="status">
          {refreshFailed ? (
            <span className="fo-sync-failed">同步失败，显示上次结果 · 正在重试</span>
          ) : (
            <><span className="fo-dot is-live" />实时同步</>
          )}
        </div>
      </footer>
    </div>
  )
}
