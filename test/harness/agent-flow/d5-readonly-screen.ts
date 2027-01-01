import assert from 'node:assert/strict'
import type { BrowserWindow } from 'electron'
import { activateNativePointerWindow } from './native-pointer-window'

// Only read GUI state and send a genuine mouse event at the hit-tested control. Never invoke
// the panel store, dispatch fabricated DOM actions, select an approval, or bypass overlays.
export async function verifyD5NoStaleScreen(
  win: BrowserWindow,
  rootId: string,
  writerId: string,
  directory: string,
  mark: (step: string) => void
): Promise<void> {
  mark('gui-focus')
  const [width, height] = win.getContentSize()
  await activateNativePointerWindow(win, { width, height }, directory)
  const evalUI = (js: string): Promise<unknown> => win.webContents.executeJavaScript(js)
  const wait = async <T>(read: () => Promise<T | null>, label: string): Promise<T> => {
    const until = Date.now() + 12000
    do {
      const found = await read()
      if (found !== null) return found
      await new Promise((r) => setTimeout(r, 100))
    } while (Date.now() < until)
    throw Error('D5_SCREEN_' + label)
  }
  const pointer = async (find: string, double = false): Promise<void> => {
    assert.ok(
      win.isVisible() && win.isFocused() && !win.isMinimized() && win.webContents.isFocused(),
      'D5_NATIVE_FOCUS_LOST'
    )
    const point = await wait(async () => {
      return (await evalUI(
        `(()=>{const el=${find};if(!el||el.disabled)return null;el.scrollIntoView({block:'nearest',inline:'nearest'});const r=el.getBoundingClientRect(),x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);if(!r.width||!r.height||!el.contains(document.elementFromPoint(x,y)))return null;return{x,y}})()`
      )) as { x: number; y: number } | null
    }, 'TARGET_NOT_HITTABLE')
    assert.ok(
      win.isFocused() && win.webContents.isFocused() && (await evalUI('document.hasFocus()')),
      'D5_NATIVE_FOCUS_LOST'
    )
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point })
    for (let i = 1; i <= (double ? 2 : 1); i++) {
      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: i, ...point })
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: i, ...point })
    }
  }
  mark('gui-flow-selection')
  const labels = (await evalUI(
    `(async()=>{const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;return [${JSON.stringify(rootId)},${JSON.stringify(writerId)}].map(id=>editor.getShape(id)?.props.title)})()`
  )) as string[]
  assert.ok(labels.every((x) => typeof x === 'string' && x.length > 0))
  const [flow, stage] = labels
  const combo = `document.querySelector('.flow-stage-rail [aria-label="当前流程"]')`
  // Multiple genuine E6 graphs are present. Pick the exact fixture graph, never the first match.
  const current = await wait(
    async () =>
      (await evalUI(`(()=>{const el=${combo};return el?el.textContent.trim():null})()`)) as
        string | null,
    'FLOW_SELECTOR_MISSING'
  )
  if (current !== flow) {
    await pointer(combo)
    await pointer(
      `(()=>{const a=[...document.querySelectorAll('[role="option"]')].filter(x=>x.textContent.trim()===${JSON.stringify(flow)});return a.length===1?a[0]:null})()`
    )
    await wait(
      async () =>
        (await evalUI(`(${combo})?.textContent.trim()===${JSON.stringify(flow)}?true:null`)) as
          true | null,
      'WRONG_FLOW'
    )
  }
  const target = `(()=>{const a=[...document.querySelectorAll('.flow-stage-rail .flow-stage-pill')].filter(x=>x.querySelector('.flow-stage-name')?.textContent.trim()===${JSON.stringify(stage)});return a.length===1?a[0]:null})()`
  mark('gui-stage-open')
  await pointer(target, true)
  await wait(
    async () =>
      (await evalUI(
        `(async()=>{const s=(await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState();const h=document.querySelector('.ass-overlay .ass-stage-title');return s.kind==='stage-studio'&&s.shapeId===${JSON.stringify(writerId)}&&h?.textContent.trim()===${JSON.stringify(stage)}?true:null})()`
      )) as true | null,
    'WRONG_STUDIO'
  )
  mark('gui-feature-ready')
  // Wait for a visible workspace feature control, which is rendered only after the selected
  // stage, loaded run scope and project feature gate are resolved. This is not instrumentation
  // of the asynchronous discovery hook: its data is attested via the real preload separately.
  await wait(
    async () =>
      (await evalUI(`(async()=>{
    const s=(await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState();
    const h=document.querySelector('.ass-overlay .ass-stage-title');const flow=${combo};
    const b=[...document.querySelectorAll('.ass-overlay button')].filter(x=>x.textContent.trim()==='打开环节试稿');
    if(s.kind!=='stage-studio'||s.shapeId!==${JSON.stringify(writerId)}||h?.textContent.trim()!==${JSON.stringify(stage)}||flow?.textContent.trim()!==${JSON.stringify(flow)}||b.length!==1||b[0].disabled)return null;
    const r=b[0].getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(b[0]).visibility==='visible'?true:null;
  })()`)) as true | null,
    'WORKSPACE_FEATURE_NOT_READY'
  )
  // Complement the separately attested read-only discovery DTO; a missing button alone is not proof.
  mark('gui-absence-observed')
  const forbidden = await evalUI(
    `(()=>{const d=document.querySelector('.ass-overlay');if(!d)throw Error('STUDIO_LOST');return [...d.querySelectorAll('button')].some(x=>['取消预览','更新待更新环节'].includes(x.textContent.trim()))})()`
  )
  assert.equal(forbidden, false)
  mark('gui-returned')
  await pointer(
    `(()=>{const a=[...document.querySelectorAll('.ass-overlay button')].filter(x=>x.textContent.trim()==='返回画布');return a.length===1?a[0]:null})()`
  )
  await wait(
    async () => (await evalUI(`document.querySelector('.ass-overlay')?null:true`)) as true | null,
    'STUDIO_NOT_CLOSED'
  )
}
