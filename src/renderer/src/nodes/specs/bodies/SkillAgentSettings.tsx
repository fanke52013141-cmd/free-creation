import { useState } from 'react'
import { useValue } from 'tldraw'
import { parseJsonObj } from '@shared/engine/helpers'
import type { SkillAgentConfig } from '@shared/skill-agent'
import type { PiCapabilityBinding } from '@shared/pi-capabilities'
import { readStoredNodeRunStatus } from '@shared/engine/run-status'
import { useAppStore } from '../../../stores/app'
import { hasBindings, readSelection } from '../../../capabilities/selection'
import { NodeCapabilityPicker } from '../../../capabilities/NodeCapabilityPicker'
import type { NodeSettingsProps } from '../../registry'
import { FLOW_CHAT_UNAVAILABLE, hasDeclaredFlowPiOwner } from '../../../canvas/flow-pi-readiness'
import './skill-agent-settings.css'

type NodeProps = Pick<NodeSettingsProps, 'shape' | 'editor'> & {
  disabled?: boolean
  compact?: boolean
}

export function ChatSkillAgentSettings(props: NodeProps): React.JSX.Element {
  const { shape, editor } = props
  const config = parseJsonObj(shape.props.config) ?? {}
  return (
    <SkillAgentSettings
      {...props}
      value={config.agent}
      onChange={(agent, piCapabilities) => {
        editor.updateShape({
          id: shape.id,
          type: 'node-card',
          props: { config: JSON.stringify({ ...config, agent, piCapabilities }) }
        })
        editor.markHistoryStoppingPoint('chat-capabilities')
      }}
    />
  )
}

export function SkillAgentSettings({
  shape,
  editor,
  value,
  onChange,
  disabled,
  compact
}: NodeProps & {
  value?: unknown
  onChange: (value: SkillAgentConfig, binding: PiCapabilityBinding | undefined) => void
}): React.JSX.Element {
  const projectId = useAppStore((s) => s.currentProject?.id)
  const [dialog, setDialog] = useState<{
    page: 'picker' | 'manager'
    nodeId: string
    projectId: string
    config: string
  }>()
  const config = parseJsonObj(shape.props.config)
  const kind = shape.props.nodeType
  const isControlled = useValue(
    'node capability flow ownership',
    () => hasDeclaredFlowPiOwner(editor, shape.id),
    [editor, shape.id]
  )
  const previousSelection = dialog?.nodeId === shape.id && dialog.projectId === projectId
  // A picker opened before an ownership change must not restore a stale draft
  // when the node is detached again. This does not write or revoke grants.
  if (dialog && (isControlled || !previousSelection)) setDialog(undefined)
  const selection = readSelection(value, config?.piCapabilities)
  const count = selection ? selection.legacy.skills.length + selection.binding.skills.length : 0
  const tools = selection?.binding.tools.length ?? 0
  const label = selection
    ? '技能 ' +
      count +
      ' · MCP 工具 ' +
      tools +
      (selection.binding.autoInstall ? ' · 按需安装' : '')
    : '配置无效，点击检查'
  const locked =
    ['queued', 'pending', 'running'].includes(shape.props.exec) ||
    !!disabled ||
    isControlled ||
    !projectId ||
    (kind !== 'chat' && kind !== 'ai-process') ||
    (!!shape.props.config && !config) ||
    Object.hasOwn(config ?? {}, 'flowJsonModel') ||
    readStoredNodeRunStatus(shape.meta.nodeRun) === 'running'
  const open = (page: 'picker' | 'manager'): void => {
    if (!locked && projectId)
      setDialog({ page, nodeId: shape.id, projectId, config: shape.props.config })
  }
  return (
    <div className={'settings-field skill-agent-settings' + (compact ? ' is-compact' : '')}>
      {!compact && (
        <div className="cap-summary-heading">
          <span className="opt-label">节点能力</span>
          <button
            type="button"
            disabled={locked}
            className="cap-center-link"
            onClick={() => open('manager')}
          >
            能力中心
          </button>
        </div>
      )}
      <button
        type="button"
        disabled={locked}
        className="cap-summary"
        aria-label={'选择节点能力：' + label}
        title={label}
        aria-haspopup="dialog"
        onClick={() => open('picker')}
      >
        <span>{label}</span>
        <span className="app-select-chevron" aria-hidden="true">
          <span />
        </span>
      </button>
      {isControlled && (
        <span role="status" className="contract-settings-hint" data-flow-capability-notice="">
          {kind === 'chat'
            ? FLOW_CHAT_UNAVAILABLE
            : '该节点在 Agent Flow 控制范围内。移出控制范围后，可继续使用或修改已保留的独立节点授权。'}
        </span>
      )}
      {shape.props.config && !config && (
        <span role="alert" className="cap-error">
          节点配置无法读取，请先修复配置。
        </span>
      )}
      {dialog &&
        projectId === dialog.projectId &&
        shape.id === dialog.nodeId &&
        (kind === 'chat' || kind === 'ai-process') &&
        !locked && (
          <NodeCapabilityPicker
            scope={{ projectId, nodeId: shape.id, kind }}
            title={shape.props.title}
            initial={selection}
            initialPage={dialog.page}
            current={() => {
              const live = editor.getShape(shape.id)
              return (
                useAppStore.getState().currentProject?.id === projectId &&
                live?.type === 'node-card' &&
                live.props.nodeType === kind &&
                !['queued', 'pending', 'running'].includes(live.props.exec) &&
                live.props.config === dialog.config &&
                !hasDeclaredFlowPiOwner(editor, shape.id) &&
                !Object.hasOwn(parseJsonObj(live.props.config) ?? {}, 'flowJsonModel') &&
                readStoredNodeRunStatus(live.meta.nodeRun) !== 'running'
              )
            }}
            onSave={({ legacy, binding }) =>
              onChange(legacy, hasBindings(binding) ? binding : undefined)
            }
            onClose={() => setDialog(undefined)}
          />
        )}
    </div>
  )
}
