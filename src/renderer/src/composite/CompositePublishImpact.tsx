import type { CompositeManifest } from '@shared/composite/manifest'
import { planCompositeUpgrade } from '@shared/composite/upgrade'

interface Props {
  previous: CompositeManifest
  next: CompositeManifest
}

function getPublishChanges({ previous, next }: Props): { important: string[]; additions: string[]; requiredCount: number } {
  const { impact } = planCompositeUpgrade(previous, next, [])
  const portLabels = new Map<string, string>([
    ...previous.inputs.map((port) => [`in-${port.id}`, port.label] as const),
    ...previous.outputs.map((port) => [`out-${port.id}`, port.label] as const),
    ...next.inputs.map((port) => [`in-${port.id}`, port.label] as const),
    ...next.outputs.map((port) => [`out-${port.id}`, port.label] as const)
  ])
  const label = (id: string): string => portLabels.get(id) ?? '连接项'
  const required = new Set(
    next.inputs.filter((input) => input.required).map((input) => `in-${input.id}`)
  )
  const requiredChanges = [
    ...impact.addedInputs
      .filter((id) => required.has(id))
      .map((id) => `新增必填项「${label(id)}」`),
    ...impact.requiredChanged
      .filter((change) => required.has(change.portId) && change.to)
      .map((change) => `「${label(change.portId)}」改为必填`)
  ]
  const important = [
    ...requiredChanges,
    ...impact.defaultChanged.map(change => `「${label(change.portId)}」${change.change==='removed'?'移除':change.change==='added'?'新增':'替换'}默认值`),
    ...impact.narrowedGroups.map(group => `互斥输入要求恰好一路：${group.portIds.map(label).join('、')}`),
    ...impact.removedInputs.map((id) => `移除输入「${label(id)}」`),
    ...impact.removedOutputs.map((id) => `移除产出「${label(id)}」`),
    ...impact.typeChanged.map((change) => `「${label(change.portId)}」的格式有变化`),
    ...impact.schemaChanged.map((change) => `「${label(change.portId)}」的数据结构有变化`),
    ...impact.cardinalityChanged.map((change) => `「${label(change.portId)}」允许的数量有变化`)
  ]
  const additions = [
    ...impact.addedInputs
      .filter((id) => !required.has(id))
      .map((id) => `新增可选项「${label(id)}」`),
    ...impact.requiredChanged
      .filter((change) => !change.to)
      .map((change) => `「${label(change.portId)}」改为可选`),
    ...impact.addedOutputs.map((id) => `新增产出「${label(id)}」`)
  ]
  return { important, additions, requiredCount: requiredChanges.length }
}

export function PublishImpactShortcut(props: Props): React.JSX.Element | null {
  const { important, requiredCount } = getPublishChanges(props)
  if (!important.length) return null
  const others = important.length - requiredCount
  const summary = [
    `v${props.next.version}`,
    requiredCount ? `新增必填 ${requiredCount} 项` : '',
    others ? `${requiredCount ? '其他影响' : '升级影响'} ${others} 项` : ''
  ].filter(Boolean).join(' · ')
  return (
    <button type="button" className="wf-impact-shortcut" aria-label={`查看 ${important.length} 项升级影响：${summary}`} title={important.join('；')}
      onClick={(event) => {
        const section = event.currentTarget.closest('[role="dialog"]')?.querySelector<HTMLElement>('[data-testid="composite-publish-impact"]')
        section?.focus({ preventScroll: true })
        section?.scrollIntoView({ block: 'nearest' })
      }}>
      {summary} ›
    </button>
  )
}

export function CompositePublishImpact({ previous, next }: Props): React.JSX.Element {
  const { important, additions } = getPublishChanges({ previous, next })
  const dependencies = (next.dependencies ?? []).filter((item) => item.kind === 'capability')

  return (
    <section
      className="wf-save-section"
      aria-label="发布影响"
      tabIndex={-1}
      data-testid="composite-publish-impact"
    >
      <h3>发布 v{next.version}</h3>
      <p className="wf-save-hint">
        当前最新版本是 v{previous.version}。已有实例继续使用各自的版本。
      </p>
      {important.length > 0 && (
        <div className="wf-save-impact-warning">
          <strong>升级时请留意</strong>
          <ul>
            {[...new Set(important)].map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}
      {additions.length > 0 && <p className="wf-save-hint">{[...new Set(additions)].join('、')}</p>}
      {dependencies.length > 0 && (
        <details className="wf-advanced">
          <summary>引用的节点流版本</summary>
          <ul>
            {dependencies.map((item) => (
              <li key={`${item.id}@${item.version}`}>
                {item.id} · v{item.version}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
