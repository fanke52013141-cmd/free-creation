import type { KeyboardEvent } from 'react'

/** 两级菜单共用键盘路径；指针悬停只展开，不主动移动焦点。 */
export function enterNodeGroup(
  event: KeyboardEvent<HTMLButtonElement>,
  open: () => void,
  getList: () => HTMLElement | null
): void {
  if (!['Enter', ' ', 'ArrowRight'].includes(event.key) || event.nativeEvent.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  const trigger = event.currentTarget
  open()
  window.requestAnimationFrame(() => {
    if (trigger !== document.activeElement || trigger.getAttribute('aria-expanded') !== 'true') return
    getList()?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  })
}

export function navigateNodeGroup(
  event: KeyboardEvent<HTMLDivElement>,
  back: () => void
): void {
  if (event.nativeEvent.isComposing) return
  if (event.key === 'Escape' || event.key === 'ArrowLeft') {
    event.preventDefault()
    event.stopPropagation()
    back()
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  const index = buttons.findIndex((button) => button === event.target)
  if (index < 0) return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Home') buttons[0].focus()
  else if (event.key === 'End') buttons[buttons.length - 1].focus()
  else buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus()
}
