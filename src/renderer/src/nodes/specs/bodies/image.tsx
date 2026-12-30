import {
  NodeFooterActions,
  NodeIdentity,
  NodePrimaryButton
} from '../../../canvas/NodePresentation'
// 图片资产节点 Body（路线图 R6：bodies.tsx 拆分）
import { useRef, useState } from 'react'
import { useEditor } from 'tldraw'
import { stopEventPropagation } from 'tldraw'
import { mediaUrl, type NodeBodyProps } from '../../registry'
import { useMediaDisplayUrl } from '../../../canvas/use-media-display-url'
import { ImageContinuationActions, MediaFileActions, pickImportedAsset, useClickGuard } from './shared'
import { useAppStore } from '../../../stores/app'
import { toast } from '../../../stores/toast'
import { markUndoPoint } from '../../../canvas/history'
import { Icon } from '../../../components/Icon'

export function ImageBody({ shape, openPreview }: NodeBodyProps): React.JSX.Element {
  const guard = useClickGuard()
  const editor = useEditor()
  const project = useAppStore((s) => s.currentProject)
  const displayRef = useRef<HTMLImageElement>(null)
  const displayUrl = useMediaDisplayUrl(shape.props.mediaPath, 680, displayRef)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  const chooseAsset = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    try {
      const res = await window.api.pickMedia(project.id)
      if (!res.ok) return toast(`导入失败：${res.error.message}`)
      const asset = pickImportedAsset({
        result: res.data,
        kind: 'image',
        noun: '一张图片',
        mismatch: '请选择一张图片文件',
        projectId: project.id
      })
      if (!asset) return
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        props: {
          title: asset.name || '图片',
          mediaId: asset.id,
          mediaPath: asset.path,
          mediaMime: asset.mime
        }
      })
      markUndoPoint(editor, 'image-asset-import')
    } catch (error) {
      // 导入通道崩溃（IPC 断开、演示模式未实现的桥接等）也必须有反馈，
      // 不能静默无动作（QA-NODE-AUDIT-2026-09-06 P2-1）。
      toast(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (!shape.props.mediaPath) {
    return (
      <NodeIdentity>
        <NodePrimaryButton
          className="btn-ghost image-import-button"
          onPointerDown={(e) => stopEventPropagation(e)}
          onClick={(e) => {
            e.stopPropagation()
            void chooseAsset()
          }}
        >
          导入图片
          <Icon name="upload" size={14} />
        </NodePrimaryButton>
      </NodeIdentity>
    )
  }

  return (
    <div className="node-media-wrap">
      <MediaFileActions shape={shape} />
      <div
        className="node-media"
        data-node-interactive="media-preview"
        onPointerDown={guard.onPointerDown}
        onDoubleClick={(e) =>
          guard.onDoubleClick(e, () =>
            openPreview({
              kind: 'image',
              url: mediaUrl(shape.props.mediaPath),
              title: shape.props.title
            })
          )
        }
      >
        <img
          ref={displayRef} src={displayUrl}
          alt={shape.props.title}
          draggable={false}
          decoding="async"
          loading="lazy"
          onError={() => setFailedUrl(displayUrl)}
          onLoad={() => setFailedUrl(null)}
        />
        {displayUrl === failedUrl && (
          <span className="node-media-unavailable" role="status">
            图片预览不可用，请检查或替换文件
          </span>
        )}
      </div>
      <NodeFooterActions>
        <ImageContinuationActions
          editor={editor}
          shape={shape}
          variant="image-node"
          extra={
            <button
              className="btn-ghost small media-action-button"
              aria-label="替换图片"
              type="button"
              onPointerDown={(e) => stopEventPropagation(e)}
              onClick={(e) => {
                e.stopPropagation()
                void chooseAsset()
              }}
            >
              替换
            </button>
          }
        />
      </NodeFooterActions>
    </div>
  )
}
