import { OPTIONAL_BRANCH_WAIT, OPTIONAL_BRANCH_WAIT_MESSAGE } from '@shared/engine/composite-run-contract'
import { useEffect, useState } from 'react'
import type { NodeBodyProps } from '../nodes/registry'
import { readCompositeInstanceManifest } from '@shared/composite/outputs'
import { readCompositeWaiting } from '@shared/composite/instance-binding'
import { readNodeRunRecord, type NodeRunRecord } from '../engine/runRecord'

/** composite.run.get returns the stored execution and steps; arbitrary workflow IDs are not a ledger. */
interface CompositeRunDetail {
  run: {
    id: string
    status: string
    parentRunId: string | null
    errorCode?: string | null
    failurePhase: string | null
    failureNodeId: string | null
    failurePortId: string | null
    failurePublicPortId?: string | null
  }
  steps: Array<{
    stepKey: string
    nodeType: string
    status: string
    reason: string | null
  }>
}

const STEP_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  completed: '完成',
  failed: '失败',
  skipped: '跳过',
  cancelled: '取消'
}

async function readDetail(runId: string): Promise<CompositeRunDetail | null> {
  const result = await window.api.composite.runGet(runId)
  const detail = result.ok ? (result.data as CompositeRunDetail | null) : null
  return detail?.run?.id === runId && Array.isArray(detail.steps) ? detail : null
}

