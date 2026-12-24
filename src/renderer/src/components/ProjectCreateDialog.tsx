import { isEditionNodeTypeAllowed } from '@shared/edition'
import { useId, useMemo, useRef, useState } from 'react'
import type { WorkspaceProfile } from '@shared/workspace-profile'
import { allWorkspaceProfile, WORKSPACE_NODE_SET_REVISION } from '@shared/workspace-profile'
import { NODE_CATEGORY_IDS, type PaletteCategoryId } from '@shared/palette-preferences'
import { allNodeTypes, nodeIconColor } from '../nodes/registry'
import {
  registerBaseNodeTypes,
  registerExtendedNodeTypes,
  registerScriptNodeType
} from '../nodes/specs'
import { PALETTE_CATEGORY_META, nodesForPaletteCategory } from '../canvas/palette-categories'
import { Icon } from './Icon'
import { ModalShell } from './ModalShell'
import { modalBtn } from './modal-btn'
import './project-create-dialog.css'

registerBaseNodeTypes()
registerScriptNodeType()
registerExtendedNodeTypes()

export interface ProjectCreateDialogProps {
  title: string
  initialName?: string
  initialProfile?: WorkspaceProfile
  nameRequired?: boolean
  submitLabel: string
  onCancel: () => void
  onSubmit: (name: string, profile: WorkspaceProfile) => Promise<void>
}

