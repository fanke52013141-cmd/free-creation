import { create } from 'zustand'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import type { FlowAgentView, FlowDispatchControl } from '@shared/agent-flow/desktop-tasks'
import { flowAgentFailureMessage } from '@shared/agent-flow/failure-messages'
import { useFlowFocusStore } from '../stores/flowFocus'
import { useGatewayStore } from '../stores/gateway'
import { runNodeManually } from '../engine/executor'
import { useConfirmStore } from '../stores/confirm'
import { readAdoptionBookmark,writeAdoptionBookmark,clearAdoptionBookmark } from './adoption-receipt'
import { ensureCanvasSaved } from './flow-asset-actions'

type Coordinator = { nodeId: string; title: string }
const useFlowSelection = create<{ choices: Record<string, string> }>(() => ({ choices: {} }))

/** The rail and overview select one coordinator per project/page, not per mounted pane. */
export function selectFlowCoordinator(editor: Editor | null, projectId: string, nodeId: string): void {
  const scope = JSON.stringify([projectId, editor?.getCurrentPageId?.() ?? ''])
  useFlowFocusStore.getState().setFocusedNode(null)
  useFlowSelection.setState(({ choices }) => ({
    choices: { ...Object.fromEntries(Object.entries(choices).filter(([id]) => id !== scope).slice(-31)), [scope]: nodeId }
  }))
}
export function useFlowCoordinator(editor: Editor | null, projectId: string, coordinators: readonly Coordinator[]): {
  coordinator: Coordinator | undefined
  select: (nodeId: string) => void
} {
  const pageId = useValue('flow control page', () => editor?.getCurrentPageId?.() ?? '', [editor])
  const key = JSON.stringify([projectId, pageId])
  const selected = useFlowSelection((s) => s.choices[key])
  const coordinator = coordinators.find((item) => item.nodeId === selected) ?? coordinators.at(0)
  return {
    coordinator,
    select(nodeId: string): void {
      if (coordinator?.nodeId === nodeId || !coordinators.some((item) => item.nodeId === nodeId)) return
      selectFlowCoordinator(editor, projectId, nodeId)
    }
  }
}

const pending = create<{ keys: ReadonlySet<string> }>(() => ({ keys: new Set() }))
const key = (projectId?: string, nodeId?: string | null): string => JSON.stringify([projectId, nodeId])
export function useFlowDispatchBusy(projectId?: string, nodeId?: string | null): boolean {
  const id = key(projectId, nodeId)
  return pending((s) => s.keys.has(id))
}
export interface DispatchObservation {
  taskId: string
  state: FlowAgentView['state']
  waitRevision?: number
  paused?: boolean
  canResumeDispatch?: boolean
}
type DispatchAction = FlowDispatchControl['action'] | 'resume'
export function flowDispatchAction(observed?: DispatchObservation | null): DispatchAction | null {
  if (!observed || observed.waitRevision === undefined || typeof observed.paused !== 'boolean' ||
      !['ready', 'running', 'waiting'].includes(observed.state)) return null
  if (!observed.paused) return 'pause'
  return observed.state === 'waiting' && observed.canResumeDispatch ? 'resume' : 'unpause'
}
export function flowDispatchLabel(action: DispatchAction, observed?: DispatchObservation | null): string {
  if (action === 'pause') return '暂停派发'
  return action === 'unpause' && observed?.state === 'waiting' ? '解除派发暂停' : '恢复派发'
}
export async function controlFlowDispatch(
  projectId: string,
  nodeId: string,
  observed: DispatchObservation,
  resume?: () => Promise<{ ok: boolean; message?: string }>
): Promise<{ ok: boolean; message: string; task?: FlowAgentView } | null> {
  const action = flowDispatchAction(observed)
  const state = observed.state
  if (!action || observed.waitRevision === undefined ||
      (state !== 'ready' && state !== 'running' && state !== 'waiting')) return null
  const id = key(projectId, nodeId)
  if (pending.getState().keys.has(id)) return null
  pending.setState(({ keys }) => ({ keys: new Set([...keys, id]) }))
  try {
    if (action === 'resume' && !resume) return { ok: false, message: '请从流程总览恢复派发。' }
    const result = action === 'resume'
      ? await (async () => {
          const run = await resume!()
          return run.ok ? window.api.inspectFlowAgent({ projectId, nodeId })
            : { ok: false as const, error: { message: run.message ?? '无法恢复派发，请核对流程状态。' } }
        })()
      : await window.api.controlFlowDispatch({
          projectId, nodeId, action, expectedTaskId: observed.taskId,
          expectedState: state, expectedWaitRevision: observed.waitRevision
        })
    if (!result.ok) return { ok: false, message: result.error.message }
    const task = result.data
    if (!task || task.taskId !== observed.taskId || task.paused !== (action === 'pause'))
      return { ok: false, message: '操作结果未确认，请刷新流程总览核对。' }
    if (['blocked', 'failed', 'cancelled'].includes(task.state))
      return { ok: false, task, message: flowAgentFailureMessage(task.code ?? '') }
    return {
      ok: true, task,
      message: action === 'pause'
        ? '已暂停派发；已开始的步骤可继续收尾。'
        : task.state === 'waiting'
          ? '已解除派发暂停；仍需处理当前等待步骤。'
          : '已恢复派发'
    }
  } catch {
    return { ok: false, message: '操作结果未确认，请刷新流程总览核对。' }
  } finally {
    pending.setState(({ keys }) => {
      const remaining = new Set(keys)
      remaining.delete(id)
      return { keys: remaining }
    })
    window.dispatchEvent(new Event('canvas-agent-task-updated'))
  }
}
/** Use the existing node runner (outputs, queue, preflight, and cancellation). Never fall
 * back to start when the wait is gone, or turn a pure dispatch resume into an approval. */
