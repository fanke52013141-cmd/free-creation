import type { ComponentProps, CSSProperties } from 'react'
import './range-input.css'

type RangeInputProps = Omit<ComponentProps<'input'>, 'type' | 'value' | 'defaultValue'> & {
  value: number
}

export function RangeInput({
  className,
  min = 0,
  max = 100,
  value,
  style,
  ...props
}: RangeInputProps): React.JSX.Element {
  const span = Number(max) - Number(min)
  const ratio = span > 0 ? (value - Number(min)) / span : 0
  const fill = Math.min(1, Math.max(0, ratio)) * 100
  const rangeStyle = { ...style, '--range-fill': `${fill}%` } as CSSProperties

  return (
    <input
      {...props}
      type="range"
      className={className ? `ui-range ${className}` : 'ui-range'}
      min={min}
      max={max}
      value={value}
      style={rangeStyle}
    />
  )
}
