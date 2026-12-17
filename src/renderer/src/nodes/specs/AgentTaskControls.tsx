import { useEffect, useState } from 'react'
import { useEditor } from 'tldraw'
import type { NodeBodyProps } from '../registry'
import { NodePrimaryButton } from '../../canvas/NodePresentation'
import { useAppStore } from '../../stores/app'
import { runNodeManually } from '../../engine/executor'
import { ensureCanvasSaved } from '../../canvas/flow-asset-actions'
import { projectAgentOutputs } from '@shared/agent-flow/agent-outputs'
import { useNodePanelStore } from '../../stores/nodePanel'
import { useFlowFocusStore } from '../../stores/flowFocus'
import { useResourceQueue } from '../../engine/resource-queue'
import { flowAgentFailureMessage } from '@shared/agent-flow/failure-messages'
import { AgentNodeConfigSchema, getAgentModelBindingStatus } from '@shared/agent-flow/node-contracts'
import { currentPendingDecision } from '../../canvas/resume-human-decision'
import { preflightAgentDecisionModels } from '../../engine/agent-model-preflight'
import { StageStatus } from '../../canvas/AgentWorkbenchSections'
import { controlFlowDispatch, flowDispatchAction, flowDispatchLabel, useFlowDispatchBusy } from '../../canvas/flow-controls'
import { agentTaskStatus } from '../../canvas/agent-workbench-view'
import {
  observeFlowAgentLaunch, recordFlowAgentReceipt, useFlowAgentInspection
} from '../../canvas/flow-agent-inspection'
import { declaredFlowPiIssues } from '../../canvas/flow-pi-readiness'

type ControlsProps = Pick<NodeBodyProps, 'shape'>

export function AgentTaskControls(props: ControlsProps): React.JSX.Element {
  const projectId = useAppStore((state) => state.currentProject?.id)
  // 切换项目或节点即丢弃旧视图：首个新回执到达前不借用上一张卡片的状态。
  return (
    <ScopedTaskControls
      key={JSON.stringify([projectId, props.shape.id])}
      projectId={projectId}
      {...props}
    />
  )
}

