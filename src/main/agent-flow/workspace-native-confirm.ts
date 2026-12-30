import type { BrowserWindow, MessageBoxOptions } from 'electron'
import { HUMAN_DECISION_TIMEOUT_MS } from '../../shared/agent-access/ops/common'

type ShowNativeConfirm = (
  owner: BrowserWindow,
  options: MessageBoxOptions
) => Promise<{ response: number }>
type Prompt = Pick<MessageBoxOptions, 'title' | 'message' | 'detail'>
/**
 * This routine is main-only. Lifetime starts before showing the dialog, and can't be prolonged by
 * a late native promise or a congested event loop. A dismissed/late dialog never writes a grant.
 * A visible, trusted app main document is required at both boundaries. Same URL after navigation
 * is not sufficient: invalidate the pending choice even if a renderer subsequently navigates back.
 */
export async function nativeWorkspaceConfirmation(
  getWindow: () => BrowserWindow | null,
  trustedPages: readonly string[],
  prompt: Prompt,
  show: ShowNativeConfirm
): Promise<boolean> {
  const w = getWindow()
  if (!w || w.isDestroyed() || !w.isVisible() || w.webContents.isDestroyed()) return false
  const wc = w.webContents,
    frame = wc.mainFrame
  const href = frame?.url
  const canonicalPage = (url: string): string => {
    const page = new URL(url)
    page.hash = ''
    return page.href
  }
  const frameTrusted = (): boolean => {
    try {
      return (
        !!frame &&
        getWindow() === w &&
        !w.isDestroyed() &&
        w.isVisible() &&
        w.webContents === wc &&
        !wc.isDestroyed() &&
        wc.mainFrame === frame &&
        !frame.detached &&
        !frame.isDestroyed() &&
        !!href &&
        frame.url === href &&
        trustedPages.some((p) => canonicalPage(p) === canonicalPage(href))
      )
    } catch {
      return false
    }
  }
  if (!frameTrusted()) return false
  const ctl = new AbortController(),
    deadline = performance.now() + HUMAN_DECISION_TIMEOUT_MS
  let invalidate = (): void => {}
  const denial = new Promise<false>((resolve) => {
    invalidate = () => {
      ctl.abort()
      resolve(false)
    }
  })
  const timer = setTimeout(invalidate, HUMAN_DECISION_TIMEOUT_MS)
  w.on('close', invalidate)
  w.on('closed', invalidate)
  w.on('hide', invalidate)
  wc.on('did-start-navigation', invalidate)
  wc.on('destroyed', invalidate)
  wc.on('render-process-gone', invalidate)
  try {
    const reply = show(w, {
      ...prompt,
      type: 'question',
      buttons: ['不授权', '允许此操作'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: ctl.signal
    }).then(
      (r) =>
        r.response === 1 && !ctl.signal.aborted && performance.now() < deadline && frameTrusted(),
      () => false
    )
    return await Promise.race([denial, reply])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    w.off('close', invalidate)
    w.off('closed', invalidate)
    w.off('hide', invalidate)
    wc.off('did-start-navigation', invalidate)
    wc.off('destroyed', invalidate)
    wc.off('render-process-gone', invalidate)
  }
}
