import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFlowRendererTrust } from '../src/main/agent-flow/flow-renderer-trust'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nativeWorkspaceConfirmation } from '../src/main/agent-flow/workspace-native-confirm'
import { HUMAN_DECISION_TIMEOUT_MS } from '../src/shared/agent-access/ops/common'

const trustedPage = 'file:///tmp/synthetic-workspace/renderer/index.html'
function fixture(pages: readonly string[] = [trustedPage], initialUrl = trustedPage) {
  let liveUrl = initialUrl
  const frame = {
    get url() {
      return liveUrl
    },
    detached: false,
    isDestroyed: () => false
  }
  const wc = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false })
  const fake = Object.assign(new EventEmitter(), {
    webContents: wc,
    isDestroyed: () => false,
    isVisible: () => true
  })
  let current: BrowserWindow | null = fake as unknown as BrowserWindow
  let signal: AbortSignal | undefined,
    reply: ((result: { response: number }) => void) | undefined,
    calls = 0
  const invoke = () =>
    nativeWorkspaceConfirmation(
      () => current,
      pages,
      { title: 'synthetic', message: 'QA only' },
      async (_parent, opts) => {
        calls++
        signal = opts.signal
        return new Promise((yes) => {
          reply = yes
        })
      }
    )
  return {
    invoke,
    fake,
    wc,
    signal: () => signal,
    calls: () => calls,
    reply: (n: number) => reply?.({ response: n }),
    swap: () => {
      current = null
    },
    navigate: () => {
      liveUrl = 'https://untrusted.invalid/'
      wc.emit('did-start-navigation')
    },
    setUntrusted: () => {
      liveUrl = 'file:///tmp/other.html'
    }
  }
}
afterEach(() => vi.useRealTimers())
describe('native consent lifecycle (synthetic window, not human approval)', () => {
  it('times out and aborts the native dialog; a subsequent affirmative result cannot revive permission', async () => {
    vi.useFakeTimers()
    const f = fixture(),
      pending = f.invoke()
    expect(f.calls()).toBe(1)
    await vi.advanceTimersByTimeAsync(HUMAN_DECISION_TIMEOUT_MS)
    await expect(pending).resolves.toBe(false)
    expect(f.signal()?.aborted).toBe(true)
    f.reply(1)
    await Promise.resolve()
    expect(f.wc.listenerCount('did-start-navigation')).toBe(0)
  })
  it('declines on navigation, hidden or replaced windows, invalid frame/URL, process crash and dismissal', async () => {
    for (const event of [
      'navigate',
      'hide',
      'changedWindow',
      'changedFrame',
      'render-process-gone',
      'closed',
      'cancel',
      'untrusted'
    ] as const) {
      const f = fixture()
      if (event === 'untrusted') f.setUntrusted()
      const pending = f.invoke()
      if (event === 'navigate') f.navigate()
      if (event === 'hide' || event === 'closed') f.fake.emit(event)
      if (event === 'render-process-gone') f.wc.emit(event)
      if (event === 'changedWindow') f.swap()
      if (event === 'changedFrame') f.wc.mainFrame = { ...f.wc.mainFrame }
      f.reply(event === 'cancel' ? 0 : 1)
      await expect(pending).resolves.toBe(false)
      expect(f.calls()).toBe(event === 'untrusted' ? 0 : 1)
    }
  })
  it('accepts only a timely explicit positive native callback from the original live document', async () => {
    const f = fixture(),
      pending = f.invoke()
    f.reply(1)
    expect(await pending).toBe(true)
    expect(f.wc.listenerCount('did-start-navigation')).toBe(0)
  })
})

it('same selected main file protects the native discussion confirmation from old chunk sibling and other pages', async () => {
  const path = resolve('synthetic/out/renderer/index.html')
  const exact = pathToFileURL(path).href
  const trust = createFlowRendererTrust({kind:'file',path})
  const allowed = fixture(trust.pages, exact + '#route')
  const pending = allowed.invoke()
  expect(allowed.calls()).toBe(1)
  allowed.reply(0)
  await expect(pending).resolves.toBe(false)
  for (const bad of [pathToFileURL(resolve('synthetic/out/main/renderer/index.html')).href,
    pathToFileURL(resolve('other/out/renderer/index.html')).href,exact+'?other', 'http://localhost:5173/']) {
    const rejected = fixture(trust.pages,bad)
    await expect(rejected.invoke()).resolves.toBe(false)
    expect(rejected.calls()).toBe(0)
  }
  const badDevelopment = createFlowRendererTrust({kind:'development',url:'https://example.invalid/'})
  const rejected = fixture(badDevelopment.pages,'https://example.invalid/')
  await expect(rejected.invoke()).resolves.toBe(false)
  expect(rejected.calls()).toBe(0)
})
