import { LITE_EDITION } from '@shared/edition'
// LibTV 式节点创建菜单：双击空白画布弹出（指南 1.2.1）
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { allNodeTypes, getNodeType, nodeIconColor } from '../nodes/registry'
import { enterNodeGroup, navigateNodeGroup } from './node-menu-keyboard'
import './node-menu-interaction.css'
import { useMenuBounds } from './use-menu-bounds'
import type { ConnectionFrom } from '../stores/connection'
import { Icon } from '../components/Icon'
import { PALETTE_CATEGORY_META, paletteCategoryForNode } from './palette-categories'
import type { PaletteCategoryId } from '@shared/palette-preferences'
import { DEFAULT_PALETTE_CATEGORY_ORDER, sortPaletteNodes } from '@shared/palette-menu-order'
import {
  compatibleNodeCreateChoices,
  compatibleUpstreamCreateChoices,
  type NodeCreateChoice
} from './node-create-options'

interface NodeCreateMenuProps {
  x: number
  y: number
  onPick: (choice: NodeCreateChoice) => void
  onTemplate: () => void
  onUpload: () => void
  onGallery: () => void
  /** 节点剪贴板中的数量；> 0 且非拉线场景时在菜单顶部显示「粘贴」入口。 */
  pasteCount?: number
  onPaste?: () => void
  onClose: () => void
  /** 拉线到空白时，只展示能接收该端口的节点（out）或可提供该输入的上游（in）。 */
  source?: ConnectionFrom | null
  visibleNodeTypeIds?: readonly string[]
  /** 拖线到空白时，回传菜单左侧中点，使临时线落在菜单中部而不是左上角。 */
  onAnchorChange?: (anchor: { x: number; y: number }) => void
  /** 精简模式：只保留节点分类列表，隐藏模板/上传/图库入口（节点流内部画布使用）。 */
  minimal?: boolean
}

function estimatedTextWidth(label: string): number {
  return Array.from(label).reduce((width, char) => {
    const code = char.codePointAt(0) ?? 0
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) {
      return width + 14
    }
    return width + (char === ' ' ? 4 : 8)
  }, 0)
}

function menuWidth(labels: string[], minWidth: number, chromeWidth: number): number {
  const widest = Math.max(0, ...labels.map(estimatedTextWidth))
  return Math.max(minWidth, Math.min(240, Math.ceil(widest + chromeWidth)))
}

