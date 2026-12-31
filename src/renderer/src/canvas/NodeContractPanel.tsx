import { currentCanvasOutputs, outputReadScope } from '../engine/resultFreshness'
import { useEffect, useRef, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import type { MediaAsset, PortDecl, PortType, ProviderSummary } from '@shared/types'
import { getNodePorts, getNodeType, nodeIconColor, PORT_TYPE_LABELS } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import { Icon } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { type NodeValue } from '../nodes/nodeValues'
import { useNodePanelStore, type NodePanelInitialTab } from '../stores/nodePanel'
import { useSaveCoordinator } from '../stores/save-coordinator'
import { usePanelDraftPending } from './panel-autosave'
import {
  readNodeRunHistory,
  readNodeRunRecord,
  type NodeRunPhase,
  type NodeRunRecord
} from '../engine/runRecord'
import { defaultedInputPorts } from '../engine/contracts'
import { cardParameterSummary } from './card-parameter-summary'
import { readNodeConfig } from './node-persistence'
import { markUndoPoint } from './history'
import { revealPanelNode } from './focus-canvas'
import { ownsPanelAnchor } from './node-pointer-policy'
import { nodeExecLabel } from './node-status'
import { moveInputSlot } from './graph'
import { nodePageIndex } from './node-page-index'
import { recordStatusText } from '../engine/error-mapping'
import { toast } from '../stores/toast'
import {
  runNodeManually,
  runNodeTest,
  runWorkflowToNode,
  type NodeTestInputs
} from '../engine/executor'
import { useProjectMedia, useMediaStore } from '../stores/media'
import { guiWorkflowInputOptions } from '../stores/workflowInput'
import { FlowAssetPanel } from './FlowAssetPanel'
import { declaredFlowPiStartIssue, graphControlledPiRunNotice } from './flow-pi-readiness'
import { AgentCollaborationPanel } from '../nodes/specs/AgentCollaborationPanel'
import { ChatSkillAgentSettings } from '../nodes/specs/bodies/SkillAgentSettings'
import {
  isFlowTestNode, readFlowTestDrafts, readSavedTestInputs, TEST_INPUT_TYPES, TEST_INPUTS_KEY,
  writeFlowTestDraft, type TestDraft
} from './flow-test-input-drafts'

interface NodeContractPanelProps {
  editor: Editor
  projectId: string
  providers: ProviderSummary[]
  onClose: () => void
  localShapeId?: TLShapeId
}

function runSummary(record: NodeRunRecord): string {
  const time = new Date(record.startedAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const duration = typeof record.durationMs === 'number' ? ` · ${record.durationMs} ms` : ''
  return `${time} · ${recordStatusText(record)}${duration}`
}

async function copyRunText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast(`${label}已复制`)
  } catch {
    toast('复制失败：剪贴板不可用')
  }
}

