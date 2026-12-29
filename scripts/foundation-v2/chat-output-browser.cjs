/* eslint-disable @typescript-eslint/no-require-imports */
// Offline QA fixture: real settings controls and real node-port projection. No provider requests.
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('../qa-browser.cjs')

async function main() {
  const browser = await launchQaBrowser(process.env.O06_CHROMIUM ? {executablePath:process.env.O06_CHROMIUM} : {})
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}})
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5191')
    await page.locator('.node-palette').waitFor()
    const nodeId='shape:o06'
    await page.evaluate(async id=>{
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({id,type:'node-card',x:140,y:140,props:{nodeType:'chat',title:'O06',text:JSON.stringify({
        messages:[],activeConversationId:'s1',conversations:[
          {id:'s1',title:'甲会话',createdAt:1,updatedAt:1,messages:[
            {role:'assistant',content:'第一版'},{role:'assistant',content:'最新版'},{role:'assistant',content:'流式半句',completion:'streaming'}]},
          {id:'s2',title:'乙会话',createdAt:2,updatedAt:2,messages:[{role:'assistant',content:'乙答案'}]}
        ]})}})
      editor.setCamera({x:0,y:0,z:1},{immediate:true})
    },nodeId)
    async function ports(text) {
      const out=await page.evaluate(async id=>{
        const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        return (await import('/src/nodes/nodeValues.ts')).projectNodeOutputs(editor.getShape(id))
      },nodeId)
      assert.deepEqual(out,{'out-text':{kind:'text',text},'out-markdown':{kind:'markdown',text}})
    }
    const open=()=>page.getByRole('button',{name:'打开对话',exact:true}).click()
    const selector=page.getByRole('combobox',{name:'下游输出',exact:true})
    const settings=async()=>{
      if(!await selector.isVisible()) await page.getByRole('button',{name:'对话设置',exact:true}).click()
      await selector.waitFor()
    }
    await open();await settings();await ports('最新版')
    assert.equal(await page.getByRole('button',{name:'固定为下游输出'}).count(),0)
    await selector.click()
    assert.equal(await page.getByRole('option',{name:/流式半句/}).count(),0)
    await page.getByRole('option',{name:/第 1 条消息 · 第一版/}).click();await ports('第一版')
    if(process.env.O06_SCREENSHOT)await page.screenshot({path:process.env.O06_SCREENSHOT})
    const history=page.getByRole('combobox',{name:'历史对话'})
    await history.click();await page.getByRole('option',{name:'乙会话',exact:true}).click();await ports('乙答案')
    await history.click();await page.getByRole('option',{name:'甲会话',exact:true}).click();await ports('第一版')
    await page.getByRole('button',{name:'关闭对话',exact:true}).click();await open();await settings()
    assert.match(await selector.innerText(),/已固定：第一版/)
    await selector.click();await page.getByRole('option',{name:'自动：最新完成的回复'}).click();await ports('最新版')
    process.stdout.write('O06 browser passed: default, both ports, no streaming option, freeze, session switch/back, reopen, restore automatic.\n')
  } finally { await browser.close() }
}
main().catch(e=>{process.stderr.write(String(e.stack||e));process.exitCode=1})