export function NodeCreateMenu({
  x,
  y,
  onPick,
  onTemplate,
  onUpload,
  onGallery,
  pasteCount = 0,
  onPaste,
  onClose,
  source = null,
  visibleNodeTypeIds,
  onAnchorChange,
  minimal = false
}: NodeCreateMenuProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // 右键打开后，第一次 Tab 从当前菜单开始，而不是落到底层画布。
    ref.current?.focus({ preventScroll: true })
  }, [])
  const { left, top, width, height, viewportWidth, viewportHeight } = useMenuBounds(ref, x, y)
  const [hoverCategory, setHoverCategory] = useState<PaletteCategoryId | null>(null)
  const hoverTimer = useRef<number | null>(null)

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) onClose()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  useLayoutEffect(() => {
    if (height) onAnchorChange?.({ x: left, y: top + height / 2 })
  }, [left, top, height, onAnchorChange])

  useEffect(() => () => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current)
  }, [])

  const upstream = source?.direction === 'in'
  const choices: NodeCreateChoice[] = source
    ? upstream
      ? compatibleUpstreamCreateChoices(source)
      : compatibleNodeCreateChoices(source)
    : allNodeTypes().map((spec) => ({ type: spec.type }))
  const visibleTypes = visibleNodeTypeIds ? new Set(visibleNodeTypeIds) : null
  const allChoices = sortPaletteNodes(
    visibleTypes ? choices.filter((choice) => visibleTypes.has(choice.type)) : choices
  )

  const availableCategories = DEFAULT_PALETTE_CATEGORY_ORDER.filter((category) =>
    allChoices.some((choice) => paletteCategoryForNode(choice.type) === category)
  )
  const showTabs = availableCategories.length > 1
  const categoryOptions: Array<{ id: PaletteCategoryId; label: string }> = availableCategories.map(
    (category) => ({
      id: category,
      label: PALETTE_CATEGORY_META[category].label
    })
  )
  const submenuChoices =
    hoverCategory === null
      ? allChoices
      : allChoices.filter((choice) => paletteCategoryForNode(choice.type) === hoverCategory)
  // 没有节点可贴时改贴系统剪贴板里的图片，所以非拉线场景下入口始终显示
  const showPaste = !source && !!onPaste
  const primaryLabels = showTabs
    ? [
        ...(showPaste ? [pasteCount > 0 ? `粘贴 ${pasteCount} 个节点` : '粘贴'] : []),
        ...categoryOptions.map((category) => category.label),
        ...(source || minimal ? [] : ['剧本 → 分镜', '上传本地文件', '从图库选择'])
      ]
    : allChoices.flatMap((choice) => {
        const spec = getNodeType(choice.type)
        return spec ? [spec.label] : []
      })
  // 行内边距、图标和间距之外，浮出的二级面板还有两侧边框与内边距。
  const primaryWidth = menuWidth(primaryLabels, 128, 52)
  const submenuWidth = menuWidth(
    submenuChoices.flatMap((choice) => {
      const spec = getNodeType(choice.type)
      return spec ? [spec.label] : []
    }),
    142,
    66
  )
  // Keep the primary target stable as the pointer crosses into the second column.
  const openLeft = left + width + 4 + submenuWidth > viewportWidth - 12
  const submenuHeight = Math.min(390, submenuChoices.length * 42) + 14
  const submenuTop = Math.max(12 - top, Math.min(6, viewportHeight - top - submenuHeight - 12))
  const showCategoryMenu = (category: PaletteCategoryId): void => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current)
    setHoverCategory(category)
  }
  const hideCategoryMenu = (): void => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => setHoverCategory(null), 160)
  }
  const keepCategoryMenu = (): void => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current)
  }
  const renderChoices = (): React.JSX.Element => (
    <div className="node-menu-list scrollbar-hidden">
      {submenuChoices.map((choice) => {
        const spec = getNodeType(choice.type)
        if (!spec) return null
        return (
          <button
            key={`${spec.type}:${choice.targetPortId ?? 'default'}`}
            className="node-menu-item"
            onClick={() => onPick(choice)}
          >
            <span className="item-icon" style={{ color: nodeIconColor(spec.color) }}>
              <Icon name={spec.icon} size={18} strokeWidth={2} />
            </span>
            <span className="node-menu-label">{spec.label}</span>
          </button>
        )
      })}
      {submenuChoices.length === 0 && (
        <div className="node-menu-empty">没有与当前筛选匹配的节点</div>
      )}
    </div>
  )

  return (
    <div className="node-menu" ref={ref} tabIndex={-1} style={{ left, top }}>
      <div className="node-menu-main" style={{ width: primaryWidth }}>
        {!source && <div className="node-menu-title">新建节点</div>}
        {showPaste && (
          <>
            <button className="node-menu-action" onClick={onPaste}>
              {pasteCount > 0 ? `粘贴 ${pasteCount} 个节点` : '粘贴'}
            </button>
            <div className="node-menu-divider" />
          </>
        )}
        {showTabs && (
          <div className="node-menu-category-list" onMouseLeave={hideCategoryMenu}>
            {categoryOptions.map((category) => (
              <button
                key={category.id}
                className={
                  'node-menu-category-item' + (hoverCategory === category.id ? ' active' : '')
                }
                aria-expanded={hoverCategory === category.id}
                onKeyDown={(event) =>
                  enterNodeGroup(event, () => showCategoryMenu(category.id), () => submenuRef.current)
                }
                onMouseEnter={() => showCategoryMenu(category.id)}
                onFocus={() => showCategoryMenu(category.id)}
                onBlur={hideCategoryMenu}
                onClick={() => showCategoryMenu(category.id)}
              >
                <span
                  className="item-icon"
                  style={{ color: nodeIconColor(PALETTE_CATEGORY_META[category.id].color) }}
                >
                  <Icon name={PALETTE_CATEGORY_META[category.id].icon} size={18} />
                </span>
                <span>{category.label}</span>
              </button>
            ))}
          </div>
        )}
        {!showTabs && renderChoices()}
        {!source && !minimal && (
          <>
            {!LITE_EDITION && <>
            <div className="node-menu-divider" />
            <div className="node-menu-title">节点流</div>
            <button className="node-menu-action" onClick={onTemplate}>
              剧本 → 分镜
            </button>
            </>}
            <div className="node-menu-divider" />
            <div className="node-menu-title">添加资源</div>
            <button className="node-menu-action" onClick={onUpload}>
              上传本地文件
            </button>
            {!LITE_EDITION && <button
              className="node-menu-action"
              disabled
              aria-label="后续版本开放"
              onClick={onGallery}
            >
              从图库选择
            </button>}
          </>
        )}
      </div>
      {showTabs && hoverCategory !== null && (
        <div
          ref={submenuRef}
          onKeyDown={(event) => navigateNodeGroup(event, () => {
            // 先返焦再关闭，覆盖 onFocus 的自动展开。
            ref.current?.querySelector<HTMLButtonElement>('.node-menu-category-item.active')?.focus()
            keepCategoryMenu()
            setHoverCategory(null)
          })}
          className="node-menu-submenu"
          style={{
            width: submenuWidth,
            top: submenuTop,
            ...(openLeft ? { left: 'auto', right: 'calc(100% + 4px)' } : {})
          }}
          onMouseEnter={keepCategoryMenu}
          onMouseLeave={hideCategoryMenu}
          onFocus={keepCategoryMenu}
          onBlur={hideCategoryMenu}
        >
          {renderChoices()}
        </div>
      )}
    </div>
  )
}