function ScopedTaskControls({
  projectId,
  shape
}: ControlsProps & { projectId: string | undefined }): React.JSX.Element {
  const editor = useEditor()
  const { task } = useFlowAgentInspection(projectId, shape.id)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const dispatching = useFlowDispatchBusy(projectId, shape.id)
  const dispatchAction = flowDispatchAction(task)
  const engineState = useResourceQueue((state) =>
    state.tasks.find((entry) => entry.key === `${projectId}/${shape.id}`)?.status
  )
  const engineBusy = Boolean(engineState)
  const running =
    task?.state === 'running' ||
    (task?.state === 'ready' && !task.prepared) ||
    pending ||
    engineBusy
  const role = (() => {
    try {
      return JSON.parse(shape.props.config).role as string
    } catch {
      return ''
    }
  })()
  useEffect(() => {
    if (role === 'coordinator' && projectId && engineState === 'running')
      observeFlowAgentLaunch(projectId, shape.id)
  }, [engineState, projectId, role, shape.id])
  const specialist = role === 'specialist' || role === 'coordinator'
  const decisionPending = currentPendingDecision(task)
  const stop = async (): Promise<void> => {
    if (!projectId) return
    try {
      const result = await window.api.stopFlowAgent({ projectId, nodeId: shape.id })
      if (result.ok) recordFlowAgentReceipt(projectId, shape.id, result.data)
      else setError(result.error.message)
    } catch {
      setError('停止未确认，请核对任务状态。')
    }
  }
  const act = async (restore = false): Promise<void> => {
    if (!projectId) return
    setError('')
    if (!specialist && !running && task?.state !== 'waiting' && task?.state !== 'blocked') {
      useNodePanelStore.getState().open('contract', shape.id, 'settings')
      return
    }
    if (running) {
      await stop()
      return
    }
    if (!restore && decisionPending) {
      // The workbench resolves the exact pending decision/owner before continuing.
      useNodePanelStore.getState().open('stage-studio', shape.id, 'collaboration')
      return
    }
    if (!restore && task?.state === 'waiting' && task.waitKind === 'human' && task.humanGate) {
      useNodePanelStore.getState().open('stage-studio', shape.id, 'collaboration')
      return
    }
    // Do not confuse frozen waiting/recovery tasks with a new run of the live
    // declaration. Existing resume and recovery must revalidate at the host.
    const incompatible = !restore && task?.state !== 'waiting' && task?.state !== 'blocked'
      ? declaredFlowPiIssues(editor, shape.id)[0]
      : undefined
    if (incompatible) {
      setError(`${incompatible.nodeTitle}：${incompatible.message}`)
      return
    }
    setPending(true)
    try {
      let actionableTask = task
      const ruleDriven = (() => {
        try {
          const parsed = AgentNodeConfigSchema.safeParse(JSON.parse(shape.props.config))
          return parsed.success &&
            (parsed.data.executionMode === 'graph' || parsed.data.executionMode === 'fixed-order')
        } catch {
          return false
        }
      })()
      if (!ruleDriven && getAgentModelBindingStatus(shape.props.config) === 'missing') {
        if (window.api.inspectFlowAgent) {
          const inspected = await window.api.inspectFlowAgent({ projectId, nodeId: shape.id })
          if (!inspected.ok) {
            setError(inspected.error.message)
            return
          }
          actionableTask = inspected.data
          recordFlowAgentReceipt(projectId, shape.id, inspected.data)
        }
        if (!['waiting', 'blocked'].includes(actionableTask?.state ?? '')) {
          setError('请在节点设置中选择决策模型。')
          return
        }
      }
      const modelPreflightError = await preflightAgentDecisionModels([shape.props.config])
      if (modelPreflightError) {
        setError(modelPreflightError)
        return
      }
      await ensureCanvasSaved()
      const latestIssue = !restore && actionableTask?.state !== 'waiting' && actionableTask?.state !== 'blocked'
        ? declaredFlowPiIssues(editor, shape.id)[0]
        : undefined
      if (latestIssue) {
        setError(`${latestIssue.nodeTitle}：${latestIssue.message}`)
        return
      }
      // Resume selection is a control fact from main, not a canvas config rewrite.
      // Re-read meta at write time: the awaits above let the publication channel
      // materialize agentAssetVersionId/agentTaskId on this node, and merging a
      // stale render snapshot would roll those facts back.
      if (actionableTask) {
        const current = editor.getShape<NodeBodyProps['shape']>(shape.id)
        editor.updateShape({
          id: shape.id,
          type: 'node-card',
          meta: {
            ...(current?.meta ?? shape.meta),
            agentTask: JSON.stringify({
              ...actionableTask,
              recoveryAction: restore ? 'restore' : undefined
            })
          }
        })
      }
      const result = await runNodeManually(editor, projectId, [], shape.id)
      await ensureCanvasSaved()
      if (result.status !== 'done' && !result.waiting) setError(result.reason ?? '任务未完成')
    } catch {
      setError('任务操作未确认，请检查保存状态并核对原任务。')
    } finally {
      setPending(false)
    }
  }
  const isControlled = useFlowFocusStore((state) => state.controlledNodeIds.has(shape.id))
  const isAttention = useFlowFocusStore((state) => state.attentionNodeId === shape.id)
  const outputs = projectAgentOutputs(shape)
  const quietControlledSpecialist =
    isControlled && role === 'specialist' && !running && task?.state !== 'blocked'
  const needsHumanAction =
    isAttention || (task?.state === 'waiting' && task.waitKind === 'human')
  const status = agentTaskStatus(task)
  // 主控投影表示流程调度已结束，不等于工作台确认了正式交付。
  const coordinatorComplete =
    role === 'coordinator' && task?.state === 'completed' && Array.isArray(task.children)
  return (
    <>
      {task && (
        <StageStatus
          className="agent-flow-pending"
          status={{ phase: status.phase, label: coordinatorComplete ? '流程已完成' : status.label }}
        />
      )}
      {Object.values(outputs).map((value, index) => (
        <pre className="agent-flow-output" data-node-selectable-text="true" key={index}>
          {value?.kind === 'json'
            ? JSON.stringify(value.data, null, 2)
            : value && 'text' in value
              ? value.text
              : ''}
        </pre>
      ))}
      {error && (
        <p className="agent-flow-pending" role="alert">
          {error}
        </p>
      )}
      {task?.recovery?.reasons.map((reason) => (
        <p className="agent-flow-pending" key={reason}>
          {flowAgentFailureMessage(reason)}
        </p>
      ))}
      {quietControlledSpecialist ? (
        <NodePrimaryButton
          allowWhileBusy
          data-agent-action="open-stage"
          data-agent-primary="open-stage"
          onClick={() => useNodePanelStore.getState().open('stage-studio', shape.id, 'collaboration')}
        >
          {needsHumanAction ? '进入工作台 →' : '进入工作台'}
        </NodePrimaryButton>
      ) : (
        <>
          <NodePrimaryButton
            allowWhileBusy
            data-agent-action={running ? 'stop' : 'primary'}
            data-agent-primary={running ? 'stop' : task?.state === 'blocked' ? 'recheck' : task?.state === 'waiting' ? 'continue' : 'start'}
            disabled={!projectId}
            onClick={() => void act()}
          >
            {running
              ? '停止任务'
              : task?.state === 'waiting'
                ? task.waitKind === 'human'
                  ? decisionPending ? '查看已提交决定' : task.humanGate ? '查看并决定' : '确认并继续'
                  : role === 'specialist' && task.code !== 'FLOW_COMMAND_FACTS_VERIFIED'
                    ? '核对结果'
                    : '继续执行'
                : task?.state === 'blocked'
                  ? '核对结果'
                  : specialist
                    ? '启动任务'
                    : '配置专业 Agent'}
          </NodePrimaryButton>
          {['waiting', 'blocked'].includes(task?.state ?? '') && !running && (
            <NodePrimaryButton variant="secondary" data-agent-action="stop" onClick={() => void stop()}>
              停止任务
            </NodePrimaryButton>
          )}
          {task?.state === 'blocked' && task.recovery?.canRestore && !running && (
            <NodePrimaryButton variant="secondary" onClick={() => void act(true)}>补呈现已提交成果</NodePrimaryButton>
          )}
          {role === 'coordinator' && running && dispatchAction && (
            <NodePrimaryButton
              allowWhileBusy
              variant="secondary"
              data-agent-action="pause"
              disabled={dispatching || !projectId}
              onClick={() => {
                if (!projectId || !task) return
                setError('')
                void controlFlowDispatch(projectId, shape.id, task).then((result) => {
                  if (!result) return
                  if (result.task) recordFlowAgentReceipt(projectId, shape.id, result.task)
                  if (!result.ok) setError(result.message)
                })
              }}
            >
              {dispatching ? '处理中…' : flowDispatchLabel(dispatchAction, task)}
            </NodePrimaryButton>
          )}
          {role === 'specialist' && !decisionPending && !(task?.state === 'waiting' && task.waitKind === 'human' && task.humanGate) && (
            <NodePrimaryButton
              variant="secondary"
              data-agent-action="open-stage"
              onClick={() =>
                useNodePanelStore.getState().open('stage-studio', shape.id, 'collaboration')
              }
            >
              进入工作台
            </NodePrimaryButton>
          )}
        </>
      )}
    </>
  )
}
