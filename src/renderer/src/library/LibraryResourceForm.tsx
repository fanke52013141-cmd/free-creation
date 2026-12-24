import { isEditionNodeTypeAllowed } from '@shared/edition'
import { AppSelect } from '../components/AppSelect'
import { editionAcceptsDroppedFile } from '../canvas/edition-media'
import { categoryAvailableForNewResource } from './library-edition-availability'
import { useLayoutEffect, useRef, useState } from 'react'
// 先加载库级基础样式，再加载本表单的局部视觉层，保证同权重规则以局部样式收口。
import './library.css'
import './library-forms.css'
import { acceptsValue, type LibraryCategory, type LibraryNodeSlot } from '@shared/library/blueprint'
import { LIBRARY_NODE_ADAPTERS } from '@shared/library/blueprint'
import type {
  CreateLibraryResourceInput,
  LibraryResourceDetail,
  LibraryValueType,
  PublishLibraryRevisionInput
} from '@shared/library/types'
import { Icon } from '../components/Icon'
import { ModalShell } from '../components/ModalShell'
import { useConfirmStore } from '../stores/confirm'
import { modalBtn } from '../components/modal-btn'
import { mediaUrl } from '../nodes/registry'
import { libraryValueTypeLabel } from './value-type-labels'

interface ComponentDraft {
  key: string
  metadata: Record<string, unknown>
  role: string
  valueType: LibraryValueType
  text: string
  reuseComponentId?: string
  blobPath?: string
  mime?: string
  fileName?: string
  file?: File
  variablesText?: string
  parametersText?: string
  referenceRolesText?: string
}

interface LibraryResourceFormProps {
  categories: LibraryCategory[]
  categoryState?: 'loading' | 'ready' | 'failed'
  onRetryCategories?: () => Promise<void>
  detail?: LibraryResourceDetail
  onCancel: () => void
  onSave: (input: CreateLibraryResourceInput | PublishLibraryRevisionInput) => Promise<void>
}

const TEXT_TYPES = new Set<LibraryValueType>(['text', 'markdown', 'json', 'recipe'])
const MAX_COMPONENT_BYTES = 128 * 1024 * 1024

function categoryKey(category: LibraryCategory): string {
  return `${category.id}@${category.version}`
}

function valueTypeForSlot(slot: LibraryNodeSlot): LibraryValueType {
  if (slot.nodeType === 'image') return 'image'
  if (slot.nodeType === 'audio') return 'audio'
  if (slot.nodeType === 'video-asset') return 'video'
  if (slot.nodeType === 'file') return 'file'
  if (slot.nodeType === 'json') return 'json'
  return 'text'
}

function basicDraft(
  role: string,
  valueType: LibraryValueType,
  metadata: Record<string, unknown> = {}
): ComponentDraft {
  return {
    key: crypto.randomUUID(),
    metadata,
    role,
    valueType,
    text: '',
    ...(valueType === 'recipe'
      ? { variablesText: '', parametersText: '{}', referenceRolesText: '' }
      : {})
  }
}

function requiredSlotDrafts(category: LibraryCategory): ComponentDraft[] {
  return category.blueprint.slots
    .filter((slot) => slot.required)
    .map((slot) => basicDraft(slot.label, valueTypeForSlot(slot), { librarySlotId: slot.id }))
}

function mapDraftsToCategory(drafts: ComponentDraft[], category: LibraryCategory): ComponentDraft[] {
  const counts = new Map<string, number>()
  return drafts.map((component) => {
    const previousId = typeof component.metadata.librarySlotId === 'string'
      ? component.metadata.librarySlotId
      : undefined
    const previousSlot = category.blueprint.slots.find((slot) => slot.id === previousId)
    const hasCapacity = (slot: LibraryNodeSlot): boolean =>
      slot.multiple || (counts.get(slot.id) ?? 0) === 0
    const slot = previousSlot && acceptsValue(previousSlot, component.valueType) && hasCapacity(previousSlot)
      ? previousSlot
      : category.blueprint.slots.find((candidate) =>
          acceptsValue(candidate, component.valueType) && hasCapacity(candidate)
        )
    if (!slot) {
      const metadata = { ...component.metadata }
      delete metadata.librarySlotId
      return { ...component, metadata }
    }
    counts.set(slot.id, (counts.get(slot.id) ?? 0) + 1)
    return { ...component, metadata: { ...component.metadata, librarySlotId: slot.id } }
  })
}

