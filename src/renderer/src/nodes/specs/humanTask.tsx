import { NodePrimaryButton } from '../../canvas/NodePresentation'
/* eslint-disable react-refresh/only-export-components -- Node spec registration, like specs/index.tsx. */
import { humanTaskOwner, isDraftOnly, prepareHumanTaskAction } from '../../canvas/human-task-action'
import { readHumanTaskDraft } from '@shared/agent-flow/human-task-view'
import { humanDeliveryText, pendingHumanDelivery } from '../../canvas/human-delivery'
import { useState } from 'react'
import { useEditor, useValue } from 'tldraw'
import { HUMAN_TASK_FLOW_PORTS } from '@shared/agent-flow/video-adapter'
import { useAppStore } from '../../stores/app'
import {
  HumanTaskNodeConfigSchema,
  HumanTaskInstanceSchema,
  type HumanTaskNodeConfig,
  type HumanTaskValue,
  type HumanTaskInstance
} from '@shared/agent-flow/node-contracts'
import { humanTaskExecutor, projectHumanTaskOutputs } from '@shared/engine/executors/humanTask'
import { NODE_ACCENTS, registerNodeType, type NodeBodyProps, type NodeSettingsProps } from '../registry'
import { NODE_UI } from '../../canvas/node-ui-tokens'
import { useNodePanelStore } from '../../stores/nodePanel'
import { markUndoPoint } from '../../canvas/history'
import { AppSelect } from '../../components/AppSelect'
import './agentFlow.css'

const DEFAULT_HUMAN_TASK_CONFIG: HumanTaskNodeConfig = {
  schemaVersion: 1,
  outputType: 'text',
  instructions: ''
}

function configOf(shape: NodeBodyProps['shape']): HumanTaskNodeConfig {
  const parsed = HumanTaskNodeConfigSchema.safeParse(
    (() => {
      try {
        return JSON.parse(shape.props.config || '{}')
      } catch {
        return null
      }
    })()
  )
  return parsed.success ? parsed.data : DEFAULT_HUMAN_TASK_CONFIG
}

function instanceOf(shape: NodeBodyProps['shape']): HumanTaskInstance | null {
  const raw = (shape.meta as Record<string, unknown> | undefined)?.humanTask
  if (typeof raw !== 'string' || !raw.trim()) return null
  const parsed = HumanTaskInstanceSchema.safeParse(
    (() => {
      try {
        return JSON.parse(raw)
      } catch {
        return null
      }
    })()
  )
  return parsed.success ? parsed.data : null
}

