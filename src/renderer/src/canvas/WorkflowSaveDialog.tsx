import { useMemo, useRef, useState } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { toast } from '../stores/toast'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { extractTemplateFromSelection, useWorkflowStore } from '../stores/workflow'
import { deriveGraph } from './graph'
import { buildCompositeManifestFromGraph } from '../composite/build-manifest'
import type { CompositeManifest } from '@shared/composite/manifest'
import { COMPOSITE_PORT_TYPE_LABELS } from '@shared/composite/input-plan'
import type { CompositeCapabilitySummary } from '@shared/composite/types'
import type { NodeCardShape } from './NodeCardShape'
import { useCanvasEditRequestStore } from '../stores/canvas-edit-request'
import { useAppStore } from '../stores/app'
import '../library/library.css'
import './workflow-save-inputs.css'

interface Props {
  editor: Editor
  nodeIds: TLShapeId[]
  onClose: () => void
  onSaved: (kind: 'template' | 'resource' | 'composite', name?: string) => void
}

type SaveKind = 'template' | 'resource' | 'composite'

interface CompositePreview {
  manifest: CompositeManifest
  warnings: string[]
  buildError: string | null
}

/**
 * 保存节点弹窗（IA v3，2026-11-30：保存与设计接口分离）。
 *
 * 弹窗只负责「命名 + 选择保存方式」：组合节点模式下展示系统按推荐默认生成的
 * 只读接口摘要，不再承载任何接口编辑；剥离源卡、公开端口、改名、必填、基数、
 * 默认值等操作统一收口到全屏编辑器 CompositeCanvasEditor。
 * 两个出口：「直接保存」（默认推荐，一步发布）与「保存并去编辑接口」
 * （发布后经 canvas-edit-request store 打开全屏编辑器）。
 */