export function ProjectCreateDialog({
  title,
  initialName = '',
  initialProfile,
  nameRequired = true,
  submitLabel,
  onCancel,
  onSubmit
}: ProjectCreateDialogProps): React.JSX.Element {
  const dialogId = useId()
  const nameInputId = `${dialogId}-name`
  const searchInputId = `${dialogId}-search`
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState(initialName)
  // 新建项目默认启用全部可创建节点，项目设置读取当前项目自身的配置。
  const baseProfile = nameRequired
    ? allWorkspaceProfile()
    : (initialProfile ?? allWorkspaceProfile())
  const [preset, setPreset] = useState<WorkspaceProfile['presetId']>(baseProfile.presetId)
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(baseProfile.visibleNodeTypeIds.filter(isEditionNodeTypeAllowed))
  )
  const [highlightedSelected, setHighlightedSelected] = useState<Set<string>>(() => new Set())
  const [keyword, setKeyword] = useState('')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [invalid, setInvalid] = useState<'name' | 'tools' | null>(null)
  const [error, setError] = useState('')
  const nodeTypes = useMemo(() => allNodeTypes(), [])
  const filteredTypes = useMemo(() => {
    const needle = keyword.trim().toLocaleLowerCase()
    return needle
      ? nodeTypes.filter((node) =>
          `${node.label} ${node.type}`.toLocaleLowerCase().includes(needle)
        )
      : nodeTypes
  }, [keyword, nodeTypes])

  const toggleNode = (id: string): void => {
    setPreset('custom')
    if (invalid === 'tools') setInvalid(null)
    const wasSelected = selected.has(id)
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setHighlightedSelected((current) => {
      const next = new Set(current)
      if (wasSelected) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const toggleCategory = (category: PaletteCategoryId): void => {
    if (invalid === 'tools') setInvalid(null)
    const ids = nodesForPaletteCategory(filteredTypes, category).map((node) => node.type)
    const allSelected = ids.length > 0 && ids.every((id) => selected.has(id))
    setPreset('custom')
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) allSelected ? next.delete(id) : next.add(id)
      return next
    })
    setHighlightedSelected((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (allSelected) next.delete(id)
        else if (!selected.has(id)) next.add(id)
      }
      return next
    })
  }
  const submit = async (): Promise<void> => {
    if (submitting.current) return
    setError('')
    if (nameRequired && !name.trim()) {
      setInvalid('name')
      nameRef.current?.focus()
      return
    }
    if (selected.size === 0) {
      setInvalid('tools')
      return
    }
    submitting.current = true
    setBusy(true)
    setInvalid(null)
    try {
      const profile: WorkspaceProfile = nameRequired
        ? allWorkspaceProfile()
        : {
            schemaVersion: 1,
            nodeSetRevision: WORKSPACE_NODE_SET_REVISION,
            presetId: preset,
            visibleNodeTypeIds: [
              ...nodeTypes.filter((node) => selected.has(node.type)).map((node) => node.type),
              ...Array.from(selected).filter((id) => !nodeTypes.some((node) => node.type === id))
            ]
          }
      await onSubmit(name.trim(), profile)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <ModalShell
      size="l"
      title={title}
      ariaLabel={title}
      onClose={() => !busy && onCancel()}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      initialFocusRef={nameRef}
      footerLeft={
        <span className="project-create-error" role="alert">
          {invalid === 'name' ? '请填写项目名称' : invalid === 'tools' ? '至少选择一个节点' : error}
        </span>
      }
      footer={
        <>
          <button
            type="button"
            className={modalBtn('secondary')}
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={busy}
            onClick={() => void submit()}
          >
            {!busy && nameRequired && <Icon name="add" size={15} />}
            {busy ? '保存中…' : submitLabel}
          </button>
        </>
      }
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell，节点选择区内容样式原样保留。 */}
      <div className={`project-create-body ${nameRequired ? '' : 'is-name-hidden'}`}>
        <div className="project-create-top-config">
          {nameRequired && (
            <label className="project-create-name" htmlFor={nameInputId}>
              <span>项目名称</span>
              <input
                id={nameInputId}
                ref={nameRef}
                maxLength={120}
                value={name}
                aria-invalid={invalid === 'name'}
                placeholder="给这个项目起个名字"
                onChange={(event) => {
                  setName(event.currentTarget.value)
                  if (invalid === 'name' && event.currentTarget.value.trim()) setInvalid(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !busy) void submit()
                }}
              />
            </label>
          )}
          {!nameRequired && (
            <label className="project-create-search" htmlFor={searchInputId}>
              <span className="project-create-search-field">
                <Icon name="search" size={16} />
                <input
                  id={searchInputId}
                  aria-label="搜索节点名称"
                  value={keyword}
                  placeholder="搜索节点名称"
                  onChange={(event) => setKeyword(event.currentTarget.value)}
                />
                {keyword && (
                  <button type="button" aria-label="清空搜索" onClick={() => setKeyword('')}>
                    <Icon name="close" size={14} />
                  </button>
                )}
              </span>
            </label>
          )}
        </div>
        {!nameRequired && (
          <>
            <div className="project-create-categories" aria-label="按分类选择节点">
              {NODE_CATEGORY_IDS.map((category) => {
                const nodes = nodesForPaletteCategory(filteredTypes, category)
                if (!nodes.length) return null
                const meta = PALETTE_CATEGORY_META[category]
                const checked = nodes.filter((node) => selected.has(node.type)).length
                return (
                  <section
                    className="project-create-category"
                    data-category={category}
                    key={category}
                  >
                    <header>
                      <span
                        className="project-create-category-icon"
                        aria-hidden="true"
                        style={{ color: nodeIconColor(meta.color) }}
                      >
                        <Icon name={meta.icon} size={16} />
                      </span>
                      <strong>{meta.label}</strong>
                      <span
                        className="project-create-category-count"
                        aria-label={`${checked} 项已选，共 ${nodes.length} 项`}
                      >
                        {checked}/{nodes.length}
                      </span>
                      <button
                        type="button"
                        aria-label={`${checked === nodes.length ? '取消选择' : '选择'}${meta.label}全部节点`}
                        onClick={() => toggleCategory(category)}
                      >
                        {checked === nodes.length ? '全不选' : '全选'}
                      </button>
                    </header>
                    <div className="project-create-node-grid">
                      {nodes.map((node) => (
                        <label
                          className={`project-create-node ${selected.has(node.type) ? 'is-selected' : ''} ${highlightedSelected.has(node.type) ? 'is-highlighted' : ''}`}
                          key={node.type}
                          style={{ '--node-color': node.color } as React.CSSProperties}
                        >
                          <input
                            type="checkbox"
                            checked={selected.has(node.type)}
                            aria-label={node.label}
                            onChange={() => toggleNode(node.type)}
                          />
                          <span
                            className="project-create-node-icon"
                            aria-hidden="true"
                            style={{ color: nodeIconColor(node.color) }}
                          >
                            <Icon name={node.icon} size={17} />
                          </span>
                          <span className="project-create-node-label">{node.label}</span>
                          <span className="project-create-node-check" aria-hidden="true">
                            <Icon name="check" size={13} />
                          </span>
                        </label>
                      ))}
                    </div>
                  </section>
                )
              })}
              {filteredTypes.length === 0 && (
                <div className="project-create-no-results">
                  <span className="project-create-no-results-icon" aria-hidden="true">
                    <Icon name="search" size={19} />
                  </span>
                  <strong>没有找到匹配的节点</strong>
                  <span>试试其他关键词，或清空搜索条件</span>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </ModalShell>
  )
}
