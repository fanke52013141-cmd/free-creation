/* eslint-disable react-refresh/only-export-components -- Node spec registration, like specs/index.tsx. */
import { useState, useEffect, useRef } from 'react'
import { NODE_UI } from '../../canvas/node-ui-tokens'
import { useEditor, useValue } from 'tldraw'
import type { PortDecl, PortType } from '@shared/types'
import { MAX_REWORKS } from '@shared/agent-flow/rework-limit'
import {
  AgentNodeConfigSchema,
  ReviewNodeConfigSchema,
  StateMachineNodeConfigSchema,
  DEFAULT_AGENT_NODE_CONFIG,
  DEFAULT_REVIEW_NODE_CONFIG,
  DEFAULT_STATE_NODE_CONFIG
} from '@shared/agent-flow/node-contracts'
import {
  agentFlowPendingExecutor,
  agentExecutor,
  parseStateMachineInstance,
  parseStateMachinePending,
  reviewExecutor,
  stateMachineExecutor
} from '@shared/engine/executors/agentFlow'
import { projectReviewOutputs } from '@shared/agent-flow/review'
import { ReviewTaskControls } from './ReviewTaskControls'
import { projectAgentOutputs, projectStateMachineOutputs } from '@shared/agent-flow/agent-outputs'
import { useConfirmStore } from '../../stores/confirm'
import { AgentTaskControls } from './AgentTaskControls'
import { FlowBuilderControls } from './FlowBuilderControls'
import type { FlowGraph } from '@shared/agent-flow/flow-graph'
import type { FlowAgentCatalog } from '@shared/agent-flow/desktop-tasks'
import {
  NODE_ACCENTS,
  getNodeType,
  getNodePorts,
  registerNodeType,
  type NodeBodyProps,
  type NodeSettingsProps
} from '../registry'
import { NodeIdentity, NodePrimaryButton } from '../../canvas/NodePresentation'
import { useNodePanelStore } from '../../stores/nodePanel'
import { useAppStore } from '../../stores/app'
import { markUndoPoint } from '../../canvas/history'
import { AppSelect } from '../../components/AppSelect'
import { FlowPiSkillAuthorization } from '../../capabilities/FlowPiSkillAuthorization'
import { FlowExpertPiCatalog } from '../../capabilities/FlowExpertPiCatalog'
import { NumberStepper } from '../../components/NumberStepper'
import { FlowNodeSelect, FlowNodeTargets, FlowTransitions } from './agentFlowEditors'
import { canvasFlowDeclarations } from '../../canvas/agent-flow-declarations'
import { declaredFlowPiIssues, flowPiTargetIssue } from '../../canvas/flow-pi-readiness'
import { resolveFlowDeclaration } from '@shared/agent-flow/declarations'
import { definitionContent } from '@shared/agent-flow/flow-definition'
import { canonicalFlowJson } from '@shared/agent-flow/semantic-revision'
import { ensureCanvasSaved } from '../../canvas/flow-asset-actions'
import { FROZEN_AGENT_CONFIGURATION } from '../../canvas/agent-workbench-view'
import { useFlowConfigLock } from '../../canvas/use-flow-config-lock'
import { beginFlowConfigEdit } from './agentFlowDiagnostics'
import './agentFlow.css'

