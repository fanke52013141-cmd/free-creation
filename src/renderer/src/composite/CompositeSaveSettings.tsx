import { useId } from 'react'
import {
  analyzeCompositeInputCandidates,
  COMPOSITE_PORT_TYPE_LABELS,
  type CompositeInputOverride,
  type InputPlanGraph
} from '@shared/composite/input-plan'
import type { CompositeInput, CompositeManifest } from '@shared/composite/manifest'
import type { CompositeEditorPolicy } from './editor-policy'
import { planSaveInputs, targetKey, type SaveInputChoices } from './save-inputs'
import '../canvas/workflow-save-inputs.css'

interface Props {
  graph: InputPlanGraph
  existing?: readonly CompositeInput[]
  choices: SaveInputChoices
  onChoices: (choices: SaveInputChoices) => void
  policy: CompositeEditorPolicy
  onPolicy: (policy: CompositeEditorPolicy) => void
  outputPreviewBlocked?: boolean
  manifest?: CompositeManifest
  disabled?: boolean
}

export function SaveSectionsNav(): React.JSX.Element {
  return (
    <nav className="wf-save-sections-nav" aria-label="保存设置分区">
      {([['输入', '输入'], ['输出', '输出'], ['运行', '其他'], ['版本', '版本与标识']] as const).map(([label, target]) =>
        <button key={target} type="button" onClick={(event) => {
          const section = event.currentTarget.closest('[role="dialog"]')?.querySelector<HTMLElement>(`section[aria-label="${target}"]`)
          section?.focus({ preventScroll: true })
          section?.scrollIntoView({ block: 'start' })
        }}>{label}</button>
      )}
    </nav>
  )
}