function formatRunValue(value: unknown): string {
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

/** 运行记录里按端口的完整输入/输出正文，每个端口独立可复制。 */
function RunValueBlock({
  title,
  values,
  fallback
}: {
  title: string
  values?: Record<string, unknown[]>
  fallback: string
}): React.JSX.Element {
  const entries = Object.entries(values ?? {})
  return (
    <div className="contract-run-values">
      <strong>{title}</strong>
      {entries.length === 0 ? (
        <small className="contract-run-values-empty">{fallback}</small>
      ) : (
        entries.map(([portId, items]) => (
          <div className="contract-run-value" key={portId}>
            <div className="contract-run-value-head">
              <code>{portId}</code>
              <button
                type="button"
                className="contract-copy-button"
                onClick={() => void copyRunText(formatRunValue(items), `${title} ${portId} `)}
              >
                复制
              </button>
            </div>
            <pre>{items.map((item) => formatRunValue(item)).join('\n')}</pre>
          </div>
        ))
      )}
    </div>
  )
}

function runPhaseLabel(phase: NodeRunPhase): string {
  const labels = {
    input: '输入校验',
    capability: '能力解析',
    execution: '执行',
    request: '服务请求',
    result: '结果处理',
    output: '输出校验'
  }
  return labels[phase] ?? phase
}

function contractPanelTitle(nodeType: string, title: string): string {
  if (nodeType === 'speech' && title === '配音') return '语音合成'
  if (
    nodeType === 'video' &&
    (title === '视频生成' || title === '视频节点' || title === '视频生成节点')
  ) {
    return '视频'
  }
  if (nodeType === 'video-clip' && title === '视频截取节点') return '视频截取'
  return title
}

interface PortLink {
  id: string
  label: string
  preview?: string
}

// 与运行时一致：带接入顺序的边优先，其余遵循画布顺序。按边保留预览，不按文案去重。
function panelLinks(editor: Editor, id: TLShapeId, projectId: string): {
  incoming: Map<string, PortLink[]>
  outgoing: Map<string, PortLink[]>
} {
  const index = nodePageIndex(editor)
  const incoming = new Map<string, PortLink[]>()
  const outgoing = new Map<string, PortLink[]>()
  const seen = new Set<string>()
  for (const edge of index.orderedIncomingByNode.get(id) ?? []) {
    const { startId, fromPort, toPort } = edge
    if (!startId || !fromPort || !toPort) continue
    const source = editor.getShape<NodeCardShape>(startId)
    if (source?.type !== 'node-card') continue
    const key = JSON.stringify([startId, fromPort, toPort])
    if (seen.has(key)) continue
    seen.add(key)
    const links = incoming.get(toPort) ?? []
    const preview = valuePreview(currentCanvasOutputs(editor,source,outputReadScope(projectId))[fromPort])
    links.push({
      id: edge.arrowId,
      label: `${source.props.title} · ${fromPort}`,
      preview: preview === null ? '等待上游输出' : preview || '空文本'
    })
    incoming.set(toPort, links)
  }
  for (const edge of index.outgoingByNode.get(id) ?? []) {
    const { endId, fromPort, toPort } = edge
    if (!endId || !fromPort || !toPort) continue
    const target = editor.getShape<NodeCardShape>(endId)
    if (target?.type !== 'node-card') continue
    const links = outgoing.get(fromPort) ?? []
    links.push({ id: edge.arrowId, label: `${target.props.title} · ${toPort}` })
    outgoing.set(fromPort, links)
  }
  return { incoming, outgoing }
}

function PortRows({
  title,
  ports,
  connections,
  previews,
  move,
  orderLocked
}: {
  title: string
  ports: PortDecl[]
  connections: Map<string, PortLink[]>
  previews?: Map<string, string>
  move?: (portId: string, edgeId: TLShapeId, direction: -1 | 1) => void
  orderLocked?: boolean
}): React.JSX.Element {
  return (
    <section className="contract-section">
      <h4>{title}</h4>
      {ports.length === 0 ? (
        <p className="contract-empty">无{title}</p>
      ) : (
        ports.map((port) => {
          const links = connections.get(port.id) ?? []
          const preview = previews?.get(port.id)
          return (
            <div className="contract-port" key={port.id}>
              <span className={links.length > 0 ? 'contract-dot connected' : 'contract-dot'} />
              <div>
                <strong>{port.name}</strong>
                <small>
                  {port.type}
                  {port.required ? ' · 必填' : ''}
                  {port.cardinality === 'many' ? ' · 多值' : ' · 单值'}
                </small>
                <code>
                  {port.id}
                  {port.schema ? ` · ${port.schema.id}@${port.schema.version}` : ''}
                </code>
                {links.map((link, index) => (
                  <div key={link.id}>
                    <small className="contract-link" title={link.label}>
                      {move && port.cardinality === 'many' ? `${port.type === 'image' ? '图' : '输入'}${index + 1} · ` : ''}{link.label}
                    </small>
                    {move && port.cardinality === 'many' && links.length > 1 && (
                      <span className="contract-slot-actions">
                        {([-1, 1] as const).map(direction => (
                          <button key={direction} type="button" className="contract-copy-button"
                            disabled={orderLocked || index + direction < 0 || index + direction >= links.length}
                            aria-label={`${link.label}${direction === -1 ? '上移' : '下移'}`}
                            onClick={() => move(port.id, link.id as TLShapeId, direction)}>
                            {direction === -1 ? '上移' : '下移'}
                          </button>
                        ))}
                      </span>
                    )}
                    {link.preview && (
                      <small className="contract-preview" title={link.preview}>
                        当前值：{link.preview}
                      </small>
                    )}
                  </div>
                ))}
                {preview && <small className="contract-preview">当前值：{preview}</small>}
              </div>
              <em>{links.length > 0 ? `${links.length} 条` : '未连接'}</em>
            </div>
          )
        })
      )}
    </section>
  )
}

function valuePreview(value: NodeValue | undefined): string | null {
  if (!value) return null
  if (value.kind === 'text' || value.kind === 'markdown') {
    const compact = value.text.replace(/\s+/g, ' ').trim()
    return compact.length > 70 ? `${compact.slice(0, 70)}…` : compact
  }
  if (value.kind === 'json') {
    const compact = JSON.stringify(value.data)
    return compact.length > 70 ? `${compact.slice(0, 70)}…` : compact
  }
  if (value.kind === 'camera') {
    const compact = JSON.stringify(value.data)
    return compact.length > 70 ? `机位参数：${compact.slice(0, 65)}…` : `机位参数：${compact}`
  }
  return `${value.mime || value.kind} · ${value.mediaId || '本地资产'}`
}

type InspectorTab = 'overview' | 'io' | 'settings' | 'run' | 'collaboration'

/** 节点详情固定 tab（顺序即规范）：概览 → 输入输出 → 设置 → 运行；Rail 布局纵向排列。 */
const CONTRACT_TAB_ITEMS: ReadonlyArray<{ id: InspectorTab; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'io', label: '输入输出' },
  { id: 'settings', label: '设置' },
  { id: 'run', label: '运行' }
]

const COLLAB_TAB_ITEM: { id: InspectorTab; label: string } = {
  id: 'collaboration',
  label: '协作'
}

/** 参与 Agent 协作回路的节点共享「协作」tab；无任务时面板自行显示空态。 */
const COLLAB_NODE_TYPES = new Set(['agent', 'ai-review', 'state-machine'])

function safeConfigPreview(text: string): string {
  if (!text.trim()) return '无固定配置'
  let value: unknown = text
  try {
    value = JSON.parse(text)
  } catch {
    return text.length > 1200 ? `${text.slice(0, 1200)}\n…（内容已截断）` : text
  }
  // 隐藏内部测试输入字段，不干扰用户查看节点配置
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const filtered = { ...(value as Record<string, unknown>) }
    delete filtered[TEST_INPUTS_KEY]
    value = filtered
  }
  const redact = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(redact)
    if (!input || typeof input !== 'object') return input
    return Object.fromEntries(
      Object.entries(input as Record<string, unknown>).map(([key, item]) => [
        key,
        /key|token|secret|password/i.test(key) ? '***' : redact(item)
      ])
    )
  }
  const formatted = JSON.stringify(redact(value), null, 2)
  return formatted.length > 2400 ? `${formatted.slice(0, 2400)}\n…（配置已截断）` : formatted
}

