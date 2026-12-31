/* Windows source-built native GUI, no external models and no proxy for the human sign-off.
   Launch from QA build: node scripts/qa-d6-smoke.cjs gui */
const { _electron } = require('playwright')
const {spawnSync}=require('node:child_process')
const {mkdtempSync,mkdirSync,existsSync}=require('node:fs')
const {tmpdir}=require('node:os')
const path=require('node:path')
const assert=require('node:assert/strict')
const root=path.resolve(__dirname,'../..'), fixture=process.argv[2], electron=require('electron')
const dir=mkdtempSync(path.join(tmpdir(),'fc-d6-native-'))
const evidence=process.env.D6_EVIDENCE_DIR || path.join(root,'artifacts','agent-flow-plan-native')
function control(phase){
  const r=spawnSync(electron,[fixture,dir,phase],{stdio:'inherit',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},timeout:30000})
  if(r.error || r.status!==0) throw r.error || Error('D6_'+phase+'_FAILED')
}
async function main(){
  assert.ok(existsSync(path.join(root,'out/main/index.js')),'first build current source using project QA packaging')
  assert.ok(!process.env.CANVAS_AGENT_USE_REAL_MODELS,'no live models')
  control('seed');mkdirSync(evidence,{recursive:true})
  const env={...process.env,CANVAS_DATA_DIR:dir};delete env.ELECTRON_RUN_AS_NODE
  const app=await _electron.launch({executablePath:electron,args:[root],env})
  try{
    const page=await app.firstWindow();page.setDefaultTimeout(15000)
    await page.getByRole('button',{name:'打开项目 D6 隔离验收'}).click()
    await page.getByRole('button',{name:'打开流程总览'}).click()
    await page.getByRole('button',{name:'描述任务建流程'}).click()
    const composer=page.locator('.fo-plan')
    await composer.getByRole('button',{name:'十秒短片'}).click()
    await composer.getByLabel('Agent 模型').selectOption('qa-def')
    await composer.getByLabel('AI 处理模型').selectOption('qa-def')
    await composer.getByRole('button',{name:'生成预览'}).click()
    await composer.getByText('方案 v1 · 尚未执行',{exact:true}).waitFor()
    assert.equal(await composer.locator('ol li').count(),6)
    assert.ok((await composer.locator('ol').innerText()).includes('场景设定'))
    const item=page.locator('.flow-graph-preview-panel-item')
    await item.getByRole('button',{name:'取消',exact:true}).waitFor()
    assert.equal(await page.locator('.node-card-wrap').count(),0,'ghost is not a real node')
    await page.screenshot({path:path.join(evidence,'01-ui-plan.png')})
    // Real user approval is explicitly NOT exercised; revision and cancel only.
    await composer.getByLabel('角色设定').selectOption('human')
    await composer.getByRole('button',{name:'更新方案'}).click()
    await composer.getByText('方案 v2 · 尚未执行',{exact:true}).waitFor()
    const row=composer.locator('ol li').filter({has:page.getByText('角色设定',{exact:true})})
    assert.ok((await row.innerText()).includes('人提交角色设定'))
    await page.screenshot({path:path.join(evidence,'02-ui-revised.png')})
    await page.locator('.flow-graph-preview-panel-item[data-plan-revision="2"]').getByRole('button',{name:'取消',exact:true}).click()
    await item.waitFor({state:'hidden'})
    assert.equal(await page.locator('.node-card-wrap').count(),0)
    console.log('PASS: native visible GUI produced and edited six business stages, then cancelled; no human approval')
  }finally{await app.close()}
  control('verify')
}
main().catch(e=>{console.error(e);process.exitCode=1})