/** 人工任务卡片：展示任务说明与状态；人工填写结果并提交（只写 pending meta，执行器权威推进）。 */
function HumanTaskBody({ shape }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const projectId = useAppStore((state) => state.currentProject?.id)
  const [picking, setPicking] = useState(false)
  const config = configOf(shape)
  const instance = instanceOf(shape)
  const [edit, setEdit] = useState<string | null>(null)
  const [error, setError] = useState('')
  const revision = instance?.revision ?? 1
  const ownerId = useValue('human-task-owner', () => humanTaskOwner(editor, shape.id), [editor, shape.id])
  const draftOnly = isDraftOnly(ownerId, instance)
  const savedDraft = readHumanTaskDraft(shape.meta?.humanTaskDraft)
  const pending = draftOnly ? null : pendingHumanDelivery(shape.meta, revision)
  const completed = instance?.status === 'completed' && instance.result?.kind === config.outputType
  const receipt = pending?.value ?? (savedDraft?.kind === config.outputType ? savedDraft :
    completed && !draftOnly ? instance?.result : undefined)
  const draft = (!pending && edit !== null) ? edit : humanDeliveryText(receipt)
  const deliveryKey = JSON.stringify([projectId, shape.id, config.outputType, revision, instance?.binding, pending?.submissionId])
  const [lastDelivery, setLastDelivery] = useState(deliveryKey)
  if (lastDelivery !== deliveryKey) {
    setLastDelivery(deliveryKey)
    setEdit(null)
    setError('')
  }

  const mediaKind = config.outputType === 'image' || config.outputType === 'video'
    ? config.outputType
    : undefined

  const submit = async (): Promise<void> => {
    setError('')
    let value: HumanTaskValue
    if (mediaKind) {
      if (!projectId) return
      setPicking(true)
      try {
        const imported = await window.api.pickMedia(projectId)
        const media = imported.ok && imported.data.assets.find((asset) => asset.kind === mediaKind)
        if (!media) {
          if (!imported.ok || imported.data.assets.length || imported.data.errors.length)
            setError('请选择与交付类型一致的媒体')
          return
        }
        if (useAppStore.getState().currentProject?.id !== projectId || !editor.getShape(shape.id))
          return
        value = { kind: mediaKind, mediaId: media.id }
      } catch {
        setError('媒体导入失败，请重新选择')
        return
      } finally {
        setPicking(false)
      }
    } else if (config.outputType === 'json') {
      try {
        value = { kind: 'json', data: JSON.parse(draft) }
      } catch {
        setError('JSON 格式无效，请检查后重新提交')
        return
      }
    } else {
      if (!draft.trim()) {
        setError('请填写结果文本后提交')
        return
      }
      value = { kind: 'text', text: draft }
    }
    const action = await prepareHumanTaskAction({
      editor, projectId, shapeId: shape.id, observed: instance, ownerId, value
    })
    if (useAppStore.getState().currentProject?.id !== projectId) return
    if (!action.ok) {
      setError(action.message)
      return
    }
    if (action.kind !== 'replay') {
      markUndoPoint(editor, shape.id)
      editor.updateShape({ id: shape.id, type: 'node-card', meta: action.meta })
    }
    setEdit(null)
  }

  const outputLabel =
    config.outputType === 'json'
      ? 'JSON'
      : config.outputType === 'image'
        ? '图片'
        : config.outputType === 'video'
          ? '视频'
          : '文本'

  return (
    <div className="agent-flow-body">
      <div className="agent-flow-role-row">
        <span className="agent-flow-role-chip is-human">人工</span>
        <span className="agent-flow-deliverable-chip">
          交付 · {outputLabel} · {pending ? '已提交 · 待运行' : draftOnly ? (savedDraft ? '草稿已保存' : '尚未轮到') : completed ? (edit === null ? '已交付' : '新稿待提交') : '待提交'}
        </span>
      </div>
      {draftOnly ? (
        <p className="agent-flow-pending">轮到本步骤后，请核对输入并正式提交。</p>
      ) : instance?.binding && instance.status === 'pending' && !pending ? (
        <p className="agent-flow-pending">请在工作台核对本轮输入。</p>
      ) : null}
      {config.instructions ? (
        <p className="agent-flow-pending">{config.instructions}</p>
      ) : null}
      {!mediaKind && (
        <textarea
          className="node-textarea agent-flow-compact-textarea"
          aria-label="人工任务结果"
          rows={3}
          value={draft}
          placeholder={config.outputType === 'json' ? '输入 JSON' : '输入内容'}
          readOnly={Boolean(pending)}
          onChange={(event) => {
            setEdit(event.target.value)
            setError('')
          }}
        />
      )}
      {error ? (
        <p className="agent-flow-pending" role="alert">
          {error}
        </p>
      ) : null}
      <>
        <NodePrimaryButton allowWhileBusy
          disabled={picking || Boolean(pending)}
          onClick={() => void submit()}
        >
          {pending ? '运行后应用' : picking ? '选择中…' : draftOnly ? (mediaKind ? '选媒体存草稿' : '保存草稿') : mediaKind ? '上传媒体' : '提交'}
        </NodePrimaryButton>
        <NodePrimaryButton allowWhileBusy
          onClick={() => useNodePanelStore.getState().open('stage-studio', shape.id, 'collaboration')}
        >
          进入工作台
        </NodePrimaryButton>
      </>
    </div>
  )
}

function HumanTaskSettings({ shape, editor }: NodeSettingsProps): React.JSX.Element {
  const config = configOf(shape)
  const pending = pendingHumanDelivery(shape.meta, instanceOf(shape)?.revision ?? 1)
  const update = (patch: Partial<HumanTaskNodeConfig>): void => {
    markUndoPoint(editor, shape.id)
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: JSON.stringify({ ...config, ...patch }) }
    })
  }
  return (
    <div className="agent-flow-settings">
      <label className="settings-field">
        结果类型
        <AppSelect
          aria-label="结果类型"
          disabled={pending?.value.kind === config.outputType}
          value={config.outputType}
          onChange={(event) => update({ outputType: event.target.value as HumanTaskNodeConfig['outputType'] })}
        >
          <option value="text">文本（out-text）</option>
          <option value="json">结构数据（out-json）</option>
          <option value="image">图片（out-image）</option>
          <option value="video">视频（out-video）</option>
        </AppSelect>
        {pending && <small>本轮已提交，请先运行节点应用结果。</small>}
      </label>
      <label className="settings-field">
        任务说明
        <textarea
          className="agent-flow-textarea"
          aria-label="任务说明"
          rows={3}
          value={config.instructions ?? ''}
          onChange={(event) => update({ instructions: event.target.value })}
        />
      </label>
    </div>
  )
}

export function registerHumanTaskNodeType(): void {
  registerNodeType({
    type: 'human-task',
    contractVersion: 1,
    label: '人工任务',
    icon: 'edit',
    color: NODE_ACCENTS['human-task'],
    defaultSize: { w: NODE_UI.width, h: NODE_UI.height.default },
    category: 'ai',
    initialConfig: JSON.stringify(DEFAULT_HUMAN_TASK_CONFIG),
    description: '纯人工任务：人工填写并提交结果，运行后正式交付；未提交时停等，不伪造成功。',
    ports: {
      in: HUMAN_TASK_FLOW_PORTS.filter((port) => port.dir === 'in'),
      out: HUMAN_TASK_FLOW_PORTS.filter((port) => port.dir === 'out')
    },
    executor: humanTaskExecutor,
    projectOutputs: projectHumanTaskOutputs,
    Body: HumanTaskBody,
    SettingsPanel: HumanTaskSettings
  })
}