// Preserve the existing real source text behavior for ordinary text nodes.
function loadTestInputsFromConfig(shape: NodeCardShape): Partial<Record<string, TestDraft>> {
  const result = readSavedTestInputs(shape.props.config)
  if (shape.props.nodeType === 'text') result['in-text'] = { type: 'text', value: shape.props.text }
  return result
}

function parseTestJson(name: string, value: string, type: 'json' | 'camera'): NodeValue {
  try {
    const data = JSON.parse(value)
    return type === 'json' ? { kind: 'json', data } : { kind: 'camera', data }
  } catch (error) {
    const match = error instanceof SyntaxError && /line (\d+) column (\d+)/i.exec(error.message)
    const where = match ? `（第 ${match[1]} 行，第 ${match[2]} 列）` : ''
    throw new Error(`${name}的 JSON 格式不正确${where}，请检查双引号、逗号和括号。`)
  }
}

const SAVE_STATE_LABELS: Record<string, string> = {
  draft: '输入中…',
  dirty: '待保存',
  saving: '保存中…',
  failed: '保存失败',
  paused: '已暂停',
  saved: '已保存'
}

/**
 * 面板保存状态指示：草稿未写回节点显示“输入中…”，其余跟随项目保存协调器
 * （写入节点后 800ms 防抖落盘）。让用户不必猜当前内容是否已经保存。
 */
function PanelSaveStateHint(): React.JSX.Element {
  const pending = usePanelDraftPending((state) => state.pending)
  const phase = useSaveCoordinator((state) => state.phase)
  const state = pending > 0 ? 'draft' : phase
  return (
    <span className="contract-save-state" title="画布和正式配置的保存状态" data-state={state} role="status" aria-live="polite">
      <span className="contract-save-state-dot" aria-hidden="true" />
      {SAVE_STATE_LABELS[state] ?? '已保存'}
    </span>
  )
}

function previewTestValue(value: NodeValue): string {
  if (value.kind === 'text' || value.kind === 'markdown') return value.text || '（空文本）'
  if (value.kind === 'json') return JSON.stringify(value.data, null, 2)
  if (value.kind === 'camera') return JSON.stringify(value.data, null, 2)
  // mediaId 是数据库主键，写进试运行结果只会让用户猜。这里只写类型与来源节点标题。
  const name = value.name?.trim()
  return `${PORT_TYPE_LABELS[value.kind]} · ${name || '已产出资产'}`
}