export function WorkflowSaveDialog({
  editor,
  nodeIds,
  onClose,
  onSaved
}: Props): React.JSX.Element {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saveKind, setSaveKind] = useState<SaveKind>('template')
  const [capabilityId, setCapabilityId] = useState('')
  const [version, setVersion] = useState('1.0')
  const [preview, setPreview] = useState<CompositePreview | null>(null)
  const nameRef = useRef<HTMLInputElement | null>(null)
  const saveWorkflow = useWorkflowStore((state) => state.save)
  const requestEdit = useCanvasEditRequestStore((state) => state.requestEdit)
  const nodes = useMemo(
    () =>
      nodeIds
        .map((id) => editor.getShape<NodeCardShape>(id))
        .filter((shape): shape is NodeCardShape => shape?.type === 'node-card'),
    [editor, nodeIds]
  )

  // 进入组合模式：按推荐默认构建一次（不传 inputPlan，构建器内部走默认决策）。
  const enterComposite = (): void => {
    const graph = deriveGraph(editor)
    const selectedNodeIds = nodes.map((node) => node.id)
    const built = buildCompositeManifestFromGraph({
      capabilityId: capabilityId.trim() || slugify(name) || nextFallbackCapabilityId(),
      name: name.trim() || '未命名组合',
      version: version.trim() || '1.0',
      nodes: graph.nodes,
      edges: graph.edges,
      selectedNodeIds
    })
    setPreview(
      built.ok
        ? { manifest: built.manifest, warnings: built.warnings, buildError: null }
        : {
            manifest: {} as CompositeManifest,
            warnings: built.warnings,
            buildError: built.issues.map((issue) => `${issue.path}: ${issue.message}`).join('；')
          }
    )
  }

  const chooseKind = (kind: SaveKind): void => {
    if (kind === saveKind) return
    setSaveKind(kind)
    setError('')
    if (kind === 'composite') enterComposite()
  }

  const publishComposite = async (openEditorAfter: boolean): Promise<void> => {
    const title = name.trim()
    if (!title) {
      setError('请填写内容名称')
      return
    }
    if (!preview || preview.buildError) {
      setError(preview?.buildError ?? '组合边界尚未构建，请先检查选区')
      return
    }
    const edited: CompositeManifest = {
      ...preview.manifest,
      capabilityId: capabilityId.trim() || slugify(title) || nextFallbackCapabilityId(),
      name: title,
      version: version.trim() || '1.0'
    }
    setBusy(true)
    setError('')
    try {
      const validated = await window.api.composite.validate({ manifest: edited })
      if (!validated.ok) throw new Error(validated.error.message)
      if (!validated.data.ok) {
        throw new Error(
          validated.data.issues
            .map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`)
            .join('；')
        )
      }
      const draft = await window.api.composite.draftSave({ manifest: edited })
      if (!draft.ok) throw new Error(draft.error.message)
      const published = await window.api.composite.publish({
        manifest: edited,
        expectedRevision: draft.data.revision
      })
      if (!published.ok) throw new Error(published.error.message)
      if (openEditorAfter) {
        const summary: CompositeCapabilitySummary = {
          id: edited.capabilityId,
          name: edited.name,
          description: edited.description ?? '',
          tags: edited.tags ?? [],
          latestVersion: edited.version,
          archived: false,
          createdAt: currentTimestamp(),
          updatedAt: currentTimestamp()
        }
        requestEdit(summary)
      }
      toast(
        openEditorAfter
          ? `已保存组合节点「${title}」，正在打开接口编辑器`
          : `已保存组合节点「${title}」`
      )
      onSaved('composite', title)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    const title = name.trim()
    if (!title) {
      setError('请填写内容名称')
      return
    }
    if (nodes.length === 0) {
      setError('请至少选择一个节点')
      return
    }
    const positions = new Map(nodes.map((node, index) => [node.id, index]))
    const edges: { fromIdx: number; toIdx: number; fromPort?: string; toPort?: string }[] = []
    for (const shape of editor.getCurrentPageShapes()) {
      if (shape.type !== 'arrow') continue
      const bindings = editor.getBindingsFromShape(shape.id, 'arrow')
      const start = bindings.find((binding) => binding.props.terminal === 'start')
      const end = bindings.find((binding) => binding.props.terminal === 'end')
      const fromIdx = start ? positions.get(start.toId) : undefined
      const toIdx = end ? positions.get(end.toId) : undefined
      if (fromIdx === undefined || toIdx === undefined) continue
      edges.push({
        fromIdx,
        toIdx,
        fromPort: typeof shape.meta.fromPort === 'string' ? shape.meta.fromPort : undefined,
        toPort: typeof shape.meta.toPort === 'string' ? shape.meta.toPort : undefined
      })
    }
    setBusy(true)
    setError('')
    try {
      if (saveKind === 'resource') {
        const projectId = useAppStore.getState().currentProject?.id
        if (!projectId) throw new Error('请在项目画布中保存素材')
        const result = await window.api.captureLibraryNodes({
          projectId,
          title,
          nodes: nodes.map((node) => ({
            nodeId: node.id,
            nodeType: node.props.nodeType,
            title: node.props.title,
            text: node.props.text,
            mediaId: node.props.mediaId || undefined,
            mediaMime: node.props.mediaMime || undefined
          }))
        })
        if (!result.ok) throw new Error(result.error.message)
      } else {
        await saveWorkflow(title, extractTemplateFromSelection(nodes, edges))
      }
      const kindLabel = saveKind === 'resource' ? '素材资源' : '流程模板'
      toast(`已保存${kindLabel}「${title}」`)
      onSaved(saveKind, title)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const resourceEnabled = nodes.every(
    (node) =>
      node.props.nodeType === 'text' ||
      (['image', 'audio', 'video', 'video-asset'].includes(node.props.nodeType) &&
        Boolean(node.props.mediaId))
  )
  const kindOptions: { id: SaveKind; label: string; disabled: boolean }[] = [
    { id: 'template', label: '流程模板', disabled: false },
    { id: 'resource', label: '素材资源', disabled: !resourceEnabled },
    { id: 'composite', label: '组合节点', disabled: nodes.length < 1 }
  ]
  const canPublish = Boolean(preview && !preview.buildError && preview.manifest.outputs?.length)

  return (
    <ModalShell
      size="m"
      title="保存节点"
      className="workflow-save-dialog"
      ariaLabel="保存节点"
      onClose={() => !busy && onClose()}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      initialFocusRef={nameRef}
      footerLeft={`${nodes.length} 个节点`}
      footer={
        saveKind === 'composite' ? (
          <>
            <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className={modalBtn('secondary')}
              data-testid="wf-save-edit"
              disabled={busy || !canPublish}
              onClick={() => void publishComposite(true)}
            >
              {busy ? '保存中…' : '保存并去编辑接口'}
            </button>
            <button
              type="button"
              className={modalBtn('primary')}
              data-testid="wf-save-direct"
              disabled={busy || !canPublish}
              onClick={() => void publishComposite(false)}
            >
              直接保存
            </button>
          </>
        ) : (
          <>
            <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className={modalBtn('primary')}
              disabled={busy}
              onClick={() => void save()}
            >
              {busy
                ? '保存中…'
                : saveKind === 'resource'
                  ? '保存素材资源'
                  : '保存流程模板'}
            </button>
          </>
        )
      }
    >
      <div
        onKeyDown={(event) => {
          event.stopPropagation()
          if (
            event.key === 'Enter' &&
            !busy &&
            event.target instanceof HTMLInputElement &&
            event.target.type === 'text' &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault()
            if (saveKind === 'composite') void publishComposite(false)
            else void save()
          }
        }}
      >
        <label className="library-form-field">
          <span>名称</span>
          <input
            ref={nameRef}
            maxLength={100}
            value={name}
            onChange={(event) => {
              setName(event.target.value)
              setError('')
            }}
            placeholder="例如：角色设定到分镜"
          />
        </label>

        <div className="wf-kind" role="radiogroup" aria-label="保存方式">
          {kindOptions.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              data-testid={`wf-kind-${option.id}`}
              className={saveKind === option.id ? 'is-active' : ''}
              aria-checked={saveKind === option.id}
              disabled={busy || option.disabled}
              onClick={() => chooseKind(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {saveKind === 'composite' && (
          <div className="wf-composite">
            <details className="wf-advanced">
              <summary>高级设置（组合 ID、版本）</summary>
              <div className="wf-advanced-body">
                <label className="library-form-field">
                  <span>组合 ID（留空由名称生成）</span>
                  <input
                    maxLength={80}
                    value={capabilityId}
                    onChange={(event) => {
                      setCapabilityId(event.target.value)
                      setError('')
                    }}
                    placeholder="character-design"
                  />
                </label>
                <label className="library-form-field">
                  <span>版本</span>
                  <input
                    maxLength={20}
                    value={version}
                    onChange={(event) => setVersion(event.target.value)}
                    placeholder="1.0"
                  />
                </label>
              </div>
            </details>

            {preview?.buildError && (
              <div className="modal-error" role="alert" style={{ marginTop: 12 }}>
                {preview.buildError}
              </div>
            )}

            {preview && !preview.buildError && (
              <section className="wf-readonly" aria-label="接口摘要" data-testid="wf-readonly">
                <p className="wf-readonly-hint">
                  接口按推荐默认生成，只读展示；需要调整请点「保存并去编辑接口」。
                </p>
                <div className="wf-ro-line">
                  <span className="wf-ro-label">内部节点</span>
                  <span className="wf-ro-value">{preview.manifest.graph.nodes.length} 个</span>
                </div>
                <div className="wf-ro-group">
                  <h4>
                    使用时需要提供
                    <span className="wf-count">{preview.manifest.inputs.length}</span>
                  </h4>
                  {preview.manifest.inputs.length === 0 && (
                    <p className="wf-ro-empty">无，可直接运行</p>
                  )}
                  {preview.manifest.inputs.map((input) => (
                    <div className="wf-ro-line" key={input.id} data-testid={`wf-ro-input-${input.id}`}>
                      <span className="wf-ro-title">{input.label}</span>
                      <span className="wf-type-badge">
                        {COMPOSITE_PORT_TYPE_LABELS[input.type]}
                      </span>
                      <span className="wf-ro-state">{input.required ? '必填' : '可选'}</span>
                    </div>
                  ))}
                </div>
                <div className="wf-ro-group">
                  <h4>
                    会产出
                    <span className="wf-count">{preview.manifest.outputs.length}</span>
                  </h4>
                  {preview.manifest.outputs.map((output) => (
                    <div className="wf-ro-line" key={output.id} data-testid={`wf-ro-output-${output.id}`}>
                      <span className="wf-ro-title">{output.label}</span>
                      <span className="wf-type-badge">
                        {COMPOSITE_PORT_TYPE_LABELS[output.type]}
                      </span>
                    </div>
                  ))}
                </div>
                {preview.warnings.map((warning) => (
                  <p className="wf-warning" key={warning}>
                    {warning}
                  </p>
                ))}
              </section>
            )}
          </div>
        )}
        {error && (
          <div className="modal-error" role="alert" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}
      </div>
    </ModalShell>
  )
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

let fallbackCapabilitySeq = 0
function nextFallbackCapabilityId(): string {
  fallbackCapabilitySeq += 1
  return `composite-${Date.now()}-${fallbackCapabilitySeq}`
}

function currentTimestamp(): number {
  return Date.now()
}
