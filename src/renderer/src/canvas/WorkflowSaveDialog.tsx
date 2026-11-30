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
  type PeelableSourceCandidate,
  type SourceDisposition
} from '@shared/composite/input-plan'
import type { CompositePort } from '@shared/composite/manifest'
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

type SaveKind = 'template' | 'resource' | 'composite'

function isTextLike(item: Pick<CompositeInputDraftItem, 'type'>): boolean {
  return item.type === 'text' || item.type === 'markdown'
}

function outputMeasureWord(type: CompositePort['type']): string {
  switch (type) {
    case 'image':
      return '张图片'
    case 'video':
      return '段视频'
    case 'audio':
      return '段音频'
    case 'text':
    case 'markdown':
      return '段文本'
    case 'json':
      return '份数据'
    case 'file':
      return '个文件'
    default:
      return '项内容'
  }
}

/**
 * 保存节点弹窗。选择「组合节点」时进入「接口确认」
 * （NF-5.1，2026-11-30 用户裁决：常量在流内，变量在流外）：
 * 信息架构按「这是什么 → 以后怎么用（要给什么、会产出什么）→ 有没有问题」组织，
 * 工程术语降级到行内「设置」；每次调整实时重建草稿并即时校验。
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
  const [saveKind, setSaveKind] = useState<SaveKind>('template')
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

  const chooseKind = (kind: SaveKind): void => {
    if (kind === saveKind) return
    setSaveKind(kind)
    if (kind === 'composite') enterComposite()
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
        if (!compositeDraft) throw new Error('组合边界尚未构建，请先检查选区与输入设置')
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
  const usedTargetKeys = new Set(
    draftInputs.flatMap((item) => item.targets.map((target) => `${target.nodeId}:${target.portId}`))
  )
  const optionalPorts = (analysis?.portCandidates ?? []).filter(
    (candidate) =>
      !candidate.mustExpose && !candidate.blockedByInternalEdge && !usedTargetKeys.has(candidate.key)
  )
  const planNode = (nodeId: string): InputPlanNode | undefined =>
    source?.graph.nodes.find((node) => node.id === nodeId)
  const planPort = (nodeId: string, portId: string): InputPlanPort | undefined =>
    planNode(nodeId)?.ports.find((port) => port.id === portId)
  const targetPhrase = (item: CompositeInputDraftItem): string => {
    if (item.targets.length === 1) {
      const [target] = item.targets
      return `接到 ${planNode(target.nodeId)?.title ?? target.nodeId} · ${planPort(target.nodeId, target.portId)?.name ?? target.portId}`
    }
    return `接到 ${item.targets.length} 个节点`
  }
  const canSwitchCardinality = (item: CompositeInputDraftItem): boolean =>
    (item.sourceCount ?? 1) <= 1 &&
    item.targets.length > 0 &&
    item.targets.every((target) => planPort(target.nodeId, target.portId)?.cardinality === 'many')
  const dispositionOf = (candidate: PeelableSourceCandidate): SourceDisposition =>
    decisions.dispositions?.[candidate.nodeId] ?? candidate.defaultDisposition

  // 剥离源候选 → 当前对应的草稿输入（合并输入时多个候选共享同一条）。
  const peelDraftByNode = new Map<string, CompositeInputDraftItem>()
  for (const item of draftInputs) {
    if (item.origin !== 'peeled-source') continue
    for (const candidate of analysis?.peelableSources ?? []) {
      if (
        candidate.targets.some((t) =>
          item.targets.some((it) => it.nodeId === t.nodeId && it.portId === t.portId)
        )
      ) {
        peelDraftByNode.set(candidate.nodeId, item)
      }
    }
  }
  const otherInputs = draftInputs.filter((item) => item.origin !== 'peeled-source')
  const resourceEnabled = nodes.every(
    (node) =>
      node.props.nodeType === 'text' ||
      (['image', 'audio', 'video', 'video-asset'].includes(node.props.nodeType) &&
        Boolean(node.props.mediaId))
  )
  const kindOptions: { id: SaveKind; label: string; disabled: boolean }[] = [
    { id: 'template', label: '流程模板', disabled: false },
    { id: 'resource', label: '素材资源', disabled: !resourceEnabled },
    { id: 'composite', label: '组合节点', disabled: nodes.length < 1 }
  ]

  // 行内「设置」：改名、基数、默认值与工程信息，默认收起但不藏结论。
  const renderSettings = (item: CompositeInputDraftItem): React.JSX.Element => (
    <details className="wf-row-settings">
      <summary>设置</summary>
      <div className="wf-settings-body">
        <label className="wf-setting-field">
          <span>名称</span>
          <input
            maxLength={80}
            value={item.label}
            disabled={busy}
            aria-label="输入名称"
            onChange={(event) => overrideInput(item.draftKey, { label: event.target.value })}
          />
        </label>
        {canSwitchCardinality(item) && (
          <label className="wf-setting-field">
            <span>数量</span>
            <select
              value={item.cardinality}
              disabled={busy}
              aria-label="单值或多值"
              onChange={(event) =>
                overrideInput(item.draftKey, {
                  cardinality: event.target.value === 'many' ? 'many' : 'one'
                })
              }
            >
              <option value="one">单个</option>
              <option value="many">可多个</option>
            </select>
          </label>
        )}
        {isTextLike(item) && (
          <label className="wf-setting-field wf-setting-wide">
            <span>默认值</span>
            <input
              maxLength={2000}
              value={item.defaultValue === undefined ? '' : String(item.defaultValue)}
              disabled={busy}
              placeholder="不填则每次使用时手动提供"
              onChange={(event) =>
                overrideInput(item.draftKey, {
                  defaultValue: event.target.value === '' ? undefined : event.target.value
                })
              }
            />
          </label>
        )}
        <p className="wf-technical">
          {item.schemaRef && (
            <span>
              数据格式 {item.schemaRef.id}@{item.schemaRef.version}
            </span>
          )}
          <span>
            内部接线：
            {item.targets.map((t) => `${t.nodeId}:${t.portId}`).join('，')}
          </span>
        </p>
      </div>
    </details>
  )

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
                  ? '保存并发布'
                  : '保存流程模板'}
          </button>
        </>
      }
    >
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
          <span>名称</span>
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

        <div className="wf-kind" role="radiogroup" aria-label="保存方式">
          {kindOptions.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              data-testid={`wf-kind-${option.id}`}
              className={saveKind === option.id ? 'is-active' : ''}
              aria-checked={saveKind === option.id}
              disabled={busy || option.disabled}
              onClick={() => chooseKind(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {saveKind === 'composite' && (
          <div className="wf-composite">
            <details className="wf-advanced">
              <summary>高级设置（组合 ID、版本）</summary>
              <div className="wf-advanced-body">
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
            </details>

            {analysis && compositeDraft && (
              <section aria-label="接口确认">
                {/* 结论：一句话讲清以后怎么用。 */}
                <div className="wf-summary" role="status" data-testid="wf-summary">
                  这个组合包含 {nodes.length} 个节点。
                  {requiredCount === 0
                    ? '使用时不需要额外提供内容，可直接运行。'
                    : `使用时需要提供 ${requiredCount} 项内容。`}
                  {compositeDraft.outputs.length > 0 &&
                    (compositeDraft.outputs.every(
                      (o) => o.type === compositeDraft.outputs[0].type
                    )
                      ? `会产出 ${compositeDraft.outputs.length} ${outputMeasureWord(compositeDraft.outputs[0].type)}。`
                      : `会产出 ${compositeDraft.outputs.length} 项内容。`)}
                </div>

                {/* 清单一：选区内的每张卡，固定还是传入，一卡一行不重复。 */}
                {analysis.peelableSources.length > 0 && (
                  <div className="wf-block">
                    <h4>
                      流程里的内容
                      <span className="wf-count">{analysis.peelableSources.length}</span>
                    </h4>
                    {analysis.peelableSources.map((candidate) => {
                      const disposition = dispositionOf(candidate)
                      const blocked = Boolean(candidate.blockedReason)
                      const draft = peelDraftByNode.get(candidate.nodeId)
                      return (
                        <div
                          key={candidate.nodeId}
                          className={`wf-card${disposition === 'keep-fixed' ? ' is-fixed' : ''}`}
                          data-testid={`wf-source-${candidate.nodeId}`}
                        >
                          <div className="wf-card-head">
                            <span className={`wf-type-badge is-${candidate.nodeType}`}>
                              {PEELABLE_SOURCE_TYPE_LABELS[candidate.nodeType]}
                            </span>
                            <span className="wf-card-title" title={candidate.title}>
                              {candidate.title}
                            </span>
                            <span className="wf-card-state">
                              {candidate.hasContent
                                ? candidate.nodeType === 'text'
                                  ? '已含正文'
                                  : '已含素材'
                                : '空'}
                            </span>
                            <div className="wf-segmented" role="radiogroup" aria-label={`${candidate.title} 的处置`}>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={disposition === 'expose-as-input'}
                                className={disposition === 'expose-as-input' ? 'is-active' : ''}
                                disabled={busy || blocked}
                                onClick={() => setDisposition(candidate.nodeId, 'expose-as-input')}
                              >
                                每次使用时传入
                              </button>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={disposition === 'keep-fixed'}
                                className={disposition === 'keep-fixed' ? 'is-active' : ''}
                                disabled={busy}
                                onClick={() => setDisposition(candidate.nodeId, 'keep-fixed')}
                              >
                                固定在流程里
                              </button>
                            </div>
                          </div>
                          {candidate.blockedReason && (
                            <p className="wf-card-note">{candidate.blockedReason}</p>
                          )}
                          {disposition === 'expose-as-input' && draft && (
                            <div className="wf-card-detail" data-cardinality={draft.cardinality}>
                              <p className="wf-line">
                                <span className="wf-target">{targetPhrase(draft)}</span>
                                <label className="wf-check">
                                  <input
                                    type="checkbox"
                                    checked={draft.required}
                                    disabled={busy}
                                    onChange={(event) =>
                                      overrideInput(draft.draftKey, { required: event.target.checked })
                                    }
                                  />
                                  必填
                                </label>
                              </p>
                              {renderSettings(draft)}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* 清单二：画布连线与内部端口产生的输入（非剥离源）。 */}
                {otherInputs.length > 0 && (
                  <div className="wf-block">
                    <h4>
                      来自连线和内部端口的输入
                      <span className="wf-count">{otherInputs.length}</span>
                    </h4>
                    {otherInputs.map((item) => {
                      const locked = item.origin === 'external-edge'
                      const portKey = item.targets
                        .map((t) => `${t.nodeId}:${t.portId}`)
                        .join('|')
                      return (
                        <div className="wf-card" key={item.draftKey} data-testid={`wf-input-${item.draftKey}`}>
                          <div className="wf-card-head">
                            <span className="wf-type-badge">{COMPOSITE_PORT_TYPE_LABELS[item.type]}</span>
                            <span className="wf-card-title">{item.label}</span>
                            <span className="wf-card-state">
                              {locked ? '来自画布连线，必须公开' : '内部端口'}
                            </span>
                            <div className="wf-card-actions">
                              <label className="wf-check">
                                <input
                                  type="checkbox"
                                  checked={item.required}
                                  disabled={busy || locked}
                                  onChange={(event) =>
                                    overrideInput(item.draftKey, { required: event.target.checked })
                                  }
                                />
                                必填
                              </label>
                              {!locked && (
                                <button
                                  type="button"
                                  className="wf-remove"
                                  disabled={busy}
                                  onClick={() => togglePort(portKey, false)}
                                >
                                  移除
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="wf-card-detail">
                            <p className="wf-line">
                              <span className="wf-target">{targetPhrase(item)}</span>
                            </p>
                            {renderSettings(item)}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* 清单三：可选输入全部可见，不再折叠隐藏。 */}
                <div className="wf-block">
                  <h4>
                    还可以添加的输入
                    <span className="wf-count">{optionalPorts.length}</span>
                  </h4>
                  {optionalPorts.length === 0 && <p className="wf-empty">没有可添加的可选输入。</p>}
                  <div className="wf-optional-list scrollbar-hidden">
                    {optionalPorts.map((candidate) => (
                      <label key={candidate.key} className="wf-optional-row">
                        <input
                          type="checkbox"
                          checked={decisions.exposedPortKeys?.includes(candidate.key) ?? false}
                          disabled={busy}
                          onChange={(event) => togglePort(candidate.key, event.target.checked)}
                        />
                        <span className="wf-optional-label" title={candidate.defaultLabel}>
                          {candidate.defaultLabel}
                        </span>
                        <span className="wf-type-badge">
                          {COMPOSITE_PORT_TYPE_LABELS[candidate.type]}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>

                {/* 清单四：会产出的内容（只读）。 */}
                <div className="wf-block">
                  <h4>
                    会产出的内容
                    <span className="wf-count">{compositeDraft.outputs.length}</span>
                  </h4>
                  <div className="wf-output-list">
                    {compositeDraft.outputs.map((output) => (
                      <div className="wf-output-row" key={output.id}>
                        <span className="wf-type-badge">
                          {COMPOSITE_PORT_TYPE_LABELS[output.type]}
                        </span>
                        <span className="wf-card-title">{output.label}</span>
                        <span className="wf-card-state">
                          来自 {outputSourceTitle(output.source.nodeId)}
                        </span>
                      </div>
                    ))}
                  </div>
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

  function outputSourceTitle(internalId: string): string {
    return compositeDraft?.graph.nodes.find((node) => node.id === internalId)?.title ?? internalId
  }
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