const schemas = {
  agent: AgentNodeConfigSchema,
  'ai-review': ReviewNodeConfigSchema,
  'state-machine': StateMachineNodeConfigSchema
}
const defaults = {
  agent: DEFAULT_AGENT_NODE_CONFIG,
  'ai-review': DEFAULT_REVIEW_NODE_CONFIG,
  'state-machine': DEFAULT_STATE_NODE_CONFIG
}
type FlowType = keyof typeof schemas
function flowLockExplanation(reason: ReturnType<typeof useFlowConfigLock>['reason']): string {
  return reason === 'checking' ? '正在核对当前任务是否可编辑。'
    : reason === 'unavailable' ? '当前无法确认可编辑性，暂不改动配置。'
      : FROZEN_AGENT_CONFIGURATION
}
function parsedConfigOf(shape: NodeBodyProps['shape']): Record<string, unknown> | null {
  try {
    const result = schemas[shape.props.nodeType as FlowType].safeParse(
      JSON.parse(shape.props.config)
    )
    return result.success ? (result.data as Record<string, unknown>) : null
  } catch {
    return null
  }
}
function configOf(shape: NodeBodyProps['shape']): Record<string, unknown> {
  return (
    parsedConfigOf(shape) ?? (defaults[shape.props.nodeType as FlowType] as Record<string, unknown>)
  )
}
function savedReworkLimitExceedsMaximum(raw: string): boolean {
  try {
    const limit: unknown = JSON.parse(raw)?.maxReworks
    return typeof limit === 'number' && limit > MAX_REWORKS
  } catch {
    return false
  }
}
function AgentFlowBody({ shape }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const [selectedEvent, setSelectedEvent] = useState('')
  const projectId = useAppStore((state) => state.currentProject?.id)
  const configLock = useFlowConfigLock(editor, projectId, shape.id, shape.props.nodeType)
  const config = configOf(shape)
  const agent = shape.props.nodeType === 'agent'
  const review = shape.props.nodeType === 'ai-review'
  const configIsValid = parsedConfigOf(shape) !== null
  const issue = useValue(
    'agent-flow-declaration-issue',
    () => {
      const graph = canvasFlowDeclarations(editor)
      const declaredIssue = resolveFlowDeclaration(
        { id: shape.id, type: shape.props.nodeType, config: shape.props.config, outputPortIds: [] },
        graph.nodes,
        graph.edges
      ).issues[0]
      const capability = agent ? declaredFlowPiIssues(editor, shape.id)[0] : undefined
      return declaredIssue ?? (capability ? `${capability.nodeTitle}：${capability.message}` : undefined)
    },
    [editor, shape]
  )
  if (!configIsValid) {
    return (
      <div className="agent-flow-body">
        <NodeIdentity>
          <p className="agent-flow-pending" role="alert">
            节点配置无效，请修复后运行。
          </p>
        </NodeIdentity>
        <NodePrimaryButton
          onClick={() => useNodePanelStore.getState().open('contract', shape.id, 'settings')}
        >
          修复节点配置
        </NodePrimaryButton>
      </div>
    )
  }
  if (!agent && !review) {
    // 状态机独立执行（P2-A 首版）：卡片展示权威实例的当前阶段；人工提交事件
    // 只写入 meta.stateMachinePending（类比聊天面板写待发送消息），
    // 由 stateMachineExecutor 在下一次运行时校验修订并推进状态。
    const meta = shape.meta as Record<string, unknown> | undefined
    const instance = parseStateMachineInstance(meta?.stateMachine)
    const pendingSubmission = parseStateMachinePending(meta?.stateMachinePending)
    const currentState = instance?.state ?? String(config.initialState ?? '未配置')
    const legalEvents = Array.isArray(config.transitions)
      ? (config.transitions as { from: string; event: string; to: string }[]).filter(
          (item) => item.from === currentState
        )
      : []
    const nextRevision = instance?.revision ?? 1
    const eventOptions = [...new Set(legalEvents.map((item) => item.event))]
    const chosenEvent = eventOptions.includes(selectedEvent) ? selectedEvent : eventOptions[0]
    return (
      <div className="agent-flow-body">
        <NodeIdentity>
          {instance && <div className="agent-flow-summary">当前阶段：{currentState}</div>}
          {pendingSubmission ? (
            <p className="agent-flow-pending" role="status">
              已提交事件「{pendingSubmission.event}」，运行后生效
            </p>
          ) : instance ? (
            <p className="agent-flow-pending">
              {legalEvents.length > 0
                ? `可提交事件：${legalEvents.map((item) => item.event).join('、')}`
                : '当前阶段没有可提交的事件，可在设置中添加转换'}
            </p>
          ) : null}
          {chosenEvent?.length > 20 && (
            <p className="agent-flow-pending state-machine-full-event">
              {pendingSubmission ? '选中事件：' : '将提交：'}{chosenEvent}
            </p>
          )}
          {instance && issue && (
            <p className="agent-flow-pending" role="status">
              {issue}
            </p>
          )}
        </NodeIdentity>
        {eventOptions.length > 1 && (
          <AppSelect
            aria-label="选择状态机事件"
            value={chosenEvent}
            onChange={(event) => setSelectedEvent(event.currentTarget.value)}
          >
            {eventOptions.map((event) => (
              <option key={event} value={event}>
                {event}
              </option>
            ))}
          </AppSelect>
        )}
        {eventOptions.length > 0 && (
          <NodePrimaryButton
            className="state-machine-submit"
            title={pendingSubmission && pendingSubmission.event !== chosenEvent
              ? `以「${chosenEvent}」替换待执行的「${pendingSubmission.event}」`
              : `提交事件「${chosenEvent}」`}
            disabled={pendingSubmission?.event === chosenEvent}
            onClick={async () => {
              const event = chosenEvent
              if (!event) return
              if (pendingSubmission && pendingSubmission.event !== event) {
                const confirmed = await useConfirmStore.getState().confirm({
                  title: '替换待执行事件？',
                  message: `「${pendingSubmission.event}」尚未执行。替换后，只会运行「${event}」。`,
                  confirmText: '替换事件'
                })
                if (!confirmed) return
              }
              const current = editor.getShape<NodeBodyProps['shape']>(shape.id)
              if (!current ||
                  current.meta?.stateMachinePending !== meta?.stateMachinePending ||
                  (parseStateMachineInstance(current.meta?.stateMachine)?.revision ?? 1) !== nextRevision) return
              editor.updateShape({
                id: shape.id,
                type: 'node-card',
                meta: {
                  ...(current.meta ?? {}),
                  stateMachinePending: JSON.stringify({
                    eventId: crypto.randomUUID(),
                    event,
                    expectedRevision: nextRevision
                  })
                }
              })
              markUndoPoint(editor, 'state-machine-submit-event')
            }}
          >
            {pendingSubmission
              ? pendingSubmission.event === chosenEvent ? '事件已提交' : `替换为「${chosenEvent}」`
              : chosenEvent?.length > 20 ? '提交选中事件' : `提交事件「${chosenEvent}」`}
          </NodePrimaryButton>
        )}
        {instance && (
          <NodePrimaryButton
            onClick={async () => {
              const confirmed = await useConfirmStore.getState().confirm({
                title: '重置任务进度',
                message:
                  '会清空这个任务当前的执行进度，从头开始。已经生成过的结果不会丢失。',
                confirmText: '重置',
                danger: true
              })
              if (!confirmed) return
              editor.updateShape({
                id: shape.id,
                type: 'node-card',
                meta: {
                  ...(shape.meta ?? {}),
                  stateMachine: null,
                  stateMachinePending: null
                }
              })
              markUndoPoint(editor, 'state-machine-reset')
            }}
          >
            重置任务
          </NodePrimaryButton>
        )}
        <NodePrimaryButton
          onClick={() => useNodePanelStore.getState().open('contract', shape.id, 'settings')}
        >
          配置节点
        </NodePrimaryButton>
      </div>
    )
  }
  return (
    <div className={`agent-flow-body${review ? ' is-review' : ''}`}>
      {agent && (
        <div className="agent-flow-role-row">
          <span className={`agent-flow-role-chip is-${config.role ?? 'specialist'}`}>
            {config.role === 'coordinator' ? '主控' : config.role === 'builder' ? '搭建' : '专业'}
          </span>
          {config.role !== 'coordinator' && (
            <span className="agent-flow-deliverable-chip">
              {config.interactionMode === 'collaborative' ? '人机协同' : 'AI 执行'}
            </span>
          )}
        </div>
      )}
      {review && (
        <div className="agent-flow-role-row">
          <span className="agent-flow-role-chip is-specialist">审核</span>
          <span className="agent-flow-deliverable-chip">
            {config.reviewMode === 'image'
              ? '图片'
              : config.reviewMode === 'audio'
                ? '音频'
                : config.reviewMode === 'sampled-video'
                  ? '视频抽帧'
                  : config.reviewMode === 'audio-video' ? '音视频' : '文本/JSON'}
          </span>
        </div>
      )}
      {shape.props.nodeType !== 'state-machine' && (
        <label className="agent-flow-text">
          <span>{review ? '审核标准' : '任务目标'}{configLock.locked && (
            <small className="agent-flow-body-lock" data-agent-body-config-lock>
              {configLock.reason === 'active' ? ' · 本轮已固定' : ' · 暂不可改'}
            </small>
          )}</span>
          <textarea
            className="node-textarea"
            aria-label={review ? '审核标准' : '任务目标'}
            value={shape.props.text}
            maxLength={16384}
            readOnly={configLock.locked}
            title={configLock.locked ? flowLockExplanation(configLock.reason) : undefined}
            placeholder={review ? '写明通过条件和需要检查的内容' : '描述任务目标与交付资产'}
            onChange={(event) => {
              if (configLock.canEditNow()) editor.updateShape({
                id: shape.id,
                type: 'node-card',
                props: { text: event.target.value }
              })
            }}
          />
        </label>
      )}
      {agent ? (
        config.role === 'builder' ? (
          <FlowBuilderControls shape={shape} />
        ) : (
          <AgentTaskControls shape={shape} />
        )
      ) : review ? (
        <ReviewTaskControls shape={shape} />
      ) : null}
      {issue && (
        <p className="agent-flow-pending" role="status">
          {issue}
        </p>
      )}
      {!agent && !review && (
        <NodePrimaryButton
          onClick={() => useNodePanelStore.getState().open('contract', shape.id, 'settings')}
        >
          配置节点
        </NodePrimaryButton>
      )}
    </div>
  )
}

function invalidFlowDraft(type: FlowType, draft: Record<string, unknown>): string {
  if (type === 'state-machine') {
    const states = Array.isArray(draft.states) ? draft.states : []
    if (new Set(states).size !== states.length) return '阶段列表有重复名称，请保留一个。'
    if (!states.includes(draft.initialState)) return '初始阶段必须出现在阶段列表中。'
    const starts = new Map<string, number>()
    if (Array.isArray(draft.transitions)) {
      for (const [index, transition] of draft.transitions.entries()) {
        const { from, event, to } = transition ?? {}
        if (typeof event !== 'string' || !event.trim()) return `请填写第 ${index + 1} 条转换的触发事件。`
        if (!states.includes(from) || !states.includes(to))
          return `第 ${index + 1} 条转换引用了已移除的阶段，请重新选择起点和终点。`
        const key = JSON.stringify([from, event])
        const first = starts.get(key)
        if (first) return `第 ${index + 1} 条转换与第 ${first} 条重复：${from} 只能有一条「${event}」事件。`
        starts.set(key, index + 1)
      }
    }
  }
  if (type === 'agent' && draft.executionMode === 'fixed-order') {
    if (!Array.isArray(draft.stages) || !draft.stages.length) return '固定顺序需要至少一个阶段。'
    const index = draft.stages.findIndex((stage) => !stage?.stageKey || !stage.nodeId || !stage.goal || !stage.completion)
    if (index >= 0) return `请补齐第 ${index + 1} 个阶段的标识、承载节点、目标和完成条件。`
  }
  return '配置格式无效，请检查节点 ID、版本、预算和状态转换。'
}

