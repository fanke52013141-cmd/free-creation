import type { OfficialFlowTemplate } from '@shared/official-flows'
import { Icon, type IconName } from '../components/Icon'
import { useDragToCanvas } from './drag-to-canvas'
import './official-flow-cards.css'

type Apply = (template: OfficialFlowTemplate, point?: { x: number; y: number }) => void
const icons: Record<OfficialFlowTemplate['category'], IconName> = {
  creative: 'image', storyboard: 'storyboard', media: 'clip'
}

function OfficialFlowCard({ template, onApply }: { template: OfficialFlowTemplate; onApply: Apply }): React.JSX.Element {
  const { startDrag, handleClick } = useDragToCanvas()
  return (
    <button type="button" className="official-flow-card" data-official-flow-id={template.id}
      aria-label={`插入 ${template.name}`} title={`点击或拖到画布：${template.name}`}
      onPointerDown={event => startDrag(event, { label: template.name, icon: icons[template.category] },
        (x, y) => onApply(template, { x, y }))}
      onClick={() => handleClick(() => onApply(template))}>
      <Icon name={icons[template.category]} size={16} />
      <span>{template.name}</span>
      <small>{template.nodeCount} 节点</small>
    </button>
  )
}

export function OfficialFlowCards({ templates, onApply }: {
  templates: OfficialFlowTemplate[]
  onApply: Apply
}): React.JSX.Element {
  return (
    <section aria-label="官方节点流模板" className="official-flow-list">
      {templates.map(template => <OfficialFlowCard key={template.id} template={template} onApply={onApply} />)}
    </section>
  )
}
