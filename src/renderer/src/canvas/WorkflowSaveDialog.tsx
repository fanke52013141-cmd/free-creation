import { useMemo, useRef, useState } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { toast } from '../stores/toast'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { extractTemplateFromSelection, useWorkflowStore } from '../stores/workflow'
import { deriveGraph } from './graph'
import { buildCompositeManifestFromGraph } from '../composite/build-manifest'
import type { CompositeManifest } from '@shared/composite/manifest'
import type { CanvasEdge, CanvasNode } from '@shared/types'
import {
  COMPOSITE_PORT_TYPE_LABELS,
  PEELABLE_SOURCE_TYPE_LABELS,
  analyzeCompositeInputCandidates,
  countRequiredInputs,
  defineCompositeInputs,
  inputPlanGraphFromCanvas,
  type CompositeInputCandidates,
  type CompositeInputDecisions,
  type CompositeInputDefinitionPlan,
  type CompositeInputDraftItem,
  type CompositeInputOverride,
  type InputPlanGraph,
  type InputPlanNode,
  type InputPlanPort,
  type SourceDisposition
} from '@shared/composite/input-plan'
import type { NodeCardShape } from './NodeCardShape'
import '../library/library.css'
import './workflow-save-inputs.css'
import { useAppStore } from '../stores/app'

interface Props {
  editor: Editor
  nodeIds: TLShapeId[]
  onClose: () => void
  onSaved: (kind: 'template' | 'resource' | 'composite', name?: string) => void
}

interface CompositeSource {
  nodes: readonly CanvasNode[]
  edges: readonly CanvasEdge[]
  selectedNodeIds: readonly string[]
  graph: InputPlanGraph
}

const ORIGIN_LABELS: Record<CompositeInputDraftItem['origin'], string> = {
  'peeled-source': '来自源卡',
  'external-edge': '画布连线',
  'node-port': '内部端口'
}

function isTextLike(item: Pick<CompositeInputDraftItem, 'type'>): boolean {
  return item.type === 'text' || item.type === 'markdown'
}

/**
 * 保存节点弹窗。选择「组合节点」时进入「接口与运行方式确认」
 * （NF-5.1，2026-11-30 用户裁决：常量在流内，变量在流外）：
 * - 选区内的源素材卡逐张选择「作为外部输入（剥离）」或「固定内置（常量）」，系统按类型给出推荐默认；
 * - 跨界连线与必填无来源的端口必须公开；可选端口按需勾选；
 * - 每次调整都实时重建草稿并即时校验；公开输出只读预览，确认后再保存并发布。
 */
