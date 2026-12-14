import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from 'tldraw'
import type { AssetSubmit, FlowAssetSummary, FlowAssetVersion } from '@shared/agent-flow/assets'
import { newSpanId, newTraceId } from '@shared/observability'
import type { NodeCardShape } from './NodeCardShape'
import { AppSelect } from '../components/AppSelect'
import { ensureCanvasSaved, placeFlowAsset } from './flow-asset-actions'
import { beginAssetPlacement } from './flow-asset-diagnostics'
import './flow-assets.css'

export function FlowAssetPanel({
  editor,
  shape,
  projectId
}: {
  editor: Editor
  shape: NodeCardShape
  projectId: string
}): React.JSX.Element | null {
  const supported = ['text', 'json', 'image', 'audio', 'processor', 'agent'].includes(
    shape.props.nodeType
  )
  const [agentPort, setAgentPort] = useState('out-text')
  const portId =
    shape.props.nodeType === 'agent'
      ? agentPort
      : shape.props.nodeType === 'image'
        ? 'out-image'
        : shape.props.nodeType === 'audio'
          ? 'out-audio'
          : shape.props.nodeType === 'text'
            ? 'out-text'
            : shape.props.nodeType === 'json'
              ? 'out-json'
              : 'out-value'
  const [versions, setVersions] = useState<FlowAssetSummary[]>([])
  const [selected, setSelected] = useState('')
  const [version, setVersion] = useState<FlowAssetVersion | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; reveal: boolean } | null>(null)
  const announceError = (message: string): void => setError({ message, reveal: true })
  const scope = JSON.stringify([projectId, shape.id, portId])
  const ownerRef = useRef<object | null>(null)
  const readRequest = useRef(0)
  const [reading, setReading] = useState(false)
  const submitBusy = useRef(false)
  const pending = useRef(new Map<string, AssetSubmit>())
  useLayoutEffect(() => {
    ownerRef.current = {}
    return () => {
      ownerRef.current = null
      readRequest.current++
    }
  }, [scope])
  const errorNotice = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (error?.reveal) errorNotice.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])
  useEffect(() => {
    if (!supported || !window.api.listFlowAssets) return
    let disposed = false
    void window.api
      .listFlowAssets({ projectId, nodeId: shape.id, portId })
      .then((result) => {
        if (disposed) return
        if (result.ok && result.data) setVersions(result.data)
        else setError((current) => current ?? { message: '读取资产版本失败，请重新打开面板', reveal: false })
      })
      .catch(() => {
        if (!disposed) setError((current) => current ?? { message: '读取资产版本失败，请重新打开面板', reveal: false })
      })
    return () => {
      disposed = true
    }
  }, [projectId, shape.id, portId, supported])
  if (!supported || !window.api.submitFlowAsset) return null

  const submit = async (): Promise<void> => {
    if (submitBusy.current) return
    const owner = ownerRef.current
    const isCurrent = (): boolean => Boolean(owner && owner === ownerRef.current)
    submitBusy.current = true
    setBusy(true)
    setError(null)
    try {
      let submission = pending.current.get(scope)
      if (!submission) {
        await ensureCanvasSaved(projectId)
        if (!isCurrent()) return
        const saved = await window.api.openProject(projectId)
        if (!isCurrent()) return
        if (!saved.ok || !saved.data) throw new Error('无法读取已保存画布')
        const record = (saved.data.tldrawSnapshot as { store?: Record<string, NodeCardShape> })
          ?.store?.[shape.id]
        const current = editor.getShape<NodeCardShape>(shape.id)
        const signature = (node?: NodeCardShape): string =>
          JSON.stringify([node?.props, node?.meta])
        if (!record || !current || signature(record) !== signature(current))
          throw new Error('节点有尚未保存的修改，请重新提交')
        submission = {
          projectId,
          nodeId: shape.id,
          portId,
          submissionId: crypto.randomUUID(),
          expectedGraphVersion: saved.data.meta.graphVersion,
          traceId: newTraceId(),
          spanId: newSpanId()
        }
        pending.current.set(scope, submission)
      }
      if (!isCurrent()) return
      const result = await window.api.submitFlowAsset(submission)
      if (!result.ok || !result.data) {
        pending.current.delete(scope)
        throw new Error(result.ok ? '资产提交失败' : result.error.message)
      }
      pending.current.delete(scope)
      if (!isCurrent()) return
      readRequest.current++
      setReading(false)
      const created = result.data
      setVersion(created)
      setSelected(created.ref.versionId)
      setVersions((previous) => [{ ...created }, ...previous].slice(0, 100))
    } catch (failure) {
      if (isCurrent())
        announceError(
          pending.current.has(scope)
            ? '提交回执未收到。再次点击将核对同一次提交，不会生成重复版本。'
            : failure instanceof Error
              ? failure.message
              : '资产提交失败'
        )
    } finally {
      submitBusy.current = false
      if (isCurrent()) setBusy(false)
    }
  }
  const read = async (versionId: string): Promise<void> => {
    const owner = ownerRef.current
    const request = ++readRequest.current
    const isCurrent = (): boolean => Boolean(owner && owner === ownerRef.current && request === readRequest.current)
    setError(null)
    setSelected(versionId)
    setVersion(null)
    setReading(Boolean(versionId))
    if (!versionId) return
    try {
      const result = await window.api.readFlowAsset({ projectId, versionId })
      if (isCurrent()) {
        if (
          result.ok &&
          result.data?.ref?.versionId === versionId &&
          result.data.ref.sourceNodeId === shape.id &&
          result.data.ref.sourcePortId === portId
        ) setVersion(result.data)
        else announceError('资产版本读取失败')
      }
    } catch {
      if (isCurrent()) announceError('资产版本读取失败')
    } finally {
      if (isCurrent()) setReading(false)
    }
  }
  return (
    <section className="contract-section flow-asset-panel">
      <h4>资产版本</h4>
      {shape.props.nodeType === 'agent' && (
        <AppSelect
          disabled={busy}
          aria-label="Agent 资产输出端口"
          value={agentPort}
          onChange={(event) => {
            setAgentPort(event.target.value)
            setError(null)
            setSelected('')
            setVersion(null)
            setVersions([])
            setReading(false)
            readRequest.current++
          }}
        >
          <option value="out-text">文本资产</option>
          <option value="out-json">JSON 资产</option>
        </AppSelect>
      )}
      <div className="contract-run-actions">
        <button
          type="button"
          disabled={
            busy ||
            (['image', 'audio'].includes(shape.props.nodeType) && Boolean(shape.meta.flowAssetRef))
          }
          onClick={() => void submit()}
        >
          提交当前输出为新版本
        </button>
      </div>
      {error && <p ref={errorNotice} role="alert">{error.message}</p>}
      {versions.length > 0 && (
        <AppSelect
          aria-label="已提交资产版本"
          value={selected}
          disabled={busy}
          onChange={(event) => void read(event.target.value)}
        >
          <option value="">选择版本</option>
          {versions.map((item) => (
            <option key={item.ref.versionId} value={item.ref.versionId}>
              v{item.ordinal} · {new Date(item.createdAt).toLocaleString()}
            </option>
          ))}
        </AppSelect>
      )}
      {reading && <p role="status">正在读取资产版本…</p>}
      {version && (
        <>
          <p>当前查看 v{version.ordinal} · 已固定输出</p>
          <pre>
            {version.value.kind === 'video' ||
            version.value.kind === 'image' ||
            version.value.kind === 'audio'
              ? `${version.value.kind === 'image' ? '图片' : version.value.kind === 'audio' ? '音频' : '视频'}成果已保存，可放到画布预览`
              : version.value.kind === 'json'
                ? JSON.stringify(version.value.data, null, 2)
                : version.value.text}
          </pre>
          <div className="contract-run-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const finish = beginAssetPlacement(projectId, shape.id)
                try {
                  placeFlowAsset(editor, version, shape.id)
                  finish(true)
                } catch {
                  finish(false)
                  announceError('资产未能放到画布，请重试')
                }
              }}
            >
              将此版本放到画布
            </button>
          </div>
        </>
      )}
    </section>
  )
}
