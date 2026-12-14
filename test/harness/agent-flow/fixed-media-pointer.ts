// QA only. Drive trusted Chromium input through a foreground Electron window.
// Camera setup may expose the target, but the DOM may not yet reflect that camera.
// Never send a press until both the DOM and tldraw hit the same intended surface.
import type { WebContents } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

type Kind = 'video' | 'audio' | 'img'
type Surface = Kind | 'review-label' | 'review-text'
type Phase = 'setup' | 'click' | 'drag' | 'preview' | 'escape'
interface Point {
  x: number
  y: number
}
interface PointerSample {
  point: Point
  geometry: string
}
type ReadProbe = <T>(body: string) => Promise<T>

export async function withFixedMediaPointerSession<T>(
  contents: WebContents,
  run: () => Promise<T>
): Promise<T> {
  const driver = contents.debugger
  // Attach the input driver without pretending that a hidden page has focus.
  if (driver.isAttached()) return run()
  driver.attach('1.3')
  try {
    return await run()
  } finally {
    if (driver.isAttached()) driver.detach()
  }
}

function createPointerProbe(
  contents: WebContents,
  shapeId: string,
  kind: Surface,
  selector: string,
  prefix: string
) {
  const driver = contents.debugger
  const setup = `
    const id=${JSON.stringify(shapeId)},kind=${JSON.stringify(kind)},selector=${JSON.stringify(selector)};
    const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
    const card=()=>document.querySelector('[data-node-id="'+CSS.escape(id)+'"]');
    const surface=()=>card()?.querySelector(selector);
    const preview=surface(),mask=document.querySelector('.media-preview-mask');
    const container=editor.getContainer(),canvas=container.querySelector('.tl-canvas');
    const wrapper=card()?.closest('[data-shape-id]');
    const layer=wrapper?.closest('.tl-html-layer')??canvas?.querySelector('.tl-html-layer.tl-shapes');
    const hasCanvasFocus=()=>document.visibilityState==='visible'&&document.hasFocus()&&editor.getIsFocused();
    const coordinates=(rect)=>rect?[rect.x,rect.y,rect.width,rect.height].map(n=>Math.round(n*100)/100):null;
    const matrix=(node,inline=false)=>{
      if(!node)return null;
      const raw=inline?node.style.transform:getComputedStyle(node).transform;
      try{const {a,b,c,d,e,f}=new DOMMatrixReadOnly(raw==='none'?'':raw);return [a,b,c,d,e,f];}
      catch{return null;}
    };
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
    const geometryHit=(point)=>editor.getShapeAtPoint(editor.screenToPage(point),{hitInside:true})?.id===id;
    const selected=editor.getSelectedShapeIds(),isSelected=selected.length===1&&selected[0]===id;
    const settled=()=>editor.getPath()==='select.idle'
      && !editor.inputs.getIsPointing() && !editor.inputs.getIsDragging()
      && !canvas?.hasPointerCapture(probe?.pointerId??1);
    const seen=(type,match)=>probe?.events.some(event=>event.phase===probe.phase
      && event.type===type && event.trusted && (!match||match(event)));
    const pointerSample=()=>{
      const cardBox=wrapper?.getBoundingClientRect(),box=preview?.getBoundingClientRect();
      const canvasBox=canvas?.getBoundingClientRect(),screen=editor.getViewportScreenBounds();
      const bounds=editor.getShapePageBounds(id),cam=editor.getCamera();
      if(!box||box.width<8||box.height<8||!cardBox||!canvasBox||!bounds||mask||!settled()||!hasCanvasFocus())return null;
      const corner=editor.pageToScreen({x:bounds.x,y:bounds.y});
      // Compare the tldraw positioning wrapper, not the animated -3px card lift.
      // The actual visible, possibly lifted surface still owns DOM hit testing.
      const tolerance=Math.max(1.5,cam.z);
      if(Math.abs(cardBox.x-corner.x)>tolerance||Math.abs(cardBox.y-corner.y)>tolerance
        ||Math.abs(cardBox.width-bounds.w*cam.z)>tolerance||Math.abs(cardBox.height-bounds.h*cam.z)>tolerance
        ||Math.abs(canvasBox.x-screen.x)>1||Math.abs(canvasBox.y-screen.y)>1
        ||Math.abs(canvasBox.width-screen.w)>1||Math.abs(canvasBox.height-screen.h)>1)return null;
      const left=Math.max(box.left,canvasBox.left,0),top=Math.max(box.top,canvasBox.top,0);
      const right=Math.min(box.right,canvasBox.right,innerWidth),bottom=Math.min(box.bottom,canvasBox.bottom,innerHeight);
      const candidates=[];
      if(kind==='review-text'){
        // Hit actual visible glyphs, not the large empty part of the pre block.
        const walk=document.createTreeWalker(preview,NodeFilter.SHOW_TEXT);
        for(let node=walk.nextNode();node&&!candidates.length;node=walk.nextNode()){
          if(!node.textContent?.trim())continue;
          const range=document.createRange();
          range.setStart(node,0);
          range.setEnd(node,Math.min(3,node.length));
          for(const line of range.getClientRects()){
            if(line.width>2)candidates.push({x:Math.round(line.left+1),y:Math.round(line.top+line.height/2)});
          }
        }
      }else{
        for(const [fx,fy] of [[0.5,kind==='audio'?0.35:0.5],[0.3,0.5],[0.7,0.5],[0.5,0.7]])
          candidates.push({x:Math.round(left+(right-left)*fx),y:Math.round(top+(bottom-top)*fy)});
      }
      for(const point of candidates){
        // Keep room for the intentional drag; never generate an out-of-viewport release.
        if(point.x<=left||point.x>=right||point.y<=top||point.y>=bottom
          ||point.x+56>=innerWidth||point.y+26>=innerHeight
          ||hit(point)!=='surface'||!geometryHit(point))continue;
        const geometry=[box.x,box.y,box.width,box.height,cam.x,cam.y,cam.z,
          screen.x,screen.y,screen.w,screen.h,innerWidth,innerHeight,devicePixelRatio,point.x,point.y]
          .map(value=>Math.round(value*4)).join(',');
        return {point,geometry};
      }
      return null;
    };
  `
  const read: ReadProbe = (body) =>
    contents.executeJavaScript('(async()=>{' + setup + body + '})()')
  const waitFor = async <T>(body: string, code: string, observations = 60): Promise<T> => {
    for (let i = 0; i < observations; i++) {
      const value = await read<T | null>(body)
      if (value) return value
      await delay(50)
    }
    throw new Error(prefix + code)
  }
  const stage = (phase: Phase): Promise<void> => read('probe.phase=' + JSON.stringify(phase) + ';')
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
    let prior: PointerSample | null = null
    let hovered: PointerSample | null = null
    for (let i = 0; i < 60; i++) {
      const candidate = await read<PointerSample | null>('return pointerSample();')
      if (!candidate || candidate.geometry !== prior?.geometry) {
        prior = candidate
        hovered = null
      } else if (hovered?.geometry === candidate.geometry) {
        // Re-read after the trusted hover. It can flush the pending compositor
        // transform or a resized viewport. Reposition the mouse only; do not
        // repeat a selection, drag, open or close action.
        return candidate.point
      } else {
        await mouse('mouseMoved', candidate.point)
        hovered = candidate
      }
      await delay(35)
    }
    throw new Error(prefix + 'HIT_TEST_FAILED')
  }
  const click = async (point: Point, count: number): Promise<void> => {
    await mouse('mousePressed', point, count)
    await mouse('mouseReleased', point, count)
  }
  const drag = async (from: Point, delta: Point): Promise<void> => {
    const to = { x: from.x + delta.x, y: from.y + delta.y }
    await mouse('mousePressed', from)
    await mouse(
      'mouseMoved',
      { x: from.x + Math.round(delta.x / 2), y: from.y + Math.round(delta.y / 2) },
      0,
      true
    )
    await mouse('mouseMoved', to, 0, true)
    // clickCount=0: drag release must not manufacture a second click.
    await mouse('mouseReleased', to)
  }
  const prepare = async (): Promise<number> => {
    const clickWindow = await read<number>(`
      // Set up native canvas focus and navigation, not user selection or movement.
      container.focus({preventScroll:true});
      editor.focus();
      editor.selectNone();
      if(canvas)editor.updateViewportScreenBounds(canvas);
      const bounds=editor.getShapePageBounds(id);
      if(!bounds)throw new Error('POINTER_TARGET_MISSING');
      editor.centerOnPoint(bounds.center,{immediate:true});
      const events=[],controller=new AbortController();
      const state={events,controller,phase:'setup',pointerId:1};
      window.__fixedMediaPointerProbe=state;
      for(const type of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture','click','dblclick','keydown']){
        window.addEventListener(type,event=>{
          if(type==='keydown'&&event.key!=='Escape')return;
          if(event.pointerId)state.pointerId=event.pointerId;
          const x=event.clientX,y=event.clientY,pt={x,y},body=surface(),view=body?.getBoundingClientRect();
          const cam=editor.getCamera();
          events.push({phase:state.phase,type,trusted:event.isTrusted,detail:event.detail,
            x,y,buttons:event.buttons,target:target(event.target instanceof Element ? event.target : null,body),
            hit:Number.isFinite(x)&&Number.isFinite(y)?target(document.elementFromPoint(x,y),body):'none',
            geometryHit:Number.isFinite(x)&&Number.isFinite(y)?geometryHit(pt):false,
            camera:[cam.x,cam.y,cam.z],bounds:view?[view.x,view.y,view.width,view.height]:null});
          if(events.length>36)events.shift();
        },{capture:true,signal:controller.signal});
      }
      return editor.options.doubleClickDurationMs;
    `)
    contents.invalidate()
    return clickWindow
  }
  const diagnose = async (directory: string): Promise<void> => {
    // Only enums, geometry and booleans. No fixture identity, payload or DOM text.
    const debug = await read(`
      const shape=editor.getShape(id),box=preview?.getBoundingClientRect(),cam=editor.getCamera();
      const bounds=box?{x:box.x,y:box.y,width:box.width,height:box.height}:null;
      const p=box?{x:box.x+box.width/2,y:box.y+box.height/2}:null;
      const screen=editor.getViewportScreenBounds(),pageBounds=editor.getShapePageBounds(id);
      const projected=pageBounds?editor.pageToScreen({x:pageBounds.x,y:pageBounds.y}):null;
      return {kind,phase:probe?.phase,focused:document.hasFocus(),editorFocused:editor.getIsFocused(),
        documentVisibility:document.visibilityState,canvasFocused:container.contains(document.activeElement),
        canvas:coordinates(canvas?.getBoundingClientRect()),screen:[screen.x,screen.y,screen.w,screen.h],
        renderedCard:coordinates(wrapper?.getBoundingClientRect()),projectedCard:projected?[projected.x,projected.y]:null,
        layerMatrix:matrix(layer),layerInlineMatrix:matrix(layer,true),shapeMatrix:matrix(wrapper),
        state:editor.getPath(),selected:isSelected,selectedCount:selected.length,
        previewOpen:!!mask,hit:p?hit(p):'none',geometryHit:p?geometryHit(p):false,
        bounds,shape:shape?{x:shape.x,y:shape.y}:null,camera:[cam.x,cam.y,cam.z],
        viewport:{width:innerWidth,height:innerHeight,deviceScale:devicePixelRatio},
        events:probe?.events??[]};
    `).catch(() => ({ kind, unavailable: true }))
    writeFileSync(join(directory, 'pointer-debug.json'), JSON.stringify(debug))
    const screenshot = await contents.capturePage().catch(() => null)
    if (screenshot) writeFileSync(join(directory, 'pointer-failure.png'), screenshot.toPNG())
  }
  const cleanup = (): Promise<void> =>
    read<void>('probe?.controller.abort(); delete window.__fixedMediaPointerProbe;').catch(
      () => undefined
    )
  return { read, waitFor, stage, hover, click, drag, prepare, diagnose, cleanup }
}