function TestHarness({
  projectId,
  ports,
  onRun,
  onTextInputCommit,
  onDraftChange,
  defaultedPorts,
  initialTextInputs = {}
}: {
  projectId: string
  ports: PortDecl[]
  defaultedPorts: ReadonlySet<string>
  onRun: (
    inputs: NodeTestInputs
  ) => Promise<{ status: string; reason?: string; outputs: Record<string, unknown> }>
  onTextInputCommit?: (port: PortDecl, type: PortType, value: string) => void
  onDraftChange?: (portId: string, draft: TestDraft) => void
  initialTextInputs?: Partial<Record<string, TestDraft>>
}): React.JSX.Element {
  const assets = useProjectMedia(projectId)
  const loadAssets = useMediaStore((state) => state.load)
  const [drafts, setDrafts] = useState<Record<string, TestDraft>>({})
  const draftRevision = useRef(0)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<{
    status: string
    reason?: string
    outputs: Record<string, unknown>
  } | null>(null)

  // 普通节点保留原有正文 / 配置行为。Agent Flow 测试只保留在渲染器内存，不触发项目保存。
  const commitRef = useRef(onTextInputCommit)
  const pendingCommitsRef = useRef(
    new Map<string, { port: PortDecl; type: PortType; value: string }>()
  )
  const commitTimerRef = useRef<number | null>(null)
  const flushPendingCommits = (): void => {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current)
      commitTimerRef.current = null
    }
    if (pendingCommitsRef.current.size === 0) return
    const pending = [...pendingCommitsRef.current.values()]
    pendingCommitsRef.current.clear()
    for (const item of pending) commitRef.current?.(item.port, item.type, item.value)
  }
  const flushRef = useRef(flushPendingCommits)
  // ref 同步在渲染后的 effect 里完成（react-hooks/refs）；事件与定时器读到的是最新值。
  useEffect(() => {
    commitRef.current = onTextInputCommit
    flushRef.current = flushPendingCommits
  })
  useEffect(() => () => flushRef.current(), [])
  const scheduleTextInputCommit = (port: PortDecl, type: PortType, value: string): void => {
    if (!onTextInputCommit) return
    pendingCommitsRef.current.set(port.id, { port, type, value })
    if (commitTimerRef.current !== null) window.clearTimeout(commitTimerRef.current)
    commitTimerRef.current = window.setTimeout(flushPendingCommits, 600)
  }

  useEffect(() => {
    void loadAssets(projectId)
  }, [loadAssets, projectId])

  const readDraft = (port: PortDecl): TestDraft => {
    const draft = drafts[port.id] ?? initialTextInputs[port.id]
    return {
      value: draft?.value ?? '',
      type: port.type === 'any' ? (draft?.type ?? 'text') : port.type
    }
  }
  const updateDraft = (port: PortDecl, patch: Partial<TestDraft>): void => {
    draftRevision.current++
    setResult(null)
    const next = { ...readDraft(port), ...patch }
    setDrafts((current) => ({ ...current, [port.id]: next }))
    onDraftChange?.(port.id, next)
  }
  const usableAssets = (type: PortType): MediaAsset[] =>
    assets.filter((asset) => type === 'any' || type === 'file' || asset.kind === type)

  // The isolated test injects the drafts below (not the live canvas edges).
  const missing = new Set(ports.filter(port =>
    port.required && !defaultedPorts.has(port.id) && !readDraft(port).value
  ).map(port => port.id))

  const runTest = async (): Promise<void> => {
    const inputs: NodeTestInputs = {}
    const revision = draftRevision.current
    setResult(null)
    try {
      flushPendingCommits()
      for (const port of ports) {
        const draft = readDraft(port)
        const type = port.type === 'any' ? draft.type : port.type
        if (!draft.value) continue
        let value: NodeValue
        if (type === 'text' || type === 'markdown') value = { kind: type, text: draft.value }
        else if (type === 'json' || type === 'camera') {
          value = parseTestJson(port.name, draft.value, type)
        }
        else {
          const asset = assets.find((item) => item.id === draft.value)
          if (!asset) throw new Error(`${port.name} 请选择一个已导入的资产`)
          const mediaKind = type === 'file' ? 'file' : asset.kind
          if (mediaKind === 'file' && asset.kind !== 'file' && type !== 'file') {
            throw new Error(`${port.name} 的资产类型不匹配`)
          }
          value = { kind: mediaKind, mediaId: asset.id, mediaPath: asset.path, mime: asset.mime }
        }
        inputs[port.id] = [value]
      }
      setRunning(true)
      const response = await onRun(inputs)
      if (revision === draftRevision.current) setResult(response)
    } catch (error) {
      if (revision !== draftRevision.current) return
      setResult({
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        outputs: {}
      })
    } finally {
      setRunning(false)
    }
  }

  return (
    <section className="contract-section contract-test-harness">
      <h4>未连线测试</h4>
      {onDraftChange && <p className="contract-settings-hint" role="note">测试输入只保留在本次画布会话，不写入节点配置。</p>}
      {ports.length === 0 ? (
        <p className="contract-empty">无测试输入</p>
      ) : (
        ports.map((port) => {
          const draft = readDraft(port)
          const type = port.type === 'any' ? draft.type : port.type
          const isText =
            type === 'text' || type === 'markdown' || type === 'json' || type === 'camera'
          return (
            <label className="contract-test-input" key={port.id}>
              <span>
                <strong>{port.name}</strong>
                <small>
                  {missing.has(port.id) ? `${isText ? '先填写' : '先选择'}${port.name}` : port.required ? '必填' : '可选'} ·{' '}
                  {port.cardinality === 'many' ? '多值' : '单值'}
                </small>
              </span>
              {port.type === 'any' && (
                <AppSelect
                  value={draft.type}
                  onChange={(event) => {
                    const nextType = event.target.value as PortType
                    if (draft.type === nextType) return
                    pendingCommitsRef.current.delete(port.id)
                    updateDraft(port, { type: nextType, value: '' })
                    onTextInputCommit?.(port, nextType, '')
                  }}
                >
                  {TEST_INPUT_TYPES.map((item) => (
                    <option key={item} value={item}>
                      {PORT_TYPE_LABELS[item] ?? item}
                    </option>
                  ))}
                </AppSelect>
              )}
              {isText ? (
                <textarea
                  value={draft.value}
                  placeholder={
                    type === 'json' || type === 'camera'
                      ? '输入合法 JSON，例如 {"title":"示例"}'
                      : `输入${port.name}`
                  }
                  onChange={(event) => {
                    updateDraft(port, { value: event.target.value })
                    scheduleTextInputCommit(port, type, event.target.value)
                  }}
                  onBlur={(event) => {
                    pendingCommitsRef.current.delete(port.id)
                    onTextInputCommit?.(port, type, event.target.value)
                  }}
                />
              ) : (
                <AppSelect
                  value={draft.value}
                  onChange={(event) => updateDraft(port, { value: event.target.value })}
                >
                  <option value="">选择已导入的{PORT_TYPE_LABELS[type] ?? type}资产</option>
                  {usableAssets(type).map((asset) => (
                    <option key={asset.id} value={asset.id}>
                      {asset.name || asset.id} · {asset.mime}
                    </option>
                  ))}
                </AppSelect>
              )}
            </label>
          )
        })
      )}
      <button className="contract-test-run" disabled={running || missing.size > 0} onClick={() => void runTest()}>
        {running ? '测试运行中…' : '测试此节点'}
      </button>
      {result && (
        <div
          className={`contract-test-result ${result.status}`}
          aria-live="polite"
          aria-atomic="false"
        >
          <strong>{result.status === 'done' ? '测试成功' : '测试未通过'}</strong>
          {result.reason && <small>{result.reason}</small>}
          {Object.entries(result.outputs).map(([portId, packet]) => {
            const item = packet as { value?: NodeValue }
            return item.value ? (
              <pre key={portId}>
                {portId}
                {'\n'}
                {previewTestValue(item.value)}
              </pre>
            ) : null
          })}
        </div>
      )}
    </section>
  )
}

