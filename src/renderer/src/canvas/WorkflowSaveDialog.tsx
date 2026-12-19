import { useId, useMemo, useRef, useState } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { compositeManifestSchema } from '@shared/composite/manifest'
import { commitFirstComposite, type SaveJournal } from '../composite/first-save'
import { useConfirmStore } from '../stores/confirm'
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
  const journal = useRef<SaveJournal>({})
  const submitting = useRef(false)
  const confirming = useRef(false)
  const [stage, setStage] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const formId = useId()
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
  const resolvedId = capabilityId.trim() || slugify(name) || fallbackId
  const resolvedVersion = version.trim()
  const validId = compositeManifestSchema.shape.capabilityId.safeParse(resolvedId).success
  const validVersion = compositeManifestSchema.shape.version.safeParse(resolvedVersion).success
  const preview = selection && planGraph && buildCompositeManifestFromGraph({
    ...selection,
    selectedNodeIds,
    capabilityId: validId ? resolvedId : fallbackId,
    name: name.trim() || '未命名组合',
    version: validVersion ? resolvedVersion : '1.0',
    executionPolicy: policy,
    inputPlan: defineCompositeInputs(planGraph, choices)
  })

  const chooseKind = (kind: SaveKind): void => {
    if (kind === saveKind) return
    setSaveKind(kind)
    setError('')
    if (kind === 'composite') setSelection(deriveGraph(editor))
  }

  const requestClose = async (): Promise<void> => {
    if (submitting.current || confirming.current) return
    const dirty = Boolean(name || capabilityId || version !== '1.0' || Object.keys(choices).length ||
      JSON.stringify(policy) !== JSON.stringify(compositeEditorPolicyFromManifest(null)))
    if (saveKind === 'composite' && dirty) {
      confirming.current = true
      try {
        if (!(await useConfirmStore.getState().confirm({
          title: '退出节点流保存？',
          message: journal.current.draft
            ? '已写入的草稿会保留，退出不会再次提交。'
            : '退出后，本次表单中的修改将不会保留。',
          cancelText: '继续编辑', confirmText: '退出', danger: true
        }))) return
      } finally {
        confirming.current = false
      }
    }
    onClose()
  }

  const saveComposite = async (): Promise<void> => {
    if (submitting.current) return
    if (!name.trim()) {
      setNameTouched(true)
      nameRef.current?.focus()
      return
    }
    if (!preview?.ok || !validId || !validVersion) return
    const edited = structuredClone(preview.manifest)
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await commitFirstComposite(window.api.composite, edited, journal.current, setStage)
      toast(`已将节点流「${edited.name}」加入节点库`)
      onSaved('composite', edited.name)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (submitting.current) return
    const title = name.trim()
    if (!title) {
      setNameTouched(true)
      nameRef.current?.focus()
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
    submitting.current = true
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
      submitting.current = false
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
  const canPublish = Boolean(validId && validVersion && preview?.ok && preview.manifest.outputs.length)
  const packedCount = preview?.ok ? preview.manifest.graph.nodes.length : undefined
  const scope = saveKind === 'composite' && packedCount !== undefined
    ? `选中 ${nodes.length} 个，封装 ${packedCount} 个节点${nodes.length > packedCount ? `；另 ${nodes.length - packedCount} 个转为外部输入` : ''}`
    : `${nodes.length} 个节点`
  const nameError = nameTouched && !name.trim()

  return (
    <ModalShell
      size={saveKind === 'composite' ? 'l' : 'm'}
      title="保存节点"
      className={saveKind === 'composite' ? 'workflow-save-dialog wf-save-modal' : 'workflow-save-dialog'}
      ariaLabel="保存节点"
      bodyClassName="scrollbar-hidden"
      onClose={() => void requestClose()}
      closeDisabled={busy}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      initialFocusRef={nameRef}
      footerLeft={error
        ? <div className="modal-error wf-save-feedback" role="alert">{error}</div>
        : scope}
      footer={
        saveKind === 'composite' ? (
          <>
            <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={() => void requestClose()}>
              取消
            </button>
            <button
              type="button"
              className={modalBtn('primary')}
              data-testid="wf-save-direct"
              disabled={busy || !canPublish}
              onClick={() => void saveComposite()}
            >
              {busy ? stage || '保存中…' : journal.current.unconfirmed ? '核对并重试' : '保存并加入节点库'}
            </button>
          </>
        ) : (
          <>
            <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={() => void requestClose()}>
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
            disabled={busy}
            aria-invalid={nameError || undefined}
            aria-describedby={nameError ? formId + '-name' : undefined}
            maxLength={100}
            value={name}
            onChange={(event) => {
              setName(event.target.value)
              setError('')
            }}
            placeholder="例如：角色设定到分镜"
          />
          {nameError && <small className="modal-error" id={formId + '-name'}>请填写内容名称</small>}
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
                policy={policy} onPolicy={setPolicy} manifest={preview?.ok ? preview.manifest : undefined}
                outputPreviewBlocked={Boolean(preview && !preview.ok && !preview.issues.some((issue) => issue.path === 'outputs'))}
                disabled={busy} />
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
                    disabled={busy}
                    aria-invalid={!validId || undefined}
                    aria-describedby={!validId ? formId + '-id' : undefined}
                    value={capabilityId}
                    onChange={(event) => {
                      setCapabilityId(event.target.value)
                      setError('')
                    }}
                    placeholder="character-design"
                  />
                  {!validId && <small className="modal-error" id={formId + '-id'}>以字母或数字开头，只能使用字母、数字、点、下划线和短横线，例如 character-design。</small>}
                </label>
                <label className="library-form-field">
                  <span>版本</span>
                  <input
                    maxLength={20}
                    disabled={busy}
                    aria-invalid={!validVersion || undefined}
                    aria-describedby={!validVersion ? formId + '-version' : undefined}
                    value={version}
                    onChange={(event) => { setVersion(event.target.value); setError('') }}
                    placeholder="1.0"
                  />
                  {!validVersion && <small className="modal-error" id={formId + '-version'}>请使用数字主版本和次版本，例如 1.0 或 2.1。</small>}
                </label>
              </div>
            </section>
            {preview?.warnings.map((warning) => <p className="wf-warning" key={warning}>{warning}</p>)}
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
