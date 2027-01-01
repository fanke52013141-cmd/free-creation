import { usePlanFeature } from './use-plan-feature'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import {resolveFlowNodeDimensions,flowNodeCapabilityRef} from '@shared/agent-flow/flow-graph'
import type { FlowGraphPreview } from '@shared/agent-flow/flow-graph-compiler'
import type {
  CompositeResolutionMap,
  GraphPatchOp,
  MediaResolutionMap
} from '@shared/agent-access/graph-ops'
import {
  getGraphPatchDeletionImpact,
  graphPatchSummaryText,
  type GraphPatchPreviewSummary
} from '@shared/agent-access/graph-patch-impact'
import type { NodeCardShape } from './NodeCardShape'
import { deriveGraph } from './graph'
import { commitFlowGraph, flowPreviewResponseError, StaleFlowPreviewError } from './flow-build-actions'
import {
  clearFlowGraphPreview,
  setFlowBuildPreview,
  setFlowGraphPreview,
  type FlowBuildPreviewLike
} from './flow-build-preview-store'
import { planGraphPatch } from './graph-patch'
import { applyFlowLayout } from './flow-layout-apply'
import { markUndoPoint } from './history'
import { ensureCanvasSaved } from './flow-asset-actions'
import { useGatewayStore } from '../stores/gateway'
import './flow-graph-preview-panel.css'

type PatchPreviewEntry = FlowBuildPreviewLike & {
  previewKind: 'patch'
  name: string
  autoLayout: boolean
  summary: GraphPatchPreviewSummary
  ops?: GraphPatchOp[]
}

type UnifiedPreview = FlowGraphPreview | PatchPreviewEntry

function isPatchPreview(preview: UnifiedPreview): preview is PatchPreviewEntry {
  return (preview as PatchPreviewEntry).previewKind === 'patch'
}

const clip = (text: string): string => text.length > 120 ? `${text.slice(0, 120)}…` : text

function PatchChanges({ preview, editor }: { preview: PatchPreviewEntry; editor: Editor }): JSX.Element | null {
  const updates = (preview.ops ?? []).flatMap((op, order) => {
    if (op.action !== 'node.update') return []
    const before = editor.getShape<NodeCardShape>(op.nodeId as TLShapeId)
    const fields = [
      ...(op.title === undefined ? [] : [{ name: '标题', before: before?.props.title, after: op.title }]),
      ...(op.text === undefined ? [] : [{ name: '正文', before: before?.props.text, after: op.text }]),
      ...(op.x === undefined && op.y === undefined ? [] : [{
        name: '位置',
        before: before ? `${Math.round(before.x)}, ${Math.round(before.y)}` : undefined,
        after: `${op.x ?? Math.round(before?.x ?? 0)}, ${op.y ?? Math.round(before?.y ?? 0)}`
      }]),
      ...(op.w === undefined && op.h === undefined ? [] : [{
        name: '大小', before: before ? `${before.props.w} × ${before.props.h}` : undefined,
        after: `${op.w ?? before?.props.w ?? '?'} × ${op.h ?? before?.props.h ?? '?'}`
      }]),
      ...(op.config && Object.keys(op.config).length ? [{
        name: '设置项', after: Object.keys(op.config).slice(0, 8).join('、')
      }] : []),
      ...(op.media ? [{ name: '素材', after: '替换为本项目已登记素材' }] : []),
      ...(op.order ? [{ name: '层级', after: op.order === 'front' ? '置顶' : '置底' }] : [])
    ]
    return fields.length ? [{ order, fields, title: before?.props.title || op.nodeId }] : []
  })
  const removedNodes = preview.deletionImpact?.nodes ?? []
  const removedEdges = preview.deletionImpact?.edges ?? []
  if (!updates.length && !removedNodes.length && !removedEdges.length) return null
  return (
    <details className="flow-graph-preview-diff-details">
      <summary>查看变更对象</summary>
      {preview.summary.timelineMarkers?.map((label, i) => <div key={`marker-${i}`}>{label}</div>)}
      {removedNodes.map((item) => <div key={item.id}>拟删除节点：{item.label}</div>)}
      {removedEdges.map((item) => <div key={item.id}>拟删除连线：{item.label}</div>)}
      {updates.map(({ order, fields, title }) => (
        <div className="flow-graph-preview-fields" key={order}>
          <strong>修改：{clip(title)}</strong>
          {fields.map((field) => (
            <div key={field.name}>
              {field.name}：{'before' in field ? `${clip(field.before ?? '—') || '（空）'} → ` : ''}
              {clip(field.after) || '（空）'}
            </div>
          ))}
        </div>
      ))}
    </details>
  )
}

/**
 * 项目级「外部建图预览」面板（同时支持 FlowGraph 预览与方案 A 全 34 节点 graph.patch.propose 幽灵预览）。
 * 外部 Agent 提议建图后，这里列出待确认预览并复用幽灵预览层显示节点/边，
 * 人明确「确认落画布」才经渲染器权威应用；外部不能绕过确认。无待确认预览时不渲染。
 */