export function NodeContractPanel({
  editor,
  projectId,
  providers,
  onClose,
  localShapeId
}: NodeContractPanelProps): React.JSX.Element | null {
  const shapeId = useNodePanelStore((s) => localShapeId ?? s.shapeId)
  const initialTab = useNodePanelStore((s) => (localShapeId ? 'settings' : s.initialTab))
  const [tab, setTab] = useState<InspectorTab>(initialTab)
  const [runningAction, setRunningAction] = useState<'node' | 'subgraph' | null>(null)
  const panelRef = useRef<HTMLElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const trigger = document.activeElement
    returnFocus.current =
      trigger instanceof HTMLElement && trigger !== document.body &&
      !panelRef.current?.contains(trigger) ? trigger : null
  }, [shapeId])
  // 打开/切换节点（或配置类入口改变 initialTab）时，渲染期同步重置 tab，
  // 不用 effect 里 setState（避免级联渲染告警）。
  const [tabAnchor, setTabAnchor] = useState<{
    shapeId: string | null
    initialTab: NodePanelInitialTab
  }>({
    shapeId,
    initialTab
  })
  if (tabAnchor.shapeId !== shapeId || tabAnchor.initialTab !== initialTab) {
    setTabAnchor({ shapeId, initialTab })
    setTab(initialTab)
  }

  // Esc 关闭面板（与其它浮层面板行为统一）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const panel = panelRef.current
      if (!panel || e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      // A busy nested modal can disable its active button and move focus to body.
      if (Array.from(document.querySelectorAll('.modal-shell-overlay')).some((layer) => !layer.contains(panel))) return
      // A nested portal consumes its own Escape. Its React handler can run after
      // this native listener; inspect the original event path even if Radix has
      // already detached the listbox and restored trigger focus.
      if (
        e
          .composedPath()
          .some((target) =>
            target instanceof Element && (
              target.matches('.app-select-content') ||
              (target.matches('[role="dialog"], [role="alertdialog"]') && !target.contains(panel))
            )
          )
      )
        return
      e.preventDefault()
      onClose()
      if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const shape = useValue(
    'node contract panel shape',
    () => (shapeId ? editor.getShape<NodeCardShape>(shapeId) : undefined),
    [editor, shapeId]
  )

  const controlledPiRunNotice = useValue(
    'inspector controlled Pi runtime',
    () => shape ? graphControlledPiRunNotice(editor, shape.id, shape.props.nodeType) : undefined,
    [editor, shape?.id, shape?.props.nodeType]
  )

  // 只在打开面板/切换节点或窗口缩放时避让一次。不订阅相机和节点坐标，
  // 避免在用户手动平移、拖动或编辑节点后持续把视口拉回去。
  const visibleId = shape?.id
  useEffect(() => {
    const panel = panelRef.current
    if (!panel || !visibleId) return
    const reveal = (): void => revealPanelNode(editor, visibleId, panel)
    reveal()
    let frame = 0
    const onResize = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(reveal)
    }
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', onResize)
    }
  }, [editor, visibleId])

  // 节点详情是临时侧栏而不是固定页面：点击侧栏以外的位置立即收起。使用捕获阶段，
  // 避免画布先处理选择事件而让关闭动作失效；面板内的控件仍完全不受影响。
  // 同一 store 可能被主画布与全屏节点流编辑同时订阅：只有真正渲染出面板的实例
  // （shapeId 与 shape 均存在）才响应外部点击，避免空实例误关另一个实例的面板。
  useEffect(() => {
    if (!shapeId || !shape) return
    const onPointerDown = (event: PointerEvent): void => {
      if (panelRef.current?.contains(event.target as Node)) return
      // AppSelect renders its options in a body portal, outside panelRef. Treat that
      // portal as part of the panel so selecting a model does not unmount settings.
      if (event.target instanceof Element && event.target.closest('.app-select-content')) return
      // ModalShell also portals to body. Keep nested dialogs and their confirmations alive.
      if (event.target instanceof Element && event.target.closest('.modal-shell-overlay')) return
      if (event.target instanceof Element && ownsPanelAnchor(event.target)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [onClose, shapeId, shape])

  const ownOutputs = useValue('inspector current outputs',()=>shape ? currentCanvasOutputs(editor,shape,outputReadScope(projectId)) : {},[editor,shape,projectId])
  const links = useValue(
    'node inspector port links',
    () => (shapeId && tab === 'io' ? panelLinks(editor, shapeId, projectId) : null),
    [editor, shapeId, tab, projectId]
  )

  if (!shapeId) return null
  // 对话也有真实的 text → markdown 契约；不能因为它另有聊天工作区就隐藏 I/O 说明。
  if (!shape) return null
  const spec = getNodeType(shape.props.nodeType)
  if (!spec) return null
  const ports = getNodePorts(spec, shape)
  const SettingsPanel = spec.SettingsPanel
  const collabSupported = COLLAB_NODE_TYPES.has(shape.props.nodeType)
  // 打开入口可能带 'collaboration'（Agent 工作流跳转）；不支持的节点回落到设置页。
  const activeTab: InspectorTab = tab === 'collaboration' && !collabSupported ? 'settings' : tab
  const tabs: ReadonlyArray<{ id: InspectorTab; label: string }> = collabSupported
    ? [...CONTRACT_TAB_ITEMS, COLLAB_TAB_ITEM]
    : CONTRACT_TAB_ITEMS
  const cardSettings = activeTab === 'settings' && !SettingsPanel
    ? cardParameterSummary(shape.props.nodeType, shape.props.config, providers) : null
  const nodeExec = shape.props.exec

  const outputPreviews = new Map<string, string>()

  const runRecord = readNodeRunRecord(shape.meta?.nodeRun)
  // Processing can be started from the card or another workbench. Do not show
  // clickable duplicate run actions just because this inspector did not start it.
  const processingElsewhere =
    shape.props.nodeType === 'ai-process' &&
    (['pending', 'queued', 'running'].includes(nodeExec) || runRecord?.status === 'running')
  const runHistory = readNodeRunHistory(shape.meta?.nodeRunHistory)
  // 运行 tab 的完整历史：最近一次 + 历史去重，最新在前；每条都带可复制的输入输出正文。
  const runRecords = runRecord
    ? [runRecord, ...runHistory.filter((record) => record.runId !== runRecord.runId)]
    : runHistory
  const executionMode = spec.executionMode ?? 'auto'
  const isolatedFlowTest = isFlowTestNode(shape.props.nodeType)
  for (const [portId, value] of Object.entries(ownOutputs)) {
    const preview = valuePreview(value)
    if (preview) outputPreviews.set(portId, preview)
  }
  const run = async (kind: 'node' | 'subgraph', promptOptionalOnly = false): Promise<void> => {
    const blocked = graphControlledPiRunNotice(editor, shape.id, shape.props.nodeType)
    if (blocked) {
      toast(blocked)
      return
    }
    const incompatible = shape.props.nodeType === 'agent'
      ? declaredFlowPiStartIssue(editor, shape.id)
      : undefined
    if (incompatible) {
      toast(`${incompatible.nodeTitle}：${incompatible.message}`)
      return
    }
    setRunningAction(kind)
    try {
      if (kind === 'node')
        await runNodeManually(
          editor,
          projectId,
          providers,
          shape.id,
          undefined,
          undefined,
          undefined,
          promptOptionalOnly ? { ...guiWorkflowInputOptions, promptOptionalOnly: true } : guiWorkflowInputOptions
        )
      else await runWorkflowToNode(editor, projectId, providers, shape.id, guiWorkflowInputOptions)
    } finally {
      setRunningAction(null)
    }
  }

  const testNode = async (inputs: NodeTestInputs): ReturnType<typeof runNodeTest> => {
    // 文本测试框在 blur / flush 时已写入用户正文。不要再把同一份草稿当作上游注入。
    // 只处理这个测试入口；执行器与真实的多路输入（包括相同文案）保持原样。
    if (shape.props.nodeType === 'text') {
      const values = inputs['in-text']
      if (
        values?.length === 1 &&
        values[0].kind === 'text' &&
        values[0].text === editor.getShape<NodeCardShape>(shape.id)?.props.text
      ) {
        inputs = { ...inputs }
        delete inputs['in-text']
      }
    }
    return runNodeTest(editor, projectId, providers, shape.id, inputs)
  }

  const exportDiagnostics = async (): Promise<void> => {
    if (!runRecord) return toast('该节点还没有运行记录')
    try {
      const records = [
        runRecord,
        ...runHistory.filter((record) => record.runId !== runRecord.runId)
      ].slice(0, 13)
      let nodeConfig: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(shape.props.config || '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          nodeConfig = parsed as Record<string, unknown>
        }
      } catch {
        // Keep exporting the trace even when a hand-edited node config is malformed.
      }
      const result = await window.api.exportNodeRunDiagnostics({
        projectId,
        nodeId: shape.id,
        nodeType: shape.props.nodeType,
        nodeTitle: shape.props.title,
        runs: records,
        redactValues: [
          shape.props.text,
          ...Object.entries(nodeConfig)
            .filter(
              ([key, value]) => /text|prompt|voice.?id/i.test(key) && typeof value === 'string'
            )
            .map(([, value]) => value as string)
        ]
      })
      if (!result.ok) {
        if (result.error.code !== 'CANCELLED') toast(`导出诊断信息失败：${result.error.message}`)
        return
      }
      toast('节点诊断信息已导出')
    } catch (error) {
      toast(`导出诊断信息失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const syncTextInputOnBlur = (port: PortDecl, type: PortType, value: string): void => {
    // 文本节点的 in-text 直接写入 props.text（节点正文）
    if (shape.props.nodeType === 'text' && port.id === 'in-text') {
      const current = editor.getShape<NodeCardShape>(shape.id)
      if (!current || current.props.text === value) return
      editor.updateShape({ id: shape.id, type: 'node-card', props: { text: value } })
      markUndoPoint(editor, 'contract-text-input')
      return
    }

    // 按端口写回最新配置，避免批量冲刷时后一项覆盖前一项。不把媒体路径写入草稿。
    try {
      const current = editor.getShape<NodeCardShape>(shape.id)
      if (!current) return
      const config = JSON.parse(current.props.config || '{}')
      if (!config || typeof config !== 'object' || Array.isArray(config)) return
      const saved = config[TEST_INPUTS_KEY]
      if (saved != null && (typeof saved !== 'object' || Array.isArray(saved))) return
      const testInputs = { ...saved } as Record<string, TestDraft>
      const old = testInputs[port.id]
      if (value || (port.type === 'any' && type !== 'text')) {
        if (old?.value === value && old.type === type) return
        testInputs[port.id] = { type, value }
      } else {
        if (!old) return
        delete testInputs[port.id]
      }
      if (Object.keys(testInputs).length > 0) config[TEST_INPUTS_KEY] = testInputs
      else delete config[TEST_INPUTS_KEY]
      editor.updateShape({ id: shape.id, type: 'node-card', props: { config: JSON.stringify(config) } })
      markUndoPoint(editor, 'contract-test-input')
    } catch {
      // 配置解析失败时静默跳过，不影响测试本身
    }
  }

  return (
    <aside ref={panelRef} className="node-contract-panel" aria-label="节点输入输出说明">
      <header className="contract-head">
        <span className="side-panel-icon" style={{ color: nodeIconColor(spec.color) }}>
          <Icon name={spec.icon} size={17} />
        </span>
        <div className="contract-head-title">
          <strong>{contractPanelTitle(shape.props.nodeType, shape.props.title)}</strong>
          <PanelSaveStateHint />
        </div>
        <button className="side-panel-close" aria-label="关闭节点说明面板" onClick={onClose}>
          <Icon name="close" size={15} />
        </button>
      </header>
      <div className="contract-body">
        <nav
          className="contract-tabs"
          aria-label="节点详情分页"
          role="tablist"
          style={{ '--contract-accent': nodeIconColor(spec.color) } as React.CSSProperties}
        >
          {tabs.map((item, index) => {
            const showExecDot = item.id === 'run' && nodeExec !== 'idle'
            return (
              <button
                key={item.id}
                className={activeTab === item.id ? 'active' : ''}
                role="tab"
                id={`contract-tab-${item.id}`}
                aria-selected={activeTab === item.id}
                tabIndex={activeTab === item.id ? 0 : -1}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
                  const count = tabs.length
                  const nextIndex = {
                    ArrowRight: (index + 1) % count,
                    ArrowLeft: (index + count - 1) % count,
                    Home: 0,
                    End: count - 1
                  }[event.key]
                  if (typeof nextIndex !== 'number') return
                  event.preventDefault()
                  event.stopPropagation()
                  const next = tabs[nextIndex].id
                  setTab(next)
                  panelRef.current?.querySelector<HTMLButtonElement>(`#contract-tab-${next}`)?.focus()
                }}
                aria-controls={`contract-tabpanel-${item.id}`}
                data-exec={showExecDot ? nodeExec : undefined}
                onClick={() => setTab(item.id)}
              >
                {item.label}
                {showExecDot && <span className="contract-tab-dot" aria-hidden="true" />}
              </button>
            )
          })}
        </nav>
        <div key={JSON.stringify([projectId, shape.id, activeTab])} className="contract-scroll">
          {activeTab === 'collaboration' && collabSupported && (
            <div role="tabpanel" id="contract-tabpanel-collaboration">
              <AgentCollaborationPanel
                key={`${projectId}/${shape.id}`}
                shape={shape}
                editor={editor}
                projectId={projectId}
              />
            </div>
          )}
          {activeTab === 'overview' && (
            <div role="tabpanel" id="contract-tabpanel-overview" className="contract-overview">
              <div className="contract-overview-grid">
                <span className="contract-overview-stat">
                  <small>执行方式</small>
                  <strong>
                    {shape.props.nodeType === 'human-task'
                      ? '人工填写并提交'
                      : executionMode === 'manual-publish'
                      ? '手动发布'
                      : executionMode === 'display-only'
                        ? '仅展示'
                        : '自动执行'}
                  </strong>
                </span>
                <span className="contract-overview-stat">
                  <small>输入端口</small>
                  <strong>{ports.in.length} 个</strong>
                </span>
                <span className="contract-overview-stat">
                  <small>输出端口</small>
                  <strong>{ports.out.length} 个</strong>
                </span>
                <span
                  className="contract-overview-stat contract-overview-stat-status"
                  data-exec={shape.props.exec}
                >
                  <small>当前状态</small>
                  <strong className="contract-overview-state">
                    <span aria-hidden="true" />
                    {nodeExecLabel(shape.props.exec)}
                  </strong>
                </span>
              </div>
            </div>
          )}
          {activeTab === 'io' && (
            <div role="tabpanel" id="contract-tabpanel-io">
              {shape.props.nodeType === 'chat' && (
                <section className="contract-section" aria-label="技能与 MCP 工具">
                  <h4>技能与 MCP 工具</h4>
                  <ChatSkillAgentSettings shape={shape} editor={editor} />
                </section>
              )}
              <PortRows
                title="输入"
                ports={ports.in}
                connections={links?.incoming ?? new Map()}
                orderLocked={['pending', 'queued', 'running'].includes(nodeExec) || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(shape.id)}
                move={(portId, edgeId, direction) => { moveInputSlot(editor, shape.id, portId, edgeId, direction) }}
              />
              <TestHarness
                key={shape.id}
                projectId={projectId}
                ports={ports.in}
                defaultedPorts={defaultedInputPorts(shape.props.nodeType, shape)}
                onRun={testNode}
                onTextInputCommit={isolatedFlowTest ? undefined : syncTextInputOnBlur}
                onDraftChange={isolatedFlowTest
                  ? (portId, draft) => writeFlowTestDraft(editor, projectId, shape, portId, draft)
                  : undefined}
                initialTextInputs={isolatedFlowTest
                  ? readFlowTestDrafts(editor, projectId, shape)
                  : loadTestInputsFromConfig(shape)}
              />
              <PortRows
                title="输出"
                ports={ports.out}
                connections={links?.outgoing ?? new Map()}
                previews={outputPreviews}
              />
              <FlowAssetPanel
                key={JSON.stringify([projectId, shape.id, shape.props.nodeType])}
                editor={editor}
                shape={shape}
                projectId={projectId}
              />
            </div>
          )}
          {activeTab === 'settings' && (
            <div role="tabpanel" id="contract-tabpanel-settings">
              {SettingsPanel ? (
                <SettingsPanel key={shape.id} shape={shape} editor={editor} projectId={projectId} />
              ) : cardSettings ? (
                <section className="contract-section">
                  <h4>卡片参数</h4>
                  <p className="contract-card-parameter-summary">{cardSettings}</p>
                  <button type="button" className="contract-copy-button" onClick={() => {
                    editor.select(shape.id)
                    onClose()
                    // Keep the current zoom; return keyboard users to the card rather than the page.
                    const wrap = editor.getContainer().querySelector(`[data-node-id="${CSS.escape(shape.id)}"]`)
                    const control = wrap?.querySelector<HTMLElement>('button[role="combobox"]:not(:disabled)')
                      ?? wrap?.querySelector<HTMLElement>('.node-info-btn')
                    control?.focus({ preventScroll: true })
                  }}>返回节点卡片调整</button>
                  {readNodeConfig(shape).trim() && (
                    <details>
                      <summary>查看原始配置</summary>
                      <pre className="contract-settings-code">{safeConfigPreview(readNodeConfig(shape))}</pre>
                    </details>
                  )}
                </section>
              ) : (
                <section className="contract-section">
                  <h4>节点固定配置</h4>
                  <pre className="contract-settings-code">
                    {safeConfigPreview(readNodeConfig(shape))}
                  </pre>
                </section>
              )}
            </div>
          )}
          {activeTab === 'run' && (
            <div role="tabpanel" id="contract-tabpanel-run">
              <section className="contract-section">
                <h4>运行操作</h4>
                {controlledPiRunNotice && (
                  <p role="status" className="contract-settings-hint">{controlledPiRunNotice}</p>
                )}
                <div className="contract-run-actions">
                  <button
                    disabled={runningAction !== null || processingElsewhere || Boolean(controlledPiRunNotice)}
                    onClick={() => void run('node')}
                  >
                    {runningAction === 'node' || (runningAction === null && processingElsewhere)
                      ? '运行中…'
                      : runRecord?.status === 'failed'
                        ? (runRecord.requiresResultCheck ? '核对后重新运行' : '重试此节点')
                        : '运行此节点'}
                  </button>
                  <button
                    disabled={runningAction !== null || processingElsewhere || Boolean(controlledPiRunNotice)}
                    title="包含此节点和其上游，顶层节点按依赖顺序逐个执行"
                    onClick={() => void run('subgraph')}
                  >
                    {runningAction === 'subgraph' ? '运行中…' : '运行至此节点'}
                  </button>
                  {shape.props.nodeType === 'composite' && ports.in.some(port=>!links?.incoming.get(port.id)?.length) && (
                    <button type="button" disabled={runningAction !== null || processingElsewhere || Boolean(controlledPiRunNotice)}
                      onClick={() => void run('node', true)}>配置本次输入并运行</button>
                  )}
                </div>
                <div className="contract-diagnostic-export">
                  <button disabled={!runRecord} onClick={() => void exportDiagnostics()}>
                    导出节点诊断信息
                  </button>
                </div>
              </section>
              {runRecords.length > 0 ? (
                <section className="contract-section">
                  <h4>运行记录（{runRecords.length}）</h4>
                  <div className="contract-run-records">
                    {runRecords.map((record) => (
                      <details key={record.runId} className={`contract-run-record ${record.status}`}>
                        <summary>
                          <strong>{runSummary(record)}</strong>
                          <button
                            type="button"
                            className="contract-copy-button"
                            onClick={(event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              void copyRunText(
                                JSON.stringify(record, null, 2),
                                `运行记录 ${record.runId.slice(0, 8)} `
                              )
                            }}
                          >
                            复制记录
                          </button>
                        </summary>
                        <div className="contract-run-record-body">
                          <small>运行 ID：{record.runId}</small>
                          {record.target && (
                            <small>
                              执行目标：
                              {record.target.providerName ||
                                record.target.providerId ||
                                '未知服务商'}
                              {' · '}
                              {record.target.modelName || record.target.modelId || '未知模型'}
                              {' · '}
                              {record.target.operation}
                            </small>
                          )}
                          {record.error && (
                            <small className="contract-run-error">
                              {runPhaseLabel(record.error.phase)}：{record.error.reason}
                            </small>
                          )}
                          <RunValueBlock
                            title="输入"
                            values={record.inputValues}
                            fallback={
                              record.inputs && Object.keys(record.inputs).length > 0
                                ? `旧版记录未保存正文；来源端口：${Object.keys(record.inputs).join('、')}`
                                : '本次运行无输入'
                            }
                          />
                          <RunValueBlock
                            title="输出"
                            values={record.outputValues}
                            fallback={
                              record.outputPorts && record.outputPorts.length > 0
                                ? `旧版记录未保存正文；输出端口：${record.outputPorts.join('、')}`
                                : '本次运行无输出'
                            }
                          />
                          {record.trace && record.trace.length > 0 && (
                            <details className="contract-run-trace">
                              <summary>查看运行日志（{record.trace.length} 条）</summary>
                              {record.trace.map((entry, index) => (
                                <small
                                  key={`${entry.at}-${index}`}
                                  className={entry.level === 'error' ? 'error' : ''}
                                >
                                  {new Date(entry.at).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                    second: '2-digit'
                                  })}
                                  {' · '}
                                  {runPhaseLabel(entry.phase)} · {entry.message}
                                </small>
                              ))}
                            </details>
                          )}
                        </div>
                      </details>
                    ))}
                  </div>
                </section>
              ) : (
                <div className="contract-run-empty">
                  <Icon name="history" size={16} />
                  <span>尚无运行记录</span>
                  <small>运行后会在这里保留每次运行的完整输入输出，可复制排查。</small>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </aside>
  )
}
