// QA-only: a renderer that claims "visible" is not evidence of a native window.
import type { BrowserWindow } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

interface Viewport {
  width: number
  height: number
}

export interface NativePointerWindowObservation {
  expected: Viewport
  native: Viewport & { visible: boolean; focused: boolean; minimized: boolean }
  renderer?: Viewport & {
    dpr: number
    documentFocused: boolean
    visibility: 'hidden' | 'visible'
  }
  webContentsFocused: boolean
}

export function pointerViewport(value: string | undefined): Viewport {
  if (!value || value === 'compact') return { width: 1008, height: 655 }
  if (value === 'wide') return { width: 1366, height: 768 }
  throw new Error('NATIVE_POINTER_VIEWPORT_INVALID')
}

/** The fixture starts shown before loadURL; use real OS/renderer focus, not CDP emulation. */
export async function activateNativePointerWindow(
  window: BrowserWindow,
  expected: Viewport,
  directory: string
): Promise<NativePointerWindowObservation> {
  const contents = window.webContents
  const [width, height] = window.getContentSize()
  if (width !== expected.width || height !== expected.height)
    window.setContentSize(expected.width, expected.height)
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  window.focus()
  contents.focus()

  let observation: NativePointerWindowObservation | undefined
  const deadline = Date.now() + 5000
  do {
    const [width, height] = window.getContentSize()
    const renderer = (await contents
      .executeJavaScript(
        '({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,documentFocused:document.hasFocus(),visibility:document.visibilityState})'
      )
      .catch(() => undefined)) as NativePointerWindowObservation['renderer']
    const native = {
      width,
      height,
      visible: window.isVisible(),
      focused: window.isFocused(),
      minimized: window.isMinimized()
    }
    const webContentsFocused = contents.isFocused()
    observation = { expected, native, renderer, webContentsFocused }
    if (
      native.visible &&
      native.focused &&
      !native.minimized &&
      webContentsFocused &&
      renderer?.documentFocused &&
      renderer.visibility === 'visible' &&
      native.width === expected.width &&
      native.height === expected.height &&
      renderer.width === expected.width &&
      renderer.height === expected.height
    )
      return observation
    await delay(50)
  } while (Date.now() < deadline)
  writeFileSync(
    join(directory, 'pointer-debug.json'),
    JSON.stringify({ kind: 'native-window', phase: 'focus', window: observation })
  )
  throw new Error('NATIVE_POINTER_WINDOW_NOT_READY')
}
