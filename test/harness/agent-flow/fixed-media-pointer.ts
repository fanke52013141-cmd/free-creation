// QA only. sendInputEvent requires a focused BrowserWindow; this fixture is
// deliberately hidden. Drive Chromium's own hit-testing and pointer capture
// instead of synthesizing DOM events, selecting the shape, or moving it by API.
import type { WebContents } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Kind = 'video' | 'audio' | 'img'
interface Point {
  x: number
  y: number
}

export async function verifyFixedMediaPointer(
  contents: WebContents,
  directory: string,
  assetId: string,
  kind: Kind
): Promise<void> {
  const driver = contents.debugger
  const prefix = kind.toUpperCase() + '_FIXED_'
  const setup = `
    const id=${JSON.stringify(assetId)},kind=${JSON.stringify(kind)};
    const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
    const shape=editor.getShape(id);
    const preview=document.querySelector('[data-node-id="'+CSS.escape(id)+'"] [data-node-interactive="media-preview"]');
    const mask=document.querySelector('.media-preview-mask');
  `
  const read = <T>(body: string): Promise<T> =>
    contents.executeJavaScript(`(async()=>{${setup}${body}})()`)
  const waitFor = async <T>(body: string, code: string): Promise<T> => {
    for (let i = 0; i < 60; i++) {
      const value = await read<T | null>(body)
      if (value) return value
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(prefix + code)
  }
  const center = (): Promise<Point> =>
    waitFor<Point>(`
      if(!preview || mask) return null;
      const box=preview.getBoundingClientRect();
      const x=Math.round(box.x+box.width/2);
      const y=Math.round(box.y+(kind==='audio'?10:box.height/2));
      const hit=document.elementFromPoint(x,y);
      return box.width>0 && box.height>0 && hit && preview.contains(hit) ? {x,y} : null;
    `, 'HIT_TEST_FAILED')
  const mouse = async (
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
    point: Point,
    clickCount = 0,
    dragging = false
  ): Promise<void> => {
    await driver.sendCommand('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: type === 'mouseMoved' && !dragging ? 'none' : 'left',
      buttons: type === 'mousePressed' || dragging ? 1 : 0,
      clickCount
    })
  }
  const click = async (point: Point, count = 1): Promise<void> => {
    await mouse('mousePressed', point, count)
    await mouse('mouseReleased', point, count)
  }

  driver.attach('1.3')
  try {
    await driver.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await read(`
      editor.selectNone();
      editor.centerOnPoint(editor.getShapePageBounds(id).center);
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    `)
    contents.invalidate()
    const point = await center()
    await mouse('mouseMoved', point)
    await click(point)
    await waitFor('return editor.getSelectedShapeIds().includes(id) && !mask;', 'CLICK_FAILED')

    // Re-read after selection: a toolbar or refit can change the layout.
    const from = await center()
    const before = await read<Point>('return {x:shape.x,y:shape.y};')
    const to = { x: from.x + 45, y: from.y + 25 }
    await mouse('mouseMoved', from)
    await mouse('mousePressed', from, 1)
    await mouse('mouseMoved', { x: from.x + 20, y: from.y + 10 }, 0, true)
    await mouse('mouseMoved', to, 0, true)
    await mouse('mouseReleased', to, 1)
    await waitFor(
      `return !mask && editor.getSelectedShapeIds().includes(id)
        && shape.x>${before.x} && shape.y>${before.y};`,
      'DRAG_FAILED'
    )
    const after = await center()
    await mouse('mouseMoved', after)
    await click(after)
    await click(after, 2)
    await waitFor('return !!mask?.querySelector(kind);', 'PREVIEW_FAILED')

    for (const type of ['keyDown', 'keyUp']) {
      await driver.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27
      })
    }
    await waitFor('return !mask;', 'PREVIEW_CLOSE_FAILED')
  } catch (error) {
    // Do not include raw media, prompts or API payloads in debug metadata.
    const debug = await read(`
      const box=preview?.getBoundingClientRect();
      const hit=box && document.elementFromPoint(box.x+box.width/2,box.y+(kind==='audio'?10:box.height/2));
      return {kind,focused:document.hasFocus(),selected:editor.getSelectedShapeIds().includes(id),
        state:editor.getPath(),previewOpen:!!mask,hit:hit?.tagName,insidePreview:!!preview?.contains(hit),
        width:box?.width,height:box?.height,x:shape?.x,y:shape?.y};
    `).catch(() => ({ kind, unavailable: true }))
    writeFileSync(join(directory, 'pointer-debug.json'), JSON.stringify(debug))
    const screenshot = await contents.capturePage().catch(() => null)
    if (screenshot) writeFileSync(join(directory, 'pointer-failure.png'), screenshot.toPNG())
    throw error
  } finally {
    if (driver.isAttached()) driver.detach()
  }
}
