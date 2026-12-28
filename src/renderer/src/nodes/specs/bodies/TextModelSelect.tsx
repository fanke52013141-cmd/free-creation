import { stopEventPropagation } from 'tldraw'
import { canTryChatImageInput } from '../../../canvas/chat-vision-readiness'
import { AppSelect } from '../../../components/AppSelect'
import { useTextModelState, type TextModelOption } from './useTextModelState'

/** Shows the effective feature binding without converting it to a fixed model. */
export function TextModelSelect({
  value,
  featureKey,
  onChange,
  disabled,
  id,
  ariaLabel = '模型',
  className = 'gen-select',
  modal,
  requiresImageInput = false,
  menuSide
}: {
  value: string
  featureKey: string
  onChange: (key: string) => void
  disabled?: boolean
  id?: string
  ariaLabel?: string
  className?: string
  modal?: boolean
  requiresImageInput?: boolean
  menuSide?: 'top' | 'bottom'
}): React.JSX.Element {
  const { option, options, loading, reason } = useTextModelState(value, featureKey)
  const selected = value.trim()
  const nameOf = ({ model }: TextModelOption): string => model.name || model.id
  const nameCounts = new Map<string, number>()
  for (const entry of options) {
    const name = nameOf(entry)
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }
  const displayName = (entry: TextModelOption): string => {
    const name = nameOf(entry)
    return (nameCounts.get(name) ?? 0) > 1 ? name + '（' + entry.provider.name + '）' : name
  }
  const defaultLabel = selected
    ? '跟随默认模型'
    : loading
      ? '正在读取默认模型…'
      : option
        ? '跟随默认 · ' + displayName(option)
        : '默认模型不可用'
  return (
    <AppSelect
      id={id}
      aria-label={ariaLabel}
      className={className}
      modal={modal}
      menuSide={menuSide}
      value={selected ? (option?.key ?? selected) : ''}
      disabled={disabled || (!options.length && !selected)}
      title={option?.label ?? reason}
      onPointerDown={stopEventPropagation}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">{defaultLabel}</option>
      {selected && !option && (
        <option value={selected} disabled>
          {loading ? '正在读取模型…' : reason}
        </option>
      )}
      {options.map((entry) => (
        <option
          key={entry.key}
          value={entry.key}
          disabled={requiresImageInput && !canTryChatImageInput(entry.model)}
          data-trigger-label={displayName(entry)}
        >
          {entry.label}{requiresImageInput && (entry.model.verifiedImageInput ? ' · 已验证识图' : canTryChatImageInput(entry.model) ? ' · 已启用识图' : ' · 未启用识图')}
        </option>
      ))}
    </AppSelect>
  )
}
