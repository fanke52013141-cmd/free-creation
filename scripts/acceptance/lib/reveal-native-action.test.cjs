// DOM-contract regression only. It does not substitute for the Windows Electron suite.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { runInNewContext } = require('node:vm')
const { revealNativeAction } = require('./reveal-native-action.cjs')

function scene(mode) {
  let time = 0, zoomClicks = 0, frames = 0
  const canvas = {}
  const dock = {tagName: 'DIV', className: 'palette-utility'}
  const other = {tagName: 'DIV', className: 'unrelated-overlay'}
  const mask = {tagName: 'DIV', className: 'tl-hit-test-blocker', parentElement: mode === 'foreign' ? {} : canvas}
  for (const el of [dock, other, mask]) {
    el.getAttribute = (key) => key === 'class' ? el.className : null
    el.closest = (selector) => selector.includes('.palette-utility') && el === dock ? el : null
    el.matches = (selector) => el === mask && selector.includes('.tl-hit-test-blocker')
  }
  const host = {tagName: 'BUTTON', className: 'btn-generate', disabled: false,
    getBoundingClientRect: () => ({left: 20, top: zoomClicks ? 40 : 80, right: 100, bottom: zoomClicks ? 60 : 100, width: 80, height: 20}),
    contains: (hit) => hit === host, matches: () => false, getAttribute: () => null,
    closest: (selector) => selector === '.tl-canvas' ? canvas : null }
  const getHit = () => {
    if (!zoomClicks) return dock
    if (mode === 'modal' || (mode === 'mask-then-modal' && frames > 12)) return other
    if (mode === 'stuck' || mode === 'foreign' || frames <= 12) return mask
    return host
  }
  const env = {
    document: {querySelector: () => ({textContent: zoomClicks ? '50%' : '100%'}), elementFromPoint: getHit},
    performance: {now: () => time}, innerHeight: 150, innerWidth: 150,
    requestAnimationFrame(cb) {time += 8; frames++; cb(time)}
  }
  const target = {waitFor: async()=>{}, evaluate: (fn,arg) => runInNewContext('('+fn.toString()+')(element,arg)',{...env,element:host,arg})}
  const page = {waitForFunction: async()=>{}, getByRole: () => ({click: async()=>{zoomClicks++}})}
  return {target,page,clicks:()=>zoomClicks}
}

test('stable geometry is not enough while the same canvas intercepts real pointer hits', async () => {
  const f=scene('release'), samples=[]
  assert.equal(await revealNativeAction(f.page,f.target,{samples}),1)
  assert.equal(f.clicks(),1)
  assert.ok(samples.at(-1).hitsTarget)
  assert.ok(samples.some(s=>s.cameraWait?.maskedFrames>0))
})
for (const mode of ['modal','foreign','mask-then-modal']) {
  test('never bypass a different blocker: '+mode,async()=>{
    const f=scene(mode)
    await assert.rejects(revealNativeAction(f.page,f.target), /NATIVE_ACTION_UNEXPECTED_POINTER_BLOCKER/)
    assert.equal(f.clicks(),1)
  })
}
test('a stuck camera shield is a failure, within the original camera deadline',async()=>{
  const f=scene('stuck')
  await assert.rejects(revealNativeAction(f.page,f.target), /NATIVE_ACTION_CAMERA_NOT_STABLE/)
  assert.equal(f.clicks(),1)
})
