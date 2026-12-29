/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
;(async () => {
  const browser = await launchQaBrowser()
  const output = qaOutputPath('qa/skill-agent/browser')
  fs.mkdirSync(output, { recursive: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    const errors = []
    page.setDefaultTimeout(12000)
    page.setDefaultNavigationTimeout(60000)
    let baselineAssetErrors = 0
    page.on('pageerror', error => {
      if (error.message === 'The source image cannot be decoded.' || error.stack?.includes('fetchTranslation')) baselineAssetErrors++
      else errors.push(error.stack)
    })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194')
    await page.waitForSelector('.tl-canvas', { timeout: 45000 })
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      for (const [index, type] of ['chat', 'ai-process'].entries())
        editor.createShape({ id: `shape:skill-${type}`, type: 'node-card', x: 300 + index * 380, y: 200,
          props: { nodeType: type, title: `技能测试 ${type}` } })
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      const library = []
      window.api.listSkills = async () => ({ ok: true, data: [...library] })
      window.api.installSkill = async skill => {
        const entry = { ...skill, contentHash: `sha256:${'a'.repeat(64)}` }
        library.push(entry)
        return { ok: true, data: entry }
      }
    })

    const button = (name, parent = page) => parent.getByRole('button', { name, exact: true })
    const dialog = name => page.getByRole('dialog', { name, exact: true })
    const picker = dialog('节点能力')
    const center = dialog('能力中心')
    const preview = dialog('核对技能包')
    const summary = page.getByRole('button', {name: /^选择节点能力：/})
    const upload = center.getByLabel('上传技能文件', { exact: true })
    const inputFile = (name, text) => ({
      name:'SKILL.md',mimeType:'text/markdown',
      buffer:Buffer.from('---\nname: '+name+'\ndescription: 按输入整理输出\nversion: v1\n---\n'+text)
    })
    const openSettings = async type => {
      await page.evaluate(async type => {
        const {useNodePanelStore}=await import('/src/stores/nodePanel.ts')
        useNodePanelStore.getState().open('contract', 'shape:skill-'+type, 'settings')
      }, type)
      // Chat exposes its grants on the I/O tab; processing keeps them in Settings.
      if(type==='chat') await page.getByRole('tab',{name:'输入输出',exact:true}).click()
    }
    const savedConfig = type => page.evaluate(async type=>{
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return JSON.parse(editor.getShape('shape:skill-'+type).props.config||'{}')
    },type)
    const save = async label=>{
      await button(label,picker).click()
      await picker.waitFor({state:'hidden'})
    }
    const legacy=picker.getByRole('checkbox',{name:'自动整理 · v1',exact:true})
    const stepper=picker.getByRole('spinbutton',{name:'最多执行步数'})
    const readFocus=async locator=>assert.equal(await locator.evaluate(el=>el===document.activeElement),true)
    for (const type of ['chat','ai-process']) {
      await openSettings(type)
      await summary.waitFor()
      const layout=await summary.evaluate(el=>({
        text:el.firstElementChild.getBoundingClientRect().x,
        icon:el.lastElementChild.getBoundingClientRect().x,
        height:el.parentElement.getBoundingClientRect().height
      }))
      assert.ok(layout.text < layout.icon && layout.height<90)
      await summary.focus()
      await summary.press('Enter')
      await picker.waitFor()
      const manage=button('能力中心',picker)
      await manage.focus()
      await manage.press('Space')
      await center.waitFor()
      await page.keyboard.press('Escape')
      await center.waitFor({state:'hidden'})
      await readFocus(manage)
      await page.keyboard.press('Escape')
      await picker.waitFor({state:'hidden'})
      await readFocus(summary)
      await summary.click()
      if(type==='chat'){
        await manage.click()
        await upload.setInputFiles(inputFile('自动整理','直接整理并检查结果。'))
        await preview.getByRole('radio',{name:/兼容旧项目/}).check()
        await button('导入兼容技能',preview).click()
        await button('返回节点选择',center).click()
      }
      await legacy.check()
      await page.mouse.click(12,12)
      assert.equal(await legacy.isChecked(),true)
      assert.equal((await savedConfig(type)).agent?.skills?.length || 0,0)
      await save('应用选择')
      const saved=(await savedConfig(type)).agent
      assert.equal(saved.skills.length,1)
      assert.equal(saved.skills[0].version,'v1')
      assert.equal(saved.skills[0].instructions,'直接整理并检查结果。')
      assert.equal(saved.maxSteps,6)
      await summary.click()
      await stepper.fill('3')
      await save('应用选择')
      await page.screenshot({animations:'disabled',path:path.join(output,type+'-settings.png')})
      await page.mouse.click(12,150)
      await summary.waitFor({state:'hidden'})
      await openSettings(type)
      await summary.click()
      assert.equal(await legacy.isChecked(),true)
      assert.equal(await stepper.inputValue(),'3')
      await manage.click()
      await upload.setInputFiles({name:'invalid.json',mimeType:'application/json',buffer:Buffer.from('{"scripts":"shell"}')})
      await center.getByRole('alert').filter({hasText:'技能格式无效'}).waitFor()
      await button('返回节点选择',center).click()
      assert.equal(await legacy.isChecked(),true)
      await legacy.uncheck()
      await save('应用选择')
      assert.equal((await savedConfig(type)).agent.skills.length,0)
      await page.mouse.click(12,150)
      await summary.waitFor({state:'hidden'})
    }
    await button('打开对话').click()
    const chat=page.locator('.chat-dialog')
    const chatSettings=button('对话设置',chat)
    const draft=chat.getByRole('textbox',{name:'输入消息',exact:true})
    await draft.fill('未发送的草稿')
    if(await chatSettings.getAttribute('aria-pressed')!=='true') await chatSettings.click()
    // Manage the same persisted chat node in its actual I/O surface, not a
    // duplicate grants picker in the workbench; the unsent draft must survive.
    assert.equal(await chat.locator('.cap-summary').count(),0)
    await button('关闭对话',chat).click()
    await chat.waitFor({state:'hidden'})
    await openSettings('chat')
    await summary.click()
    await legacy.check()
    await save('应用选择')
    await page.getByRole('button',{name:/选择节点能力：技能 1/}).waitFor()
    assert.equal((await savedConfig('chat')).agent.skills.length,1)
    await page.mouse.click(12,150)
    await summary.waitFor({state:'hidden'})
    await button('打开对话').click()
    if(await chatSettings.getAttribute('aria-pressed')==='true') await chatSettings.click()
    assert.equal(await draft.inputValue(),'未发送的草稿')
    await page.keyboard.press('Escape')
    await chat.waitFor({state:'hidden'})
    await exerciseProjectCapabilities({page,output,button,dialog,picker,center,preview,summary,upload,inputFile,openSettings,savedConfig,save})
    assert.deepEqual(errors, [])
    fs.writeFileSync(path.join(output, 'baseline-assets.json'), JSON.stringify({ baselineAssetErrors, scope: 'Existing demo image decode and remote tldraw translation errors; unrelated to skill controls.' }, null, 2))
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ status: 'pass', checks: [
      'chat and processing settings','right chevron','keyboard modal and focus restoration','outside dismissal vs blocking backdrop',
      'Markdown upload','binding fixed content','step budget','panel reopen','invalid package rejection','disable skill',
      'preserve composer draft','explicit version approval','project install and enable','trusted list opt-in','MCP connection failure and retry',
      'tool subset and per-node scope','no secret or package content in node','host grant failure and revoke','stale edit protection','directory preview with references','unsaved node retry','secret redaction on error','busy Escape and removal cancellation'
    ], boundary: 'Chromium UI with local test double for library and host. No real MCP server, install, model calls or user data.' }, null, 2))
    process.stdout.write('Skill Agent browser settings passed.\n')
  } catch(error) {
    const page=browser.contexts()[0]?.pages()[0]
    if(page) await page.screenshot({animations:'disabled',path:path.join(output,'failure.png')}).catch(()=>{})
    throw error
  } finally { await browser.close() }
})().catch(error => { process.stderr.write(error.stack+'\n'); process.exitCode = 1 })

