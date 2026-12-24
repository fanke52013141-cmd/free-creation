import { isEditionNodeTypeAllowed } from '@shared/edition'
import { useLayoutEffect, useRef, useState } from 'react'
// 先加载库级基础样式，再加载本编辑器的局部视觉层，保证同权重规则以局部样式收口。
import './library.css'
import './library-forms.css'
import {
  LIBRARY_NODE_ADAPTERS,
  parseCategory,
  type LibraryCategory,
  type LibraryNodeSlot,
  type LibraryNodeType
} from '@shared/library/blueprint'
import { Icon } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { useConfirmStore } from '../stores/confirm'
import { useToastStore } from '../stores/toast'

const newSlot = (nodeType: LibraryNodeType = 'image'): LibraryNodeSlot => ({
  id: `slot-${crypto.randomUUID()}`,
  label: LIBRARY_NODE_ADAPTERS[nodeType].label,
  nodeType,
  contractVersion: LIBRARY_NODE_ADAPTERS[nodeType].contractVersion,
  required: false,
  multiple: true,
  titleTemplate: '{slot} {index}'
})

export function LibraryCategoryEditor({
  initial,
  onClose,
  onSaved,
  onDeleted
}: {
  initial?: LibraryCategory
  onClose: () => void
  onSaved: (category: LibraryCategory) => void
  onDeleted?: (categoryId: string, result: { deletedCount: number; cleanupFailed: number }) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState<LibraryCategory>(() =>
    initial
      ? { ...initial, version: initial.version + 1 }
      : {
          id: crypto.randomUUID(),
          version: 1,
          name: '',
          description: '',
          presentation: 'gallery',
          blueprint: { protocolVersion: 1, layout: 'grid', slots: [newSlot()] }
        }
  )
  const [error, setError] = useState('')
  const [nameInvalid, setNameInvalid] = useState(false)
  const [busy, setBusy] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)
  // Compare the immutable draft only on dismissal, not on each keystroke.
  const [originalDraft] = useState(draft)
  const confirmingClose = useRef(false)
  const requestClose = async (): Promise<void> => {
    if (busy || confirmingClose.current) return
    if (draft === originalDraft || JSON.stringify(draft) === JSON.stringify(originalDraft)) {
      onClose()
      return
    }
    // Clicking a backdrop can leave focus on body. Give the confirmation
    // a valid return target in the editor in that case.
    const dialog = nameRef.current?.closest('[role="dialog"]')
    if (!dialog?.contains(document.activeElement)) nameRef.current?.focus({ preventScroll: true })
    confirmingClose.current = true
    try {
      if (await useConfirmStore.getState().confirm({
        title: '放弃未保存的修改？',
        cancelText: '继续编辑',
        confirmText: '放弃修改',
        danger: true
      })) onClose()
    } finally {
      confirmingClose.current = false
    }
  }
  const updateSlot = (id: string, patch: Partial<LibraryNodeSlot>): void =>
    setDraft((current) => ({
      ...current,
      blueprint: {
        ...current.blueprint,
        slots: current.blueprint.slots.map((slot) =>
          slot.id === id ? { ...slot, ...patch } : slot
        )
      }
    }))
  const pendingSlotFocus = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!pendingSlotFocus.current) return
    const field = nameRef.current?.closest('.library-category-dialog')
      ?.querySelector<HTMLInputElement>(`input[data-slot-label="${CSS.escape(pendingSlotFocus.current)}"]`)
    if (field) {
      pendingSlotFocus.current = null
      field.focus({ preventScroll: true })
      field.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
  }, [draft.blueprint.slots])
  const addSlot = (): void => {
    const slot = newSlot()
    pendingSlotFocus.current = slot.id
    setDraft((current) => ({
      ...current,
      blueprint: { ...current.blueprint, slots: [...current.blueprint.slots, slot] }
    }))
  }
  const moveSlotUp = (index: number): void => {
    if (!index) return
    setDraft((current) => {
      const slots = [...current.blueprint.slots]
      ;[slots[index - 1], slots[index]] = [slots[index], slots[index - 1]]
      return { ...current, blueprint: { ...current.blueprint, slots } }
    })
  }
  const removeSlot = (id: string): void =>
    setDraft((current) => ({
      ...current,
      coverSlotId: current.coverSlotId === id ? undefined : current.coverSlotId,
      blueprint: {
        ...current.blueprint,
        slots: current.blueprint.slots.filter((item) => item.id !== id)
      }
    }))
  const save = async (): Promise<void> => {
    if (busy || confirmingClose.current) return
    setError('')
    if (!draft.name.trim()) {
      setNameInvalid(true)
      nameRef.current?.focus()
      return
    }
    if (!draft.blueprint.slots.length) return setError('请至少添加一个节点。')
    if (draft.blueprint.slots.length > 32) return setError('每个分类最多添加 32 个节点。')
    const missingLabel = draft.blueprint.slots.findIndex((slot) => !slot.label.trim())
    if (missingLabel >= 0) return setError(`请填写节点 ${missingLabel + 1} 的内容名称。`)
    try {
      const category = parseCategory(draft)
      setBusy(true)
      const result = await window.api.saveLibraryCategory({
        category,
        baseVersion: initial?.version ?? 0
      })
      if (!result.ok) throw new Error(result.error.message)
      onSaved(result.data)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  const remove = async (): Promise<void> => {
    if (!initial || busy || !onDeleted) return
    setBusy(true)
    setError('')
    try {
      const confirmed = await useConfirmStore.getState().confirm({
        title: `删除分类「${initial.name}」？`,
        message: '该分类及其中的所有资源和版本都会永久删除，无法恢复。',
        danger: true,
        confirmText: '删除分类'
      })
      if (!confirmed) return
      const result = await window.api.deleteLibraryCategory({ categoryId: initial.id, expectedVersion: initial.version })
      if (!result.ok) throw new Error(result.error.message)
      onDeleted(initial.id, result.data)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      useToastStore.getState().show(`删除分类失败：${message}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <ModalShell
      size="l"
      title={initial ? '编辑分类' : '新建资源分类'}
      ariaLabel="资源分类编辑器"
      // 保留旧表单钩子类：输入框聚焦的中性描边（无蓝色光环）由 library-forms.css 提供；
      // 2026-11-21 迁到 ModalShell 时漏了这个类，聚焦回落到 library.css 的全局蓝色
      // box-shadow（test-browser-library-forms.cjs 断言失败）。只加作用域类，不套用旧壳布局。
      className="library-category-dialog"
      onClose={() => void requestClose()}
      closeDisabled={busy}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      initialFocusRef={nameRef}
      footerLeft={initial && !initial.id.startsWith('builtin-') && onDeleted && (
        <button type="button" className={modalBtn('danger')} disabled={busy} onClick={() => void remove()}>
          删除分类
        </button>
      )}
      footer={
        <>
          <button
            type="button"
            className={modalBtn('secondary')}
            disabled={busy}
            onClick={() => void requestClose()}
          >
            取消
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={busy}
            onClick={() => void save()}
          >
            {busy ? '保存中…' : '保存分类'}
          </button>
        </>
      }
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell，分组/槽位内容类原样保留。 */}
      <section className="library-form-group">
        <header className="library-form-group-head">
          <div className="library-form-group-title">
            <h3>基本信息</h3>
          </div>
        </header>
        <div className="library-form-group-body">
          <label className="library-form-field">
            <span>分类名称</span>
            <input
              ref={nameRef}
              aria-label="分类名称"
              maxLength={100}
              required
              aria-invalid={nameInvalid}
              aria-describedby={nameInvalid ? 'library-category-name-error' : undefined}
              value={draft.name}
              onChange={(e) => {
                const name = e.currentTarget.value
                if (name.trim()) setNameInvalid(false)
                setDraft({ ...draft, name })
              }}
              placeholder="例如：品牌角色卡"
            />
            {nameInvalid && <small className="modal-error" id="library-category-name-error" role="alert">请填写分类名称</small>}
          </label>
          <label className="library-form-field">
            <span>分类说明</span>
            <textarea
              value={draft.description}
              maxLength={2000}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </label>
        </div>
      </section>

      <section className="library-form-group">
        <header className="library-form-group-head">
          <div className="library-form-group-title">
            <h3>包含的节点</h3>
            <p>每项内容有明确的节点类型；开启“允许多项”后，每份内容分别创建节点。</p>
          </div>
          <button
            type="button"
            className="library-form-group-action"
            disabled={draft.blueprint.slots.length >= 32}
            onClick={addSlot}
          >
            <Icon name="add" size={13} />
            添加节点槽位
          </button>
        </header>
        <div className="library-form-group-body">
          {draft.blueprint.slots.map((slot, index) => (
            <article className="library-component-edit library-category-slot" key={slot.id}>
              <div className="library-component-edit-head">
                <strong>节点 {index + 1}</strong>
                <div className="library-category-slot-tools">
                  <button
                    type="button"
                    className="library-icon-button library-slot-icon"
                    title="上移"
                    aria-label={`上移节点 ${index + 1}`}
                    disabled={!index}
                    onClick={() => moveSlotUp(index)}
                  >
                    <Icon name="bring-front" size={14} />
                  </button>
                  <button
                    type="button"
                    className="library-icon-button library-slot-icon library-slot-remove"
                    title="移除"
                    aria-label={`移除节点 ${index + 1}`}
                    onClick={() => removeSlot(slot.id)}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                </div>
              </div>
              <div className="library-form-grid">
                <label>
                  <span>内容名称</span>
                  <input
                    data-slot-label={slot.id}
                    value={slot.label}
                    maxLength={80}
                    onChange={(e) => updateSlot(slot.id, { label: e.target.value })}
                    placeholder="例如：正面形象"
                  />
                </label>
                <label>
                  <span>映射到节点</span>
                  <AppSelect
                    modal
                    aria-label="映射到节点"
                    value={slot.nodeType}
                    onChange={(e) => {
                      const type = e.target.value as LibraryNodeType
                      setDraft((current) => ({
                        ...current,
                        coverSlotId:
                          current.coverSlotId === slot.id && type !== 'image'
                            ? undefined
                            : current.coverSlotId,
                        blueprint: {
                          ...current.blueprint,
                          slots: current.blueprint.slots.map((item) =>
                            item.id === slot.id
                              ? {
                                  ...item,
                                  nodeType: type,
                                  contractVersion: LIBRARY_NODE_ADAPTERS[type].contractVersion
                                }
                              : item
                          )
                        }
                      }))
                    }}
                  >
                    {Object.entries(LIBRARY_NODE_ADAPTERS).filter(([type]) => isEditionNodeTypeAllowed(type)).map(([type, adapter]) => (
                      <option key={type} value={type}>
                        {adapter.label}
                      </option>
                    ))}
                  </AppSelect>
                </label>
              </div>
              <div className="library-slot-options">
                <label>
                  <input
                    type="checkbox"
                    checked={slot.required}
                    onChange={(e) => updateSlot(slot.id, { required: e.target.checked })}
                  />
                  必填
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={slot.multiple}
                    onChange={(e) => updateSlot(slot.id, { multiple: e.target.checked })}
                  />
                  允许多项
                </label>
              </div>
            </article>
          ))}
        </div>
      </section>

      {error && (
        <div className="modal-error" role="alert">
          <Icon name="warning" size={14} />
          <span>{error}</span>
        </div>
      )}
    </ModalShell>
  )
}
