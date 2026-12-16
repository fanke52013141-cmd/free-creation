import * as Select from '@radix-ui/react-select'
import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactElement,
  type ReactNode
} from 'react'
import { Icon } from './Icon'

const EMPTY_OPTION_ID = '__app_select_empty_option__'

let activeAppSelect: { owner: symbol; close: () => void } | null = null

interface NativeOption {
  id: string
  value: string
  label: ReactNode
  /** 关闭态触发器显示的短标签；缺省回落到完整 label（2026-10-31 对话模型选择器需求）。 */
  triggerLabel: string | null
  disabled: boolean
}

export interface AppSelectChangeEvent {
  target: { value: string }
  currentTarget: { value: string }
}

export interface AppSelectProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'defaultValue' | 'name' | 'onChange' | 'value'
> {
  /** Kept compatible with existing call sites that render native option children. */
  children: ReactNode
  value?: string
  defaultValue?: string
  name?: string
  required?: boolean
  /** Keep menus in front of a modal. All menus avoid viewport edges. */
  modal?: boolean
  menuSide?: 'top' | 'bottom'
  onChange?: (event: AppSelectChangeEvent) => void
}

function collectOptions(children: ReactNode): NativeOption[] {
  const options: NativeOption[] = []
  const textValue = (node: ReactNode): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textValue).join('')
    if (isValidElement(node)) return textValue((node.props as { children?: ReactNode }).children)
    return ''
  }

  const visit = (nodes: ReactNode): void => {
    Children.forEach(nodes, (node) => {
      if (!isValidElement(node)) return
      if (node.type === Fragment) {
        visit((node as ReactElement<{ children?: ReactNode }>).props.children)
        return
      }
      if (node.type !== 'option') return

      const props = node.props as {
        value?: string | number
        disabled?: boolean
        children?: ReactNode
        'data-trigger-label'?: string | number
      }
      const value =
        props.value === undefined ? textValue(props.children).trim() : String(props.value)
      const index = options.length
      const triggerLabel = props['data-trigger-label']
      options.push({
        id: value === '' ? `${EMPTY_OPTION_ID}-${index}` : `app-select-option-${index}`,
        value,
        label: props.children ?? value,
        triggerLabel:
          triggerLabel === undefined || triggerLabel === '' ? null : String(triggerLabel),
        disabled: Boolean(props.disabled)
      })
    })
  }

  visit(children)
  return options
}

/**
 * 关闭态触发器只显示一行，title 提供完整文案（长模型名不被截断到读不全）。
 * 调用方显式 title 与完整 label 不同时合并展示，避免丢信息。
 */
function selectTriggerTitle(option: NativeOption | undefined, fallback?: string): string | undefined {
  const label =
    typeof option?.label === 'string' ? option.label : option?.triggerLabel ?? ''
  if (!label) return fallback
  return fallback && fallback !== label && !label.includes(fallback)
    ? `${label}（${fallback}）`
    : label
}

/**
 * Shared single-select control. It retains the project's existing <option> call-site API while
 * rendering an accessible Radix listbox in a body portal with collision-aware placement.
 */