export async function continueObservedFlow(
  editor: Editor,
  projectId: string,
  nodeId: TLShapeId,
  observed: DispatchObservation,
  isCurrent: () => boolean,
  options: {
    dispatchOnly?: true
    material?: string
    materialWaitRevision?: number
    adoption?: { nodeId: string; taskId: string }
  } = {}
): Promise<{ ok: boolean; message?: string }> {
  await ensureCanvasSaved()
  const latest = await window.api.inspectFlowAgent({ projectId, nodeId })
  const adoption = options.adoption
  const validAdoption = latest.ok && latest.data?.code === 'HUMAN_ADOPTION_REQUIRED'
    ? Boolean(adoption && latest.data.children?.some((child) => child.nodeId === adoption.nodeId &&
        child.taskId === adoption.taskId && child.state === 'waiting'))
    : !adoption
  if ((!options.dispatchOnly && !validAdoption) || !isCurrent() || !latest.ok || !latest.data || latest.data.state !== 'waiting' ||
      latest.data.taskId !== observed.taskId || observed.waitRevision === undefined ||
      latest.data.waitRevision !== observed.waitRevision || !editor.getShape(nodeId) ||
      (options.dispatchOnly ? latest.data.paused !== true : latest.data.paused === true) ||
      (options.material !== undefined && (latest.data.code !== 'FLOW_CONTEXT_OVER_BUDGET' ||
        latest.data.waitRevision !== options.materialWaitRevision))) {
    return { ok: false, message: '流程状态已变化，请查看最新进度；未启动新任务。' }
  }
  let adoptionIdentity:{adoptionDigest:string;adoptionEventId:string}|undefined
  if(adoption&&!options.dispatchOnly) {
    const query={projectId,nodeId,expectedTaskId:observed.taskId,expectedWaitRevision:observed.waitRevision}
    const previous=readAdoptionBookmark(projectId,nodeId)
    if(previous) {
      const history=await window.api.readFlowAdoptionReceipt(previous)
      if(!history.ok)return {ok:false,message:'原采用事件尚未核实，请核对原任务；本次不会重复采用。'}
      if(history.data){clearAdoptionBookmark(projectId,nodeId,previous.eventId);return {ok:true,message:'已读取原采用回执'} }
      // Only confirmed absence of the original event permits a new explicit review.
      clearAdoptionBookmark(projectId,nodeId,previous.eventId)
    }
    const checked=await window.api.previewFlowAdoption(query)
    if(!checked.ok||!checked.data||!isCurrent()||checked.data.binding.childTaskId!==adoption.taskId)
      return {ok:false,message:'待采用候选已变化，需重新核对所有版本。'}
    const preview=checked.data
    const confirmed=await useConfirmStore.getState().confirm({
      title:`采用「${preview.binding.childNodeId}」的 ${preview.values.length} 份产出并继续流程`,
      confirmText:'采用并继续',cancelText:'取消',adoptionPreview:preview
    })
    if(!confirmed||!isCurrent())return {ok:false,message:'已取消采用，未继续流程。'}
    const observedAfter=await window.api.previewFlowAdoption(query)
    if(!isCurrent()||!observedAfter.ok||observedAfter.data.digest!==preview.digest)
      return {ok:false,message:'候选或画布已变化，请重新核对。'}
    const eventId=crypto.randomUUID()
    if(!writeAdoptionBookmark({...query,eventId}))return {ok:false,message:'无法记录原事件身份，未提交采用。'}
    adoptionIdentity={adoptionDigest:preview.digest,adoptionEventId:eventId}
  }
  const expected = { taskId: latest.data.taskId, waitRevision: latest.data.waitRevision,...adoptionIdentity,
    ...(options.dispatchOnly ? { dispatchOnly: true as const } : {}) }
  editor.updateShape({ id: nodeId, type: 'node-card', meta: { agentTask: JSON.stringify(latest.data) } })
  const run = await runNodeManually(
    editor, projectId, useGatewayStore.getState().providers, nodeId,
    undefined, undefined, undefined, undefined,
    options.material !== undefined ? { taskId: expected.taskId, waitRevision: expected.waitRevision, text: options.material } : undefined,
    undefined, undefined, expected
  )
  if (run.waiting || run.status === 'done') {
    if(adoptionIdentity)clearAdoptionBookmark(projectId,nodeId,adoptionIdentity.adoptionEventId)
    return { ok: true }
  }
  return { ok: false, message: run.reason ?? '继续未确认，请核对运行状态。' }
}
