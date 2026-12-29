import { useEffect, useRef } from 'react'
import { useMenuBounds } from './use-menu-bounds'
import type { Editor, TLShapeId } from 'tldraw'
import { Icon } from '../components/Icon'
import { duplicateNodes } from './node-clipboard'
import { markUndoPoint } from './history'
import { SaveNodesButton } from './SaveNodesButton'
import { applyBackdropAction } from './backdrop-actions'
import { toast } from '../stores/toast'

interface NodeContextMenuProps {
  editor: Editor
  ids: TLShapeId[]
  x: number
  y: number
  onClose: () => void
  onSaveWorkflow?: (ids: TLShapeId[]) => void
  /** W3：单选节点流实例时提供升级入口（预检通过才迁移）。 */
  onUpgrade?: (id: TLShapeId) => void
  /** 复制按钮写入节点剪贴板（由 CanvasEditor 提供），之后可在空白处 Ctrl+V 或右键粘贴；不可用时回退为原地复制。 */
  onCopy?: () => number
}

export function NodeContextMenu({
  editor,
  ids,
  x,
  y,
  onCopy,
  onSaveWorkflow,
  onUpgrade,
  onClose
}: NodeContextMenuProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const { left, top } = useMenuBounds(ref, x, y)
  const selected = new Set(ids)
  const backdropRemovals = editor.getIsReadonly() ? [] : editor.getCurrentPageShapes().flatMap((shape) => {
    if (shape.type !== 'backdrop' || shape.isLocked) return []
    const removeNodeIds = shape.props.memberIds.filter((id) => selected.has(id))
    return removeNodeIds.length ? [{ action: 'backdrop.update' as const, backdropId: shape.id, removeNodeIds }] : []
  })

  useEffect(() => {
    const close = (event: MouseEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const run = (action: () => void): void => {
    action()
    onClose()
  }

  return (
    <div className="node-context-menu" ref={ref} style={{ left, top }}>
      <div className="node-menu-title">节点操作</div>
      <button
        className="node-menu-item"
        onClick={() =>
          run(() => {
            editor.setEditingShape(ids[0])
          })
        }
      >
        <Icon name="edit" size={16} />
        编辑
      </button>
      <div className="node-menu-divider" />
      <button
        className="node-menu-item"
        onClick={() =>
          run(() => {
            const copied = onCopy?.() ?? 0
            if (copied === 0) {
              // 画布外未提供剪贴板回调时保持旧行为：原地复制一份
              duplicateNodes(editor, ids)
            }
          })
        }
      >
        <Icon name="copy" size={16} />
        复制
      </button>
      <SaveNodesButton onClick={() => run(() => onSaveWorkflow?.(ids))} />
      {backdropRemovals.length > 0 && (
        <button
          className="node-menu-item"
          onClick={() => run(() => {
            if (applyBackdropAction(editor, backdropRemovals)) toast('已移出背景板')
          })}
        >
          <Icon name="popout" size={16} />
          移出背景板
        </button>
      )}
      {ids.length === 1 &&
        (editor.getShape(ids[0]) as { props?: { nodeType?: string } } | undefined)?.props
          ?.nodeType === 'composite' && (
          <button className="node-menu-item" onClick={() => run(() => onUpgrade?.(ids[0]))}>
            <Icon name="refresh" size={16} />
            升级节点流
          </button>
        )}
      <button
        className="node-menu-item"
        onClick={() =>
          run(() => {
            markUndoPoint(editor, 'bring-front')
            editor.bringToFront(ids)
          })
        }
      >
        <Icon name="bring-front" size={16} />
        置顶
      </button>
      <button
        className="node-menu-item"
        onClick={() =>
          run(() => {
            markUndoPoint(editor, 'send-back')
            editor.sendToBack(ids)
          })
        }
      >
        <Icon name="send-back" size={16} />
        置底
      </button>
      <div className="node-menu-divider" />
      <button
        className="node-menu-item danger"
        onClick={() =>
          run(() => {
            markUndoPoint(editor, 'delete-nodes')
            editor.deleteShapes(ids)
          })
        }
      >
        <Icon name="trash" size={16} />
        删除
      </button>
    </div>
  )
}
