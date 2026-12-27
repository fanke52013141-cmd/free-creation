import { NodeIdentity, NodePrimaryButton } from '../../../canvas/NodePresentation'
// AI 处理是一个纯处理节点：卡片保留清晰的操作入口，模型和生成参数统一放在右侧「设置」页。
import { useMemo, useState } from 'react'
import { useValue } from 'tldraw'
import { featureKeyOf } from '@shared/engine/models'
import { parseJsonObj } from '@shared/engine/helpers'
import { readStoredNodeRunStatus } from '@shared/engine/run-status'
import { processPolicy } from '../../../canvas/ai-process-readiness'
import { hasDeclaredFlowPiOwner } from '../../../canvas/flow-pi-readiness'
import { nodePageIndex } from '../../../canvas/node-page-index'
import { validateNodeSchema } from '@shared/node-schemas'
import type { NodeCardShape } from '../../../canvas/NodeCardShape'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Icon } from '../../../components/Icon'
import { useNodePanelStore } from '../../../stores/nodePanel'
import { parseAiProcess, type AiProcessConfig } from '../../../engine/executors/aiProcess'
import { AI_PROCESS_MAX_OUTPUT_TOKENS } from '@shared/engine/ai-process-limits'
import { InlineNoModelHint, TextModelSelect, useTextModelState } from './shared'
import type { NodeBodyProps, NodeSettingsProps } from '../../registry'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { migrateNodeOutputPortEdges } from '../../../canvas/graph'
import { usePanelAutosave } from '../../../canvas/panel-autosave'
import { AppSelect } from '../../../components/AppSelect'
import { NumberStepper } from '../../../components/NumberStepper'
import { projectNodeOutputs } from '../../nodeValues'
import { SkillAgentSettings } from './SkillAgentSettings'
import './ai-process.css'

const AI_SCHEMA_OPTIONS = [
  { id: 'json.any', version: 1, label: '通用 JSON（json.any@1）' },
  { id: 'storyboard.shots', version: 1, label: '分镜（storyboard.shots@1）' }
] as const

const AI_MODE_OPTIONS: Array<{
  value: AiProcessConfig['mode']
  label: string
  /** 唯一正式输出端口；由 projectAiProcessOutputs 投影，不能由 UI 另造结果。切换输出类型时旧端口的下游连线由 migrateNodeOutputPortEdges 迁移。 */
  portId: string
  downstream: string
}> = [
  {
    value: 'text',
    label: '文本',
    portId: 'out-text',
    downstream: '连接文本节点或声明文本输入的处理节点。'
  },
  {
    value: 'markdown',
    label: 'Markdown',
    portId: 'out-markdown',
    downstream: '连接接受 Markdown 的文本输入；保留标题、列表和代码标记。'
  },
  {
    value: 'json',
    label: 'JSON',
    portId: 'out-json',
    downstream: '只连接声明匹配 Schema 的 JSON / 结构数据节点。'
  }
]

function modeOption(mode: AiProcessConfig['mode']): (typeof AI_MODE_OPTIONS)[number] {
  return AI_MODE_OPTIONS.find((option) => option.value === mode) ?? AI_MODE_OPTIONS[0]
}

function schemaKey(schema: AiProcessConfig['jsonSchema']): string {
  return schema ? `${schema.id}@${schema.version}` : ''
}

function schemaFromKey(key: string): AiProcessConfig['jsonSchema'] {
  const found = AI_SCHEMA_OPTIONS.find((option) => `${option.id}@${option.version}` === key)
  return found ? { id: found.id, version: found.version } : undefined
}

function formatName(config: AiProcessConfig): string {
  if (config.mode !== 'json') return modeOption(config.mode).label
  const key = schemaKey(config.jsonSchema)
  if (key === 'json.any@1') return '通用 JSON'
  if (key === 'storyboard.shots@1') return '分镜 JSON'
  return key ? 'JSON · ' + key : 'JSON · 请选择格式'
}

function isProcessing(shape: NodeCardShape): boolean {
  return (
    ['queued', 'pending', 'running'].includes(shape.props.exec) ||
    readStoredNodeRunStatus(shape.meta.nodeRun) === 'running'
  )
}

