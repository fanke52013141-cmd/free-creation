import { useEffect, useRef, useState } from 'react'
import { useEditor } from 'tldraw'
import type { NodeBodyProps } from '../registry'
import type { BuildPreview } from '@shared/agent-flow/builder'
import { useAppStore } from '../../stores/app'
import { NodeIdentity, NodePrimaryButton } from '../../canvas/NodePresentation'
import { ensureCanvasSaved } from '../../canvas/flow-asset-actions'
import { commitFlowBuild } from '../../canvas/flow-build-actions'
import { setFlowBuildPreview } from '../../canvas/flow-build-preview-store'
import { toast } from '../../stores/toast'

const capabilityLabel: Record<string, string> = {
  'text-template@1': '文本模板',
  'image-gen@3': '生图',
  'image-edit@2': '图片编辑',
  'video@7': '视频生成',
  'speech@4': '语音合成',
  'tts@4': '音色克隆'
}

export function FlowBuilderControls({ shape }: Pick<NodeBodyProps, 'shape'>): React.JSX.Element {
  const editor = useEditor(),
    projectId = useAppStore((state) => state.currentProject?.id)
  const [preview, setPreview] = useState<BuildPreview | null>(null)
  const [busy, setBusy] = useState<'commit' | 'discard' | null>(null)
  const [error, setError] = useState('')
  const errorNotice = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (error) errorNotice.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])
  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    // 自适应轮询：无提案/已提交/已丢弃时退避到 5s，预览待决时保持 1s。
    const inspect = (): void => {
      if (!projectId || document.hidden) {
        if (!disposed) timer = setTimeout(inspect, 5000)
        return
      }
      void window.api
        .buildFlowAgent({ projectId, nodeId: shape.id, action: 'inspect' })
        .then((reply) => {
          if (!disposed && reply.ok) {
            setPreview(reply.data)
            setFlowBuildPreview(projectId, shape.id, reply.data)
          }
          if (!disposed)
            timer = setTimeout(inspect, reply.ok && reply.data?.state === 'preview' ? 1000 : 5000)
        })
        .catch(() => {
          if (!disposed) timer = setTimeout(inspect, 5000)
        })
    }
    inspect()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [projectId, shape.id])
  const act = async (action: 'commit' | 'discard'): Promise<void> => {
    if (!projectId || busy) return
    setBusy(action)
    setError('')
    try {
      await ensureCanvasSaved()
      if (action === 'commit' && preview) {
        const result = await commitFlowBuild(editor, preview)
        setPreview(result)
        setFlowBuildPreview(projectId, shape.id, result)
      } else {
        const reply = await window.api.buildFlowAgent({
          projectId,
          nodeId: shape.id,
          action: 'discard',
          requestId: crypto.randomUUID(),
          ...(preview ? { buildId: preview.buildId } : {})
        })
        if (!reply.ok) throw new Error(reply.error.message)
        setPreview(reply.data)
        setFlowBuildPreview(projectId, shape.id, reply.data)
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : '建图未确认，请核对画布'
      setError(reason)
      toast(`${action === 'commit' ? '未提交图变更' : '未取消预览'}：${reason}`, 4500)
    } finally {
      setBusy(null)
    }
  }
  return (
    <>
      <NodeIdentity>
        <p className="agent-flow-pending">
          内置搭建 Agent 已退役：请通过外部 Agent（MCP / CLI）使用 graph.patch.propose 提议建图并在画布确认。
        </p>
        {preview && (
          <>
            <p className="agent-flow-pending">
              {preview.state === 'preview'
                ? '拟创建'
                : preview.state === 'committed'
                  ? '图变更已保存'
                  : '预览已取消'}
              ：{preview.plan.title}
              {' · '}
              {preview.plan.topology === 'parallel-fork'
                ? `${preview.plan.steps.length} 路并行分支`
                : '顺序流程'}
            </p>
            {preview.plan.steps.map((step, i) => (
              <div key={i}>
                <p className="agent-flow-pending">
                  {i + 1}. {step.title} · {capabilityLabel[step.capability] ?? '流程步骤'} ·{' '}
                  {step.mode === 'collaborative' ? '人工确认' : '自主处理'}
                </p>
                <pre className="agent-flow-output" data-node-selectable-text="true">
                  {step.goal}
                  {step.template ? `\n模板：${step.template}` : ''}
                  {step.instruction ? `\n指令：${step.instruction}` : ''}
                  {step.review
                    ? `\n审核标准：${step.review.criteria}\n拒绝策略：${step.review.rejectPolicy === 'rework' ? `最多返工 ${step.review.maxReworks} 次` : '停止流程'}`
                    : ''}
                </pre>
              </div>
            ))}
            <p className="agent-flow-pending">
              {preview.nodes.length} 个节点 · {preview.edges.length} 条数据边
            </p>
          </>
        )}
        {error && (
          <p ref={errorNotice} role="alert" className="agent-flow-pending agent-flow-legacy-error">
            {error}
          </p>
        )}
      </NodeIdentity>
      {preview?.state === 'preview' && (
        <>
          <NodePrimaryButton disabled={busy !== null} onClick={() => void act('commit')}>
            {busy === 'commit' ? '正在提交…' : '提交图变更'}
          </NodePrimaryButton>
          <NodePrimaryButton disabled={busy !== null} onClick={() => void act('discard')}>
            {busy === 'discard' ? '正在取消…' : '取消预览'}
          </NodePrimaryButton>
        </>
      )}
    </>
  )
}