function mapDraftsAndFillRequiredSlots(drafts: ComponentDraft[], category: LibraryCategory): ComponentDraft[] {
  const mapped = mapDraftsToCategory(drafts, category)
  const filledSlots = new Set(mapped.flatMap((component) => {
    const slotId = component.metadata.librarySlotId
    const slot = typeof slotId === 'string'
      ? category.blueprint.slots.find((candidate) => candidate.id === slotId && acceptsValue(candidate, component.valueType))
      : undefined
    return slot ? [slot.id] : []
  }))
  return [
    ...mapped,
    ...category.blueprint.slots
      .filter((slot) => slot.required && !filledSlots.has(slot.id))
      .map((slot) => basicDraft(slot.label, valueTypeForSlot(slot), { librarySlotId: slot.id }))
  ]
}

function initialDrafts(detail: LibraryResourceDetail): ComponentDraft[] {
  return detail.components.map((component) => ({
    key: component.id,
    metadata: component.metadata,
    role: component.role,
    valueType: component.valueType,
    text: component.text ?? '',
    reuseComponentId: component.id,
    blobPath: component.blobPath,
    mime: component.mime,
    fileName: component.fileName,
    ...(component.valueType === 'recipe'
      ? {
          variablesText: Array.isArray(component.metadata.variables)
            ? component.metadata.variables.join(', ')
            : '',
          parametersText: JSON.stringify(component.metadata.modelParameters ?? {}, null, 2),
          referenceRolesText: Array.isArray(component.metadata.referenceRoles)
            ? component.metadata.referenceRoles.join(', ')
            : ''
        }
      : {})
  }))
}

function acceptForValueType(valueType: LibraryValueType): string | undefined {
  if (valueType === 'image') return 'image/*'
  if (valueType === 'audio') return 'audio/*'
  if (valueType === 'video') return 'video/*'
  if (valueType === 'file') return undefined
  return undefined
}

function valueTypeForFile(file: File): LibraryValueType {
  if (file.type.startsWith('image/')) return 'image'
  if (file.type.startsWith('audio/')) return 'audio'
  if (file.type.startsWith('video/')) return 'video'
  return 'file'
}