/** 只展示正式投影，避免把旧 Schema 的结果当成本次已通过的结果。 */
export function AiProcessBody({ shape, blockedInput, currentOutputs }: NodeBodyProps): React.JSX.Element {
  const config = parseAiProcess(readNodeConfig(shape))
  const result = Object.values(currentOutputs ?? projectNodeOutputs(shape)).find(
    (value) => value?.kind === 'text' || value?.kind === 'markdown' || value?.kind === 'json'
  )
  const task = config.system.trim()
  const runStatus = readStoredNodeRunStatus(shape.meta.nodeRun)
  const previous = runStatus === 'success' && Boolean(shape.meta.nodeResult)
  const failure =
    !isProcessing(shape) &&
    (runStatus === 'failed' || (!runStatus && shape.props.exec === 'failed'))
  const showInputNotice = blockedInput && (task || blockedInput.reason === 'upstream-empty')
  const detailAction = (): void => useNodePanelStore.getState().open('contract', shape.id, 'run')
  // Legacy snapshots did not always persist a mode. A user-pinned output also
  // bypasses the regular family projection, so validate it before claiming success.
  const expected = parseJsonObj(readNodeConfig(shape))?.mode
  const mismatched = expected !== undefined && result?.kind !== config.mode
  const schemaValid =
    result?.kind !== 'json' ||
    !shape.meta.pinnedOutput ||
    validateNodeSchema(config.jsonSchema ?? { id: 'json.any', version: 1 }, result.data).ok
  if (!result || mismatched || !schemaValid)
    return (
      <>
        {task || previous || failure || showInputNotice || config.mode !== 'text' ? (
          <section className="process-task-preview">
            <div className="process-output-line">
              <span>{task ? '系统提示词' : '输出类型'}</span>
              <span>{formatName(config)}</span>
            </div>
            {task && <p title={task}>{task}</p>}
            {failure ? (
              <span className="process-notice process-run-failed" role="status">
                执行失败 · 本次未产出结果
              </span>
            ) : (
              showInputNotice && (
                <span className="process-notice process-input-notice" role="status">
                  {blockedInput.label}
                </span>
              )
            )}
            {previous && !isProcessing(shape) && (
              <span className="process-notice" role="status">
                上次结果不符合当前输出要求，请重新运行。
              </span>
            )}
          </section>
        ) : (
          <NodeIdentity />
        )}
        <NodePrimaryButton
          onClick={
            failure
              ? detailAction
              : () => useNodePanelStore.getState().open('contract', shape.id, 'settings')
          }
        >
          {failure ? '查看运行详情' : '配置处理设置'}
        </NodePrimaryButton>
      </>
    )
  const resultText = result.kind === 'json' ? JSON.stringify(result.data, null, 2) : result.text
  return (
    <>
      <div className="process-output-line">
        <span>上次结果</span>
        <span>
          {formatName({ ...config, mode: result.kind })}
          {result.kind === 'json' && ' · 格式通过'}
        </span>
      </div>
      <div
        className={
          'ai-process-result-frame' + (result.kind === 'markdown' ? ' ai-process-markdown' : '')
        }
        role="textbox"
        aria-label="完整处理结果"
        aria-readonly="true"
        aria-multiline="true"
        tabIndex={0}
        data-node-selectable-text="true"
      >
        <div
          data-node-natural-content
          className={result.kind === 'markdown' ? 'ai-process-markdown' : undefined}
        >
          {result.kind === 'markdown' ? (
            <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml>
              {resultText}
            </ReactMarkdown>
          ) : (
            resultText
          )}
        </div>
      </div>
      {failure && <NodePrimaryButton onClick={detailAction}>查看本次失败详情</NodePrimaryButton>}
    </>
  )
}

function useProcessPolicy(raw: string, controlled: boolean): ReturnType<typeof processPolicy> {
  return useMemo(
    () => processPolicy(raw ? parseJsonObj(raw) : {}, controlled ? 'flow' : 'standalone'),
    [raw, controlled]
  )
}