export function WorkflowSaveDialog({
  editor,
  nodeIds,
  onClose,
  onSaved
}: Props): React.JSX.Element {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saveKind, setSaveKind] = useState<'template' | 'resource' | 'composite'>('template')
  const [capabilityId, setCapabilityId] = useState('')
  const [version, setVersion] = useState('1.0')
  const [compositeDraft, setCompositeDraft] = useState<CompositeManifest | null>(null)
  const [analysis, setAnalysis] = useState<CompositeInputCandidates | null>(null)
  const [decisions, setDecisions] = useState<CompositeInputDecisions>({})
  const [inputPlan, setInputPlan] = useState<CompositeInputDefinitionPlan | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [compositeSource, setCompositeSource] = useState<CompositeSource | null>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const saveWorkflow = useWorkflowStore((state) => state.save)
  const nodes = useMemo(
    () =>
      nodeIds
        .map((id) => editor.getShape<NodeCardShape>(id))
        .filter((shape): shape is NodeCardShape => shape?.type === 'node-card'),
    [editor, nodeIds]
  )

  const describeIssues = (issues: { path: string; message: string }[]): string =>
    issues.map((issue) => `${issue.path}: ${issue.message}`).join('；')

  // 按用户决策重建组合草稿：剥离集合、公开输入、内部图与输出一起更新，并即时给出校验问题。
  const rebuild = (source: CompositeSource, next: CompositeInputDecisions): void => {
    setDecisions(next)
    const plan = defineCompositeInputs(source.graph, next)
    setInputPlan(plan)
    const built = buildCompositeManifestFromGraph({
      capabilityId: capabilityId.trim() || slugify(name) || nextFallbackCapabilityId(),
      name: name.trim() || '未命名组合',
      version: version.trim() || '1.0',
      nodes: source.nodes,
      edges: source.edges,
      selectedNodeIds: source.selectedNodeIds,
      inputPlan: plan
    })
    setWarnings(built.warnings)
    if (built.ok) {
      setCompositeDraft(built.manifest)
      setError('')
    } else {
      setCompositeDraft(null)
      setError(describeIssues(built.issues))
    }
  }

  // 进入组合模式：分析选区可显式定义的公开输入候选，并按推荐默认构建一次草稿。
  const enterComposite = (): void => {
    const graph = deriveGraph(editor)
    const selectedNodeIds = nodes.map((node) => node.id)
    const planGraph = inputPlanGraphFromCanvas({
      nodes: graph.nodes,
      edges: graph.edges,
      selectedNodeIds
    })
    const source: CompositeSource = {
      nodes: graph.nodes,
      edges: graph.edges,
      selectedNodeIds,
      graph: planGraph
    }
    setCompositeSource(source)
    setAnalysis(analyzeCompositeInputCandidates(planGraph))
    rebuild(source, {})
  }

  const setDisposition = (nodeId: string, disposition: SourceDisposition): void => {
    if (!compositeSource) return
    rebuild(compositeSource, {
      ...decisions,
      dispositions: { ...(decisions.dispositions ?? {}), [nodeId]: disposition }
    })
  }

  const togglePort = (key: string, exposed: boolean): void => {
    if (!compositeSource) return
    const current = decisions.exposedPortKeys ?? []
    const exposedPortKeys = exposed ? [...current, key] : current.filter((item) => item !== key)
    rebuild(compositeSource, { ...decisions, exposedPortKeys })
  }

  const overrideInput = (draftKey: string, patch: CompositeInputOverride): void => {
    if (!compositeSource) return
    const overrides = { ...(decisions.overrides ?? {}) }
    overrides[draftKey] = { ...(overrides[draftKey] ?? {}), ...patch }
    rebuild(compositeSource, { ...decisions, overrides })
  }

  const save = async (): Promise<void> => {
    const title = name.trim()
    if (!title) return setError('请填写内容名称')
    if (nodes.length === 0) return setError('请至少选择一个节点')
    const positions = new Map(nodes.map((node, index) => [node.id, index]))
    const edges: { fromIdx: number; toIdx: number; fromPort?: string; toPort?: string }[] = []
    for (const shape of editor.getCurrentPageShapes()) {
      if (shape.type !== 'arrow') continue
      const bindings = editor.getBindingsFromShape(shape.id, 'arrow')
      const start = bindings.find((binding) => binding.props.terminal === 'start')
      const end = bindings.find((binding) => binding.props.terminal === 'end')
      const fromIdx = start ? positions.get(start.toId) : undefined
      const toIdx = end ? positions.get(end.toId) : undefined
      if (fromIdx === undefined || toIdx === undefined) continue
      edges.push({
        fromIdx,
        toIdx,
        fromPort: typeof shape.meta.fromPort === 'string' ? shape.meta.fromPort : undefined,
        toPort: typeof shape.meta.toPort === 'string' ? shape.meta.toPort : undefined
      })
    }
    setBusy(true)
    setError('')
    try {
      if (saveKind === 'resource') {
        const projectId = useAppStore.getState().currentProject?.id
        if (!projectId) throw new Error('请在项目画布中保存素材')
        const result = await window.api.captureLibraryNodes({
          projectId,
          title,
          nodes: nodes.map((node) => ({
            nodeId: node.id,
            nodeType: node.props.nodeType,
            title: node.props.title,
            text: node.props.text,
            mediaId: node.props.mediaId || undefined,
            mediaMime: node.props.mediaMime || undefined
          }))
        })
        if (!result.ok) throw new Error(result.error.message)
      } else if (saveKind === 'composite') {
        if (!compositeDraft) throw new Error('组合边界尚未构建，请先检查选区与公开输入设置')
        const id = capabilityId.trim() || slugify(title) || `composite-${Date.now()}`
        const edited: CompositeManifest = {
          ...compositeDraft,
          capabilityId: id,
          name: title,
          version: version.trim() || '1.0'
        }
        const validated = await window.api.composite.validate({ manifest: edited })
        if (!validated.ok) throw new Error(validated.error.message)
        if (!validated.data.ok) {
          throw new Error(
            validated.data.issues
              .map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`)
              .join('；')
          )
        }
        const draft = await window.api.composite.draftSave({ manifest: edited })
        if (!draft.ok) throw new Error(draft.error.message)
        const published = await window.api.composite.publish({
          manifest: edited,
          expectedRevision: draft.data.revision
        })
        if (!published.ok) throw new Error(published.error.message)
        // 发布只登记到节点流库，不自动落画布；需要实例时从节点流面板点击/拖拽添加。
      } else await saveWorkflow(title, extractTemplateFromSelection(nodes, edges))
      const kindLabel =
        saveKind === 'resource' ? '素材资源' : saveKind === 'composite' ? '组合节点' : '流程模板'
      toast(`已保存${kindLabel}「${title}」`)
      onSaved(saveKind, title)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  // ---- 渲染派生值（只读） ----
  const source = compositeSource
  const draftInputs = inputPlan?.inputs ?? []
  const requiredCount = countRequiredInputs(draftInputs)
  const exposedPortKeys = new Set(decisions.exposedPortKeys ?? [])
  const usedTargetKeys = new Set(
    draftInputs.flatMap((item) => item.targets.map((target) => `${target.nodeId}:${target.portId}`))
  )
  const optionalPorts = (analysis?.portCandidates ?? []).filter(
    (candidate) =>
      !candidate.mustExpose &&
      !candidate.blockedByInternalEdge &&
      !usedTargetKeys.has(candidate.key)
  )
  const planNode = (nodeId: string): InputPlanNode | undefined =>
    source?.graph.nodes.find((node) => node.id === nodeId)
  const planPort = (nodeId: string, portId: string): InputPlanPort | undefined =>
    planNode(nodeId)?.ports.find((port) => port.id === portId)
  const targetLabel = (item: CompositeInputDraftItem): string => {
    if (item.targets.length === 1) {
      const [target] = item.targets
      return `→ ${planNode(target.nodeId)?.title ?? target.nodeId} · ${planPort(target.nodeId, target.portId)?.name ?? target.portId}`
    }
    return `→ ${item.targets.length} 个节点`
  }
  const canSwitchCardinality = (item: CompositeInputDraftItem): boolean =>
    (item.sourceCount ?? 1) <= 1 &&
    item.targets.length > 0 &&
    item.targets.every((target) => planPort(target.nodeId, target.portId)?.cardinality === 'many')
  const outputSourceTitle = (internalId: string): string =>
    compositeDraft?.graph.nodes.find((node) => node.id === internalId)?.title ?? internalId

  return (
    <ModalShell
      size={saveKind === 'composite' ? 'l' : 'm'}
      title="保存节点"
      className="workflow-save-dialog"
      ariaLabel="保存节点"
      onClose={() => !busy && onClose()}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      initialFocusRef={nameRef}
      footerLeft={`${nodes.length} 个节点`}
      footer={
        <>
          <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={busy || (saveKind === 'composite' && !compositeDraft)}
            onClick={() => void save()}
          >
            {busy
              ? '保存中…'
              : saveKind === 'resource'
                ? '保存素材资源'
                : saveKind === 'composite'
                  ? '保存并发布组合'
                  : '保存流程模板'}
          </button>
        </>
      }
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell，内容类（library-form-field /
          workflow-save-*）为无作用域样式原样保留；Enter 提交与按键防护不变。 */}
      <div
        onKeyDown={(event) => {
          event.stopPropagation()
          if (
            event.key === 'Enter' &&
            !busy &&
            event.target instanceof HTMLInputElement &&
            event.target.type === 'text' &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault()
            void save()
          }
        }}
      >
        <label className="library-form-field">
          <span>内容名称</span>
          <input
            ref={nameRef}
            maxLength={100}
            value={name}
            onChange={(event) => {
              setName(event.target.value)
              setError('')
            }}
            placeholder="例如：角色设定到分镜"
          />
        </label>
        <fieldset className="workflow-save-options" disabled={busy}>
          <legend>选择保存方式</legend>
          <label>
            <input
              type="radio"
              name="reuse-kind"
              checked={saveKind === 'template'}
              onChange={() => setSaveKind('template')}
            />
            流程模板
          </label>
          <label>
            <input
              type="radio"
              name="reuse-kind"
              checked={saveKind === 'resource'}
              disabled={
                !nodes.every(
                  (node) =>
                    node.props.nodeType === 'text' ||
                    (['image', 'audio', 'video', 'video-asset'].includes(node.props.nodeType) &&
                      Boolean(node.props.mediaId))
                )
              }
              onChange={() => setSaveKind('resource')}
            />
            素材资源
          </label>
          <label>
            <input
              type="radio"
              name="reuse-kind"
              checked={saveKind === 'composite'}
              disabled={nodes.length < 1}
              onChange={() => {
                setSaveKind('composite')
                enterComposite()
              }}
            />
            组合节点
          </label>
        </fieldset>
        {saveKind === 'composite' && (
          <div className="workflow-save-composite">
            <div className="workflow-save-composite-fields">
              <label className="library-form-field">
                <span>组合 ID（留空由名称生成）</span>
                <input
                  maxLength={80}
                  value={capabilityId}
                  onChange={(event) => {
                    setCapabilityId(event.target.value)
                    setError('')
                  }}
                  placeholder="character-design"
                />
              </label>
              <label className="library-form-field">
                <span>版本</span>
                <input
                  maxLength={20}
                  value={version}
                  onChange={(event) => setVersion(event.target.value)}
                  placeholder="1.0"
                />
              </label>
            </div>
            {analysis && compositeDraft && (
              <section className="wf-inputs" aria-label="接口与运行方式确认">
                {/* 运行形态摘要：一眼看懂保存后实例要不要喂输入。 */}
                <div className="wf-inputs-shape" role="status">
                  {requiredCount === 0 ? (
                    <strong>可直接运行（无外部输入）</strong>
                  ) : (
                    <strong>运行时需 {requiredCount} 个输入（可连线或弹窗补充）</strong>
                  )}
                  <span className="wf-inputs-count">{compositeDraft.outputs.length} 个输出</span>
                </div>

                {/* 区段 A：选区内的源素材——每张卡二选一。 */}
                {analysis.peelableSources.length > 0 && (
                  <div className="wf-inputs-section">
                    <h4>选区内的源素材</h4>
                    <p className="wf-inputs-hint">
                      「作为外部输入」会从节点流里移除这张卡，运行实例时再传入；「固定内置」把它当作常量留在流里。
                    </p>
                    {analysis.peelableSources.map((candidate) => {
                      const disposition =
                        decisions.dispositions?.[candidate.nodeId] ?? candidate.defaultDisposition
                      const blocked = Boolean(candidate.blockedReason)
                      return (
                        <div
                          key={candidate.nodeId}
                          className={`wf-source-row${blocked ? ' is-blocked' : ''}`}
                          data-testid={`wf-source-${candidate.nodeId}`}
                        >
                          <div className="wf-source-meta">
                            <span className={`wf-type-badge is-${candidate.nodeType}`}>
                              {PEELABLE_SOURCE_TYPE_LABELS[candidate.nodeType]}
                            </span>
                            <span className="wf-source-title" title={candidate.title}>
                              {candidate.title}
                            </span>
                            <span className="wf-source-state">
                              {candidate.hasContent
                                ? candidate.nodeType === 'text'
                                  ? '已含正文'
                                  : '已含素材'
                                : '空'}
                            </span>
                            <div
                              className="wf-segmented"
                              role="radiogroup"
                              aria-label={`${candidate.title} 的处置`}
                            >
                              <button
                                type="button"
                                role="radio"
                                aria-checked={disposition === 'expose-as-input'}
                                className={disposition === 'expose-as-input' ? 'is-active' : ''}
                                disabled={busy || blocked}
                                onClick={() => setDisposition(candidate.nodeId, 'expose-as-input')}
                              >
                                作为外部输入
                              </button>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={disposition === 'keep-fixed'}
                                className={disposition === 'keep-fixed' ? 'is-active' : ''}
                                disabled={busy}
                                onClick={() => setDisposition(candidate.nodeId, 'keep-fixed')}
                              >
                                固定内置
                              </button>
                            </div>
                          </div>
                          {candidate.blockedReason && (
                            <p className="wf-source-blocked">{candidate.blockedReason}</p>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* 区段 B：外部输入端口清单（跨界连线 + 剥离源 + 勾选的内部端口）。 */}
                <div className="wf-inputs-section">
                  <h4>
                    外部输入端口 <span className="wf-count">{draftInputs.length}</span>
                  </h4>
                  {draftInputs.length === 0 && (
                    <p className="wf-inputs-hint">没有公开输入：实例一键直接运行。</p>
                  )}
                  {draftInputs.map((item) => (
                    <div
                      className="wf-input-row"
                      key={item.draftKey}
                      data-testid={`wf-input-${item.draftKey}`}
                    >
                      <div className="wf-input-meta">
                        <input
                          className="wf-input-label"
                          maxLength={80}
                          value={item.label}
                          aria-label="输入名称"
                          disabled={busy}
                          onChange={(event) =>
                            overrideInput(item.draftKey, { label: event.target.value })
                          }
                        />
                        <span className="wf-type-badge">
                          {COMPOSITE_PORT_TYPE_LABELS[item.type]}
                        </span>
                        {item.schemaRef && (
                          <span className="wf-schema-badge">
                            {item.schemaRef.id}@{item.schemaRef.version}
                          </span>
                        )}
                        {canSwitchCardinality(item) ? (
                          <select
                            className="wf-select"
                            aria-label="基数"
                            value={item.cardinality}
                            disabled={busy}
                            onChange={(event) =>
                              overrideInput(item.draftKey, {
                                cardinality: event.target.value === 'many' ? 'many' : 'one'
                              })
                            }
                          >
                            <option value="one">单值</option>
                            <option value="many">多值</option>
                          </select>
                        ) : (
                          <span className="wf-cardinality">
                            {item.cardinality === 'many' ? '多值' : '单值'}
                          </span>
                        )}
                        <label className="wf-check">
                          <input
                            type="checkbox"
                            checked={item.required}
                            disabled={busy}
                            onChange={(event) =>
                              overrideInput(item.draftKey, { required: event.target.checked })
                            }
                          />
                          必填
                        </label>
                        <span className="wf-targets">{targetLabel(item)}</span>
                        <span className="wf-origin">{ORIGIN_LABELS[item.origin]}</span>
                      </div>
                      {isTextLike(item) && (
                        <input
                          className="wf-default"
                          maxLength={2000}
                          value={item.defaultValue === undefined ? '' : String(item.defaultValue)}
                          placeholder="默认值（可选；填了未连线也能直接运行）"
                          aria-label="默认值"
                          disabled={busy}
                          onChange={(event) =>
                            overrideInput(item.draftKey, {
                              defaultValue:
                                event.target.value === '' ? undefined : event.target.value
                            })
                          }
                        />
                      )}
                    </div>
                  ))}
                  {optionalPorts.length > 0 && (
                    <details className="wf-optional">
                      <summary>添加内部节点输入端口（{optionalPorts.length} 个可选）</summary>
                      <div className="wf-optional-list scrollbar-hidden">
                        {optionalPorts.map((candidate) => (
                          <label key={candidate.key} className="wf-optional-row">
                            <input
                              type="checkbox"
                              checked={exposedPortKeys.has(candidate.key)}
                              disabled={busy}
                              onChange={(event) => togglePort(candidate.key, event.target.checked)}
                            />
                            <span className="wf-optional-label">{candidate.defaultLabel}</span>
                            <span className="wf-type-badge">
                              {COMPOSITE_PORT_TYPE_LABELS[candidate.type]}
                            </span>
                            {candidate.required && (
                              <span className="wf-optional-required">必填</span>
                            )}
                          </label>
                        ))}
                      </div>
                    </details>
                  )}
                </div>

                {/* 区段 C：公开输出只读预览。 */}
                <div className="wf-inputs-section">
                  <h4>
                    公开输出 <span className="wf-count">{compositeDraft.outputs.length}</span>
                  </h4>
                  <ul className="wf-outputs">
                    {compositeDraft.outputs.map((output) => (
                      <li key={output.id}>
                        <span className="wf-type-badge">
                          {COMPOSITE_PORT_TYPE_LABELS[output.type]}
                        </span>
                        <span className="wf-output-label">{output.label}</span>
                        <span className="wf-output-source">
                          ← {outputSourceTitle(output.source.nodeId)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>

                {warnings.map((warning) => (
                  <p className="wf-warning" key={warning}>
                    {warning}
                  </p>
                ))}
              </section>
            )}
          </div>
        )}
        {error && (
          <div className="modal-error" role="alert" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}
      </div>
    </ModalShell>
  )
}

let fallbackCapabilitySeq = 0
function nextFallbackCapabilityId(): string {
  fallbackCapabilitySeq += 1
  return `composite-${Date.now()}-${fallbackCapabilitySeq}`
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}