export function FlowGraphPreviewPanel({
  editor,
  projectId
}: {
  editor: Editor
  projectId: string
}): JSX.Element | null {
  const [previews, setPreviews] = useState<UnifiedPreview[]>([])
  const planEnabled=usePlanFeature(projectId,previews.some(p=>!isPatchPreview(p)&&p.state==='preview'&&Boolean(p.planRevision)))
  const [busy, setBusy] = useState<{ id: string; action: 'confirm' | 'discard' } | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [stale, setStale] = useState<Record<string, string>>({})
  const inFlight = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const previewsRef = useRef(previews)
  useEffect(() => {
    previewsRef.current = previews
  }, [previews])

  const refresh = useCallback(async (): Promise<void> => {
    const reply = await window.api.graphFlowAgent({ action: 'list', projectId })
    if (!reply.ok) return
    let liveGraph: ReturnType<typeof deriveGraph> | undefined
    const list = ((reply.data as UnifiedPreview[] | null) ?? []).filter(
      (preview) => preview.projectId === projectId
    ).map((preview) => {
      if (!isPatchPreview(preview) || preview.deletionImpact || preview.state !== 'preview' ||
        !preview.ops?.some((op) => op.action === 'node.delete' || op.action === 'edge.delete')) return preview
      // Old persisted previews predate impact data. This is presentation only; main
      // rechecks the project revision before allowing any patch to be applied.
      liveGraph ??= deriveGraph(editor)
      return { ...preview, deletionImpact: getGraphPatchDeletionImpact(liveGraph, preview.ops) }
    })
    // 无变化时保持同一引用，避免空轮询触发无谓重渲染（干扰画布键盘焦点时序）。
    setPreviews((prev) =>
      prev.length === list.length &&
      prev.every(
        (preview, index) =>
          preview.buildId === list[index].buildId &&
          preview.state === list[index].state &&
          preview.semanticRevision === list[index].semanticRevision
      )
        ? prev
        : list
    )
    for (const preview of list) {
      if (preview.state === 'preview') {
        if (isPatchPreview(preview)) setFlowBuildPreview(projectId, preview.nodeId, preview)
        else setFlowGraphPreview(projectId, preview)
      } else {
        clearFlowGraphPreview(projectId, preview.nodeId)
      }
    }
  }, [editor, projectId])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const tick = async (): Promise<void> => {
      if (stopped) return
      if (!document.hidden) await refresh().catch(() => {})
      if (stopped) return
      const pending = previewsRef.current.some((preview) => preview.state === 'preview')
      timer = setTimeout(tick, pending ? 1500 : 5000)
    }
    const onPlan = (): void => { if (!stopped) void refresh().catch(() => {}) }
    window.addEventListener('flow-plan-preview-updated',onPlan)
    void tick()
    return () => {
      window.removeEventListener('flow-plan-preview-updated',onPlan)
      stopped = true
      clearTimeout(timer)
    }
  }, [refresh])

  const begin = (id: string, action: 'confirm' | 'discard'): boolean => {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy({ id, action })
    setErrors((prior) => ({ ...prior, [id]: '' }))
    return true
  }
  const finish = (): void => {
    inFlight.current = false
    setBusy(null)
  }
  const report = (id: string, cause: unknown): void => {
    setErrors((prior) => ({
      ...prior,
      [id]: cause instanceof Error ? cause.message : '操作未确认，请核对这条预览后重试。'
    }))
    requestAnimationFrame(() => panelRef.current
      ?.querySelector<HTMLElement>(`[data-preview-error-id="${CSS.escape(id)}"]`)
      ?.scrollIntoView?.({ block: 'nearest' }))
  }

  const isStalePreview = (preview: UnifiedPreview): boolean =>
    Object.prototype.hasOwnProperty.call(stale, preview.buildId) && stale[preview.buildId] === preview.semanticRevision

  const confirm = async (preview: UnifiedPreview): Promise<void> => {
    if ((!isPatchPreview(preview) && preview.planRevision && !planEnabled) || isStalePreview(preview) || !begin(preview.buildId, 'confirm')) return
    try {
      if (isPatchPreview(preview)) {
        await ensureCanvasSaved(projectId)
        const prepared = await window.api.graphFlowAgent({
          action: 'prepare-patch',
          projectId,
          buildId: preview.buildId
        })
        if (!prepared.ok || !prepared.data) {
          throw prepared.ok ? new StaleFlowPreviewError('预览数据已失效') : flowPreviewResponseError(prepared.error)
        }
        const payload = prepared.data as unknown as {
          preview: { ops: GraphPatchOp[]; autoLayout: boolean }
          mediaResolutions?: MediaResolutionMap
          compositeResolutions?: CompositeResolutionMap
        }
        const bindings = useGatewayStore.getState().modelBindings
        const planned = planGraphPatch(
          editor,
          payload.preview.ops,
          bindings,
          payload.mediaResolutions,
          payload.compositeResolutions
        )
        if (!planned.ok) {
          throw new Error(
            `画布变更校验失败：${planned.issue.code}${planned.issue.detail ? `（${planned.issue.detail}）` : ''}`
          )
        }
        markUndoPoint(editor, 'external-graph-patch-preview-commit')
        planned.plan.apply(editor)
        if (payload.preview.autoLayout) {
          applyFlowLayout(editor, 'auto')
        }
        await ensureCanvasSaved(projectId)
        const receipt = await window.api.graphFlowAgent({
          action: 'mark-patch-committed',
          projectId,
          buildId: preview.buildId
        })
        if (!receipt.ok) throw new Error('画布已保存，但提案回执未确认。请核对画布，不要重复提交。')
      } else {
        await commitFlowGraph(editor, preview)
      }
      clearFlowGraphPreview(projectId, preview.nodeId)
      await refresh()
    } catch (cause) {
      if (cause instanceof StaleFlowPreviewError) {
        setStale((prior) => ({ ...prior, [preview.buildId]: preview.semanticRevision }))
        report(preview.buildId, new Error('此提案已失效。请取消后让发起方重新提交。'))
      } else report(preview.buildId, cause)
    } finally {
      finish()
    }
  }
  const discard = async (preview: UnifiedPreview): Promise<void> => {
    if (!begin(preview.buildId, 'discard')) return
    try {
      const reply = await window.api.graphFlowAgent({
        action: 'discard',
        projectId,
        buildId: preview.buildId
      })
      if (!reply.ok) throw new Error(reply.error.message)
      clearFlowGraphPreview(projectId, preview.nodeId)
      await refresh()
    } catch (cause) {
      report(preview.buildId, cause)
    } finally {
      finish()
    }
  }

  const pending = previews.filter((preview) => preview.state === 'preview')
  if (pending.length === 0) return null
  return (
    <div className="flow-graph-preview-panel" ref={panelRef}>
      <div className="flow-graph-preview-panel-title">外部建图预览（{pending.length}）</div>
      {pending.map((preview, index) => {
        const title = isPatchPreview(preview) ? preview.name : preview.graph.name
        const metaText = isPatchPreview(preview)
          ? graphPatchSummaryText({
              ...preview.summary,
              edgeDeleted: Math.max(preview.summary.edgeDeleted, preview.deletionImpact?.edges.length ?? 0)
            })
          : `新增 ${preview.nodes.length} 个节点 · 新增 ${preview.edges.length} 条数据连线`
        const isStale = isStalePreview(preview)
        const confirming = busy?.id === preview.buildId && busy.action === 'confirm'
        const discarding = busy?.id === preview.buildId && busy.action === 'discard'
        const deletion = isPatchPreview(preview) && (preview.summary.nodeDeleted > 0 ||
          preview.summary.edgeDeleted > 0 || Boolean(preview.deletionImpact?.edges.length))
        return (
          <div className="flow-graph-preview-panel-item" key={preview.buildId} data-plan-revision={!isPatchPreview(preview) ? preview.planRevision?.revision : undefined} aria-busy={confirming || discarding}>
            <div className="flow-graph-preview-panel-item-head">
              {pending.length > 1 && <span>提案 {index + 1} / {pending.length}</span>}
              <strong title={title} tabIndex={title.length > 24 ? 0 : undefined}>{title}</strong>
              <span className={deletion ? 'is-destructive' : undefined}>{metaText}</span>
            </div>
            {!isPatchPreview(preview) && preview.planRevision && <details>
              <summary>查看方案 v{preview.planRevision.revision} 的阶段、输入与参与方式</summary>
              <ol>{preview.graph.nodes.filter(n=>!n.toolOf).map(n=>{
                const role=resolveFlowNodeDimensions(n)
                const fields=[...new Set(n.scopedInputs?.selectors.map(x=>x.sourceStageKey+':'+x.sourcePortId+'.'+x.path)??[])]
                return <li key={n.nodeId}><strong>{n.title}</strong> · {role.executor==='human'?'人工':role.executor==='mixed'?'人机协作':n.kind==='capability'?'工具':'AI'} · {role.decider==='human'?'等人确认':role.decider==='ai-review'?'AI 审核':'无需采用确认'}
                  <div>输入：{fields.join('、')||'运行时由人提供'}</div>
                  <div>交付：{n.completion} · {role.executor==='human'||flowNodeCapabilityRef(n)?.id==='text-pass'?'无模型费用':'运行成本待确认'}</div>
                </li>
              })}</ol>
            </details>}
            {isPatchPreview(preview) && <PatchChanges preview={preview} editor={editor} />}
            {errors[preview.buildId] && <div className="flow-graph-preview-panel-error" role="alert" data-preview-error-id={preview.buildId}>{errors[preview.buildId]}</div>}
            <div className="flow-graph-preview-panel-actions">
              <button
                type="button"
                className="flow-graph-preview-confirm"
                disabled={busy !== null || isStale || (!isPatchPreview(preview) && Boolean(preview.planRevision) && !planEnabled)}
                onClick={() => void confirm(preview)}
              >
                {confirming ? '提交中…' : isStale ? '提案已失效' : '确认落画布'}
              </button>
              <button
                type="button"
                className="flow-graph-preview-discard"
                disabled={busy !== null}
                onClick={() => void discard(preview)}
              >
                {discarding ? '取消中…' : '取消'}
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