export function AppSelect({
  className = '',
  children,
  value,
  defaultValue,
  name,
  required,
  disabled,
  modal = false,
  menuSide = 'bottom',
  onChange,
  ...triggerProps
}: AppSelectProps): React.JSX.Element {
  const options = useMemo(() => collectOptions(children), [children])
  const initialValue = defaultValue ?? options[0]?.value ?? ''
  const [uncontrolledValue, setUncontrolledValue] = useState(initialValue)
  const [open, setOpen] = useState(false)
  const [preferredHeight, setPreferredHeight] = useState<number>()
  const owner = useRef(Symbol('app-select'))
  const triggerRef = useRef<HTMLButtonElement>(null)
  const closeOnTriggerClick = useRef(false)
  const contentRef = useRef<HTMLDivElement>(null)
  const selectedValue = value === undefined ? uncontrolledValue : value
  const selectedOption = options.find((option) => option.value === selectedValue)

  const closeSelect = useCallback((): void => {
    if (activeAppSelect?.owner === owner.current) activeAppSelect = null
    setOpen(false)
  }, [])

  // Preserve each control's preferred direction, even for a long list. Only let
  // Radix flip it when the requested side cannot fit a useful group of rows.
  const sizeForTrigger = useCallback((): void => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const space = menuSide === 'top' ? rect.top : window.innerHeight - rect.bottom
    const height = Math.floor(space - 8 - 4 - 2) // edge, trigger offset, rounding
    setPreferredHeight(height >= 144 ? Math.min(height, 362) : undefined)
  }, [menuSide])

  useEffect(() => {
    if (!open) return
    window.addEventListener('resize', sizeForTrigger)
    return () => window.removeEventListener('resize', sizeForTrigger)
  }, [open, sizeForTrigger])

  const handleOpenChange = (nextOpen: boolean): void => {
    if (nextOpen) {
      sizeForTrigger()
      activeAppSelect?.close()
      activeAppSelect = { owner: owner.current, close: () => setOpen(false) }
    } else if (activeAppSelect?.owner === owner.current) {
      activeAppSelect = null
    }
    setOpen(nextOpen)
  }

  // 画布与节点外壳会在 pointerdown 冒泡路径上 stopPropagation，Radix 的 document 级
  // dismiss 监听（冒泡阶段）收不到外部点击，下拉会一直悬着。这里改用捕获阶段监听，
  // 统一保证点击外部即关闭；触发器的第二次点击由自身处理。
  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node)) return
      if (triggerRef.current?.contains(event.target)) {
        if (event.button !== 0) return
        closeOnTriggerClick.current = true
        event.preventDefault()
        event.stopImmediatePropagation()
        closeSelect()
        return
      }
      if (contentRef.current?.contains(event.target)) return
      closeSelect()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [open, closeSelect])

  useEffect(
    () => () => {
      if (activeAppSelect?.owner === owner.current) activeAppSelect = null
    },
    []
  )

  const notifyChange = (optionId: string): void => {
    const option = options.find((candidate) => candidate.id === optionId)
    if (!option || option.disabled) return

    if (value === undefined) setUncontrolledValue(option.value)
    onChange?.({ target: { value: option.value }, currentTarget: { value: option.value } })
  }

  return (
    <Select.Root
      open={open}
      onOpenChange={handleOpenChange}
      value={selectedOption?.id ?? ''}
      onValueChange={notifyChange}
      required={required}
      disabled={disabled}
    >
      <Select.Trigger
        ref={triggerRef}
        {...triggerProps}
        style={open ? { ...triggerProps.style, pointerEvents: 'auto' } : triggerProps.style}
        onPointerDownCapture={(event) => {
          triggerProps.onPointerDownCapture?.(event)
          closeOnTriggerClick.current = open && event.button === 0 && !event.defaultPrevented
        }}
        onClickCapture={(event) => {
          triggerProps.onClickCapture?.(event)
          const shouldClose = closeOnTriggerClick.current
          closeOnTriggerClick.current = false
          if (!shouldClose || event.defaultPrevented) return
          event.preventDefault()
          event.stopPropagation()
          closeSelect()
        }}
        className={`app-select app-select-trigger ${className}`.trim()}
        aria-haspopup="listbox"
        title={selectTriggerTitle(selectedOption, triggerProps.title)}
      >
        {/* 有 triggerLabel 的选项：关闭态显示短标签（如仅模型名），下拉里仍展示完整 label */}
        <Select.Value placeholder={selectedValue}>
          {selectedOption?.triggerLabel ? (
            <span className="app-select-value">{selectedOption.triggerLabel}</span>
          ) : undefined}
        </Select.Value>
        <Select.Icon className="app-select-chevron" aria-hidden="true">
          <span />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          ref={contentRef}
          style={{ maxHeight: preferredHeight }}
          className={`app-select-content${modal ? ' app-select-content-modal' : ''}`}
          position="popper"
          side={menuSide}
          avoidCollisions
          align="start"
          sideOffset={4}
          collisionPadding={8}
          sticky="partial"
          onCloseAutoFocus={(event) => {
            // An option may open a new layer (e.g. 编辑分类). Radix restores
            // focus asynchronously, after the new dialog has already focused.
            const confirms = document.querySelectorAll('.modal-shell-overlay--confirm')
            const layers = confirms.length ? confirms : document.querySelectorAll('.modal-shell-overlay')
            const top = layers[layers.length - 1]
            const active = document.activeElement
            // The deferred restore also runs after focus has already moved to another
            // control (e.g. the next checkbox). Never take that focus back.
            const focusMoved =
              active?.isConnected &&
              active !== document.body &&
              active !== document.documentElement &&
              active !== triggerRef.current &&
              !active.hasAttribute('data-radix-focus-guard') &&
              !(event.target instanceof Node && event.target.contains(active))
            if (focusMoved || (top && !top.contains(triggerRef.current))) event.preventDefault()
          }}
          onPointerDownOutside={(event) => {
            if (event.target instanceof Node && triggerRef.current?.contains(event.target))
              event.preventDefault()
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
        >
          <Select.ScrollUpButton className="app-select-scroll-hint" aria-hidden="true">
            <Icon name="chevron-up" size={14} />
          </Select.ScrollUpButton>
          <Select.Viewport className="app-select-viewport">
            {options.map((option) => (
              <Select.Item
                key={option.id}
                className="app-select-item"
                value={option.id}
                disabled={option.disabled}
                title={typeof option.label === 'string' ? option.label : undefined}
              >
                <Select.ItemText>{option.label}</Select.ItemText>
                <Select.ItemIndicator className="app-select-item-check">
                  <Icon name="check" size={14} aria-hidden="true" />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
          <Select.ScrollDownButton className="app-select-scroll-hint" aria-hidden="true">
            <Icon name="chevron-down" size={14} />
          </Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
      {name && <input type="hidden" name={name} value={selectedValue} disabled={disabled} />}
    </Select.Root>
  )
}
