import { Icon } from '../components/Icon'

export function SaveNodesButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <button type="button" className="save-nodes-button" data-tool="node-library" onClick={onClick}>
      <Icon name="workflow" size={16} />
      <span>保存节点</span>
    </button>
  )
}
