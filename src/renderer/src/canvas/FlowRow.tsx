import { Icon, type IconName } from '../components/Icon'
import { useDragToCanvas } from './drag-to-canvas'
import './flow-list.css'

interface FlowRowProps {
  officialId?: string
  name: string
  onApply: (point?: { x: number; y: number }) => void
  onExpand?: () => void
  onEditNodes: () => void
  onEditInfo: () => void
  onDuplicate: () => void
  onDelete: () => void
}

export function FlowRow({
  officialId, name, onApply, onExpand, onEditNodes, onEditInfo, onDuplicate, onDelete
}: FlowRowProps): React.JSX.Element {
  const { startDrag, handleClick } = useDragToCanvas()
  const actions: [string, IconName, () => void][] = [
    ['删除', 'trash', onDelete],
    ['复制', 'copy', onDuplicate],
    ['编辑', 'edit', onEditInfo],
    ['铺开画布', 'focus-canvas', onExpand ?? (() => onApply())],
    ['编辑内部节点', 'workflow', onEditNodes]
  ]
  return (
    <article className="flow-row">
      <button
        type="button"
        className="flow-name"
        data-official-flow-id={officialId}
        aria-label={`插入 ${name}`}
        title={`点击或拖到画布：${name}`}
        onPointerDown={(event) =>
          startDrag(event, { label: name, icon: 'node-library' }, (x, y) => onApply({ x, y }))
        }
        onClick={() => handleClick(() => onApply())}
      >
        {name}
      </button>
      {actions.map(([label, icon, invoke]) => (
        <button key={label} type="button" className="flow-action"
          title={label} aria-label={`${label} ${name}`} onClick={() => invoke()}>
          <Icon name={icon} size={15} />
        </button>
      ))}
    </article>
  )
}
