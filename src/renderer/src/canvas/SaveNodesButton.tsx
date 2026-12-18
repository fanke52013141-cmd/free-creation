import { Icon } from '../components/Icon'

export function SaveNodesButton({ onClick, iconOnly = false }: {
  onClick: () => void
  iconOnly?: boolean
}): React.JSX.Element {
  return (
    <button type="button" className={iconOnly ? 'ms-btn ms-template save-nodes-button' : 'node-menu-item save-nodes-button'} data-tool="node-library" aria-label="保存节点" onClick={onClick}>
      <Icon name="node-library" size={16} />
      {!iconOnly && <span>保存节点</span>}
    </button>
  )
}