export async function verifyFixedMediaPointer(
  contents: WebContents,
  directory: string,
  assetId: string,
  kind: Kind,
  verifyOpen?: (contents: WebContents) => Promise<void>
): Promise<void> {
  await withFixedMediaPointerSession(contents, async () => {
    const probe = createPointerProbe(
      contents,
      assetId,
      kind,
      '[data-node-interactive="media-preview"]',
      kind.toUpperCase() + '_FIXED_'
    )
    try {
      const clickWindow = await probe.prepare()
      await probe.stage('click')
      const point = await probe.hover()
      await probe.click(point, 1)
      await probe.waitFor(
        `
        return settled() && isSelected && !mask
          && seen('pointerdown',event=>event.hit==='surface' && event.geometryHit)
          && seen('pointerup',event=>event.hit==='surface')
          && seen('click',event=>event.detail===1);
      `,
        'CLICK_FAILED'
      )

      // Isolate a deliberate click from the subsequent drag/window of dblclick.
      await delay(clickWindow)
      await probe.stage('drag')
      const from = await probe.hover()
      const before = await probe.read<Point>(
        'const shape=editor.getShape(id);return {x:shape.x,y:shape.y};'
      )
      await probe.drag(from, { x: 45, y: 25 })
      await probe.waitFor(
        `
        const shape=editor.getShape(id);
        return settled() && !mask && isSelected && shape.x>${before.x} && shape.y>${before.y}
          && seen('pointerdown',event=>event.hit==='surface' && event.geometryHit)
          && seen('pointermove',event=>event.buttons===1) && seen('pointerup') && !seen('click');
      `,
        'DRAG_FAILED'
      )

      await probe.stage('preview')
      const after = await probe.hover()
      await probe.click(after, 1)
      await probe.click(after, 2)
      await probe.waitFor(
        `
        const inline=preview?.parentElement?.querySelector(kind),modal=mask?.querySelector(kind);
        const source=inline?.getAttribute('src');
        return !!source && modal?.getAttribute('src')===source
          && seen('dblclick',event=>event.detail===2 && event.hit==='surface' && event.geometryHit);
      `,
        'PREVIEW_FAILED'
      )
      await verifyOpen?.(contents)

      await probe.stage('escape')
      for (const type of ['keyDown', 'keyUp']) {
        await contents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type,
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27
        })
      }
      await probe.waitFor("return !mask && seen('keydown');", 'PREVIEW_CLOSE_FAILED')
    } catch (error) {
      await probe.diagnose(directory)
      throw error
    } finally {
      await probe.cleanup()
    }
  })
}

