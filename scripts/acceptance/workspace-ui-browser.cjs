// Component/interaction verification: real Chromium + production renderer, synthetic host. NOT Windows/native/human or model acceptance.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const {createRequire}=require('node:module'),{chromium}=require('playwright')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||fs.mkdtempSync(path.join(os.tmpdir(),'workspace-ui-')))
async function main(){
  fs.mkdirSync(out,{recursive:true})
  const build=createRequire(require.resolve('vite/package.json'))('esbuild')
  const result=await build.build({entryPoints:[path.join(root,'test/harness/agent-flow/stage-workspace-ui/renderer.tsx')],outdir:'unused',write:false,bundle:true,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},tsconfig:path.join(root,'tsconfig.web.json')})
  const js=result.outputFiles.find(f=>f.path.endsWith('.js')).text,css=result.outputFiles.find(f=>f.path.endsWith('.css')).text
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--disable-dev-shm-usage','--no-sandbox']})
  try{
    for(const [w,h,z] of [[1366,768,1],[1366,768,1.25],[1920,1080,1],[680,700,1]]){
      const ctx=await browser.newContext({viewport:{width:Math.floor(w/z),height:Math.floor(h/z)},deviceScaleFactor:z})
      const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message))
      try {
      const html='<!doctype html><html lang=zh><meta charset=utf-8><style>:root{--card:#171b22;--txt:#edf0f4;--canvas-raised-surface:#242b34;--accent:#83cfc4;--node-edge:#536170;--line:#48505a;--border:#48505a;--control-hover:#303a46;color-scheme:dark}body{margin:0;background:var(--card);color:var(--txt);font:14px sans-serif}button{font:inherit}</style><style>'+css+'</style><div id=root></div>'
      // file: secure context supports the application's randomUUID; no service/network needed.
      const file=path.join(out,'ui-test-fixture.html');fs.writeFileSync(file,html)
      await page.goto('file://'+file);await page.addScriptTag({content:js});const entry=page.getByRole('button',{name:'进入环节试稿'})
      await entry.click();const field=page.getByRole('textbox',{name:'本分支未发消息'})
      const tab=async(label)=>{if(w/z<=900)await page.getByRole('button',{name:label,exact:true}).click()}
      await field.fill('给两个替代装饰，按序编号');await page.getByRole('button',{name:'查看发送范围'}).click()
      await page.getByRole('button',{name:'确认范围并继续聊'}).click();await tab('对话')
      await page.getByText('1 纸风车；2 月亮',{exact:true}).waitFor()
      await field.fill('第二个改为银色');await field.dispatchEvent('compositionstart');await field.dispatchEvent('keydown',{key:'Enter',code:'Enter',keyCode:229,isComposing:true,bubbles:true});await field.dispatchEvent('compositionend')
      assert.equal(await page.getByRole('button',{name:'确认范围并继续聊'}).count(),0);assert.equal(await page.evaluate(()=>window.observed.provider),1)
      const go=async(s)=>{await page.getByRole('button',{name:s,exact:true}).click();await field.waitFor()}
      for(let i=0;i<5;i++){
        await go('场景');assert.equal(await field.inputValue(),'')
        if(i===0){await field.fill('仅场景可见');await page.getByRole('button',{name:'仅笔记',exact:true}).click();await page.getByText('仅场景可见',{exact:true}).waitFor()}
        await go('角色');assert.equal(await field.inputValue(),'第二个改为银色');assert.equal(await page.getByText('仅场景可见',{exact:true}).count(),0)
      }
      await tab('输入');await page.getByText('选择本分支回答（最多 4 轮）',{exact:true}).click()
      await page.getByRole('checkbox',{name:/回答 #2/}).check();await tab('对话')
      await page.getByRole('button',{name:'查看发送范围'}).click();await page.getByRole('button',{name:'确认范围并继续聊'}).click()
      await tab('对话');await page.getByRole('region',{name:'本分支记录'}).getByText('1 纸风车；2 银色月亮',{exact:true}).waitFor()
      await page.getByRole('button',{name:'选段或整条带入试稿'}).last().click()
      await page.getByRole('textbox',{name:'我的试稿'}).waitFor();await page.waitForFunction(()=>document.querySelector('[data-save-status]')?.dataset.saveStatus==='saved')
      assert.equal(await page.getByRole('textbox',{name:'我的试稿'}).inputValue(),'1 纸风车；2 银色月亮')
      assert.equal(await page.evaluate(()=>window.observed.formal),'橙色星标 · V1')
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
      const geom=await page.getByRole('button',{name:'返回画布'}).boundingBox();assert(geom && geom.x>=0&&geom.y>=0&&geom.x+geom.width<=w/z)
      await page.screenshot({path:path.join(out,'stage-'+w+'x'+h+'-scale'+z+'.png')})
      await page.keyboard.press('Escape');await page.getByRole('dialog').waitFor({state:'hidden'})
      assert(await entry.evaluate(e=>e===document.activeElement))
      await entry.click();if(w/z<=900)await page.getByRole('button',{name:'成果',exact:true}).click()
      assert.equal(await page.getByRole('textbox',{name:'我的试稿'}).inputValue(),'1 纸风车；2 银色月亮')
      if(w/z<=900)await page.getByRole('button',{name:'对话',exact:true}).click()
      await page.getByRole('button',{name:'从此处试写',exact:true}).first().click()
      const branchSelect=page.getByRole('combobox',{name:'切换试稿方向'});await page.waitForFunction(()=>document.querySelector('select[aria-label="切换试稿方向"]')?.value!=='a')
      const forkId=await branchSelect.inputValue();assert.notEqual(forkId,'a')
      assert.equal(await page.getByRole('region',{name:'本分支记录'}).getByText('1 纸风车；2 银色月亮',{exact:true}).count(),0);await page.getByText('1 纸风车；2 月亮',{exact:true}).waitFor()
      await field.fill('改试纸风车');assert(await page.getByRole('button',{name:'查看发送范围'}).isDisabled(),'new branch must not inherit send grant')
      await page.getByRole('button',{name:'仅笔记',exact:true}).click();await page.getByText('改试纸风车',{exact:true}).waitFor()
      await branchSelect.selectOption('a');await page.waitForFunction(()=>document.querySelector('select[aria-label="切换试稿方向"]')?.value==='a')
      await tab('对话');assert.equal(await page.getByText('改试纸风车',{exact:true}).count(),0)
      await page.getByRole('region',{name:'本分支记录'}).getByText('1 纸风车；2 银色月亮',{exact:true}).waitFor();assert.equal(await page.evaluate(()=>window.observed.provider),2)
      console.log(JSON.stringify({forkedWithoutGrant:true,originalBranchIsolated:true,viewport:[w,h],zoom:z,renderer:browser.version(),switches:10,imeSimulated:true,formalUnchanged:true,focusReturned:true,errors,host:await page.evaluate(()=>window.observed)}));assert.deepEqual(errors,[])
      }catch(error){
        const observed=await page.locator('body').innerText({timeout:5000}).catch(()=>null)
        const controls=await page.locator('.sw-grid,.sw-composer,.sw-primary').evaluateAll(es=>es.map(e=>({tag:e.tagName,tab:e.dataset.tab,disabled:e.disabled,bounds:e.getBoundingClientRect().toJSON()}))).catch(()=>[])
        console.error(JSON.stringify({viewport:[w,h],zoom:z,errors,observed,controls}))
        await page.screenshot({path:path.join(out,'failure-'+w+'x'+h+'-scale'+z+'.png'),timeout:5000}).catch(()=>{});throw error
      }finally{await ctx.close()}
    }
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