/** Remounted for each run or resume. A reply for an older render can never replace these steps. */
function RunSteps({ runId }: { runId: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [target, setTarget] = useState(runId)
  const [receipt, setReceipt] = useState<{
    id: string
    detail: CompositeRunDetail | null
    parentId: string | null
  }>()
  const loaded = receipt?.id === target ? receipt : undefined
  const detail = loaded?.detail
  useEffect(() => {
    if (!open || loaded) return
    let disposed = false
    void (async () => {
      try {
        const found = await readDetail(target)
        if (disposed) return
        const parentId = found?.run.parentRunId
        // Old snapshots may point to a workflow execution ID that has no composite ledger.
        const parent =
          parentId && parentId !== target && parentId !== runId
            ? await readDetail(parentId).catch(() => null)
            : null
        if (!disposed) setReceipt({ id: target, detail: found, parentId: parent?.run.id ?? null })
      } catch {
        if (!disposed) setReceipt({ id: target, detail: null, parentId: null })
      }
    })()
    return () => {
      disposed = true
    }
  }, [open, target, runId, loaded])
  return (
    <>
      <button
        type="button"
        className="composite-body-steps-toggle"
        aria-expanded={open}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          if (!open && loaded && !loaded.detail) setReceipt(undefined)
          setOpen(!open)
        }}
      >
        {open ? '收起运行步骤' : '查看运行步骤'}
      </button>
      {open && (
        <div className="composite-body-steps">
          {!loaded && (
            <p className="composite-body-meta" role="status">
              加载运行台账…
            </p>
          )}
          {loaded && !detail && (
            <p className="composite-body-meta" role="status">
              暂时无法读取步骤，请收起后重试。
            </p>
          )}
          {detail && (
            <>
              {target !== runId && (
                <button
                  type="button"
                  className="composite-body-steps-parent"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    setTarget(runId)
                  }}
                >
                  返回本次运行
                </button>
              )}
              {loaded.parentId && (
                <button
                  type="button"
                  className="composite-body-steps-parent"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    setTarget(loaded.parentId!)
                  }}
                >
                  ↑ 上层运行 {loaded.parentId.slice(0, 8)}
                </button>
              )}
              {detail.run.failureNodeId || detail.run.failurePublicPortId ? (
                <p className="composite-body-failure-loc">
                  {detail.run.failureNodeId ? `台账定位：${detail.run.failureNodeId}` : '台账定位'}
                  {detail.run.failurePortId ? ` · 端口 ${detail.run.failurePortId}` : ''}
                  {detail.run.failurePublicPortId
                    ? ` · 公开端口 ${detail.run.failurePublicPortId}`
                    : ''}
                  {detail.run.failurePhase ? `（${detail.run.failurePhase}）` : ''}
                </p>
              ) : null}
              {detail.run.status === 'waiting-input' && (
                <p className="composite-body-meta" role="status">
                  {detail.run.errorCode === OPTIONAL_BRANCH_WAIT ? OPTIONAL_BRANCH_WAIT_MESSAGE : '正在等待人工提交，这不是跳过。'}
                </p>
              )}
              <ul className="composite-body-step-list">
                {detail.steps.map((step) => (
                  <li
                    key={step.stepKey}
                    className={`composite-body-step composite-body-step-${step.status}`}
                  >
                    <span className="composite-body-step-name">
                      {step.stepKey}
                      {step.nodeType ? `（${step.nodeType}）` : ''}
                    </span>
                    <span className="composite-body-step-status">
                      {STEP_STATUS_LABEL[step.status] ?? step.status}
                    </span>
                    {step.reason && (
                      <span className="composite-body-step-reason">{step.reason}</span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </>
  )
}

function partialBranch(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const partial = JSON.parse(raw) as { code?: unknown; nodeId?: unknown }
    return partial?.code === 'PARTIAL_BRANCH_FAILURE' && typeof partial.nodeId === 'string'
      ? partial.nodeId
      : null
  } catch {
    return null
  }
}

export function CompositeBody({ shape }: NodeBodyProps): React.JSX.Element {
  const manifest = readCompositeInstanceManifest(shape)
  const nodeRun = readNodeRunRecord(shape.meta?.nodeRun)
  const waiting = readCompositeWaiting(shape.meta)
  const sameExecution =
    !shape.meta?.compositeCanvasRunId || shape.meta.compositeCanvasRunId === nodeRun?.runId
  const compositeRunId =
    sameExecution && typeof shape.meta?.compositeRunId === 'string' ? shape.meta.compositeRunId : ''
  if (!manifest) {
    return (
      <div className="composite-body">
        <p className="composite-body-empty">节点流版本缺失，请从节点流面板重新插入</p>
      </div>
    )
  }

  const failed = nodeRun?.status === 'failed'
  const error = nodeRun?.error as
    | (NonNullable<NodeRunRecord['error']> & {
        failurePublicPortId?: string | null
      })
    | undefined
  const partial = nodeRun?.status === 'success' ? partialBranch(shape.meta?.compositePartial) : null
  return (
    <div className="composite-body">
      <div className="composite-body-head">
        <span className="composite-body-name">{manifest.name}</span>
        <span className="composite-body-version">v{manifest.version}</span>
      </div>
      {manifest.description && <p className="composite-body-desc">{manifest.description}</p>}
      <p className="composite-body-meta">
        {manifest.inputs.length} 个输入 · {manifest.outputs.length} 个输出 ·{' '}
        {manifest.graph.nodes.length} 个内部节点
      </p>
      {shape.meta?.compositeResultStale === true && (
        <p className="composite-body-notice" role="status">
          版本已更新。请运行此节点以生成新版本的输出。
        </p>
      )}
      {waiting && (
        <div className="composite-body-notice" role="status">
          <strong>等待人工 · {waiting.stepKey}</strong>
          <span>通过本地 Agent 接入提交人工结果并继续此次运行，提交需在桌面确认。</span>
          <small>运行 ID：{waiting.runId}</small>
        </div>
      )}
      {partial && (
        <p className="composite-body-notice" role="status">
          部分完成 · 分支 {partial} 未完成，已交付有效输出。
        </p>
      )}
      {failed && (
        <div className="composite-body-failure" role="alert">
          <span className="composite-body-failure-title">
            运行失败{error?.phase ? `（${error.phase} 阶段）` : ''}
          </span>
          {error?.failureNodeId || error?.failurePublicPortId ? (
            <span className="composite-body-failure-loc">
              {error.failureNodeId ? `失败节点：${error.failureNodeId}` : '失败定位'}
              {error.failurePortId ? ` · 端口 ${error.failurePortId}` : ''}
              {error.failurePublicPortId ? ` · 公开端口 ${error.failurePublicPortId}` : ''}
            </span>
          ) : null}
          {error?.reason && <span className="composite-body-failure-reason">{error.reason}</span>}
        </div>
      )}
      {compositeRunId && nodeRun?.status !== 'running' && (
        <RunSteps
          key={`${compositeRunId}:${nodeRun?.runId}:${nodeRun?.finishedAt}`}
          runId={compositeRunId}
        />
      )}
    </div>
  )
}
