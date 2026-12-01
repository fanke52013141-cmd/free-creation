import { useMemo, useRef, useState } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { toast } from '../stores/toast'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { extractTemplateFromSelection, useWorkflowStore } from '../stores/workflow'
import { deriveGraph } from './graph'
import { buildCompositeManifestFromGraph } from '../composite/build-manifest'
import { defineCompositeInputs, inputPlanGraphFromCanvas } from '@shared/composite/input-plan'
import { CompositeSaveSettings } from '../composite/CompositeSaveSettings'
import type { SaveInputChoices } from '../composite/save-inputs'
import { compositeEditorPolicyFromManifest } from '../composite/editor-policy'
import type { NodeCardShape } from './NodeCardShape'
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
  const [choices, setChoices] = useState<SaveInputChoices>({})
  const [policy, setPolicy] = useState(() => compositeEditorPolicyFromManifest(null))
  const [selection, setSelection] = useState<ReturnType<typeof deriveGraph> | null>(null)
  const [fallbackId] = useState(nextFallbackCapabilityId)
  const draftRevision = useRef<{ id: string; revision: number } | null>(null)
  const nameRef = useRef<HTMLInputElement | null>(null)
  const saveWorkflow = useWorkflowStore((state) => state.save)
  const nodes = useMemo(
    () =>
      nodeIds
        .map((id) => editor.getShape<NodeCardShape>(id))
        .filter((shape): shape is NodeCardShape => shape?.type === 'node-card'),
    [editor, nodeIds]
  )

  const selectedNodeIds = nodes.map((node) => node.id)
  const planGraph = selection && inputPlanGraphFromCanvas({ ...selection, selectedNodeIds })
  const preview = selection && planGraph && buildCompositeManifestFromGraph({
    ...selection,
    selectedNodeIds,
    capabilityId: capabilityId.trim() || slugify(name) || fallbackId,
    name: name.trim() || '未命名组合',
    version: version.trim() || '1.0',
    executionPolicy: policy,
    inputPlan: defineCompositeInputs(planGraph, choices)
  })

  const chooseKind = (kind: SaveKind): void => {
    if (kind === saveKind) return
    setSaveKind(kind)
    setError('')
    if (kind === 'composite') setSelection(deriveGraph(editor))
  }

  const saveComposite = async (): Promise<void> => {
    const title = name.trim()
    if (!title) {
      setError('请填写内容名称')
      return
    }
    if (!preview?.ok) return
    const edited = preview.manifest
    setBusy(true)
    setError('')
    try {
      const validated = await window.api.composite.validate({ manifest: edited })
      if (!validated.ok) throw new Error(validated.error.message)
      if (!validated.data.ok) {
        throw new Error(
          validated.data.issues
            .map((issue) => issue.message)
            .join('；')
        )
      }
      const draft = await window.api.composite.draftSave({
        manifest: edited,
        expectedRevision: draftRevision.current?.id === edited.capabilityId ? draftRevision.current.revision : 0
      })
      if (!draft.ok) throw new Error(draft.error.message)
      draftRevision.current = { id: edited.capabilityId, revision: draft.data.revision }
      const published = await window.api.composite.publish({ manifest: edited, expectedRevision: draft.data.revision })
      if (!published.ok) throw new Error(`节点流暂未发布，修改已保存为草稿。${published.error.message}`)
      toast(`已保存节点流「${edited.name}」`)
      onSaved('composite', edited.name)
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
    { id: 'composite', label: '节点流', disabled: nodes.length < 1 }
  ]
  const canPublish = Boolean(preview?.ok && preview.manifest.outputs.length)

  return (
    <ModalShell
      size={saveKind === 'composite' ? 'l' : 'm'}
      title="保存节点"
      className={saveKind === 'composite' ? 'workflow-save-dialog wf-save-modal' : 'workflow-save-dialog'}
      ariaLabel="保存节点"
      bodyClassName="scrollbar-hidden"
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
              className={modalBtn('primary')}
              data-testid="wf-save-direct"
              disabled={busy || !canPublish}
              onClick={() => void saveComposite()}
            >
              {busy ? '保存中…' : '保存节点流'}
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
            saveKind !== 'composite' &&
            !busy &&
            event.target instanceof HTMLInputElement &&
            event.target === nameRef.current &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault()
            void save()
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
            {planGraph && (
              <CompositeSaveSettings graph={planGraph} choices={choices} onChoices={setChoices}
                policy={policy} onPolicy={setPolicy} manifest={preview?.ok ? preview.manifest : undefined} disabled={busy} />
            )}
            {preview && !preview.ok && (
              <div className="modal-error" role="alert">{preview.issues.map((issue) => issue.message).join('；')}</div>
            )}
            <section className="wf-save-section" aria-label="版本与标识">
              <h3>版本与标识</h3>
              <div className="wf-advanced-body">
                <label className="library-form-field">
                  <span>节点流 ID（留空由名称生成）</span>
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
            </section>
            {preview?.warnings.map((warning) => <p className="wf-warning" key={warning}>{warning}</p>)}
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
