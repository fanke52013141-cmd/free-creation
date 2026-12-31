/* Browser-rendered production ConfirmDialog check; synthetic content, no approval. Not a native desktop acceptance. */
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const {createRequire}=require('node:module')
const {chromium}=require('playwright')
const root=path.resolve(__dirname,'../..')
async function main(){
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'h-v2-browser-'))
  const out=process.env.ADOPTION_SCREENSHOT_DIR||scratch
  fs.mkdirSync(out,{recursive:true})
  const build=createRequire(require.resolve('vite/package.json'))('esbuild')
  const code=`
import React from 'react';import {createRoot} from 'react-dom/client'
import {ConfirmDialog} from './src/renderer/src/components/ConfirmDialog'
import {useConfirmStore} from './src/renderer/src/stores/confirm'
window.React=React
function open(){
 const refs=[0,1].map(i=>({ref:{sourceNodeId:'child',sourcePortId:'out-'+i,assetId:'a'+i,versionId:'v'+i},digest:'fixture'}))
 const adoptionPreview={digest:'a'.repeat(64),binding:{projectId:'p',coordinatorNodeId:'c',parentTaskId:'run',waitRevision:1,
 childNodeId:'child',childTaskId:'child-task',round:1,reworkRound:0,scopeRevision:'fixture',candidates:refs,downstream:['next']},
 values:[{kind:'text',text:'x'.repeat(12000)+' END-FIRST'},{kind:'json',data:{end:'END-SECOND'}}]}
 window.done=null;useConfirmStore.getState().confirm({title:'采用两份产出并继续流程',confirmText:'采用并继续',cancelText:'取消',adoptionPreview}).then(v=>window.done=v)
}
createRoot(document.getElementById('root')).render(<><button id="before" onClick={open}>打开预览</button><ConfirmDialog/></>)
`
  const js=await build.build({stdin:{contents:code,loader:'tsx',resolveDir:root},bundle:true,write:false,jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"'},tsconfig:path.join(root,'tsconfig.web.json')})
  const css=['modal-shell.css','scrollbars.css'].map(x=>fs.readFileSync(path.join(root,'src/renderer/src/assets',x),'utf8')).join('\n')
  const html='<!doctype html><html lang="zh"><style>*{box-sizing:border-box}:root{--card:#151820;--txt:#f6f7fb;--line:#434954;--border:#434954;--elevation-float:0 16px 20px #0007;--control-hover:#22262c}body{margin:0;background:#0f1115;color:#eee;font-family:sans-serif}'+css+'</style><body><div id="root"></div></body></html>'
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']})
  try {
    for(const viewport of [{width:360,height:640},{width:1280,height:800}]){
      const page=await browser.newPage({viewport})
      await page.setContent(html)
      await page.addScriptTag({content:js.outputFiles[0].text})
      await page.locator('#before').click()
      await page.getByRole('dialog').waitFor()
      const bounds=await page.locator('.modal-shell-body').evaluate(body=>({width:body.clientWidth,scrollWidth:body.scrollWidth,height:body.clientHeight,scrollHeight:body.scrollHeight,text:body.textContent}))
      assert.equal(bounds.width,bounds.scrollWidth,JSON.stringify({viewport,...bounds,text:undefined}))
      assert.ok(bounds.height<bounds.scrollHeight)
      assert.ok(bounds.text.includes('x'.repeat(12000)+' END-FIRST'));assert.ok(bounds.text.includes('END-SECOND'))
      await page.locator('.modal-shell-body').evaluate(body=>{body.scrollTop=body.scrollHeight})
      assert.ok(await page.locator('.modal-shell-body').evaluate(body=>Math.abs(body.scrollTop+body.clientHeight-body.scrollHeight)<=1))
      await page.screenshot({path:path.join(out,'h09-'+viewport.width+'.png')})
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({state:'hidden'})
      await page.waitForFunction(()=>window.done===false)
      assert.ok(await page.locator('#before').evaluate(button=>button===document.activeElement))
      console.log(JSON.stringify({browser:browser.version(),viewport,width:bounds.width,scrollWidth:bounds.scrollWidth,
        height:bounds.height,scrollHeight:bounds.scrollHeight,fullContent:true,escapeCancelled:true,focusRestored:true,approvals:0}))
      await page.close()
    }
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
