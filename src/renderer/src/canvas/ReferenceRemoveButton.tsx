import { stopEventPropagation, type Editor, type TLShapeId } from 'tldraw'
import { Icon } from '../components/Icon'
import { toast } from '../stores/toast'
import { readConnectedNodeInputs } from './graph'
import { removeNodeReferences, useCanRemoveReferences } from './reference-actions'

export function ReferenceRemoveButton({ onRemove, overlay = false }: {
  onRemove: () => void
  overlay?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={`reference-action reference-remove${overlay ? ' reference-remove--overlay' : ''}`}
      data-node-pointer="control"
      aria-label="取消引用"
      title="取消引用"
      onPointerDown={stopEventPropagation}
      onDoubleClick={stopEventPropagation}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') stopEventPropagation(event)
      }}
      onClick={(event) => {
        stopEventPropagation(event)
        onRemove()
      }}
    >
      <Icon name="close" size={14} />
    </button>
  )
}

export function ImageSourceRemoveButton({ editor, nodeId, mediaId }: {
  editor: Editor
  nodeId: TLShapeId
  mediaId: string
}): React.JSX.Element | null {
  const editable = useCanRemoveReferences(editor, nodeId)
  if (!editable) return null
  return <ReferenceRemoveButton overlay onRemove={() => {
    const reference = readConnectedNodeInputs(editor, nodeId).find(({ targetPortId, value }) =>
      targetPortId === 'in-image' && value?.kind === 'image' && value.mediaId === mediaId
    )
    if (!reference || !removeNodeReferences(editor, nodeId, [reference])) toast('当前引用无法取消')
  }} />
}
