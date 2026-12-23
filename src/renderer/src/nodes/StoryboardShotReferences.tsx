import { useState } from 'react'
import type { Editor } from 'tldraw'
import type { ShotReferencePin } from '@shared/engine/storyboard-frames'
import type { NodeCardShape } from '../canvas/NodeCardShape'

/** Choose materialized pictures only; no arbitrary URL, file path or cross-project lookup. */
export function StoryboardShotReferences({
  editor,
  pins,
  required,
  onChange
}: {
  editor: Editor
  pins: ShotReferencePin[]
  required: string[]
  onChange: (next: ShotReferencePin[]) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [images, setImages] = useState<NodeCardShape[]>([])
  const [assetId, setAssetId] = useState('')
  const [role, setRole] = useState('角色')
  const key = required.includes(assetId)
    ? assetId
    : (required.find((id) => !pins.some((p) => p.assetId === id)) ?? '')
  return (
    <details
      onToggle={(event) => {
        const opened = event.currentTarget.open
        setOpen(opened)
        if (opened)
          setImages(
            editor
              .getCurrentPageShapes()
              .filter(
                (shape): shape is NodeCardShape =>
                  shape.type === 'node-card' &&
                  (shape as NodeCardShape).props.nodeType === 'image' &&
                  Boolean((shape as NodeCardShape).props.mediaId)
              )
          )
      }}
    >
      <summary>参考图 {pins.length}</summary>
      {open && (
        <div>
          {pins.map((pin, index) => (
            <div key={pin.mediaId}>
              <span>
                {index + 1}. {pin.role}
                {pin.assetId ? ' · ' + pin.assetId : ''}
              </span>
              <button
                type="button"
                aria-label={'移除参考图 ' + (index + 1)}
                onClick={() => onChange(pins.filter((_, i) => i !== index))}
              >
                移除
              </button>
            </div>
          ))}
          {required.length > 0 && (
            <label>
              指定资产
              <select value={key} onChange={(e) => setAssetId(e.target.value)}>
                {required.map((id) => (
                  <option key={id}>{id}</option>
                ))}
              </select>
            </label>
          )}
          <label>
            用途
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              {['角色', '场景', '道具', '风格', '构图'].map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            添加图片
            <select
              aria-label="添加本镜参考图"
              value=""
              onChange={(e) => {
                const image = images.find((shape) => shape.id === e.target.value)
                if (!image || pins.some((pin) => pin.mediaId === image.props.mediaId)) return
                const src = image.meta.librarySource as
                  { resourceId?: string; revisionId?: string; componentId?: string } | undefined
                onChange([
                  ...pins,
                  {
                    mediaId: image.props.mediaId,
                    role,
                    ...(key ? { assetId: key } : {}),
                    ...(src?.resourceId && src.revisionId && src.componentId
                      ? {
                          resourceId: src.resourceId,
                          revisionId: src.revisionId,
                          componentId: src.componentId
                        }
                      : {})
                  }
                ])
              }}
            >
              <option value="">{images.length ? '选择画布图片' : '先添加图片到画布'}</option>
              {images
                .filter((s) => !pins.some((p) => p.mediaId === s.props.mediaId))
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.props.title || s.props.mediaId}
                  </option>
                ))}
            </select>
          </label>
        </div>
      )}
    </details>
  )
}