/** Feedback heading drags the node. The read-only feedback itself selects text
 * without moving the node (SEC-08). Verify both with trusted pointer events. */
export async function verifyReviewFeedbackPointer(
  contents: WebContents,
  directory: string,
  shapeId: string
): Promise<void> {
  await withFixedMediaPointerSession(contents, async () => {
    for (const [kind, selector] of [
      ['review-label', '.flow-review-feedback > p:first-child'],
      ['review-text', '.flow-review-feedback > pre[data-node-selectable-text="true"]']
    ] as const) {
      const probe = createPointerProbe(contents, shapeId, kind, selector, 'RW_FEEDBACK_')
      try {
        // A text node without a task deliberately polls review feedback every
        // 5s. Keep the existing 10s UI readiness budget, then measure input.
        await probe.waitFor('return Boolean(preview);', 'UI_MISSING', 200)
        await probe.prepare()
        await probe.stage('drag')
        const from = await probe.hover()
        const before = await probe.read<Point>(
          'const shape=editor.getShape(id);return {x:shape.x,y:shape.y};'
        )
        const text = kind === 'review-text'
        await probe.drag(from, text ? { x: 55, y: 0 } : { x: 30, y: 20 })
        await probe.waitFor(
          `
          if(!settled()||!isSelected||mask||!seen('pointerdown',event=>event.hit==='surface'&&event.geometryHit)
            ||!seen('pointermove',event=>event.buttons===1)||!seen('pointerup')||seen('click'))return false;
          const shape=editor.getShape(id),dx=Math.abs(shape.x-${before.x}),dy=Math.abs(shape.y-${before.y});
          if(kind==='review-label')return dx>5&&dy>5;
          const selection=window.getSelection();
          return dx<1&&dy<1&&!!selection?.toString().trim()&&preview.contains(selection.anchorNode);
        `,
          kind === 'review-text' ? 'TEXT_SELECTION_FAILED' : 'LABEL_DRAG_FAILED'
        )
      } catch (error) {
        await probe.diagnose(directory)
        throw error
      } finally {
        await probe.cleanup()
      }
    }
  })
}
