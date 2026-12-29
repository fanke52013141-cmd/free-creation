import { blurNodeDraft, finishNodeDraft, NODE_DRAFT_KEYS } from './node-draft'
import { NodeIdentity, NodePrimaryButton } from '../../../canvas/NodePresentation'
// 文本节点 Body（路线图 R6：bodies.tsx 拆分）
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { stopEventPropagation, useEditor } from 'tldraw'
import { markUndoPoint } from '../../../canvas/history'
import { currentTextResult } from '@shared/engine/deterministic-projections'
import type { NodeBodyProps } from '../../registry'
import { Icon } from '../../../components/Icon'

export function TextBody({ shape, currentOutputs }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(shape.props.text)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // 保持最新的 text 引用，让事件监听器始终读到当前值（避免闭包过期）
  const textRef = useRef(shape.props.text)

  useEffect(() => {
    textRef.current = shape.props.text
  }, [shape.props.text])

  useLayoutEffect(() => {
    if (!editing || !textareaRef.current) return
    const target = textareaRef.current
    target.focus()
    target.setSelectionRange(target.value.length, target.value.length)
  }, [editing])

  // 进入 tldraw 编辑态：告知 tldraw 此 shape 正在被编辑，
  // 编辑期间 tldraw 不再拦截键盘事件（快捷键等），textarea 才能正常接收输入。
  const enterEditing = useCallback((): void => {
    setDraft(textRef.current)
    setEditing(true)
    editor.setEditingShape(shape.id)
  }, [editor, shape.id])

  const exitEditing = (): void => {
    setEditing(false)
    editor.setEditingShape(null)
  }

  // 组件卸载时清理 tldraw 编辑态，防止卸载后键盘仍被 tldraw 扣留。
  useEffect(() => {
    return () => {
      if (editor.getEditingShapeId() === shape.id) editor.setEditingShape(null)
    }
  }, [editor, shape.id])

  // 监听器依赖 [editing]：每次从编辑态切回展示态时，展示 div 会重建，
  // 必须在新 div 上重新注册监听器，否则双击会失效。
  useEffect(() => {
    if (editing) return // 编辑态没有展示 div，无需注册
    const element = scrollRef.current
    if (!element) return
    element.addEventListener('canvas:edit-text-node', enterEditing)
    return () => element.removeEventListener('canvas:edit-text-node', enterEditing)
  }, [editing, enterEditing])

  const commit = (): void => {
    exitEditing()
    if (draft !== textRef.current) {
      editor.updateShape({ id: shape.id, type: 'node-card', props: { text: draft } })
      markUndoPoint(editor, 'text-edit')
    }
  }

  // 本次运行的合并结果（只读）：正文保持用户素材，结果单独呈现，超高内容内部滚动。
  const recorded = currentTextResult(shape)
  const visible = currentOutputs?.['out-text']
  const runResult = recorded && (currentOutputs === undefined || (visible?.kind === 'text' && visible.text === recorded)) ? recorded : null

  if (editing) {
    return (
      <>
        <textarea
          ref={textareaRef}
          className="node-textarea"
          title={NODE_DRAFT_KEYS}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(event) => blurNodeDraft(event, commit)}
          onKeyDownCapture={(e) => {
            finishNodeDraft(e, exitEditing, commit)
          }}
          /* 仅阻止冒泡到 tldraw 画布层，不调用 preventDefault ——
           否则浏览器无法执行 pointerdown 默认行为（聚焦文本框），导致无法输入。 */
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.stopPropagation()}
          data-node-interactive="text-editor"
        />
        <NodePrimaryButton onPointerDown={(event) => event.preventDefault()} onClick={commit}>
          <Icon name="check" size={16} />
          保存文本
        </NodePrimaryButton>
      </>
    )
  }

  return (
    <div
      className="node-text"
      ref={scrollRef}
      data-node-interactive="text-content"
      onDoubleClick={(e) => {
        e.stopPropagation()
        enterEditing()
      }}
    >
      <NodePrimaryButton
        className="text-empty-action"
        onPointerDown={stopEventPropagation}
        onClick={enterEditing}
      >
        <Icon name="edit" size={16} />
        {shape.props.text ? '编辑文本' : '输入文本'}
      </NodePrimaryButton>
      {shape.props.text ? (
        <span className="node-text-body">{shape.props.text}</span>
      ) : (
        <NodeIdentity />
      )}
      {runResult ? (
        <div className="node-text-result" data-node-selectable-text="true">
          <span className="node-text-result-label">运行结果</span>
          <div className="node-text-result-body">{runResult}</div>
        </div>
      ) : null}
    </div>
  )
}
