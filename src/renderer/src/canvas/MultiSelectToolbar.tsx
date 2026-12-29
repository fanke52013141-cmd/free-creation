import { ungroupCanvasShapes } from './stack-collapse'
import { createShapeId, type Editor, type TLShapeId } from 'tldraw'
import { useState } from 'react'
import { useBackdropToolbarPlacement } from './use-backdrop-toolbar-placement'
import { Icon } from '../components/Icon'
import { projectNodeOutputs } from '../nodes/nodeValues'
import { SaveNodesButton } from './SaveNodesButton'
import { applyBackdropAction } from './backdrop-actions'
import { useComputedValue } from './use-computed-value'
import { listEdges } from './graph'
import { toast } from '../stores/toast'
import { useEdgeSelectionStore } from '../stores/edgeSelection'

interface MultiSelectToolbarProps {
  editor: Editor
  projectId: string
  onRunFlow: (ids: TLShapeId[]) => void
  onSaveWorkflow: (ids: TLShapeId[]) => void
}

type AlignMode = 'left' | 'right' | 'center-h' | 'center-v' | 'distribute-h' | 'distribute-v'

interface ShapeBounds {
  id: TLShapeId
  x: number
  y: number
  w: number
  h: number
}

export function MultiSelectToolbar({
  editor,
  projectId,
  onRunFlow,
  onSaveWorkflow
}: MultiSelectToolbarProps): React.JSX.Element | null {
  const [downloading, setDownloading] = useState(false)
  const selection = useComputedValue(
    'multiselect toolbar state',
    () => {
      const selected = editor.getSelectedShapes()
      const onlySelected = selected.length === 1 ? selected[0] : undefined
      const selectedBackdropId =
        onlySelected?.type === 'backdrop' && !onlySelected.isLocked && !editor.getIsReadonly()
          ? onlySelected.id
          : undefined
      const selectedIds = selected.filter((s) => s.type === 'node-card').map((s) => s.id)
      const selectedGroupIds = selected
        .filter(
          (s) =>
            s.type === 'group' &&
            editor
              .getSortedChildIdsForParent(s.id)
              .some((id) => editor.getShape(id)?.type === 'node-card')
        )
        .map((s) => s.id)
      const mediaIds = new Set<string>()
      const shapeIds = editor.getShapeAndDescendantIds(selected.map((shape) => shape.id))
      for (const id of shapeIds) {
        const shape = editor.getShape(id)
        if (shape?.type !== 'node-card') continue
        for (const output of Object.values(projectNodeOutputs(shape))) {
          if (output && 'mediaId' in output && output.mediaId) mediaIds.add(output.mediaId)
        }
      }
      const sig = JSON.stringify([selectedIds, selectedGroupIds, selectedBackdropId, [...mediaIds]])
      return { sig, selectedIds, selectedGroupIds, selectedBackdropId, mediaIds: [...mediaIds] }
    },
    (prev, next) => prev.sig === next.sig,
    [editor]
  )
  const { selectedIds, selectedGroupIds, selectedBackdropId, mediaIds } = selection

  const toolbarRef = useBackdropToolbarPlacement(editor, selectedBackdropId)

  if (selectedIds.length < 2 && selectedGroupIds.length === 0 && !selectedBackdropId) return null

  const downloadSelected = async (): Promise<void> => {
    if (downloading || mediaIds.length === 0) return
    setDownloading(true)
    try {
      const result = await window.api.batchExportMedia(projectId, mediaIds, 'desktop')
      if (!result.ok) return toast(`下载失败：${result.error.message}`)
      if (!result.data.targetDir) return
      const { exported } = result.data
      if (exported === 0) return toast('下载失败：文件缺失或无法写入桌面')
      const missing = mediaIds.length - exported
      toast(missing > 0
        ? `已下载 ${exported} 个文件到桌面，${missing} 个未能下载`
        : `已下载 ${exported} 个文件到桌面`)
    } catch {
      toast('下载失败，请检查桌面目录')
    } finally {
      setDownloading(false)
    }
  }

  const disconnectSelected = (): void => {
    const ids = new Set(selectedIds)
    const edges = listEdges(editor).filter(({ from, to }) => ids.has(from) || ids.has(to))
    const provenance = editor.getCurrentPageShapes().filter((shape) => {
      const producer = shape.meta.artifactProducerId
      return shape.type === 'node-card' && shape.meta.artifactLinkHidden !== true &&
        typeof producer === 'string' && editor.getShape(producer as TLShapeId)?.type === 'node-card' &&
        (ids.has(shape.id) || ids.has(producer as TLShapeId))
    })
    if (!edges.length && !provenance.length) return toast('所选节点没有连线')
    editor.markHistoryStoppingPoint('disconnect-selected-nodes')
    editor.run(() => {
      editor.deleteShapes(edges.map(({ arrowId }) => arrowId))
      editor.updateShapes(provenance.map(({ id }) => ({
        id, type: 'node-card', meta: { artifactLinkHidden: true }
      })))
    })
    useEdgeSelectionStore.getState().clear()
    const messages = [
      edges.length ? `已断开 ${edges.length} 条连线` : '',
      provenance.length ? `已隐藏 ${provenance.length} 条追溯线` : ''
    ]
    toast(messages.filter(Boolean).join('，'))
  }


  const getBounds = (): ShapeBounds[] =>
    selectedIds.map((id) => {
      const s = editor.getShape(id)
      const w = (s?.props as { w?: number })?.w ?? 200
      const h = (s?.props as { h?: number })?.h ?? 120
      return { id, x: s?.x ?? 0, y: s?.y ?? 0, w, h }
    })

  const applyAlign = (mode: AlignMode): void => {
    const bounds = getBounds()
    if (bounds.length < 2) return

    editor.markHistoryStoppingPoint('align-nodes')

    const minX = Math.min(...bounds.map((b) => b.x))
    const maxX = Math.max(...bounds.map((b) => b.x + b.w))
    const minY = Math.min(...bounds.map((b) => b.y))
    const maxY = Math.max(...bounds.map((b) => b.y + b.h))
    const totalW = maxX - minX
    const totalH = maxY - minY

    switch (mode) {
      case 'left':
        bounds.forEach((b) => editor.updateShape({ id: b.id, type: 'node-card', x: minX }))
        break
      case 'right':
        bounds.forEach((b) => editor.updateShape({ id: b.id, type: 'node-card', x: maxX - b.w }))
        break
      case 'center-h': {
        const cx = (minX + maxX) / 2
        bounds.forEach((b) => editor.updateShape({ id: b.id, type: 'node-card', x: cx - b.w / 2 }))
        break
      }
      case 'center-v': {
        const cy = (minY + maxY) / 2
        bounds.forEach((b) => editor.updateShape({ id: b.id, type: 'node-card', y: cy - b.h / 2 }))
        break
      }
      case 'distribute-h': {
        // 横向均分：按 x 排序后等间距排列
        const sorted = [...bounds].sort((a, b) => a.x - b.x)
        const totalNodeW = sorted.reduce((sum, b) => sum + b.w, 0)
        const gap = sorted.length > 1 ? (totalW - totalNodeW) / (sorted.length - 1) : 0
        let cursor = minX
        sorted.forEach((b) => {
          editor.updateShape({ id: b.id, type: 'node-card', x: cursor })
          cursor += b.w + gap
        })
        break
      }
      case 'distribute-v': {
        // 纵向均分：按 y 排序后等间距排列
        const sorted = [...bounds].sort((a, b) => a.y - b.y)
        const totalNodeH = sorted.reduce((sum, b) => sum + b.h, 0)
        const gap = sorted.length > 1 ? (totalH - totalNodeH) / (sorted.length - 1) : 0
        let cursor = minY
        sorted.forEach((b) => {
          editor.updateShape({ id: b.id, type: 'node-card', y: cursor })
          cursor += b.h + gap
        })
        break
      }
    }
  }

  const handleGroup = (): void => {
    editor.markHistoryStoppingPoint('group-nodes')
    editor.groupShapes(selectedIds)
  }

  const handleUngroup = (): void => {
    if (!selectedGroupIds.length) return
    editor.markHistoryStoppingPoint('ungroup-nodes')
    ungroupCanvasShapes(editor, selectedGroupIds)
  }

  return (
    <div ref={toolbarRef} className="multiselect-toolbar">
      <div className="multiselect-toolbar__entrance">
        <div className="multiselect-toolbar__island">
          {selectedBackdropId && (
            <button
              type="button"
              className="ms-btn"
              data-tool="delete-backdrop"
              aria-label="删除背景板"
              onClick={() => applyBackdropAction(editor, {
                action: 'backdrop.delete',
                backdropId: selectedBackdropId
              })}
            >
              <Icon name="trash" size={16} />
            </button>
          )}
          {selectedIds.length > 1 && (
            <>
              <button
                className="ms-btn"
                data-tool="align-left"
                aria-label="左对齐"
                onClick={() => applyAlign('left')}
              >
                <Icon name="align-left" size={16} />
              </button>
              <button
                className="ms-btn"
                data-tool="align-right"
                aria-label="右对齐"
                onClick={() => applyAlign('right')}
              >
                <Icon name="align-right" size={16} />
              </button>
              <button
                className="ms-btn"
                data-tool="align-center"
                aria-label="水平居中"
                onClick={() => applyAlign('center-h')}
              >
                <Icon name="align-horizontal" size={16} />
              </button>
              <button
                className="ms-btn"
                data-tool="align-middle"
                aria-label="垂直居中"
                onClick={() => applyAlign('center-v')}
              >
                <Icon name="align-vertical" size={16} />
              </button>
              <span className="ms-divider" />
              <button
                className="ms-btn"
                data-tool="distribute-h"
                aria-label="横向均分"
                onClick={() => applyAlign('distribute-h')}
              >
                <Icon name="distribute-horizontal" size={16} />
              </button>
              <button
                className="ms-btn"
                data-tool="distribute-v"
                aria-label="纵向均分"
                onClick={() => applyAlign('distribute-v')}
              >
                <Icon name="distribute-vertical" size={16} />
              </button>
              <span className="ms-divider" />
              <button
                className="ms-btn ms-group"
                data-tool="group"
                aria-label="组合"
                title="组合所选节点"
                onClick={handleGroup}
              >
                <Icon name="group" size={16} />
              </button>
              <button
                className="ms-btn"
                aria-label="创建背景板"
                title="为所选节点创建背景板"
                onClick={() => applyBackdropAction(editor, {
                  action: 'backdrop.create',
                  backdropId: createShapeId(),
                  nodeIds: selectedIds
                })}
              >
                <Icon name="rectangle" size={16} />
              </button>
              <span className="ms-divider" />
              <button
                className="ms-btn"
                aria-label="断开所选节点的全部连线"
                title="断开所选节点的所有入线和出线"
                onClick={disconnectSelected}
              >
                <Icon name="link-off" size={16} />
              </button>
              <button
                className="ms-btn ms-run"
                data-tool="run"
                aria-label="运行"
                title="运行所选节点及其上游，顶层节点按依赖顺序逐个执行"
                onClick={() => onRunFlow(selectedIds)}
              >
                <Icon name="play" size={16} />
              </button>
            </>
          )}
          {selectedIds.length > 1 && (
            <SaveNodesButton iconOnly onClick={() => onSaveWorkflow(selectedIds)} />
          )}
          {mediaIds.length > 0 && (
            <button
              type="button"
              className="ms-btn"
              data-tool="download"
              aria-label="下载所选节点的文件"
              title="下载所选节点的文件"
              disabled={downloading}
              onClick={() => void downloadSelected()}
            >
              <Icon name="download" size={16} />
            </button>
          )}
          {selectedGroupIds.length > 0 && (
            <button
              className="ms-btn ms-ungroup"
              data-tool="ungroup"
              aria-label="取消组合"
              title="取消组合"
              onClick={handleUngroup}
            >
              <Icon name="ungroup" size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