function recipeMetadata(component: ComponentDraft): Record<string, unknown> {
  let modelParameters: unknown
  try {
    modelParameters = JSON.parse(component.parametersText || '{}') as unknown
  } catch {
    throw new Error(`「${component.role}」的模型参数必须是有效 JSON`)
  }
  if (!modelParameters || typeof modelParameters !== 'object' || Array.isArray(modelParameters)) {
    throw new Error(`「${component.role}」的模型参数必须是 JSON 对象`)
  }
  return {
    ...component.metadata,
    variables: (component.variablesText ?? '').split(',').map((name) => name.trim()).filter(Boolean),
    modelParameters,
    referenceRoles: (component.referenceRolesText ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
  }
}

export function LibraryResourceForm({
  categories,
  categoryState = 'ready',
  onRetryCategories,
  detail,
  onCancel,
  onSave
}: LibraryResourceFormProps): React.JSX.Element {
  const compatibleCategories = categories.filter(categoryAvailableForNewResource)
  const availableCategories = detail?.category
    ? [...compatibleCategories.filter((item) => item.id !== detail.category!.id), detail.category]
    : compatibleCategories
  const [selectedCategoryKey, setSelectedCategoryKey] = useState(
    detail?.category ? categoryKey(detail.category) : ''
  )
  const selectedCategory = availableCategories.find((item) => categoryKey(item) === selectedCategoryKey)
  // 资产包导入可以在编辑期间刷新分类。非空的旧 id@version 不是“自由组合”。
  const missingCategory = !!selectedCategoryKey && !selectedCategory
  const categoryBlocked = !!selectedCategoryKey && (missingCategory || categoryState !== 'ready')
  const currentCategory = useRef({ key: selectedCategoryKey, blocked: categoryBlocked })
  useLayoutEffect(() => {
    currentCategory.current = { key: selectedCategoryKey, blocked: categoryBlocked }
  }, [selectedCategoryKey, categoryBlocked])
  const formPreset = detail?.formPreset ?? 'custom'
  const [title, setTitle] = useState(detail?.selectedTitle ?? '')
  const titleRef = useRef<HTMLInputElement>(null)
  const [description, setDescription] = useState(detail?.selectedDescription ?? '')
  const [changeNote, setChangeNote] = useState('')
  const [components, setComponents] = useState<ComponentDraft[]>(() => detail ? initialDrafts(detail) : [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [invalid, setInvalid] = useState<{ field: string; message: string } | null>(null)
  const [original] = useState(() => ({ title, description, selectedCategoryKey, components }))
  const confirmingClose = useRef(false)
  const requestClose = async (): Promise<void> => {
    if (busy || confirmingClose.current) return
    const dirty = title !== original.title || description !== original.description ||
      changeNote !== '' || selectedCategoryKey !== original.selectedCategoryKey ||
      (components !== original.components && JSON.stringify(components) !== JSON.stringify(original.components))
    if (!dirty) return onCancel()
    confirmingClose.current = true
    try {
      if (await useConfirmStore.getState().confirm({
        title: '放弃未保存的修改？',
        cancelText: '继续编辑',
        confirmText: '放弃修改',
        danger: true
      })) onCancel()
    } finally {
      confirmingClose.current = false
    }
  }
  const validation = (field: string): React.JSX.Element | null =>
    invalid?.field === field ? <span className="library-field-error" role="alert">{invalid.message}</span> : null
  const fail = (field: string, message: string): void => {
    setError('')
    setInvalid({ field, message })
    requestAnimationFrame(() => {
      const form = titleRef.current?.closest('.library-resource-form-dialog')
      const group = form?.querySelector<HTMLElement>(`[data-library-field="${CSS.escape(field)}"]`)
      if (!group) return
      // 不可用通用的“首个按钮”：组件第一颗按钮是移除。
      const control = group.querySelector<HTMLElement>(
        '.library-component-text, .library-component-file input[type=file], .library-component-add-actions button, :scope > header button'
      ) ?? form?.querySelector<HTMLElement>('.library-category-content-slot > header button')
      const focus = field === 'title' ? titleRef.current : control
      focus?.focus({ preventScroll: true })
      focus?.scrollIntoView({ block: 'nearest' })
      const issue = group.querySelector('.library-field-error') ?? group
      issue.scrollIntoView({ block: 'nearest' })
    })
  }
  const saveHint = !title.trim()
    ? '请先填写资源名称'
    : !components.length ? '请至少添加一项内容' : ''

  const updateComponent = (key: string, patch: Partial<ComponentDraft>): void => {
    if (invalid?.field === key) setInvalid(null)
    setComponents((items) => items.map((item) => item.key === key ? { ...item, ...patch } : item))
  }

  const addSlotComponent = (slot: LibraryNodeSlot): void => {
    if (!isEditionNodeTypeAllowed(slot.nodeType)) return
    if (invalid?.field !== 'title') setInvalid(null)
    const valueType = valueTypeForSlot(slot)
    setComponents((items) => [
      ...items,
      basicDraft(slot.label, valueType, { librarySlotId: slot.id })
    ])
  }

  const addUnmappedTextComponent = (): void => {
    if (invalid?.field !== 'title') setInvalid(null)
    setComponents((items) => [...items, basicDraft('说明', 'text')])
  }

  const addUnmappedFiles = (files: FileList | null): void => {
    if (!files?.length) return
    if (invalid?.field === 'contents') setInvalid(null)
    const selected = Array.from(files)
    const supported = selected.filter(editionAcceptsDroppedFile)
    const accepted = supported.filter((file) => file.size <= MAX_COMPONENT_BYTES)
    const messages = [
      ...(supported.length < selected.length ? ['图片版不支持添加音频或视频'] : []),
      ...(accepted.length < supported.length ? ['单个文件不能超过 128 MB'] : [])
    ]
    setError(messages.join('；'))
    setComponents((items) => [
      ...items,
      ...accepted.map((file) => ({
        key: crypto.randomUUID(),
        metadata: {},
        role: file.type.startsWith('image/') ? '参考图片' : file.type.startsWith('audio/') ? '声音' : file.type.startsWith('video/') ? '视频' : '文件',
        valueType: valueTypeForFile(file),
        text: '',
        file,
        fileName: file.name,
        mime: file.type || 'application/octet-stream'
      } satisfies ComponentDraft))
    ])
  }

  const removeComponent = (key: string): void => {
    if (invalid?.field === key) setInvalid(null)
    setComponents((items) => items.filter((item) => item.key !== key))
  }

  const replaceFile = (component: ComponentDraft, file?: File): void => {
    if (!file) return
    if (!editionAcceptsDroppedFile(file)) {
      setError('图片版不支持添加音频或视频')
      return
    }
    if (file.size > MAX_COMPONENT_BYTES) {
      setError('单个文件不能超过 128 MB')
      return
    }
    const actualType = valueTypeForFile(file)
    const mappedSlotId = typeof component.metadata.librarySlotId === 'string'
      ? component.metadata.librarySlotId
      : undefined
    const mappedSlot = selectedCategory?.blueprint.slots.find((slot) => slot.id === mappedSlotId)
    if (mappedSlot && !isEditionNodeTypeAllowed(mappedSlot.nodeType)) {
      setError('当前版本不支持向此槽位添加新内容')
      return
    }
    if (mappedSlot && mappedSlot.nodeType !== 'file' && actualType !== component.valueType) {
      setError(`「${component.role}」需要选择${component.valueType === 'image' ? '图片' : component.valueType === 'audio' ? '音频' : component.valueType === 'video' ? '视频' : '文件'}类型`)
      return
    }
    setError('')
    updateComponent(component.key, {
      file,
      fileName: file.name,
      mime: file.type || 'application/octet-stream',
      ...(mappedSlot ? {} : { valueType: actualType }),
      reuseComponentId: undefined,
      blobPath: undefined
    })
  }

  const changeTextValueType = (component: ComponentDraft, valueType: LibraryValueType): void => {
    updateComponent(component.key, {
      valueType,
      ...(valueType === 'recipe'
        ? {
            variablesText: component.variablesText ?? '',
            parametersText: component.parametersText ?? '{}',
            referenceRolesText: component.referenceRolesText ?? ''
          }
        : {})
    })
  }

  const handleCategoryChange = (nextKey: string): void => {
    const nextCategory = availableCategories.find((item) => categoryKey(item) === nextKey)
    if (invalid?.field !== 'title') setInvalid(null)
    setSelectedCategoryKey(nextKey)
    setComponents((current) => {
      if (nextCategory) return current.length === 0
        ? requiredSlotDrafts(nextCategory)
        : mapDraftsAndFillRequiredSlots(current, nextCategory)
      // 返回自由组合仅解除槽位关联；新建和编辑都必须保留已输入的文本与文件。
      return current.map((item) => {
        const metadata = { ...item.metadata }
        delete metadata.librarySlotId
        return { ...item, metadata }
      })
    })
    setError('')
  }

  const submit = async (): Promise<void> => {
    if (busy || categoryBlocked) return
    if (!title.trim()) return fail('title', '请填写资源名称')
    if (components.length === 0) return fail('contents', '请至少添加一项内容')
    for (const component of components) {
      if (TEXT_TYPES.has(component.valueType) && !component.text.trim()) {
        return fail(component.key, `请填写「${component.role}」内容`)
      }
      if (!TEXT_TYPES.has(component.valueType) && !component.file && !component.reuseComponentId) {
        return fail(component.key, `请为「${component.role}」选择文件`)
      }
      if (component.valueType === 'json') {
        try { JSON.parse(component.text) } catch { return fail(component.key, `「${component.role}」不是有效 JSON`) }
      }
    }
    if (selectedCategory) {
      for (const slot of selectedCategory.blueprint.slots) {
        const count = components.filter((item) =>
          item.metadata.librarySlotId === slot.id && acceptsValue(slot, item.valueType)
        ).length
        if (slot.required && count === 0) return fail(`slot:${slot.id}`, `请至少添加一个「${slot.label}」`)
        if (!slot.multiple && count > 1) return fail(`slot:${slot.id}`, `「${slot.label}」只允许一个组件`)
      }
    }

    setBusy(true)
    setInvalid(null)
    setError('')
    try {
      const payloadComponents = await Promise.all(components.map(async (component) => {
        if (TEXT_TYPES.has(component.valueType)) {
          const metadata = component.valueType === 'recipe' ? recipeMetadata(component) : component.metadata
          return {
            role: component.role,
            valueType: component.valueType,
            text: component.text,
            metadata,
            ...(component.reuseComponentId ? { reuseComponentId: component.reuseComponentId } : {})
          }
        }
        if (component.file) {
          return {
            role: component.role,
            valueType: component.valueType,
            data: new Uint8Array(await component.file.arrayBuffer()),
            mime: component.mime,
            fileName: component.file.name,
            metadata: component.metadata
          }
        }
        return {
          role: component.role,
          valueType: component.valueType,
          metadata: component.metadata,
          reuseComponentId: component.reuseComponentId
        }
      }))
      const common = {
        title: title.trim(),
        formPreset: selectedCategory ? 'custom' as const : formPreset,
        category: selectedCategory ? { id: selectedCategory.id, version: selectedCategory.version } : undefined,
        description: description.trim(),
        tags: detail?.tags ?? [],
        collectionIds: detail?.collectionIds ?? [],
        components: payloadComponents,
        changeNote: changeNote.trim()
      }
      // 大文件读取期间也可能收到分类刷新，写入前再次检查当前选择。
      if (currentCategory.current.blocked || currentCategory.current.key !== selectedCategoryKey) return
      await onSave(detail
        ? { ...common, resourceId: detail.id, baseRevisionId: detail.latestRevisionId, sourceRevisionId: detail.selectedRevisionId }
        : common)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const renderComponent = (component: ComponentDraft, index: number, slot?: LibraryNodeSlot): React.JSX.Element => (
    <article className="library-component-edit" key={component.key} data-library-field={component.key}>
      <div className="library-component-edit-head">
        <span>内容 {index + 1} · {libraryValueTypeLabel(component.valueType)}</span>
        <button type="button" aria-label={`移除${component.role}`} onClick={() => removeComponent(component.key)}>
          <Icon name="trash" size={13} />
        </button>
      </div>
      <label className="library-component-role">
        <span>名称</span>
        <input value={component.role} maxLength={80} onChange={(event) => updateComponent(component.key, { role: event.currentTarget.value })} />
      </label>
      {TEXT_TYPES.has(component.valueType) ? (
        <>
          {slot?.nodeType === 'text' && (
            <label className="library-component-format">
              <span>内容形式</span>
              <AppSelect modal aria-label="内容形式" value={component.valueType} onChange={(event) => changeTextValueType(component, event.currentTarget.value as LibraryValueType)}>
                {LIBRARY_NODE_ADAPTERS.text.values.map((value) => (
                  <option key={value} value={value}>{value === 'text' ? '纯文本' : value === 'markdown' ? 'Markdown' : '提示词配方'}</option>
                ))}
              </AppSelect>
            </label>
          )}
          <textarea className="library-component-text" required aria-label={component.role + '内容'}
            aria-invalid={invalid?.field === component.key} onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })} value={component.text} onChange={(event) => updateComponent(component.key, { text: event.currentTarget.value })} placeholder={component.valueType === 'recipe' ? '提示词模板，例如：{{subject}}，电影感光线' : component.valueType === 'json' ? '输入有效 JSON' : '输入内容'} />
          {validation(component.key)}
          {component.valueType === 'recipe' && <div className="library-recipe-fields">
            <label><span>变量名称 <small>逗号分隔，模板使用 {'{{变量名}}'}</small></span><input value={component.variablesText ?? ''} onChange={(event) => updateComponent(component.key, { variablesText: event.currentTarget.value })} placeholder="subject, mood" /></label>
            <label><span>关联参考组件用途</span><input value={component.referenceRolesText ?? ''} onChange={(event) => updateComponent(component.key, { referenceRolesText: event.currentTarget.value })} placeholder="reference-image, style-board" /></label>
            <label><span>模型参数 JSON</span><textarea value={component.parametersText ?? '{}'} onChange={(event) => updateComponent(component.key, { parametersText: event.currentTarget.value })} spellCheck={false} /></label>
          </div>}
        </>
      ) : (
        <div className="library-component-file">
          {component.blobPath && component.valueType === 'image' && <img src={mediaUrl(component.blobPath)} alt={component.fileName ?? component.role} />}
          <span>{component.file?.name ?? component.fileName ?? '尚未选择文件'}</span>
          {(!slot || isEditionNodeTypeAllowed(slot.nodeType)) &&
            <label>选择文件<input type="file" aria-invalid={invalid?.field === component.key} accept={acceptForValueType(component.valueType)} onChange={(event) => { replaceFile(component, event.currentTarget.files?.[0]); event.currentTarget.value = '' }} /></label>}
        </div>
      )}
      {!TEXT_TYPES.has(component.valueType) && validation(component.key)}
    </article>
  )

  return (
    <ModalShell
      size="l"
      title={detail ? '编辑资源' : '新建资源'}
      ariaLabel={detail ? '编辑资源' : '新建资源'}
      // 保留旧表单钩子类：输入框聚焦的中性描边由 library-forms.css 提供；
      // 2026-11-21 迁到 ModalShell 时漏了这个类，聚焦回落到全局蓝色 box-shadow。
      className="library-resource-form-dialog"
      onClose={() => void requestClose()}
      closeDisabled={busy}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      initialFocusRef={titleRef}
      footerLeft={categoryBlocked
        ? categoryState === 'loading' ? <span role="status">正在核对分类…</span>
          : <div className="modal-error" role="alert">
              {categoryState === 'failed' ? '分类读取失败，请重试后再保存。' : '原分类已更新或移除，请重新选择分类或改为自由组合。'}
            </div>
        : error ? <div className="modal-error" role="alert" title={error}>{error}</div> : saveHint}
      footer={
        <>
          <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={() => void requestClose()}>
            取消
          </button>
          <button type="button" className={modalBtn('primary')} disabled={busy || categoryBlocked} onClick={() => void submit()}>
            {busy ? '保存中…' : detail ? '保存为新版本' : '保存资源'}
          </button>
        </>
      }
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell，资源内容编辑区结构原样保留。 */}
      <div className="library-resource-fields">
        {categoryState === 'failed' && (
          <div className="library-category-retry" role="alert">
            分类读取失败，当前无法切换分类。
            <button type="button" className="library-secondary" onClick={() => void onRetryCategories?.()}>重试分类</button>
          </div>
        )}
        <label className="library-form-field">
          <span>资源分类</span>
          <span className="library-select-frame">
            <AppSelect
              modal
              disabled={busy || categoryState !== 'ready'}
              aria-invalid={missingCategory}
              value={selectedCategoryKey}
              onChange={(event) => handleCategoryChange(event.currentTarget.value)}
              aria-label="资源分类"
            >
              {missingCategory && <option value={selectedCategoryKey} disabled>原分类已变更，请重新选择</option>}
              <option value="">{detail ? '未分类自由组合' : '不选分类，保存为自由组合'}</option>
              {availableCategories.map((category) => (
                <option key={categoryKey(category)} value={categoryKey(category)}>
                  {category.name}
                </option>
              ))}
            </AppSelect>
          </span>
        </label>
        <label className="library-form-field" data-library-field="title">
          <span>资源名称 <small aria-hidden="true">必填</small></span>
          <input
            ref={titleRef}
            required
            aria-label="资源名称"
            aria-invalid={invalid?.field === 'title'}
            maxLength={180}
            value={title}
            onChange={(event) => {
              setTitle(event.currentTarget.value)
              if (invalid?.field === 'title') setInvalid(null)
            }}
            placeholder="例如：主角设定"
          />
          {validation('title')}
        </label>
      </div>
          <label className="library-form-field"><span>说明</span><textarea value={description} maxLength={20000} onChange={(event) => setDescription(event.currentTarget.value)} placeholder="记录用途、来源或使用建议" /></label>

          <div className="library-form-components-head" data-library-field="contents">
            <div><h3>资源内容 <small>必填</small></h3>{validation('contents')}</div>
            {!selectedCategory && <div className="library-component-add-actions">
              <button type="button" onClick={addUnmappedTextComponent}><Icon name="text" size={14} /> 添加文本</button>
              <label><Icon name="upload" size={14} /> 添加文件<input type="file" multiple onChange={(event) => { addUnmappedFiles(event.currentTarget.files); event.currentTarget.value = '' }} /></label>
            </div>}
          </div>

          {selectedCategory ? (
            <div className="library-category-content-slots">
              {selectedCategory.blueprint.slots.map((slot) => {
                const slotComponents = components.filter((item) =>
                  item.metadata.librarySlotId === slot.id && acceptsValue(slot, item.valueType)
                )
                const available = isEditionNodeTypeAllowed(slot.nodeType)
                if (!available && slotComponents.length === 0) return null
                const canAdd = available && (slot.multiple || slotComponents.length === 0)
                return (
                  <section className="library-category-content-slot" key={slot.id} data-library-field={`slot:${slot.id}`}>
                    {validation(`slot:${slot.id}`)}
                    <header><div><strong>{slot.label}</strong><span>{LIBRARY_NODE_ADAPTERS[slot.nodeType].label}{slot.required ? ' · 必填' : ' · 可选'}{slot.multiple ? ' · 可多项' : ''}</span></div>
                      {canAdd && <button type="button" onClick={() => addSlotComponent(slot)}><Icon name="add" size={13} />添加</button>}
                    </header>
                    {!available && <p className="library-slot-empty">此内容已保留，当前版本不支持加入画布。</p>}
                    {slotComponents.map((component, index) => renderComponent(component, index, slot))}
                    {slotComponents.length === 0 && <p className="library-slot-empty">此槽位暂未添加内容</p>}
                  </section>
                )
              })}
              {components.some((item) => !selectedCategory.blueprint.slots.some((slot) =>
                slot.id === item.metadata.librarySlotId && acceptsValue(slot, item.valueType)
              )) && <section className="library-category-content-slot library-category-unmapped">
                <header><div><strong>待映射内容</strong><span>将每项内容关联到当前分类中的兼容节点槽位</span></div></header>
                {components.filter((item) => !selectedCategory.blueprint.slots.some((slot) =>
                  slot.id === item.metadata.librarySlotId && acceptsValue(slot, item.valueType)
                )).map((component, index) => {
                  const options = selectedCategory.blueprint.slots
                    .filter((slot) => isEditionNodeTypeAllowed(slot.nodeType) && acceptsValue(slot, component.valueType))
                    .map((slot) => ({
                      slot,
                      occupied: !slot.multiple && components.some((item) => item.key !== component.key && item.metadata.librarySlotId === slot.id)
                    }))
                  const available = options.some(({ occupied }) => !occupied)
                  const hint = !options.length ? '无兼容槽位，请更换分类或改为自由组合'
                    : !available ? '兼容槽位已占用，请先移除原内容或改为自由组合' : '选择兼容槽位…'
                  return (
                    <div key={component.key}>
                      {renderComponent(component, index)}
                      <label className="library-component-format">
                        <span>关联分类槽位</span>
                        <AppSelect
                          modal
                          aria-label={`${component.role}关联分类槽位`}
                          disabled={!available}
                          title={hint}
                          value=""
                          onChange={(event) => {
                            const slotId = event.currentTarget.value
                            if (slotId) updateComponent(component.key, {
                              metadata: { ...component.metadata, librarySlotId: slotId }
                            })
                          }}
                        >
                          <option value="" disabled>{hint}</option>
                          {options.map(({ slot, occupied }) => (
                            <option key={slot.id} value={slot.id} disabled={occupied}>
                              {slot.label}{occupied ? '（单项已占用）' : ''}
                            </option>
                          ))}
                        </AppSelect>
                      </label>
                    </div>
                  )
                })}
              </section>}
            </div>
          ) : (
            <div className="library-component-list">
              {components.map((component, index) => renderComponent(component, index))}
              {components.length === 0 && <div className="library-form-empty">还没有添加资源内容。</div>}
            </div>
          )}

      {detail && <label className="library-form-field"><span>本次修改说明</span><input maxLength={1000} value={changeNote} onChange={(event) => setChangeNote(event.currentTarget.value)} placeholder="例如：补充侧面参考图并调整人物描述" /></label>}
    </ModalShell>
  )
}