/** AI 处理的固定配置只在右侧详情「设置」中编辑，卡片保留任务和正式输出。 */
export function AiProcessSettings({ shape, editor }: NodeSettingsProps): React.JSX.Element {
  const raw = readNodeConfig(shape)
  const config = parseAiProcess(raw)
  const mode = modeOption(config.mode)
  const featureKey = featureKeyOf(config, 'text.process')
  const model = useTextModelState(config.modelKey, featureKey)
  const controlled = useValue(
    'ai process flow ownership',
    () => hasDeclaredFlowPiOwner(editor, shape.id),
    [editor, shape.id]
  )
  const { locked, retryLocked, expectedModelKey, issue } = useProcessPolicy(raw, controlled)
  const busy = isProcessing(shape)
  const readOnly = busy || locked
  const schema = schemaKey(config.jsonSchema)
  const otherOutputs = useValue(
    'inactive process output links',
    () =>
      (nodePageIndex(editor).outgoingByNode.get(shape.id) ?? []).filter(
        (edge) => edge.endId && edge.toPort && edge.fromPort && edge.fromPort !== mode.portId
      ).length,
    [editor, shape.id, mode.portId]
  )

  const save = (patch: Partial<AiProcessConfig>): void => {
    // Read the latest document even when this callback came from a delayed IME commit.
    // Never overwrite a concurrent capability edit or turn a frozen workflow into a regular node.
    const current = editor.getShape<NodeCardShape>(shape.id)
    if (!current || current.props.nodeType !== 'ai-process' || isProcessing(current)) return
    const currentRaw = readNodeConfig(current)
    const data = currentRaw ? parseJsonObj(currentRaw) : {}
    if (!data || Object.hasOwn(data, 'flowJsonModel')) return
    const previousPort = modeOption(parseAiProcess(currentRaw).mode).portId
    const nextPort = patch.mode ? modeOption(patch.mode).portId : previousPort
    editor.run(() => {
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        props: { config: JSON.stringify({ ...data, ...patch }) }
      })
      if (previousPort !== nextPort)
        migrateNodeOutputPortEdges(editor, shape.id, previousPort, nextPort)
    })
    editor.markHistoryStoppingPoint('ai-process-config')
  }
  const systemField = usePanelAutosave(config.system, (value) => save({ system: value }))

  return (
    <section className="node-settings ai-process-settings">
      {issue && (
        <p className="process-notice" role="alert">
          {issue}
        </p>
      )}
      {busy && (
        <p className="contract-settings-hint" role="status">
          运行期间设置只读。
        </p>
      )}
      {locked && !issue && (
        <p className="process-notice" role="note">
          Agent Flow 已锁定本流程的任务、模型和 JSON 输出格式。要更改，请编辑并发布新的流程定义版本。
        </p>
      )}
      <label className="settings-field" htmlFor={'ai-process-system-' + shape.id}>
        <span className="opt-label">系统提示词</span>
        <textarea
          id={'ai-process-system-' + shape.id}
          className="node-textarea"
          value={systemField.value}
          rows={4}
          readOnly={readOnly}
          placeholder="例如：把上游脚本拆成镜头，保留动作、景别和时长。"
          onChange={systemField.onChange}
          onBlur={systemField.onBlur}
          onCompositionStart={systemField.onCompositionStart}
          onCompositionEnd={systemField.onCompositionEnd}
        />
      </label>
      <div className="settings-row">
        <label className="opt-label" htmlFor={'ai-process-model-' + shape.id}>
          {expectedModelKey ? '流程指定模型' : '模型'}
        </label>
        <TextModelSelect
          id={'ai-process-model-' + shape.id}
          ariaLabel={expectedModelKey ? '流程指定模型' : '模型'}
          value={expectedModelKey || config.modelKey}
          featureKey={featureKey}
          disabled={readOnly}
          onChange={(modelKey) => save({ modelKey })}
        />
      </div>
      {!model.loading && !expectedModelKey && model.reason && (
        <InlineNoModelHint text={model.reason} />
      )}
      {expectedModelKey && !model.loading && model.option?.key !== expectedModelKey && (
        <div className="process-binding-problem" role="alert">
          <p className="contract-settings-hint" role="note">
            当前绑定：{model.option?.model.name || model.option?.model.id || '不可用'}
          </p>
          {!model.options.some((entry) => entry.key === expectedModelKey) && (
            <p className="contract-settings-hint" role="note">
              指定模型标识：{expectedModelKey}
            </p>
          )}
          <InlineNoModelHint text="绑定已变更，请先恢复指定模型。" />
        </div>
      )}
      <div className="process-format">
        <div className="settings-field">
          <label className="opt-label" htmlFor={'ai-process-output-' + shape.id}>
            输出类型
          </label>
          <AppSelect
            id={'ai-process-output-' + shape.id}
            className="gen-select"
            value={config.mode}
            disabled={readOnly}
            onChange={(event) => {
              const nextMode = event.target.value as AiProcessConfig['mode']
              save({
                mode: nextMode,
                ...(nextMode === 'json' && !config.jsonSchema
                  ? { jsonSchema: schemaFromKey('json.any@1') }
                  : {})
              })
            }}
          >
            {AI_MODE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </AppSelect>
        </div>
        {config.mode === 'json' && (
          <div className="settings-field">
            <label className="opt-label" htmlFor={'ai-process-schema-' + shape.id}>
              JSON Schema
            </label>
            <AppSelect
              id={'ai-process-schema-' + shape.id}
              className="gen-select"
              value={schema}
              disabled={readOnly}
              onChange={(event) => save({ jsonSchema: schemaFromKey(event.target.value) })}
            >
              {!schemaFromKey(schema) && (
                <option value={schema} disabled>
                  {schema || '请选择有效格式'}
                </option>
              )}
              {AI_SCHEMA_OPTIONS.map((entry) => (
                <option
                  key={schemaKey(entry)}
                  data-trigger-label={entry.label.split('（')[0]}
                  value={schemaKey(entry)}
                >
                  {entry.label}
                </option>
              ))}
            </AppSelect>
          </div>
        )}
      </div>
      {otherOutputs > 0 && (
        <p role="status" className="process-notice">
          有 {otherOutputs} 条连线仍接在其他输出端口。请改回原格式，或重新连接到 {mode.label} 输出。
        </p>
      )}
      {!locked && (
        <SkillAgentSettings
          shape={shape}
          editor={editor}
          value={config.agent}
          disabled={readOnly}
          onChange={(agent, piCapabilities) => save({ agent, piCapabilities })}
        />
      )}
      <details className="process-advanced">
        <summary>
          高级设置
          <Icon name="chevron-down" size={14} />
        </summary>
        <div className="settings-row ai-process-number-settings">
          <span className="opt-label">温度</span>
          <ProcessNumber
            ariaLabel="温度"
            min={0}
            max={2}
            step={0.1}
            disabled={readOnly}
            value={config.temperature}
            onCommit={(temperature) => save({ temperature })}
          />
          <span className="opt-label">最大输出</span>
          <ProcessNumber
            ariaLabel="最大输出"
            min={256}
            max={AI_PROCESS_MAX_OUTPUT_TOKENS}
            step={256}
            disabled={readOnly}
            value={config.maxTokens}
            onCommit={(maxTokens) => save({ maxTokens })}
          />
          <span className="opt-label">自动重试</span>
          <ProcessNumber
            ariaLabel="自动重试"
            min={0}
            max={5}
            step={1}
            disabled={readOnly || retryLocked}
            value={retryLocked ? 0 : config.retry.maxRetries}
            onCommit={(maxRetries) => save({ retry: { ...config.retry, maxRetries } })}
          />
        </div>
        <p className="contract-settings-hint" role="note">
          {retryLocked
            ? '流程锁定或启用节点能力时不自动重试，避免重复调用。'
            : '失败后自动重试可能产生额外费用。'}
        </p>
        <p className="contract-settings-hint" role="note">
          本节点只处理数据；成功后由 <code>{mode.portId}</code> 提供给下游。{mode.downstream}
        </p>
      </details>
    </section>
  )
}

/** 允许清空和逐位输入；不把中间态（如 “1” 个 token）发给执行器。 */
function ProcessNumber({
  value,
  min,
  max,
  step,
  ariaLabel,
  disabled,
  onCommit
}: {
  value: number
  min: number
  max: number
  step: number
  ariaLabel: string
  disabled: boolean
  onCommit: (next: number) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState<string>()
  return (
    <span onBlur={() => setDraft(undefined)}>
      <NumberStepper
        ariaLabel={ariaLabel}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={disabled ? String(value) : (draft ?? String(value))}
        onChange={(next) => {
          const parsed = Number(next)
          if (
            !next.trim() ||
            !Number.isFinite(parsed) ||
            parsed < min ||
            parsed > max ||
            (step >= 1 && !Number.isInteger(parsed))
          ) {
            setDraft(next)
            return
          }
          setDraft(undefined)
          if (parsed !== value) onCommit(parsed)
        }}
      />
    </span>
  )
}