async function exerciseProjectCapabilities({page,output,button,dialog,picker,center,preview,summary,upload,inputFile,openSettings,savedConfig,save}) {
  await page.evaluate(async shared => {
    // This isolated transport intentionally performs no network requests and persists no secrets.
    const {PiCapabilityRequestSchema,parsePiSkill}=await import(shared)
    const skills=[]
    const servers=[]
    const grants=new Map()
    const fingerprint=char=>'sha256:'+char.repeat(64)
    let rejectFirst=true,testFirst=true,failAdd=true
    window.checkedActions=[]
    window.temporarySavePending=true
    window.api.piCapabilities=async request=>{
      const {action,nodeId,kind,projectId}=PiCapabilityRequestSchema.parse(request)
      if(nodeId!=='shape:skill-'+kind || !projectId)throw Error('scope mismatch')
      window.checkedActions.push(action)
      if(action==='list' && window.temporarySavePending)
        return {ok:false,error:{code:'PI_PROJECT_INACTIVE',message:'not persisted'}}
      if(action==='install-skill'){
        const {id,name,description,version}=parsePiSkill(request.entries)
        skills.push({id,name,description,version,resources:[],enabled:false,installed:!request.trusted,trusted:!!request.trusted,contentHash:fingerprint(request.trusted?'c':'b')})
      } else if(action==='enable-skill'){
        const skill=skills.find(s=>s.id===request.id&&s.version===request.version)
        skill.enabled=request.enabled
      } else if(action==='add-server'){
        if(request.token!=='mock-local-only')throw Error('missing local token')
        if(failAdd){failAdd=false;throw Error('mock-local-only')}
        servers.push({serverId:'demo',name:request.name,endpoint:'https://example.invalid',transport:'http',enabled:false,tools:[]})
      } else if(action==='test-server'){
        if(testFirst){
          testFirst=false
          await new Promise(resolve=>{window.completeCheck=resolve})
          return {ok:false,error:{code:'TEST',message:'测试服务暂不可用'}}}
        servers[0].tools=['lookup','write'].map((name,index)=>({name,description:'测试工具 '+name,contentHash:fingerprint(index?'d':'e')}))
      } else if(action==='enable-server'){
        if(!servers[0].tools.length)throw Error('not tested')
        servers[0].enabled=request.enabled
      } else if(action==='grant'){
        if(rejectFirst){rejectFirst=false;return {ok:false,error:{code:'DENIED',message:'本次授权未通过'}}}
        grants.set(nodeId,request.binding)
      } else if(action==='revoke'){
        grants.delete(nodeId)
      } else if(action!=='list')throw Error('unexpected action '+action)
      return {ok:true,data:structuredClone({skills,servers,binding:grants.get(nodeId)||{skills:[],tools:[]}})}
    }
  }, '/@fs/' + path.resolve(__dirname, '../src/shared/pi-capabilities.ts').replaceAll('\\','/'))
  const recorded=()=>page.evaluate(()=>window.checkedActions)
  await openSettings('ai-process')
  await summary.click()
  await picker.getByRole('alert').filter({hasText:'节点尚未保存'}).waitFor()
  await page.evaluate(()=>{window.temporarySavePending=false})
  await button('重试加载',picker).click()
  await button('能力中心',picker).click()
  const bundle=path.join(output,'approved-sample')
  fs.mkdirSync(path.join(bundle,'references'),{recursive:true})
  fs.writeFileSync(path.join(bundle,'SKILL.md'),'---\nname: 目录导入示例\nversion: v1\n---\n核对资料。')
  fs.writeFileSync(path.join(bundle,'references','guide.txt'),'测试参考内容')
  await center.getByLabel('上传技能目录',{exact:true}).setInputFiles(bundle)
  await preview.getByText('查看指令和参考文件').click()
  await preview.getByText('references/guide.txt',{exact:true}).waitFor()
  await preview.getByText('测试参考内容',{exact:true}).waitFor()
  assert.equal(await preview.getByRole('radio',{name:/兼容旧项目/}).count(),0)
  await button('取消',preview).click()
  const packet=inputFile('分镜检查','private-skill-content')
  await upload.setInputFiles(packet)
  await preview.waitFor()
  await page.mouse.click(12,12)
  assert.equal(await preview.isVisible(),true)
  await button('取消',preview).click()
  assert.equal((await recorded()).includes('install-skill'),false)
  await upload.setInputFiles(packet)
  await preview.waitFor()
  await page.screenshot({animations:'disabled',path:path.join(output,'review-packet.png')})
  await button('安装此版本',preview).click()
  await button('启用技能 分镜检查 v1',center).waitFor()
  await button('返回节点选择',center).click()
  const selected=picker.getByRole('checkbox',{name:'项目技能 分镜检查 · v1',exact:true})
  assert.equal(await selected.count(),0)
  await button('能力中心',picker).click()
  await button('启用技能 分镜检查 v1',center).click()
  await upload.setInputFiles(inputFile('色调检查','使用统一色调。'))
  await preview.getByRole('radio',{name:/核准按需安装/}).check()
  await button('核准此版本',preview).click()
  await button('启用技能 色调检查 v1',center).click()
  await page.screenshot({animations:'disabled',path:path.join(output,'project-skills.png')})
  await button('MCP 服务',center).click()
  await button('添加 MCP 服务',center).click()
  const server=dialog('添加 MCP 服务')
  await button('本地 stdio',server).click()
  await button('选择本地程序',server).waitFor()
  assert.equal(await server.getByLabel('服务地址').count(),0)
  await button('远程 HTTP',server).click()
  await server.getByLabel('服务名称').fill('测试素材库')
  await server.getByLabel('服务地址').fill('https://example.invalid/mcp')
  await server.getByLabel('访问令牌（可选）').fill('mock-local-only')
  await button('保存连接',server).click()
  await server.getByRole('alert').filter({hasText:'令牌已清空'}).waitFor()
  assert.equal(await server.getByLabel('访问令牌（可选）').inputValue(),'')
  assert.equal((await server.innerText()).includes('mock-local-only'),false)
  await server.getByLabel('访问令牌（可选）').fill('mock-local-only')
  await button('保存连接',server).click()
  const test=button('测试连接 测试素材库',center)
  const enable=button('启用服务 测试素材库',center)
  assert.equal(await enable.isDisabled(),true)
  await test.click()
  await page.waitForFunction(()=>typeof window.completeCheck==='function')
  await page.keyboard.press('Escape')
  assert.equal(await center.isVisible(),true)
  await page.evaluate(()=>window.completeCheck())
  await center.getByRole('alert').filter({hasText:'测试服务暂不可用'}).waitFor()
  assert.equal(await enable.isDisabled(),true)
  await test.click()
  await enable.click()
  await button('停用服务 测试素材库',center).waitFor()
  await page.screenshot({animations:'disabled',path:path.join(output,'mcp-services.png')})
  await button('移除服务 测试素材库',center).click()
  await dialog('移除项目能力').waitFor()
  await page.keyboard.press('Escape')
  await dialog('移除项目能力').waitFor({state:'hidden'})
  assert.equal((await recorded()).includes('remove-server'),false)
  await button('返回节点选择',center).click()
  await selected.check()
  const allow=picker.getByRole('checkbox',{name:/允许 Agent 按需安装核准技能/})
  await allow.check()
  assert.equal(await picker.getByRole('checkbox',{name:/项目技能 色调检查/}).count(),0)
  await picker.getByText(/本次清单：色调检查/).waitFor()
  await picker.getByRole('button',{name:/MCP 工具/}).click()
  await picker.getByRole('checkbox',{name:'测试素材库 · lookup',exact:true}).check()
  assert.equal(await picker.getByRole('checkbox',{name:'测试素材库 · write',exact:true}).isChecked(),false)
  await page.screenshot({animations:'disabled',path:path.join(output,'choose-tool.png')})
  await button('授权并应用',picker).click()
  await picker.getByRole('alert').filter({hasText:'本次授权未通过'}).waitFor()
  assert.equal((await savedConfig('ai-process')).piCapabilities,undefined)
  await save('授权并应用')
  const config=await savedConfig('ai-process')
  assert.equal(config.agent.maxSteps,3)
  assert.deepEqual(Object.keys(config.piCapabilities.skills[0]).sort(),['contentHash','id','version'])
  assert.equal(config.piCapabilities.skills.length,1)
  assert.equal(config.piCapabilities.autoInstall,true)
  assert.deepEqual(config.piCapabilities.tools,[{serverId:'demo',name:'lookup',contentHash:'sha256:'+'e'.repeat(64)}])
  assert.ok(!/private-skill-content|mock-local-only|example.invalid/.test(JSON.stringify(config)))
  assert.equal((await savedConfig('chat')).piCapabilities,undefined)
  await summary.click()
  assert.equal(await selected.isChecked(),true)
  await button('撤销节点授权',picker).click()
  await button('撤销授权').click()
  await picker.waitFor({state:'hidden'})
  assert.equal((await savedConfig('ai-process')).piCapabilities,undefined)
  await summary.click()
  await selected.check()
  await page.evaluate(async()=>{
    const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    const shape=editor.getShape('shape:skill-ai-process')
    editor.updateShape({id:shape.id,type:shape.type,props:{config:JSON.stringify({...JSON.parse(shape.props.config),system:'newer edit'})}})
  })
  await button('授权并应用',picker).click()
  await picker.getByRole('alert').filter({hasText:'节点内容已更新'}).waitFor()
  assert.equal((await savedConfig('ai-process')).system,'newer edit')
  assert.equal((await recorded()).filter(action=>action==='grant').length,2)
  await button('取消',picker).click()
  await button('放弃选择').click()
  await picker.waitFor({state:'hidden'})
}