export function CompositeSaveSettings({
  graph,
  existing = [],
  choices,
  onChoices,
  policy,
  onPolicy,
  manifest,
  outputPreviewBlocked,
  disabled
}: Props): React.JSX.Element {
  const groupId = useId()
  const outputs = manifest?.outputs ?? []
  const nodeNames = new Map(graph.nodes.map((node) => [node.id, node.title || node.nodeType]))
  const outputNodes = new Map(manifest?.graph.nodes.map((node) => [node.id, node]))
  const candidates = analyzeCompositeInputCandidates(graph)
  const { plan } = planSaveInputs(graph, choices, existing)
  const groupedSources = candidates.peelableSources.filter(
    (source) =>
      source.blockedReason ||
      source.targets.length !== 1 ||
      source.targets.some(
        (target) =>
          graph.edges.filter((edge) => targetKey(edge.to) === targetKey(target)).length !== 1
      )
  )
  const groupedSourceIds = new Set(groupedSources.map((source) => source.nodeId))
  const exposedKeys = new Set(choices.exposedPortKeys)
  const internalKeys = new Set(choices.internalPortKeys)
  const updateInput = (key: string, patch: CompositeInputOverride): void =>
    onChoices({
      ...choices,
      overrides: { ...choices.overrides, [key]: { ...choices.overrides?.[key], ...patch } }
    })

  return (
    <fieldset className="wf-save-settings" disabled={disabled}>
      <section className="wf-save-section" aria-label="输入" tabIndex={-1} data-testid="composite-save-inputs">
        <h3>输入</h3>
        <div className="wf-save-fields">
          {graph.nodes.map((node) => {
            const ports = plan.peeledNodeIds.includes(node.id)
              ? []
              : node.ports.filter((port) => port.dir === 'in')
            return (
              <div className="wf-save-node" key={node.id}>
                <h4>{node.title || node.nodeType}</h4>
                {ports.length > 0 && (
                  <div className="wf-save-columns" aria-hidden="true">
                    <span>输入项</span>
                    <span>取值来源</span>
                  </div>
                )}
                {ports.map((port) => {
                  const key = targetKey({ nodeId: node.id, portId: port.id })
                  const matches = (target: CompositeInput['targets'][number]): boolean =>
                    targetKey(target) === key
                  const sources = graph.edges.filter((edge) => matches(edge.to))
                  const sourceNames = sources.map(
                    (edge) => nodeNames.get(edge.from.nodeId) ?? '上游节点'
                  )
                  const sourceChoices = candidates.peelableSources.filter(
                    (source) =>
                      !groupedSourceIds.has(source.nodeId) &&
                      source.targets.length > 0 &&
                      source.targets.every(matches)
                  )
                  const convertsAllSources =
                    sources.length > 0 &&
                    sources.every((edge) =>
                      sourceChoices.some((source) => source.nodeId === edge.from.nodeId)
                    )
                  const candidate = candidates.portCandidates.find((item) => item.key === key)
                  const occupiedByInternalLink =
                    port.cardinality === 'one' &&
                    sources.some((edge) => !plan.peeledNodeIds.includes(edge.from.nodeId))
                  const savedInput = occupiedByInternalLink
                    ? undefined
                    : existing.find((item) => !internalKeys.has(key) && item.targets.some(matches))
                  const draftInput = plan.inputs.find((item) => item.targets.some(matches))
                  const input = savedInput ?? draftInput
                  const overrideKey = savedInput
                    ? `existing:${savedInput.id}`
                    : draftInput?.draftKey
                  const values = overrideKey
                    ? { ...input, ...choices.overrides?.[overrideKey] }
                    : input
                  const locked = Boolean(candidate?.fromExternalEdge || candidate?.mustExpose)
                  const canChoose =
                    !locked &&
                    (convertsAllSources || Boolean(candidate && !candidate.blockedByInternalEdge))
                  const fixed =
                    sourceNames.length > 0 || Boolean(node.text?.trim() && port.type === 'text')
                  const internalLabel = sourceNames.length
                    ? `来自「${sourceNames.join('、')}」`
                    : fixed
                      ? '节点内固定'
                      : '不公开'
                  const label =
                    COMPOSITE_PORT_TYPE_LABELS[
                      port.type as keyof typeof COMPOSITE_PORT_TYPE_LABELS
                    ] ?? port.type
                  const switchSource = (runtime: boolean): void => {
                    const dispositions = { ...choices.dispositions }
                    if (convertsAllSources) {
                      for (const source of sourceChoices)
                        dispositions[source.nodeId] = runtime ? 'expose-as-input' : 'keep-fixed'
                    }
                    const external = new Set(exposedKeys)
                    const internal = new Set(internalKeys)
                    if (runtime) {
                      internal.delete(key)
                      if (!convertsAllSources) external.add(key)
                    } else {
                      internal.add(key)
                      external.delete(key)
                    }
                    onChoices({
                      ...choices,
                      dispositions,
                      exposedPortKeys: [...external],
                      internalPortKeys: [...internal]
                    })
                  }
                  return (
                    <div className="wf-save-port" key={port.id}>
                      <div className="wf-save-columns" data-testid={`save-port-${port.id}`}>
                        <span>
                          {port.name}{' '}
                          <small>
                            {label} · {port.cardinality === 'many' ? '可接收多项' : '接收 1 项'}
                          </small>
                        </span>
                        {canChoose ? (
                          <div
                            className="wf-save-radio"
                            role="radiogroup"
                            aria-label={`${node.title} · ${port.name}的取值来源`}
                          >
                            <label>
                              <input
                                type="radio"
                                name={groupId + key}
                                checked={!input}
                                onChange={() => switchSource(false)}
                              />
                              {internalLabel}
                            </label>
                            <label>
                              <input
                                type="radio"
                                name={groupId + key}
                                checked={Boolean(input)}
                                onChange={() => switchSource(true)}
                              />
                              运行时提供
                            </label>
                          </div>
                        ) : (
                          <span className="wf-save-hint">
                            {input
                              ? '运行时提供'
                              : sourceNames.length
                                ? `来自「${sourceNames.join('、')}」`
                                : '不可公开'}
                          </span>
                        )}
                      </div>
                      {values && overrideKey && (
                        <div className="wf-save-input-detail">
                          <label>
                            公开名称{' '}
                            <input
                              aria-label="公开名称"
                              maxLength={80}
                              value={values.label ?? ''}
                              onChange={(event) =>
                                updateInput(overrideKey, { label: event.target.value })
                              }
                            />
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={values.required ?? false}
                              onChange={(event) =>
                                updateInput(overrideKey, { required: event.target.checked })
                              }
                            />{' '}
                            必填
                          </label>
                          {(values.type === 'text' || values.type === 'markdown') && (
                            <label>
                              默认值{' '}
                              <input
                                aria-label="默认值"
                                maxLength={2000}
                                value={String(values.defaultValue ?? '')}
                                onChange={(event) =>
                                  updateInput(overrideKey, {
                                    defaultValue: event.target.value || undefined
                                  })
                                }
                              />
                            </label>
                          )}
                          {port.cardinality === 'many' &&
                            input?.targets.every(
                              (target) =>
                                graph.nodes
                                  .find((item) => item.id === target.nodeId)
                                  ?.ports.find((item) => item.id === target.portId)?.cardinality ===
                                'many'
                            ) && (
                              <label>
                                接收数量{' '}
                                <select
                                  value={values.cardinality}
                                  onChange={(event) =>
                                    updateInput(overrideKey, {
                                      cardinality: event.target.value === 'many' ? 'many' : 'one'
                                    })
                                  }
                                >
                                  <option value="one">只接收 1 项</option>
                                  <option value="many">可接收多项</option>
                                </select>
                              </label>
                            )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          })}
          {groupedSources.length > 0 && (
            <div className="wf-save-node">
              <h4>流程内的来源</h4>
              {groupedSources.map((source) => {
                const runtime = plan.peeledNodeIds.includes(source.nodeId) || plan.routedNodeIds.includes(source.nodeId)
                const choose = (value: 'keep-fixed' | 'expose-as-input'): void =>
                  onChoices({
                    ...choices,
                    dispositions: { ...choices.dispositions, [source.nodeId]: value }
                  })
                return (
                  <div
                    className="wf-save-port wf-save-columns"
                    key={source.nodeId}
                    data-testid={`save-source-${source.nodeId}`}
                  >
                    <span>
                      {source.title}{' '}
                      <small>
                        {source.targets
                          .map((target) => `${target.nodeTitle} › ${target.portName}`)
                          .join('、')}
                      </small>
                    </span>
                    {source.blockedReason ? (
                      <span className="wf-save-hint">{source.blockedReason}</span>
                    ) : (
                      <div
                        className="wf-save-radio"
                        role="radiogroup"
                        aria-label={`${source.title}的取值来源`}
                      >
                        <label>
                          <input
                            type="radio"
                            name={groupId + source.nodeId}
                            checked={!runtime}
                            onChange={() => choose('keep-fixed')}
                          />
                          流程内固定
                        </label>
                        <label>
                          <input
                            type="radio"
                            name={groupId + source.nodeId}
                            checked={runtime}
                            onChange={() => choose('expose-as-input')}
                          />
                          运行时提供
                        </label>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </section>
      {plan.warnings.length > 0 && (
        <p className="wf-warning" role="status">{plan.warnings.join('；')}</p>
      )}
      <section className="wf-save-section" aria-label="输出" tabIndex={-1}>
        <h3>输出</h3>
        {outputs.length > 0 ? (
          <ul className="wf-save-summary-list">
            {outputs.map((output) => {
              const source = outputNodes.get(output.source.nodeId)
              const sourceName = source?.title || source?.nodeType || output.source.nodeId
              const ambiguous = outputs.some((other) => other !== output && other.label === output.label &&
                (outputNodes.get(other.source.nodeId)?.title || outputNodes.get(other.source.nodeId)?.nodeType || other.source.nodeId) === sourceName)
              return (
                <li key={output.id}>
                  <span>{sourceName} · {output.label}{ambiguous && `（${output.source.nodeId} / ${output.source.portId}）`}</span>
                  <small>
                    {COMPOSITE_PORT_TYPE_LABELS[output.type]}
                    {!output.required && ' · 有结果时提供'}
                  </small>
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="wf-save-hint">{outputPreviewBlocked
            ? '暂时无法预览输出，请先处理下方的配置提示。'
            : '还没有可交付的结果，请检查流程节点与连线。'}</p>
        )}
      </section>
      <section className="wf-save-section" aria-label="其他" tabIndex={-1} data-testid="composite-run-settings">
        <h3>其他</h3>
        <div className="wf-save-fields">
          <label className="wf-save-policy">
            遇到失败
            <select
              value={policy.onBranchFailure}
              onChange={(event) =>
                onPolicy({
                  ...policy,
                  onBranchFailure: event.target.value === 'continue' ? 'continue' : 'fail-fast'
                })
              }
            >
              <option value="fail-fast">停止后续任务</option>
              <option value="continue">继续互不依赖的任务</option>
            </select>
          </label>
          <label className="wf-save-policy">
            最多同时运行
            <select
              value={policy.maxConcurrency}
              onChange={(event) =>
                onPolicy({ ...policy, maxConcurrency: Number(event.target.value) })
              }
            >
              {[1, 2, 3, 4].map((count) => (
                <option key={count} value={count}>
                  {count} 个节点
                </option>
              ))}
            </select>
          </label>
          {manifest?.executionPolicy?.requiresManualGate && (
            <p className="wf-save-hint">这条流程运行时需要人工处理。</p>
          )}
        </div>
      </section>
    </fieldset>
  )
}