function AgentFlowSettings({ shape, editor, projectId }: NodeSettingsProps): React.JSX.Element {
  const type = shape.props.nodeType as FlowType
  const configLock = useFlowConfigLock(editor, projectId, shape.id, type)
  const [saved, setSaved] = useState(shape.props.config)
  const [draft, setDraft] = useState<Record<string, unknown>>(() => configOf(shape))
  const [error, setError] = useState('')
  const errorNotice = useRef<HTMLParagraphElement>(null)
  const [stateLines, setStateLines] = useState<string | null>(null)
  // Only explicit saves move focus. Reflow the focused warning on a viewport resize;
  // an automatic save must not scroll the user away from the field being edited.
  useEffect(() => {
    if (!error) return
    const showFocusedWarning = (): void => {
      const notice = errorNotice.current
      if (notice && document.activeElement === notice) notice.scrollIntoView?.({ block: 'nearest' })
    }
    window.addEventListener('resize', showFocusedWarning)
    return () => window.removeEventListener('resize', showFocusedWarning)
  }, [error])
  const [catalog, setCatalog] = useState<FlowAgentCatalog | null>(null)
  const [repairConfirmed, setRepairConfirmed] = useState(false)
  const [contextPreview, setContextPreview] = useState<Record<number, string>>({})
  const publishInFlight = useRef(false)
  const publishMounted = useRef(false)
  const [publishStatus, setPublishStatus] = useState<{ kind: 'busy' | 'error' | 'receipt'; text: string }>()
  useEffect(() => {
    publishMounted.current = true
    return () => { publishMounted.current = false }
  }, [])

  const savedConfigIsValid = parsedConfigOf(shape) !== null
  useEffect(() => {
    if (type === 'state-machine' || !window.api.flowAgentCatalog) return
    let disposed = false
    void window.api
      .flowAgentCatalog({ projectId, nodeId: shape.id })
      .then((reply) => {
        if (!disposed && reply.ok) setCatalog(reply.data)
      })
      .catch(() => {
        /* Saving/running reports unavailable configuration. */
      })
    return () => {
      disposed = true
    }
  }, [projectId, shape.id, type])
  const graph = useValue('agent-flow-targets', () => canvasFlowDeclarations(editor), [editor])
  const fixedPiScopes = type === 'agent' ? graph.shapes.flatMap((owner) => {
    if (owner.id === shape.id || owner.props.nodeType !== 'agent') return []
    try {
      const parsed = AgentNodeConfigSchema.safeParse(JSON.parse(owner.props.config))
      if (!parsed.success || parsed.data.role !== 'coordinator' ||
          parsed.data.graph?.inputProtocol !== 'scoped-v2' ||
          !parsed.data.allowedNodeIds.includes(shape.id)) return []
      const stage = parsed.data.graph.nodes.find((item) => item.nodeId === shape.id)
      return stage?.kind === 'agent' && stage.professional && stage.piSkillMethod
        ? [{ scope: { projectId, coordinatorNodeId: owner.id, nodeId: shape.id }, methodKey: JSON.stringify(stage.piSkillMethod) }]
        : []
    } catch { return [] }
  }) : []
  const options = graph.shapes
    .filter((node) => node.id !== shape.id)
    .map((node) => ({
      id: node.id,
      label: `${node.props.title || '未命名'} · ${getNodeType(node.props.nodeType)?.label ?? '节点'}`,
      nodeType: node.props.nodeType,
      config: node.props.config
    }))
  const list = (key: string): string[] =>
    Array.isArray(draft[key]) ? (draft[key] as string[]) : []
  const reviewMode = String(draft.reviewMode ?? 'text-json')
  const reviewNeedsImage = ['image', 'sampled-video', 'audio-video'].includes(reviewMode)
  const reviewNeedsAudio = ['audio', 'audio-video'].includes(reviewMode)
  const supportsReviewModel = (model: FlowAgentCatalog['models'][number]): boolean =>
    (!reviewNeedsImage || Boolean(model.imageInput)) &&
    (!reviewNeedsAudio || Boolean(model.audioInput))
  const targetList = (label: string, key: string): React.JSX.Element => (
    <FlowNodeTargets
      label={label}
      values={list(key)}
      options={key === 'allowedNodeIds' && draft.role !== 'builder'
        ? options.map((option) => ({
            ...option,
            flowIssue: flowPiTargetIssue(option.nodeType, option.config)
          }))
        : options}
      onChange={(value) => update(key, value)}
    />
  )
  // ── 实时保存（2026-11-21 用户反馈：面板填写内容不再依赖“保存配置”按钮）──
  // 草稿变化（editVersion）后防抖自动尝试保存：Schema 通过即写回节点；校验在
  // 用户停顿后提示。保存配置按钮保留为显式提交（立即校验并提示全部错误）。
  const draftRef = useRef(draft)
  const repairConfirmedRef = useRef(repairConfirmed)
  const savedConfigIsValidRef = useRef(savedConfigIsValid)
  // 本次 props.config 变化是否来自本组件自己的自动保存（state 而非 ref：
  // 渲染期守卫要在渲染中读取，渲染期读 ref 被 react-hooks/refs 禁止）。
  const [ownSave, setOwnSave] = useState(false)
  // 用户主动编辑的版本号：只有它驱动自动保存；撤销/外部重置不走这条路。
  const [editVersion, setEditVersion] = useState(0)
  const pendingEditRef = useRef(false)
  const attemptSave = (showErrors: boolean, confirmRepair = false): boolean => {
    if (!configLock.canEditNow()) return false
    // 默认配置只是一份修复草稿；自动保存和卸载冲刷都无权写回。
    if (!savedConfigIsValidRef.current && (!confirmRepair || !repairConfirmedRef.current)) {
      if (showErrors && confirmRepair) setError('已保存的配置无效。请先载入默认配置，再确认应用修复。')
      return false
    }
    if (confirmRepair && !savedConfigIsValidRef.current &&
        editor.getShape<NodeSettingsProps['shape']>(shape.id)?.props.config !== shape.props.config) {
      setError('已保存的配置已变化。请重新核对后再应用。')
      return false
    }
    const result = schemas[type].safeParse(draftRef.current)
    if (!result.success) {
      if (showErrors) setError(invalidFlowDraft(type, draftRef.current))
      return false
    }
    const serialized = JSON.stringify(result.data)
    if (serialized === shape.props.config) return true
    const terminal = beginFlowConfigEdit(projectId, shape.id, type)
    const declaration = resolveFlowDeclaration(
      { id: shape.id, type, config: serialized, outputPortIds: [] },
      graph.nodes,
      graph.edges
    )
    if (declaration.issues.length) {
      if (showErrors) setError(declaration.issues.join('；'))
      terminal('failed', 'validation')
      return false
    }
    try {
      setOwnSave(true)
      markUndoPoint(editor, 'agent-flow-config')
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        props: { config: serialized }
      })
      setError('')
      if (!savedConfigIsValidRef.current) setRepairConfirmed(false)
      terminal('applied', 'apply')
      return true
    } catch {
      if (showErrors) setError('配置未保存，请重试。')
      terminal('failed', 'apply')
      return false
    }
  }
  const attemptRef = useRef(attemptSave)
  // ref 同步在渲染后的 effect 里完成（react-hooks/refs）；事件与定时器读到的是最新值。
  useEffect(() => {
    draftRef.current = draft
    repairConfirmedRef.current = repairConfirmed
    savedConfigIsValidRef.current = savedConfigIsValid
    attemptRef.current = attemptSave
  })
  // 草稿编辑防抖自动保存；卸载（关面板/切节点/切 tab，blur 不触发）时立即冲刷。
  useEffect(() => {
    if (editVersion === 0 || !savedConfigIsValid) return
    pendingEditRef.current = true
    const timer = window.setTimeout(() => {
      pendingEditRef.current = false
      attemptRef.current(true)
    }, 800)
    return () => window.clearTimeout(timer)
  }, [editVersion, savedConfigIsValid])
  useEffect(
    () => () => {
      if (pendingEditRef.current) attemptRef.current(true)
    },
    []
  )
  // 保存/撤销/外部写入后的真值同步（render-phase 派生状态，与 website/sound-adjust 同模式）：
  // 自己的自动保存不重置草稿，避免打断输入法组词；撤销/重做/外部写入完整重置。
  if (saved !== shape.props.config) {
    setSaved(shape.props.config)
    if (ownSave) {
      setOwnSave(false)
    } else {
      setDraft(configOf(shape))
      setStateLines(null)
      setError('')
      setRepairConfirmed(false)
    }
  }
  const update = (key: string, value: unknown): void => {
    if (!configLock.canEditNow()) return
    const next = { ...draft, [key]: value }
    if (key === 'maxParallelTasks' && draft.executionMode === 'graph' && typeof value === 'number') {
      // One edit must save both the runtime limit and the reusable graph declaration.
      // Merely opening an old canvas must not opt it in or change its definition hash.
      const flow = draft.graph as FlowGraph | undefined
      if (flow?.inputProtocol === 'scoped-v2')
        next.graph = { ...flow, budgets: { ...flow.budgets, maxParallelTasks: value } }
    }
    setDraft(next)
    setError('')
    setEditVersion((version) => version + 1)
  }
  const textField = (label: string, key: string): React.JSX.Element => (
    <label className="settings-field">
      {label}
      <input
        aria-label={label}
        value={String(draft[key] ?? '')}
        onChange={(event) => update(key, event.target.value || undefined)}
      />
    </label>
  )
  const numberField = (label: string, key: string, min: number, max: number): React.JSX.Element => (
    <label className="settings-field">
      {label}
      <NumberStepper
        ariaLabel={label}
        min={min}
        max={max}
        step={1}
        value={String(draft[key] ?? min)}
        onChange={(next) => {
          const value = Number(next)
          if (Number.isFinite(value)) update(key, value)
        }}
      />
    </label>
  )
  const listField = (label: string, key: string): React.JSX.Element => (
    <label className="settings-field">
      {label}
      <textarea
        aria-label={label}
        value={stateLines ?? (Array.isArray(draft[key]) ? (draft[key] as string[]).join('\n') : '')}
        onBlur={() => setStateLines(null)}
        placeholder="每行一个阶段，例如 draft、working、completed"
        onChange={(event) => {
          setStateLines(event.target.value)
          update(
            key,
            event.target.value
              .split('\n')
              .map((item) => item.trim())
              .filter(Boolean)
          )
        }}
      />
    </label>
  )
  const bindingField = (label: string, key: string): React.JSX.Element => (
    <label className="settings-field">
      {label}
      <textarea
        aria-label={label}
        value={
          Array.isArray(draft[key])
            ? (draft[key] as { id: string; version: string }[])
                .map((item) => `${item.id}@${item.version}`)
                .join('\n')
            : ''
        }
        placeholder="每行一个标识@版本"
        onChange={(event) =>
          update(
            key,
            event.target.value
              .split('\n')
              .filter(Boolean)
              .map((line) => {
                const index = line.lastIndexOf('@')
                return {
                  id: index < 0 ? line : line.slice(0, index),
                  version: index < 0 ? '' : line.slice(index + 1)
                }
              })
          )
        }
      />
    </label>
  )
  // AF-01：固定顺序模式的阶段声明编辑（与 CLI/MCP 共用 AgentNodeConfigSchema 校验）。
  type StageDraft = {
    stageKey: string
    nodeId: string
    goal: string
    completion: string
    requireHumanDecision?: boolean
    entry?: Array<Record<string, unknown>>
    inputs?: { selectors: Array<Record<string, unknown>>; budgetBytes?: number }
    method?: { instructions?: string }
  }
  const stages = (Array.isArray(draft.stages) ? draft.stages : []) as StageDraft[]
  const setStages = (next: StageDraft[]): void => update('stages', next)
  const patchStage = (index: number, patch: Partial<StageDraft>): void =>
    setStages(stages.map((stage, i) => (i === index ? { ...stage, ...patch } : stage)))
  const stageKeys = stages.map((stage) => stage.stageKey).filter(Boolean)
  const conditionEditor = (stage: StageDraft, index: number): React.JSX.Element => {
    const entry = stage.entry ?? []
    const setEntry = (next: Array<Record<string, unknown>>): void =>
      patchStage(index, { entry: next })
    return (
      <div className="agent-flow-stage-conditions">
        {entry.map((condition, ci) => {
          const kind = String(condition.kind ?? 'output-field')
          const patchCondition = (patch: Record<string, unknown>): void =>
            setEntry(entry.map((item, i) => (i === ci ? { ...item, ...patch } : item)))
          return (
            <div className="agent-flow-stage-condition" key={ci}>
              <AppSelect
                aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 类型`}
                value={kind}
                onChange={(event) => {
                  const nextKind = event.target.value
                  patchCondition({
                    kind: nextKind,
                    ...(nextKind === 'output-field'
                      ? { path: '', op: 'exists' }
                      : nextKind === 'output-count'
                        ? { op: 'gte', count: 1 }
                        : nextKind === 'review-passed'
                          ? { reviewNodeId: '' }
                          : {})
                  })
                }}
              >
                <option value="output-field">输出字段</option>
                <option value="output-count">输出数量</option>
                <option value="human-decision">人工已采用</option>
                <option value="review-passed">审核已通过</option>
              </AppSelect>
              {kind !== 'review-passed' && (
                <AppSelect
                  aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 来源阶段`}
                  value={String(condition.stageKey ?? '')}
                  onChange={(event) => patchCondition({ stageKey: event.target.value })}
                >
                  <option value="">选择阶段</option>
                  {stageKeys
                    .filter((key) => key !== stage.stageKey)
                    .map((key) => (
                      <option key={key} value={key}>
                        {key}
                      </option>
                    ))}
                </AppSelect>
              )}
              {kind === 'output-field' && (
                <>
                  <input
                    aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 字段路径`}
                    placeholder="字段路径，如 evidence.0.src"
                    value={String(condition.path ?? '')}
                    onChange={(event) => patchCondition({ path: event.target.value })}
                  />
                  <AppSelect
                    aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 比较`}
                    value={String(condition.op ?? 'exists')}
                    onChange={(event) => patchCondition({ op: event.target.value })}
                  >
                    <option value="exists">存在</option>
                    <option value="missing">缺失</option>
                    <option value="equals">等于</option>
                    <option value="type">类型</option>
                  </AppSelect>
                  {condition.op === 'equals' && (
                    <input
                      aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 期望值`}
                      placeholder="期望值（JSON）"
                      value={condition.value === undefined ? '' : JSON.stringify(condition.value)}
                      onChange={(event) => {
                        try {
                          patchCondition({ value: JSON.parse(event.target.value) })
                        } catch {
                          patchCondition({ value: event.target.value })
                        }
                      }}
                    />
                  )}
                  {condition.op === 'type' && (
                    <AppSelect
                      aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 类型`}
                      value={String(condition.valueType ?? 'string')}
                      onChange={(event) => patchCondition({ valueType: event.target.value })}
                    >
                      <option value="string">文本</option>
                      <option value="number">数字</option>
                      <option value="boolean">布尔</option>
                      <option value="object">对象</option>
                      <option value="array">数组</option>
                    </AppSelect>
                  )}
                </>
              )}
              {kind === 'output-count' && (
                <>
                  <AppSelect
                    aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 数量比较`}
                    value={String(condition.op ?? 'gte')}
                    onChange={(event) => patchCondition({ op: event.target.value })}
                  >
                    <option value="gte">不少于</option>
                    <option value="lte">不多于</option>
                  </AppSelect>
                  <input
                    aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 数量`}
                    type="number"
                    min={0}
                    value={String(condition.count ?? 1)}
                    onChange={(event) =>
                      patchCondition({ count: Math.max(0, Number(event.target.value) || 0) })
                    }
                  />
                </>
              )}
              {kind === 'review-passed' && (
                <input
                  aria-label={`阶段 ${stage.stageKey} 条件 ${ci + 1} 审核节点`}
                  placeholder="审核节点 ID"
                  value={String(condition.reviewNodeId ?? '')}
                  onChange={(event) => patchCondition({ reviewNodeId: event.target.value })}
                />
              )}
              <button
                type="button"
                aria-label={`删除阶段 ${stage.stageKey} 条件 ${ci + 1}`}
                onClick={() => setEntry(entry.filter((_, i) => i !== ci))}
              >
                删除条件
              </button>
            </div>
          )
        })}
        <button
          type="button"
          aria-label={`为阶段 ${stage.stageKey} 添加进入条件`}
          onClick={() =>
            setEntry([...entry, { kind: 'output-field', stageKey: '', path: '', op: 'exists' }])
          }
        >
          添加进入条件
        </button>
      </div>
    )
  }
  // AF-02：阶段输入编制编辑（声明选择器 + 预算）；与 CLI/MCP 共用 StageInputsSchema 校验。
  const inputsEditor = (stage: StageDraft, index: number): React.JSX.Element => {
    const enabled = Boolean(stage.inputs)
    const selectors = stage.inputs?.selectors ?? []
    const setInputs = (next: StageDraft['inputs']): void => patchStage(index, { inputs: next })
    const patchSelector = (si: number, patch: Record<string, unknown>): void =>
      setInputs({
        budgetBytes: stage.inputs?.budgetBytes ?? 131072,
        selectors: selectors.map((item, i) => (i === si ? { ...item, ...patch } : item))
      })
    return (
      <div className="agent-flow-stage-inputs">
        <label className="agent-flow-target-option">
          <input
            type="checkbox"
            aria-label={`阶段 ${index + 1} 启用输入编制`}
            checked={enabled}
            onChange={(event) =>
              setInputs(
                event.target.checked
                  ? {
                      selectors: [{ sourceStageKey: '', path: '', required: true }],
                      budgetBytes: 131072
                    }
                  : undefined
              )
            }
          />
          <span>只读取声明输入（输入编制）</span>
        </label>
        {enabled && (
          <>
            <label className="settings-field">
              输入预算（字节）
              <input
                aria-label={`阶段 ${index + 1} 输入预算`}
                type="number"
                min={1024}
                max={1048576}
                value={String(stage.inputs?.budgetBytes ?? 131072)}
                onChange={(event) =>
                  setInputs({
                    selectors,
                    budgetBytes: Math.max(1024, Number(event.target.value) || 131072)
                  })
                }
              />
            </label>
            {selectors.map((selector, si) => (
              <div className="agent-flow-stage-condition" key={si}>
                <AppSelect
                  aria-label={`阶段 ${index + 1} 输入 ${si + 1} 来源阶段`}
                  value={String(selector.sourceStageKey ?? '')}
                  onChange={(event) => patchSelector(si, { sourceStageKey: event.target.value })}
                >
                  <option value="">选择来源阶段</option>
                  {stageKeys
                    .filter((key) => key !== stage.stageKey)
                    .map((key) => (
                      <option key={key} value={key}>
                        {key}
                      </option>
                    ))}
                </AppSelect>
                <input
                  aria-label={`阶段 ${index + 1} 输入 ${si + 1} 字段路径`}
                  placeholder="字段路径（空=整值）"
                  value={String(selector.path ?? '')}
                  onChange={(event) => patchSelector(si, { path: event.target.value })}
                />
                <label className="agent-flow-target-option">
                  <input
                    type="checkbox"
                    aria-label={`阶段 ${index + 1} 输入 ${si + 1} 必需`}
                    checked={selector.required !== false}
                    onChange={(event) => patchSelector(si, { required: event.target.checked })}
                  />
                  <span>必需</span>
                </label>
                <button
                  type="button"
                  aria-label={`删除阶段 ${index + 1} 输入 ${si + 1}`}
                  onClick={() =>
                    setInputs({
                      budgetBytes: stage.inputs?.budgetBytes ?? 131072,
                      selectors: selectors.filter((_, i) => i !== si)
                    })
                  }
                >
                  删除
                </button>
              </div>
            ))}
            <button
              type="button"
              aria-label={`为阶段 ${index + 1} 添加输入选择器`}
              onClick={() =>
                setInputs({
                  budgetBytes: stage.inputs?.budgetBytes ?? 131072,
                  selectors: [...selectors, { sourceStageKey: '', path: '', required: true }]
                })
              }
            >
              添加输入选择器
            </button>
            <button
              type="button"
              aria-label={`预览阶段 ${index + 1} 输入编制`}
              onClick={() => {
                void window.api
                  .flowAgentStageContextPreview({
                    projectId,
                    nodeId: shape.id,
                    stageKey: stage.stageKey
                  })
                  .then((reply) => {
                    if (!reply.ok) {
                      setContextPreview((prev) => ({
                        ...prev,
                        [index]: `预览失败：${reply.error.code}`
                      }))
                      return
                    }
                    const preview = reply.data
                    if (!preview) {
                      setContextPreview((prev) => ({ ...prev, [index]: '暂无运行或无输入声明' }))
                      return
                    }
                    const missing = preview.missing.filter((m) => m.required).length
                    setContextPreview((prev) => ({
                      ...prev,
                      [index]: `采用 ${preview.entries.length} 项 / ${preview.budget.usedBytes} 字节（上限 ${preview.budget.limitBytes}）；必需缺项 ${missing}${preview.blocking ? '；将阻断分派' : ''}`
                    }))
                  })
                  .catch(() => setContextPreview((prev) => ({ ...prev, [index]: '预览不可用' })))
              }}
            >
              预览输入编制
            </button>
            {contextPreview[index] && (
              <p className="contract-settings-hint" role="status">
                {contextPreview[index]}
              </p>
            )}
          </>
        )}
      </div>
    )
  }
  const stageEditor = (
    <fieldset className="agent-flow-targets">
      <legend>阶段声明（按顺序执行）</legend>
      {stages.map((stage, index) => (
        <div className="agent-flow-stage" key={index}>
          <div className="agent-flow-stage-row">
            <input
              aria-label={`阶段 ${index + 1} 标识`}
              placeholder="阶段标识，如 organize"
              value={stage.stageKey}
              onChange={(event) => patchStage(index, { stageKey: event.target.value })}
            />
            <AppSelect
              aria-label={`阶段 ${index + 1} 承载节点`}
              value={stage.nodeId}
              onChange={(event) => patchStage(index, { nodeId: event.target.value })}
            >
              <option value="">选择专业 Agent</option>
              {list('allowedNodeIds').map((id) => (
                <option key={id} value={id}>
                  {options.find((option) => option.id === id)?.label ?? id}
                </option>
              ))}
            </AppSelect>
            <button
              type="button"
              aria-label={`删除阶段 ${index + 1}`}
              onClick={() => setStages(stages.filter((_, i) => i !== index))}
            >
              删除阶段
            </button>
          </div>
          <label className="settings-field">
            阶段目标
            <textarea
              aria-label={`阶段 ${index + 1} 目标`}
              value={stage.goal}
              onChange={(event) => patchStage(index, { goal: event.target.value })}
            />
          </label>
          <label className="settings-field">
            完成条件
            <textarea
              aria-label={`阶段 ${index + 1} 完成条件`}
              value={stage.completion}
              onChange={(event) => patchStage(index, { completion: event.target.value })}
            />
          </label>
          <label className="settings-field">
            固定工作方法（可选）
            <textarea
              aria-label={`阶段 ${index + 1} 工作方法`}
              placeholder="如：先案例后分析；随执行指令传到内容生成"
              value={String(
                (stage.method as { instructions?: string } | undefined)?.instructions ?? ''
              )}
              onChange={(event) =>
                patchStage(index, {
                  method: event.target.value ? { instructions: event.target.value } : undefined
                })
              }
            />
          </label>
          <label className="agent-flow-target-option">
            <input
              type="checkbox"
              aria-label={`阶段 ${index + 1} 需要人工采用`}
              checked={Boolean(stage.requireHumanDecision)}
              onChange={(event) =>
                patchStage(index, { requireHumanDecision: event.target.checked })
              }
            />
            <span>交付需要显式人工采用</span>
          </label>
          {conditionEditor(stage, index)}
          {inputsEditor(stage, index)}
          <button
            type="button"
            aria-label={`返工阶段 ${index + 1}`}
            onClick={() => {
              void (async (): Promise<void> => {
                try {
                  // C 组：先取影响预览，人看清"会作废什么"再确认；取消则什么都不做。
                  const preview = await window.api.flowAgentStageReworkPreview({
                    projectId,
                    nodeId: shape.id,
                    stageKey: stage.stageKey
                  })
                  if (!preview.ok) {
                    setError(`返工预检失败：${preview.error.code}`)
                    return
                  }
                  const impact = preview.data
                  if (!impact) {
                    setError('当前主控不支持阶段返工')
                    return
                  }
                  if (!impact.canRework) {
                    setError(`现在不能返工：${impact.blockedReason ?? '原因未知'}`)
                    return
                  }
                  const lines = [
                    `将从第 ${impact.stageIndex} 阶段「${impact.stageKey}」重跑，共影响 ${impact.willRerunStages.length} 个阶段（含下游）。`,
                    impact.staleDeliveries.length
                      ? `将作废 ${impact.staleDeliveries.length} 份已交付成果并移入历史：${impact.staleDeliveries
                          .map((item) => item.stageKey)
                          .join('、')}`
                      : '当前没有已交付成果会被作废。',
                    impact.activeChildCount
                      ? `另有 ${impact.activeChildCount} 个未完成子任务会被取消。`
                      : '',
                    `保留上游 ${impact.keptDeliveries} 份交付，不重跑。`,
                    `这将是第 ${impact.nextRound}/${impact.maxRounds} 轮返工。`
                  ].filter(Boolean)
                  const confirmed = await useConfirmStore.getState().confirm({
                    title: '确认从该阶段返工？',
                    message: lines.join('\n'),
                    confirmText: '确认返工',
                    cancelText: '取消',
                    danger: true
                  })
                  if (!confirmed) return
                  const reply = await window.api.flowAgentStageRework({
                    projectId,
                    nodeId: shape.id,
                    stageKey: stage.stageKey
                  })
                  setError(reply.ok ? '' : `返工失败：${reply.error.code}`)
                } catch {
                  setError('返工不可用')
                }
              })()
            }}
          >
            从此阶段返工
          </button>
        </div>
      ))}
      <button
        type="button"
        aria-label="添加阶段"
        onClick={() =>
          setStages([...stages, { stageKey: '', nodeId: '', goal: '', completion: '', entry: [] }])
        }
      >
        添加阶段
      </button>
    </fieldset>
  )
  const readPublishContent = (): { name: string; content: string; count: number } => {
    if (!configLock.canEditNow()) throw new Error('任务配置暂不可编辑，未发布定义。')
    const current = editor.getShape<NodeBodyProps['shape']>(shape.id)
    if (!current) throw new Error('找不到主控节点，未发布定义。')
    const candidate = AgentNodeConfigSchema.safeParse(draftRef.current)
    if (!candidate.success || candidate.data.role !== 'coordinator' || candidate.data.executionMode !== 'fixed-order' || !candidate.data.stages)
      throw new Error('阶段配置有误。请点击「保存配置」检查并补齐，未发布定义。')
    const savedConfig = parsedConfigOf(current)
    if (!savedConfig || canonicalFlowJson(candidate.data) !== canonicalFlowJson(savedConfig))
      throw new Error('当前修改尚未保存。请先保存配置，再发布新定义版本。')
    const currentGraph = canvasFlowDeclarations(editor)
    const declaration = resolveFlowDeclaration(
      { id: shape.id, type, config: current.props.config, outputPortIds: [] },
      currentGraph.nodes,
      currentGraph.edges
    )
    if (declaration.issues.length) throw new Error(`未发布定义：${declaration.issues.join('；')}`)
    const name = current.props.title.trim() || '流程定义'
    if (!current.props.text.trim()) throw new Error('请先填写主控卡片的任务目标，未发布定义。')
    if (name.length > 120) throw new Error('流程名称不能超过 120 字，未发布定义。')
    return {
      name,
      content: canonicalFlowJson(definitionContent({
        name,
        coordinatorGoal: current.props.text,
        stages: candidate.data.stages
      })),
      count: candidate.data.stages.length
    }
  }

  const publishFixedDefinition = async (): Promise<void> => {
    if (publishInFlight.current) return
    publishInFlight.current = true
    let submitted = false
    try {
      const expected = readPublishContent()
      setPublishStatus({ kind: 'busy', text: '等待发布确认…' })
      const confirmed = await useConfirmStore.getState().confirm({
        title: '发布新的流程定义版本？',
        message: `「${expected.name}」共 ${expected.count} 个阶段。发布会保存当前定义的独立版本，不修改历史版本，也不会启动任务。`,
        confirmText: '发布新版本'
      })
      if (!publishMounted.current) return
      if (!confirmed) {
        setPublishStatus(undefined)
        return
      }
      setPublishStatus({ kind: 'busy', text: '正在核对保存状态…' })
      await ensureCanvasSaved(projectId)
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(expected.content))
      if (!publishMounted.current || editor.isDisposed) return
      if (readPublishContent().content !== expected.content)
        throw new Error('确认后配置发生变化，未发布定义。请重新核对后发布。')
      const expectedContentHash = `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
      setPublishStatus({ kind: 'busy', text: '正在发布定义版本…' })
      submitted = true
      const reply = await window.api.flowDefinitionPublish({
        projectId,
        definitionId: shape.id,
        name: expected.name,
        coordinatorNodeId: shape.id,
        expectedContentHash
      })
      if (!publishMounted.current) return
      if (!reply.ok) {
        setPublishStatus({ kind: 'error', text: `未发布：${reply.error.message} 历史版本不受影响。` })
      } else {
        setPublishStatus({ kind: 'receipt', text: `已发布定义 v${reply.data.definition.version}` })
      }
    } catch (cause) {
      if (publishMounted.current) setPublishStatus({
        kind: 'error',
        text: submitted
          ? '未收到发布回执。请先核对已发布版本，不要连续重试。'
          : cause instanceof Error ? cause.message : '定义未发布，请核对保存状态。'
      })
    } finally {
      publishInFlight.current = false
    }
  }

  const save = (): void => {
    // 显式提交：立即校验并提示全部错误；防抖中的自动保存到点后无变化即跳过。
    if (!attemptSave(true, true)) {
      requestAnimationFrame(() => {
        errorNotice.current?.focus({ preventScroll: true })
        errorNotice.current?.scrollIntoView?.({ block: 'nearest' })
      })
    }
  }
  return (
    <section className="node-settings agent-flow-settings">
      {configLock.locked && <p className="contract-settings-hint" role="status" data-agent-config-frozen>
        {flowLockExplanation(configLock.reason)}
      </p>}
      <fieldset className="agent-flow-config-fields" disabled={configLock.locked} aria-label="任务配置">
      {!savedConfigIsValid && !repairConfirmed && (
        <div className="contract-settings-hint" role="alert">
          <p>已保存的节点配置无效，当前无法运行。恢复默认配置后可检查并保存修复结果。</p>
          <button
            type="button"
            onClick={() => {
              pendingEditRef.current = false
              setDraft(defaults[type] as Record<string, unknown>)
              setRepairConfirmed(true)
              setError('')
            }}
          >
            恢复默认配置
          </button>
        </div>
      )}
      {!savedConfigIsValid && repairConfirmed && (
        <div className="contract-settings-hint" role="region" aria-label="配置修复草稿">
          <p role="status">
            默认配置已载入修复草稿，当前配置未修改。应用后将替换该节点的配置；
            {type === 'agent' && '请核对职责、参与方式、步数和并发设置。'}
            {type === 'state-machine' && '请核对阶段和状态转换。'}
            {type === 'ai-review' && '请核对审核规则和返工次数。'}
            关闭或取消不会保存此草稿。
          </p>
          {type === 'agent' && (
            <p>应用后：{draft.role === 'coordinator' ? '主控 Agent' : '专业 Agent'} ·
              {draft.interactionMode === 'autonomous' ? '全自动' : '人机协作'} ·
              最多 {String(draft.maxSteps)} 步 · 并发 {String(draft.maxParallelTasks ?? 1)}
            </p>
          )}
          <div className="agent-flow-repair-actions">
            <button type="button" onClick={() => {
              pendingEditRef.current = false
              setRepairConfirmed(false)
              setDraft(configOf(shape))
              setStateLines(null)
              setError('')
            }}>取消修复</button>
            <button type="button" className="website-settings-save" onClick={save}>确认应用修复</button>
          </div>
        </div>
      )}
      {type === 'agent' && (
        <>
          <label className="settings-field">
            职责
            <AppSelect
              aria-label="职责"
              value={String(draft.role)}
              onChange={(event) => update('role', event.target.value)}
            >
              {draft.role === 'builder' && (
                <option value="builder" disabled>
                  搭建 Agent（已退役，请使用外部 Agent）
                </option>
              )}
              <option value="coordinator">主控 Agent</option>
              <option value="specialist">专业 Agent</option>
            </AppSelect>
          </label>
          <label className="settings-field">
            参与方式
            <AppSelect
              aria-label="参与方式"
              value={String(draft.interactionMode)}
              onChange={(event) => update('interactionMode', event.target.value)}
            >
              <option value="collaborative">人机协作</option>
              <option value="autonomous">自主处理</option>
            </AppSelect>
          </label>
          {numberField('最多处理步数', 'maxSteps', 1, 64)}
          {draft.role === 'coordinator' && (
            <>
              <label className="settings-field">
                执行模式
                <AppSelect
                  aria-label="执行模式"
                  disabled={draft.executionMode === 'graph'}
                  value={String(draft.executionMode ?? 'model')}
                  onChange={(event) => {
                    const next = { ...draft }
                    if (event.target.value === 'fixed-order') {
                      next.executionMode = 'fixed-order'
                      // The parallelism control disappears in this mode; normalise it in the same draft.
                      next.maxParallelTasks = 1
                    } else {
                      delete next.executionMode
                      delete next.stages
                    }
                    setDraft(next)
                    setError('')
                    setEditVersion((version) => version + 1)
                  }}
                >
                  {draft.executionMode === 'graph' && <option value="graph">按流程图执行</option>}
                  <option value="model">模型协调（自主分派）</option>
                  <option value="fixed-order">固定顺序（按阶段声明推进）</option>
                </AppSelect>
              </label>
              {draft.executionMode !== 'fixed-order' && (
                <label className="settings-field">
                  任务调度
                  <AppSelect
                    aria-label="任务调度"
                    value={String(draft.maxParallelTasks ?? 1)}
                    onChange={(event) => update('maxParallelTasks', Number(event.target.value))}
                  >
                    <option value="1">顺序执行</option>
                    <option value="2">独立任务并行（最多两路）</option>
                    <option value="3">独立任务并行（最多三路）</option>
                    <option value="4">独立任务并行（最多四路）</option>
                  </AppSelect>
                </label>
              )}
              {draft.executionMode === 'fixed-order' && stageEditor}
              {draft.executionMode === 'fixed-order' && (
                <fieldset className="agent-flow-targets">
                  <legend>流程定义版本（可复用，与运行分离）</legend>
                  <p className="contract-settings-hint">保存配置只修改画布。发布会创建独立、可复用的定义版本。</p>
                  <button
                    type="button"
                    aria-label="发布流程定义版本"
                    aria-describedby={publishStatus ? `flow-publish-${shape.id}` : undefined}
                    disabled={publishStatus?.kind === 'busy'}
                    onClick={() => void publishFixedDefinition()}
                  >
                    {publishStatus?.kind === 'busy' ? '发布处理中…' : '发布为新定义版本'}
                  </button>
                  {publishStatus && (
                    <p id={`flow-publish-${shape.id}`} className="contract-settings-hint"
                      role={publishStatus.kind === 'error' ? 'alert' : 'status'}>
                      {publishStatus.text}
                    </p>
                  )}
                </fieldset>
              )}
            </>
          )}
          {catalog && (
            <>
              {!(
                type === 'agent' &&
                draft.role === 'coordinator' &&
                draft.executionMode === 'fixed-order'
              ) && (
                <label className="settings-field">
                  决策模型
                  <AppSelect
                    aria-label="决策模型"
                    value={String(draft.modelDefinitionId ?? '')}
                    onChange={(event) => update('modelDefinitionId', event.target.value)}
                  >
                    <option value="">选择文本模型</option>
                    {catalog.models.map((model) => (
                      <option key={model.id} value={model.id}>
                        {model.name}
                      </option>
                    ))}
                  </AppSelect>
                </label>
              )}
              <fieldset className="agent-flow-targets">
                <legend>选择 Skills</legend>
                {draft.role === 'specialist' && (
                  <p className="contract-settings-hint">这里仅选择 Flow 来源的固定版本，不继承 Pi 项目授权。</p>
                )}
                {catalog.skills.map((skill) => (
                  <label className="agent-flow-target-option" key={`${skill.id}@${skill.version}`}>
                    <input
                      type="checkbox"
                      aria-label={`Skill：${skill.name}`}
                      checked={(draft.skills as Array<{ id: string }>).some(
                        (item) =>
                          item.id === skill.id &&
                          (item as { version?: string }).version === skill.version
                      )}
                      onChange={(event) =>
                        update(
                          'skills',
                          event.target.checked
                            ? [
                                ...(draft.skills as Array<{ id: string; version: string }>).filter(
                                  (item) => item.id !== skill.id
                                ),
                                { id: skill.id, version: skill.version }
                              ]
                            : (draft.skills as Array<{ id: string }>).filter(
                                (item) => item.id !== skill.id
                              )
                        )
                      }
                    />
                    <span>
                      {skill.name} · v{skill.version} · Flow 技能
                    </span>
                  </label>
                ))}
              </fieldset>
              <label className="agent-flow-target-option">
                <input
                  type="checkbox"
                  aria-label={
                    draft.role === 'builder'
                      ? '启用建图预览'
                      : draft.role === 'coordinator'
                        ? '启用专业 Agent 分派'
                        : '启用画布节点工具'
                  }
                  checked={(draft.tools as Array<{ id: string }>).some(
                    (item) =>
                      item.id ===
                      (draft.role === 'builder'
                        ? 'graph.preview'
                        : draft.role === 'coordinator'
                          ? 'agent.dispatch'
                          : 'node.execute')
                  )}
                  onChange={(event) =>
                    update(
                      'tools',
                      event.target.checked
                        ? [
                            {
                              id:
                                draft.role === 'builder'
                                  ? 'graph.preview'
                                  : draft.role === 'coordinator'
                                    ? 'agent.dispatch'
                                    : 'node.execute',
                              version: '1'
                            }
                          ]
                        : []
                    )
                  }
                />
                {draft.role === 'builder'
                  ? '生成文本流程预览'
                  : draft.role === 'coordinator'
                    ? '分派专业 Agent 任务'
                    : '执行画布数据处理或视频节点'}
              </label>
            </>
          )}
          {draft.role === 'specialist' && <FlowExpertPiCatalog projectId={projectId} />}
          {bindingField('Skills 及版本', 'skills')}
          {bindingField('工具及版本', 'tools')}
          {draft.role === 'coordinator' && (
            <label className="agent-flow-target-option">
              <input
                type="checkbox"
                aria-label="启用自动审核与返工"
                checked={(draft.tools as Array<{ id: string }>).some(
                  (tool) => tool.id === 'review.execute'
                )}
                onChange={(event) =>
                  update(
                    'tools',
                    event.target.checked
                      ? [
                          ...(draft.tools as Array<{ id: string; version: string }>).filter(
                            (tool) => tool.id !== 'review.execute'
                          ),
                          { id: 'review.execute', version: '1' }
                        ]
                      : (draft.tools as Array<{ id: string }>).filter(
                          (tool) => tool.id !== 'review.execute'
                        )
                  )
                }
              />
              执行范围内的审核与有界返工
            </label>
          )}
          {draft.role === 'specialist' && (
            <label className="agent-flow-target-option">
              <input
                type="checkbox"
                aria-label="启用受控联网搜索"
                checked={(draft.tools as Array<{ id: string }>).some(
                  (tool) => tool.id === 'web.search'
                )}
                onChange={(event) =>
                  update(
                    'tools',
                    event.target.checked
                      ? [
                          ...(draft.tools as Array<{ id: string; version: string }>).filter(
                            (tool) => tool.id !== 'web.search'
                          ),
                          { id: 'web.search', version: '1' }
                        ]
                      : (draft.tools as Array<{ id: string }>).filter(
                          (tool) => tool.id !== 'web.search'
                        )
                  )
                }
              />
              受控联网搜索（豆包搜索，结果为待核实候选材料）
            </label>
          )}
          {targetList(
            draft.role === 'builder' ? '材料来源（一个文本节点）' : '允许处理的节点',
            'allowedNodeIds'
          )}
        </>
      )}
      {type === 'ai-review' && (
        <>
          <label className="settings-field">
            审核范围
            <AppSelect
              aria-label="审核范围"
              value={reviewMode}
              onChange={(event) => update('reviewMode', event.target.value)}
            >
              <option value="text-json">完整文本 / JSON</option>
              <option value="sampled-video">视频抽帧画面（不含声音与完整时序）</option>
              <option value="image">整张固定图片</option>
              <option value="audio">完整固定音频</option>
              <option value="audio-video">完整音轨与视频时间线（画面抽样）</option>
            </AppSelect>
          </label>
          {draft.reviewMode === 'sampled-video' && (
            <p className="contract-settings-hint">
              仅支持一路固定 MP4（0.1–60 秒、≤20 MiB），审核 4 张抽样画面。模型需已验证图片输入与工具调用；返工负责人须为控制该视频节点的专业
              Agent。
            </p>
          )}
          {draft.reviewMode === 'image' && (
            <p className="contract-settings-hint">
              仅支持一路固定 PNG/JPEG/WebP（≤20 MiB）。模型需已验证图片输入与工具调用。
            </p>
          )}
          {draft.reviewMode === 'audio' && (
            <p className="contract-settings-hint">
              仅支持一路固定音频（≤20 MiB、60 秒）。模型需已验证音频输入与工具调用。
            </p>
          )}
          {draft.reviewMode === 'audio-video' && (
            <p className="contract-settings-hint">
              仅支持一路固定 MP4（0.1–60 秒、≤20 MiB）。审核完整音轨，画面仅 4 张抽样；模型需已验证图片与音频输入。
            </p>
          )}
          {catalog && (
            <label className="settings-field">
              审核模型
              <AppSelect
                aria-label="审核模型"
                value={String(draft.modelDefinitionId ?? '')}
                onChange={(event) => update('modelDefinitionId', event.target.value)}
              >
                <option value="">选择审核模型</option>
                {catalog.models.map((model) => (
                  <option key={model.id} value={model.id} disabled={!supportsReviewModel(model)}>
                    {model.name}
                    {(draft.reviewMode === 'image' ||
                      draft.reviewMode === 'sampled-video' ||
                      draft.reviewMode === 'audio-video') &&
                    !model.imageInput
                      ? ' · 图片能力未验证'
                      : ''}
                    {(draft.reviewMode === 'audio' || draft.reviewMode === 'audio-video') &&
                    !model.audioInput
                      ? ' · 音频能力未验证'
                      : ''}
                  </option>
                ))}
              </AppSelect>
            </label>
          )}
          {catalog &&
            ['image', 'audio', 'audio-video', 'sampled-video'].includes(reviewMode) &&
            !catalog.models.some(supportsReviewModel) && (
              <p className="contract-settings-hint">当前没有完成相应媒体输入验证的模型。</p>
            )}
          {textField('标准版本', 'rulesVersion')}
          <label className="settings-field">
            不通过时
            <AppSelect
              value={String(draft.rejectPolicy)}
              onChange={(event) => update('rejectPolicy', event.target.value)}
            >
              <option value="rework">按反馈返工</option>
              <option value="stop">停止分支</option>
            </AppSelect>
          </label>
          {numberField('最多返工次数', 'maxReworks', 0, MAX_REWORKS)}
          {savedReworkLimitExceedsMaximum(shape.props.config) && (
            <p className="contract-settings-hint">旧配置最多按 {MAX_REWORKS} 次返工执行。保存后更新为有效上限。</p>
          )}
          <FlowNodeSelect
            label="负责修订的节点"
            value={String(draft.responsibleNodeId ?? '')}
            options={options}
            onChange={(value) => update('responsibleNodeId', value || undefined)}
          />
          {targetList('等待审核通过的节点', 'gatedNodeIds')}
          <FlowNodeTargets
            label="审核对象来源"
            options={graph.edges
              .filter((edge) => edge.to.nodeId === shape.id)
              .map((edge) => ({
                id: JSON.stringify([edge.from.nodeId, edge.from.portId]),
                label: `${options.find((option) => option.id === edge.from.nodeId)?.label ?? '来源节点'} · ${(() => {
                  const source = graph.shapes.find((node) => node.id === edge.from.nodeId)
                  const spec = source && getNodeType(source.props.nodeType)
                  return source && spec
                    ? (getNodePorts(spec, source).out.find((port) => port.id === edge.from.portId)
                        ?.name ?? '失效输出')
                    : '失效输出'
                })()}`
              }))
              .filter(
                (option, index, all) => all.findIndex((item) => item.id === option.id) === index
              )}
            values={
              Array.isArray(draft.subjectSources)
                ? (draft.subjectSources as { nodeId: string; portId: string }[]).map((source) =>
                    JSON.stringify([source.nodeId, source.portId])
                  )
                : []
            }
            onChange={(values) =>
              update(
                'subjectSources',
                values.map((value) => {
                  const [nodeId, portId] = JSON.parse(value) as string[]
                  return { nodeId, portId }
                })
              )
            }
          />
        </>
      )}
      {type === 'state-machine' && (
        <>
          <FlowNodeSelect
            label="初始阶段"
            missingLabel="已移除的阶段"
            value={String(draft.initialState ?? '')}
            options={list('states').map((state) => ({ id: state, label: state }))}
            onChange={(value) => update('initialState', value)}
          />
          {listField('阶段列表', 'states')}
          <FlowTransitions
            states={[...new Set(list('states'))]}
            transitions={
              Array.isArray(draft.transitions)
                ? (draft.transitions as { from: string; event: string; to: string }[])
                : []
            }
            onChange={(value) => update('transitions', value)}
          />
          <p className="contract-settings-hint">
            主 Agent 按声明事件推进阶段，未声明的转换会阻断流程。
          </p>
        </>
      )}
      <FlowNodeTargets
        label="观察的节点"
        options={options}
        values={
          Array.isArray(draft.relations)
            ? (draft.relations as { kind: string; targetNodeId: string }[])
                .filter((item) => item.kind === 'observes')
                .map((item) => item.targetNodeId)
            : []
        }
        onChange={(values) =>
          update('relations', [
            ...(Array.isArray(draft.relations)
              ? (draft.relations as { kind: string }[]).filter((item) => item.kind !== 'observes')
              : []),
            ...values.map((targetNodeId) => ({
              relationId: `observe-${crypto.randomUUID()}`,
              kind: 'observes',
              sourceNodeId: shape.id,
              targetNodeId
            }))
          ])
        }
      />
      {Array.isArray(draft.relations) &&
        (draft.relations as { relationId: string; kind: string; targetNodeId: string }[])
          .filter((relation) => relation.kind !== 'observes')
          .map((relation) => (
            <div key={relation.relationId} className="agent-flow-target-option">
              <span>
                额外关系 ·{' '}
                {options.find((option) => option.id === relation.targetNodeId)?.label ??
                  '已删除的节点'}
              </span>
              <button
                type="button"
                onClick={() =>
                  update(
                    'relations',
                    (draft.relations as { relationId: string }[]).filter(
                      (item) => item.relationId !== relation.relationId
                    )
                  )
                }
              >
                移除关系记录
              </button>
            </div>
          ))}
      {type !== 'state-machine' && textField('模型定义 ID', 'modelDefinitionId')}
      {error && <p ref={errorNotice} tabIndex={-1} role="alert">{error}</p>}
      {(() => {
        const declaration = resolveFlowDeclaration(
          { id: shape.id, type, config: shape.props.config, outputPortIds: [] },
          graph.nodes,
          graph.edges
        )
        return declaration.issues.length ? (
          <p className="contract-settings-hint" role="status">
            已保存的声明需要修正：{declaration.issues.join('；')}
          </p>
        ) : null
      })()}
      {savedConfigIsValid && <button type="button" className="website-settings-save" onClick={save}>
        保存配置
      </button>}
      </fieldset>
      {fixedPiScopes.map(({ scope, methodKey }) => (
        <FlowPiSkillAuthorization key={JSON.stringify([scope, methodKey])} scope={scope} methodKey={methodKey} frozen={configLock.locked} />
      ))}
    </section>
  )
}

function port(id: string, type: PortType, direction: 'in' | 'out', schema?: string): PortDecl {
  return {
    id,
    name:
      (
        {
          text: '文本',
          json: '结构数据',
          image: '图片',
          video: '视频',
          audio: '音频',
          file: '文件'
        } as Partial<Record<PortType, string>>
      )[type] ?? '结果',
    dir: direction,
    description:
      direction === 'in'
        ? '按明确来源接收已提交的资产；未适配的类型禁止自动执行。'
        : '仅在正式执行成功后输出已验证的结果；未启用的节点不产生输出。',
    type,
    required: direction === 'out',
    cardinality: direction === 'in' ? 'many' : 'one',
    ...(schema ? { schema: { id: schema, version: 1 } } : {})
  }
}
export function registerAgentFlowNodeTypes(): void {
  for (const type of ['agent', 'state-machine', 'ai-review'] as const) {
    const review = type === 'ai-review'
    const state = type === 'state-machine'
    registerNodeType({
      type,
      contractVersion: 1,
      label: review ? 'AI 审核' : state ? '状态机' : 'Agent',
      icon: review ? 'ai-review' : state ? 'state-machine' : 'agent',
      color: NODE_ACCENTS[type],
      defaultSize: { w: NODE_UI.width, h: NODE_UI.height.default },
      category: 'ai',
      initialConfig: JSON.stringify(defaults[type]),
      description: review
        ? '审核固定版本的资产，给出是/否和反馈。返工通过显式控制关系调度。'
        : state
          ? '声明任务阶段与合法转换；人工提交事件、运行节点推进状态。'
          : '按职责和协作方式处理任务，可绑定版本化 Skills 与工具。',
      ports: {
        in: state
          ? [port('in-json', 'json', 'in', 'json.any')]
          : ['text', 'json', 'image', 'video', 'audio', 'file'].map((kind) =>
              port(`in-${kind}`, kind as PortType, 'in', kind === 'json' ? 'json.any' : undefined)
            ),
        out: state
          ? [port('out-state', 'json', 'out', 'flow.state')]
          : review
            ? [
                port('out-review', 'json', 'out', 'review.decision'),
                port('out-feedback', 'text', 'out')
              ]
            : [port('out-text', 'text', 'out'), port('out-json', 'json', 'out', 'json.any')].map(
                (item) => ({ ...item, required: false })
              )
      },
      executor:
        type === 'agent'
          ? agentExecutor
          : review
            ? reviewExecutor
            : state
              ? stateMachineExecutor
              : agentFlowPendingExecutor,
      projectOutputs:
        type === 'agent'
          ? projectAgentOutputs
          : review
            ? projectReviewOutputs
            : state
              ? projectStateMachineOutputs
              : () => ({}),
      Body: AgentFlowBody,
      SettingsPanel: AgentFlowSettings
    })
  }
}
