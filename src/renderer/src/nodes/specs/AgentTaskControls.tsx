import { useEffect, useState } from 'react'
import { useEditor } from 'tldraw'
import type { NodeBodyProps } from '../registry'
import { NodePrimaryButton } from '../../canvas/NodePresentation'
import { useAppStore } from '../../stores/app'
import { runNodeManually } from '../../engine/executor'
import { ensureCanvasSaved } from '../../canvas/flow-asset-actions'
import type { FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import { projectAgentOutputs } from '@shared/agent-flow/agent-outputs'
import { useNodePanelStore } from '../../stores/nodePanel'
import { useFlowFocusStore } from '../../stores/flowFocus'
import { useResourceQueue } from '../../engine/resource-queue'
import { flowAgentFailureMessage } from '@shared/agent-flow/failure-messages'
import { AgentNodeConfigSchema, getAgentModelBindingStatus } from '@shared/agent-flow/node-contracts'
import { currentPendingDecision } from '../../canvas/resume-human-decision'
import { preflightAgentDecisionModels } from '../../engine/agent-model-preflight'
import { StageStatus } from '../../canvas/AgentWorkbenchSections'
import { agentTaskStatus, frozenAgentConfiguration } from '../../canvas/agent-workbench-view'
import { declaredFlowPiIssues } from '../../canvas/flow-pi-readiness'

type ControlsProps = Pick<NodeBodyProps, 'shape'> & { onConfigLock?: (locked: boolean) => void }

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
  shape,
  onConfigLock
}: ControlsProps & { projectId: string | undefined }): React.JSX.Element {
  const editor = useEditor()
  const [task, setTask] = useState<FlowAgentView | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    if (!projectId || !window.api.inspectFlowAgent) return
    let disposed = false,
      timer: ReturnType<typeof setTimeout>
    let inspectRevision = 0
    const inspect = async (): Promise<void> => {
      const revision = ++inspectRevision
      // 无任务时退避到 5s；有任务时保持 750ms。任务更新另有事件推送兜底。
      let delay = 5000
      if (!document.hidden) {
        try {
          const reply = await window.api.inspectFlowAgent({ projectId, nodeId: shape.id })
          if (!disposed && revision === inspectRevision && reply.ok) {
            setTask(reply.data)
            if (reply.data) delay = 750
          }
        } catch {
          /* The next explicit action reports transport errors. */
        }
      }
      if (!disposed && revision === inspectRevision) timer = setTimeout(() => void inspect(), delay)
    }
    const onTaskUpdate = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ projectId: string; nodeId: string; task: FlowAgentView }>
      ).detail
      if (!disposed && detail?.projectId === projectId && detail.nodeId === shape.id) {
        // 主控完成只认宿主最新读取，旧轮询和迟到事件不能覆盖新一轮的阻塞状态。
        if (detail.task?.state !== 'completed' || !Array.isArray(detail.task.children)) {
          setTask(detail.task)
        }
        // 事件把节点带回活跃态：立即恢复快轮询，不等 5s 退避到期。
        clearTimeout(timer)
        void inspect()
      }
    }
    window.addEventListener('canvas-agent-task-updated', onTaskUpdate)
    void inspect()
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('canvas-agent-task-updated', onTaskUpdate)
    }
  }, [projectId, shape.id])
  const engineBusy = useResourceQueue((state) =>
    state.tasks.some((entry) => entry.key === `${projectId}/${shape.id}`)
  )
  const configFrozen = frozenAgentConfiguration(task) || engineBusy
  useEffect(() => { onConfigLock?.(configFrozen) }, [configFrozen, onConfigLock])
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
  const specialist = role === 'specialist' || role === 'coordinator'
  const decisionPending = currentPendingDecision(task)
  const stop = async (): Promise<void> => {
    if (!projectId) return
    try {
      const result = await window.api.stopFlowAgent({ projectId, nodeId: shape.id })
      if (result.ok) setTask(result.data)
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
          setTask(inspected.data)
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
          {role === 'coordinator' && running && (
            <NodePrimaryButton
              allowWhileBusy
              variant="secondary"
              data-agent-action="pause"
              onClick={() => {
                if (projectId)
                  void window.api
                    .pauseFlowAgent({ projectId, nodeId: shape.id })
                    .then((reply) => {
                      if (!reply.ok) setError(reply.error.message)
                    })
                    .catch(() => setError('暂停未确认，请核对流程状态。'))
              }}
            >
              暂停派发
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
