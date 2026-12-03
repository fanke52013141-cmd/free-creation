import { isShapeId, useEditor, useValue, type TLParentId } from 'tldraw'
import { Icon } from '../components/Icon'
import { projectNodeOutputs } from '../nodes/nodeValues'
import { getNodeType, mediaUrl } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'

const previewKinds = ['video', 'image', 'audio', 'text', 'markdown'] as const

export function CollapsedGroupPreview({ groupId }: { groupId: TLParentId }): React.JSX.Element | null {
  const editor = useEditor()
  const preview = useValue('collapsed group preview', () => {
    if (!isShapeId(groupId)) return undefined
    const nodes = editor.getSortedChildIdsForParent(groupId)
      .map((id) => editor.getShape(id))
      .filter((shape): shape is NodeCardShape => shape?.type === 'node-card')
      .reverse()
      .map((shape) => ({
        shape,
        spec: getNodeType(shape.props.nodeType),
        values: Object.values(projectNodeOutputs(shape))
      }))
    for (const kind of previewKinds) {
      for (const node of nodes) {
        const value = node.values.find((output) => output?.kind === kind)
        if (value) return { ...node, value }
      }
      const source = nodes.find(({ spec }) => spec?.ports.out.some((port) => port.type === kind))
      if (source) return { ...source, value: undefined }
    }
    return nodes[0] && { ...nodes[0], value: undefined }
  }, [editor, groupId])

  if (!preview) return null
  const { shape, spec, value } = preview
  const title = shape.props.title || spec?.label || shape.props.nodeType
  return (
    <div className="node-combo-preview">
      <div className="node-combo-preview-title">
        {spec && <Icon name={spec.icon} size={16} />}
        <strong title={title}>{title}</strong>
      </div>
      {value?.kind === 'video' ? (
        <video src={`${mediaUrl(value.mediaPath)}#t=0.001`} preload="metadata" muted playsInline />
      ) : value?.kind === 'image' ? (
        <img src={mediaUrl(value.mediaPath)} alt="" draggable={false} />
      ) : value?.kind === 'text' || value?.kind === 'markdown' ? (
        <div className="node-combo-preview-text">{value.text}</div>
      ) : spec && (
        <div className="node-combo-preview-icon"><Icon name={spec.icon} size={64} /></div>
      )}
    </div>
  )
}
