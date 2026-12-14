// QA only. Drive trusted Chromium input through the hidden Electron window.
// Don't select, move, or open the asset on behalf of the user.
import type { WebContents } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

type Kind = 'video' | 'audio' | 'img'
type Phase = 'setup' | 'click' | 'drag' | 'preview' | 'escape'
interface Point {
  x: number
  y: number
}

export async function withFixedMediaPointerSession<T>(
  contents: WebContents,
  run: () => Promise<T>
): Promise<T> {
  const driver = contents.debugger
  // Keep focus emulation across the three assets, saves and screenshots. Detaching
  // between assets resets CDP focus in native Electron, unlike a browser stub.
  if (driver.isAttached()) return run()
  driver.attach('1.3')
  try {
    await driver.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    return await run()
  } finally {
    if (driver.isAttached()) driver.detach()
  }
}

export async function verifyFixedMediaPointer(
  contents: WebContents,
  directory: string,
  assetId: string,
  kind: Kind,
  verifyOpen?: (contents: WebContents) => Promise<void>
): Promise<void> {
  await withFixedMediaPointerSession(contents, async () => {
    const driver = contents.debugger
    const prefix = kind.toUpperCase() + '_FIXED_'
    const setup = `
      const id=${JSON.stringify(assetId)},kind=${JSON.stringify(kind)};
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
      const surface=()=>document.querySelector('[data-node-id="'+CSS.escape(id)+'"] [data-node-interactive="media-preview"]');
      const preview=surface(),mask=document.querySelector('.media-preview-mask');
      const canvas=editor.getContainer().querySelector('.tl-canvas');
      const probe=window.__fixedMediaPointerProbe;
      const target=(el,body=preview)=>{
        if(!el)return 'none';
        if(el.closest('.media-preview-mask'))return 'modal';
        if(body?.contains(el)){
          const control=el.closest('button,input,textarea,select,a,[contenteditable="true"],[data-node-pointer="control"]');
          return control && body.contains(control) && control.dataset.nodePointer!=='surface' ? 'control' : 'surface';
        }
        const node=el.closest('[data-node-id]');
        if(node)return node.dataset.nodeId===id?'same-card':'other-card';
        return canvas?.contains(el)?'canvas':'outside';
      };
      const hit=(point)=>target(document.elementFromPoint(point.x,point.y));
      const selected=editor.getSelectedShapeIds(),isSelected=selected.length===1&&selected[0]===id;
      const settled=()=>editor.getPath()==='select.idle'
        && !editor.inputs.getIsPointing() && !editor.inputs.getIsDragging()
        && !canvas?.hasPointerCapture(probe?.pointerId??1);
      const seen=(type,match)=>probe?.events.some(event=>event.phase===probe.phase
        && event.type===type && event.trusted && (!match||match(event)));
    `
    const read = <T>(body: string): Promise<T> =>
      contents.executeJavaScript(`(async()=>{${setup}${body}})()`)
    const waitFor = async <T>(body: string, code: string): Promise<T> => {
      for (let i = 0; i < 60; i++) {
        const value = await read<T | null>(body)
        if (value) return value
        await delay(50)
      }
      throw new Error(prefix + code)
    }
    const stage = (phase: Phase): Promise<void> =>
      read(`probe.phase=${JSON.stringify(phase)};`)
    const mouse = async (
      type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
      point: Point,
      clickCount = 0,
      dragging = false
    ): Promise<void> => {
      await driver.sendCommand('Input.dispatchMouseEvent', {
        type,
        ...point,
        pointerType: 'mouse',
        button: type === 'mouseMoved' && !dragging ? 'none' : 'left',
        buttons: type === 'mousePressed' || dragging ? 1 : 0,
        clickCount
      })
    }
    const hover = async (): Promise<Point> => {
      const point = await waitFor<Point>(`
        if(!preview || mask || !settled())return null;
        const box=preview.getBoundingClientRect();
        // CDP expects CSS viewport pixels, not screen or physical/DPR pixels.
        // Use a genuine, visible interior point rather than audio's fixed y+10.
        for(const [fx,fy] of [[0.5,kind==='audio'?0.35:0.5],[0.3,0.5],[0.7,0.5],[0.5,0.7]]){
          const point={x:Math.round(box.left+box.width*fx),y:Math.round(box.top+box.height*fy)};
          if(box.width>0 && box.height>0 && hit(point)==='surface')return point;
        }
        return null;
      `, 'HIT_TEST_FAILED')
      await mouse('mouseMoved', point)
      // Hover can move the shell. Compare the same CSS hit and actual geometry
      // on two observations. Hidden Electron windows need not service rAF within
      // an arbitrary frame deadline, even while snapshots and input work normally.
      await read('probe.hoverGeometry=null;')
      await waitFor(`
        const point=${JSON.stringify(point)};
        if(!preview || mask || !settled() || hit(point)!=='surface'){
          probe.hoverGeometry=null;
          return false;
        }
        const box=preview.getBoundingClientRect();
        const geometry=[box.x,box.y,box.width,box.height,innerWidth,innerHeight,devicePixelRatio]
          .map(value=>Math.round(value*4)).join(',');
        const stable=geometry===probe.hoverGeometry;
        probe.hoverGeometry=geometry;
        return stable;
      `, 'HIT_TEST_FAILED')
      return point
    }
    const click = async (point: Point, count: number): Promise<void> => {
      await mouse('mousePressed', point, count)
      await mouse('mouseReleased', point, count)
    }

    try {
      const clickWindow = await read<number>(`
        editor.selectNone();
        editor.centerOnPoint(editor.getShapePageBounds(id).center);
        const events=[], controller=new AbortController();
        const state={events,controller,phase:'setup',pointerId:1};
        window.__fixedMediaPointerProbe=state;
        for(const type of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture','click','dblclick','keydown']){
          window.addEventListener(type,event=>{
            if(type==='keydown'&&event.key!=='Escape')return;
            if(event.pointerId)state.pointerId=event.pointerId;
            const x=event.clientX,y=event.clientY,pt={x,y},body=surface();
            events.push({phase:state.phase,type,trusted:event.isTrusted,detail:event.detail,
              x,y,buttons:event.buttons,target:target(event.target instanceof Element ? event.target : null,body),
              hit:Number.isFinite(x)&&Number.isFinite(y)?target(document.elementFromPoint(x,y),body):'none'});
            if(events.length>36)events.shift();
          },{capture:true,signal:controller.signal});
        }
        return editor.options.doubleClickDurationMs;
      `)
      contents.invalidate()
      await stage('click')
      const point = await hover()
      await click(point, 1)
      await waitFor(`
        return settled() && isSelected && !mask
          && seen('pointerdown',event=>event.hit==='surface')
          && seen('pointerup',event=>event.hit==='surface')
          && seen('click',event=>event.detail===1);
      `, 'CLICK_FAILED')

      // Separate a deliberate click from the subsequent drag. tldraw gives two
      // nearby presses within this configured window multi-click semantics.
      await delay(clickWindow)
      await stage('drag')
      const from = await hover()
      const before = await read<Point>('const shape=editor.getShape(id);return {x:shape.x,y:shape.y};')
      const to = { x: from.x + 45, y: from.y + 25 }
      // A simulated drag is not a click. Giving release clickCount=1 makes
      // Chromium emit a click, especially when the dragged asset follows the
      // pointer and the next double-click lands at the same pixel.
      await mouse('mousePressed', from)
      await mouse('mouseMoved', { x: from.x + 20, y: from.y + 10 }, 0, true)
      await mouse('mouseMoved', to, 0, true)
      await mouse('mouseReleased', to)
      await waitFor(`
        const shape=editor.getShape(id);
        return settled() && !mask && isSelected && shape.x>${before.x} && shape.y>${before.y}
          && seen('pointerdown',event=>event.hit==='surface') && seen('pointermove',event=>event.buttons===1)
          && seen('pointerup') && !seen('click');
      `, 'DRAG_FAILED')

      await stage('preview')
      const after = await hover()
      await click(after, 1)
      await click(after, 2)
      await waitFor(`
        const inline=preview?.parentElement?.querySelector(kind), modal=mask?.querySelector(kind);
        const source=inline?.getAttribute('src');
        return !!source && modal?.getAttribute('src')===source
          && seen('dblclick',event=>event.detail===2 && event.hit==='surface');
      `, 'PREVIEW_FAILED')
      await verifyOpen?.(contents)

      await stage('escape')
      for (const type of ['keyDown', 'keyUp']) {
        await driver.sendCommand('Input.dispatchKeyEvent', {
          type,
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27
        })
      }
      await waitFor("return !mask && seen('keydown');", 'PREVIEW_CLOSE_FAILED')
    } catch (error) {
      // Safe to print in CI: only gesture categories, geometry and booleans.
      // Never include shape IDs, CSS/DOM text, URLs, prompts or media bytes.
      const debug = await read(`
        const shape=editor.getShape(id),box=preview?.getBoundingClientRect(),cam=editor.getCamera();
        const bounds=box?{x:box.x,y:box.y,width:box.width,height:box.height}:null;
        const p=box?{x:box.x+box.width/2,y:box.y+box.height/2}:null;
        return {kind,phase:probe?.phase,focused:document.hasFocus(),editorFocused:editor.getIsFocused(),
          state:editor.getPath(),selected:isSelected,selectedCount:selected.length,
          previewOpen:!!mask,hit:p?hit(p):'none',
          geometryHit:p?editor.getShapeAtPoint(editor.screenToPage(p),{hitInside:true})?.id===id:false,
          bounds,shape:shape?{x:shape.x,y:shape.y}:null,zoom:cam.z,
          viewport:{width:innerWidth,height:innerHeight,deviceScale:devicePixelRatio},
          events:probe?.events??[]};
      `).catch(() => ({ kind, unavailable: true }))
      writeFileSync(join(directory, 'pointer-debug.json'), JSON.stringify(debug))
      const screenshot = await contents.capturePage(undefined, { stayHidden: true }).catch(() => null)
      if (screenshot) writeFileSync(join(directory, 'pointer-failure.png'), screenshot.toPNG())
      throw error
    } finally {
      await read('probe?.controller.abort(); delete window.__fixedMediaPointerProbe;').catch(
        () => undefined
      )
    }
  })
}
