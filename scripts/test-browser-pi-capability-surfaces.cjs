// Chromium acceptance: real controls and keyboard; an inert local bridge simulates host receipts.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { setSystemSchemeAndAssertDark } = require('./qa-dark-canvas.cjs')
const { qaOutputPath } = require('./qa-output.cjs')

const observing = process.argv.includes('--observe-before')
const output = qaOutputPath('qa/pi-capability-surfaces/' + (observing ? 'before' : 'after'))
fs.mkdirSync(output, { recursive: true })
const mockSkill = {
  name: 'SKILL.md',
  mimeType: 'text/markdown',
  buffer: Buffer.from('---\nname: 屏幕验收技能\ndescription: 验证技能包预览与安装结果\nversion: v1\n---\n检查每个镜头。')
}

;(async () => {
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (error) => {
    if (error.message !== 'The source image cannot be decoded.' && !error.stack?.includes('fetchTranslation'))
      errors.push(error.message)
  })
  const checks = []
  const screenshots = []
  const dialog = (name) => page.getByRole('dialog', { name, exact: true })
  const picker = dialog('节点能力')
  const center = dialog('能力中心')
  const server = dialog('添加 MCP 服务')
  const preview = dialog('核对技能包')
  const findButton = (name, parent = page) => parent.getByRole('button', { name, exact: true })
  const shot = async (id) => {
    await page.screenshot({ path: path.join(output, id + '.png'), animations: 'disabled' })
    screenshots.push(id)
  }
  const visibleWithin = (locator) => locator.evaluate((node) => {
    const box = node.getBoundingClientRect()
    const surface = node.closest('.modal-shell-body, .modal-shell-footer')?.getBoundingClientRect()
    return Boolean(surface && box.top >= surface.top - 1 && box.bottom <= surface.bottom + 1)
  })
  const report = async (id, label, passed, target) => {
    checks.push({ id, label, passed })
    console.log((passed ? '✓' : '✗') + ' ' + id + ' ' + label)
    if (passed || !observing) {
      if (passed && !observing) await shot('fixed-' + id)
      if (!passed) await shot('failure-' + id)
      return
    }
    const bounds = await target.boundingBox()
    await page.evaluate(({ id, label, bounds }) => {
      const badge = document.createElement('aside')
      badge.id = 'qa-numbered-arrow'
      Object.assign(badge.style, { position:'fixed', inset:'0', zIndex:'2147483646', pointerEvents:'none' })
      const tag = document.createElement('div')
      tag.textContent = id + '  ' + label
      Object.assign(tag.style, {
        position:'absolute', left:'12px', top:'12px', maxWidth:'calc(100vw - 24px)', padding:'8px 10px',
        background:'#fff', color:'#a71324', border:'2px solid #d81536', borderRadius:'6px',
        font:'600 14px/1.4 sans-serif'
      })
      const ns = 'http://www.w3.org/2000/svg'
      const svg = document.createElementNS(ns, 'svg')
      svg.setAttribute('width', '100%')
      svg.setAttribute('height', '100%')
      const x = Math.min(innerWidth - 15, Math.max(15, (bounds?.x ?? innerWidth / 2) + (bounds?.width ?? 0)/2))
      const y = Math.min(innerHeight - 15, Math.max(80, (bounds?.y ?? 0) + (bounds?.height ?? 0)/2))
      const sx = Math.min(250, innerWidth / 2)
      const angle = Math.atan2(y - 58, x - sx)
      const head = t => [x - 13 * Math.cos(angle+t), y - 13 * Math.sin(angle+t)]
      const p = document.createElementNS(ns, 'path')
      p.setAttribute('d', 'M'+sx+',58 L'+x+','+y+' M'+head(.6).join(',')+' L'+x+','+y+' L'+head(-.6).join(','))
      p.setAttribute('stroke', '#f1424c')
      p.setAttribute('stroke-width', '4')
      p.setAttribute('stroke-linecap', 'round')
      p.setAttribute('fill', 'none')
      svg.append(p)
      badge.append(svg,tag)
      document.body.append(badge)
    }, { id, label, bounds })
    await shot('problem-' + id)
    await page.locator('#qa-numbered-arrow').evaluate((e) => e.remove())
  }

  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194', { timeout: 50000 })
    await page.waitForSelector('.tl-canvas', {timeout: 32000})
    await page.evaluate(async () => {
      const ed = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      ed.deleteShapes([...ed.getCurrentPageShapeIds()])
      const kinds = ['chat','ai-process']
      for (const [i,kind] of kinds.entries()) {
        ed.createShape({id:'shape:cap-audit-'+kind,type:'node-card',x:310+380*i,y:185,
          props:{nodeType:kind,title:kind==='chat'?'AI 对话 · 验收':'AI 处理 · 验收'}})
      }
      ed.setCamera({x:0,y:0,z:1},{immediate:true})
      const hash = c => 'sha256:'+c.repeat(64)
      const grants = new Map()
      const api = { skills: [], servers: [], grants, actions: [], pendingSave:false, defer:false, release:null }
      window.capAudit = api
      window.api.listSkills = async () => ({ok:true,data:[]})
      window.api.piCapabilities = async ({ action, nodeId, kind, ...values }) => {
        assertScope(nodeId,kind)
        api.actions.push(action)
        if (action==='list' && api.pendingSave) {
          return {ok:false,error:{code:'PI_PROJECT_INACTIVE',message:'节点未保存'}}
        }
        if (action==='add-server' || action==='add-local-server')
          api.servers.push({serverId:'server-'+action,name:values.name,transport:action==='add-server'?'http':'stdio',
            endpoint:action==='add-server'?'https://example.invalid/mcp':'/example/local-file.mjs',enabled:false,tools:[]})
        if (action==='test-server') {
          const entry=api.servers.find(s=>s.serverId===values.serverId)
          if (api.defer) {
            await new Promise(resolve=>{ api.release=resolve })
            api.release=null
            entry.enabled=false
            entry.tools=[]
            return {ok:false,error:{code:'PI_TEST_FAILED',message:'连接未通过，请检查地址及访问权限。'}}
          }
          entry.tools=[{name:'tool-report',description:'测试返回只读验收资料',contentHash:hash('d')}]
        }
        if (action==='enable-server') api.servers.find(s=>s.serverId===values.serverId).enabled=values.enabled
        if (action==='remove-server') api.servers=api.servers.filter(s=>s.serverId!==values.serverId)
        if (action==='enable-skill') api.skills.find(s=>s.id===values.id && s.version===values.version).enabled=values.enabled
        if (action==='install-approved') api.skills.find(s=>s.id===values.id && s.version===values.version).installed=true
        if (action==='install-skill') api.skills.push({id:'imported-v1',version:'v1',name:'屏幕验收技能',
          description:'示例内容',contentHash:hash('a'),trusted:!!values.trusted,enabled:false,installed:!values.trusted,resources:[]})
        if (action==='remove-skill') api.skills=api.skills.filter(s=>s.id!==values.id || s.version!==values.version)
        if (action==='grant') grants.set(nodeId,structuredClone(values.binding))
        if (action==='revoke') grants.delete(nodeId)
        return {ok:true,data:structuredClone({skills:api.skills,servers:api.servers,binding:grants.get(nodeId)??{skills:[],tools:[]}})}
      }
      function assertScope(id, kind) {
        if (id!=='shape:cap-audit-'+kind||!kinds.includes(kind)) throw new Error('QA scope mismatch')
      }
    })
    const settings = async (kind) => {
      await page.evaluate(async kind => {
        const { useNodePanelStore }=await import('/src/stores/nodePanel.ts')
        useNodePanelStore.getState().open('contract','shape:cap-audit-'+kind,'settings')
      },kind)
      if(kind==='chat') await page.getByRole('tab',{name:'输入输出',exact:true}).click()
      await page.locator('.cap-summary').waitFor()
    }
    const refresh = () => findButton('刷新能力中心',center).click()
    const pick = () => page.locator('.cap-summary').click()
    await settings('ai-process')
    await findButton('能力中心').click()
    // Empty means both source inventories have settled, never a failed lookup.
    await center.getByText('尚无技能。可从这里导入已审核的技能文件。',{exact:true}).waitFor()
    assert.equal(await center.locator('.cap-list .cap-item').count(),0)
    assert.equal(await center.getByRole('alert').count(),0)
    await center.getByText('两种来源拥有各自的版本和授权。这里安装或启用技能，不会把它自动加到任何节点或流程。',{exact:true}).waitFor()
    assert.ok(await findButton('导入目录',center).isEnabled())
    const upload=page.waitForEvent('filechooser')
    await findButton('导入文件',center).click()
    const chooser=await upload
    assert.equal(await chooser.element().getAttribute('aria-label'),'上传技能文件')
    await chooser.setFiles([])
    assert.equal(await preview.count(),0,'cancelling the chooser must not start an import')
    assert.equal(await page.evaluate(()=>window.capAudit.skills.length),0)
    await shot('01-空技能-1366-深')
    await center.getByText('技能格式与校验说明',{exact:true}).click()
    await center.getByRole('button',{name:'复制示例'}).click()
    await center.getByRole('status').filter({hasText:/已复制|手动选择/}).waitFor()
    await findButton('MCP 服务',center).click()
    await center.getByText('本项目还没有 MCP 服务。',{exact:true}).waitFor()
    await shot('02-空服务-1366-深')
    await findButton('添加 MCP 服务',center).click()
    await server.getByLabel('服务名称').fill('键盘添加服务')
    await server.getByLabel('服务地址').fill('https://example.invalid/mcp')
    await server.getByLabel('服务地址').press('Enter')
    await page.waitForTimeout(330)
    const enterSaved = !await server.isVisible()
    await report('A1','按 Enter 应保存连接，旧版无响应',enterSaved,server.getByLabel('服务地址'))
    if (!enterSaved) await findButton('保存连接',server).click()
    await findButton('测试连接 键盘添加服务',center).waitFor()
    await findButton('添加 MCP 服务',center).click()
    await findButton('本地 stdio',server).click()
    await server.getByLabel('服务名称').fill('本地程序演示')
    await shot('03-本地服务表单-1366-深')
    await findButton('选择本地程序',server).click()
    await findButton('测试连接 本地程序演示',center).waitFor()
    await findButton('添加 MCP 服务',center).click()
    const token = server.getByLabel('访问令牌（可选）')
    await server.getByLabel('服务名称').fill('尚未保存')
    await token.fill('qa-only-token')
    await findButton('本地 stdio',server).click()
    const warned = await server.getByText(/清空远程令牌/).isVisible()
    await report('A2','切换传输清空令牌时应提示',warned,findButton('本地 stdio',server))
    await findButton('远程 HTTP',server).click()
    assert.equal(await token.inputValue(),'')
    assert.ok(!(await server.innerText()).includes('qa-only-token'))
    await findButton('取消',server).click()
    await dialog('放弃服务配置').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await server.isVisible(),true)
    await findButton('取消',server).click()
    await findButton('放弃配置').click()
    await server.waitFor({state:'hidden'})

    await page.evaluate(()=>{
      const {skills,servers}=window.capAudit
      const long='documentation-reference-name-'.repeat(13)
      for(let i=0;i<18;i++) {
        skills.push({ id:'library'+i, name:'分镜技能 '+String(i+1).padStart(2,'0'), version:'v1', description:'镜头、主体、场景和连续性检查。',
          contentHash:'sha256:'+i.toString(16).padStart(64,'0'),enabled:true,installed:true,trusted:false,resources:['references/'+long+'.txt'] })
        servers.push({serverId:'server-'+i,name:'素材服务 '+String(i+1).padStart(2,'0'), transport:'http', endpoint:'https://example.invalid/'+long,
          enabled:true,tools:Array.from({length:3},(_,j)=>({name:'catalog-'+i+'-'+j,description:'读取工具说明 '+long,
            contentHash:'sha256:'+(100+i*3+j).toString(16).padStart(64,'0')})) })
      }
      skills.push({id:'pending',name:'待安装已核准技能',description:'只在测试项目内启用。',version:'v1',enabled:true,
        installed:false,trusted:true,contentHash:'sha256:'+'c'.repeat(64),resources:[]})
    })
    await refresh()
    const testAtBottom = findButton('测试连接 素材服务 18',center)
    await testAtBottom.waitFor()
    await page.evaluate(()=>{ window.capAudit.defer=true })
    await testAtBottom.click()
    await page.waitForFunction(()=>window.capAudit.release)
    assert.equal(await center.isVisible(),true)
    await page.keyboard.press('Escape')
    assert.equal(await center.isVisible(),true)
    const lockedClose = await findButton('关闭',center).isDisabled()
    await report('A3','忙碌期间无法关闭时，关闭按钮也应禁用',lockedClose,findButton('关闭',center))
    await page.evaluate(()=>window.capAudit.release())
    const failed = center.getByRole('alert').filter({hasText:'连接未通过'})
    await failed.waitFor()
    await report('A4','长列表底部操作失败提示不应藏在顶部',await visibleWithin(failed),testAtBottom)
    await page.evaluate(()=>{ window.capAudit.defer=false })
    await testAtBottom.click()
    const success = center.getByRole('status').filter({hasText:'测试成功'})
    await success.waitFor()
    await report('A5','长列表底部成功反馈应始终可见',await visibleWithin(success),testAtBottom)
    await findButton('启用服务 素材服务 18',center).click()
    await findButton('停用服务 素材服务 18',center).waitFor()
    await findButton('停用服务 素材服务 18',center).click()
    await findButton('停用能力').click()
    await findButton('启用服务 素材服务 18',center).waitFor()
    await findButton('移除服务 素材服务 18',center).click()
    await findButton('移除能力').click()
    await testAtBottom.waitFor({state:'detached'})

    await setSystemSchemeAndAssertDark(page, 'light')
    await page.setViewportSize({width:1024,height:650})
    const searchManager = center.getByRole('searchbox', { name:'搜索项目能力' })
    await searchManager.fill('没有这个工具')
    await center.getByText('没有匹配的结果。',{exact:true}).waitFor()
    await searchManager.fill('素材服务 02')
    await center.getByText('查看 3 个工具', { exact:true }).click()
    const serviceOverflow=await center.locator('.modal-shell-body').evaluate(e=>e.scrollWidth>e.clientWidth)
    assert.equal(serviceOverflow,false)
    const longServer = center.locator('.cap-item').filter({hasText:'素材服务 02'})
    const alignment = await longServer.evaluate(row => {
      const title = row.querySelector('.cap-title').getBoundingClientRect()
      const actions = row.querySelector('.cap-actions').getBoundingClientRect()
      return Math.abs(actions.top - title.top) <= 8
    })
    await report('A7','展开长地址和工具后，操作按钮应留在卡片顶部',alignment,findButton('测试连接 素材服务 02',center))
    await shot('04-长服务详情-1024-系统亮色偏好')
    await findButton('技能包',center).click()
    await searchManager.fill('待安装')
    await findButton('立即安装',center).click()
    await center.getByRole('status').filter({hasText:'已安装。返回节点'}).waitFor()
    await searchManager.fill('分镜技能 01')
    await center.getByText('版本详情 · 1 个参考文件',{exact:true}).click()
    assert.equal(await center.locator('.modal-shell-body').evaluate(e=>e.scrollWidth>e.clientWidth),false)
    await shot('05-长技能详情-1024-系统亮色偏好')
    await findButton('停用技能 分镜技能 01 v1',center).click()
    await findButton('停用能力').click()
    await findButton('启用技能 分镜技能 01 v1',center).click()
    await findButton('停用技能 分镜技能 01 v1',center).waitFor()

    // Just-placed node: the first read may race the canvas checkpoint.
    await findButton('完成管理',center).click()
    await page.evaluate(()=>{ window.capAudit.pendingSave=true })
    await findButton('能力中心').click()
    await center.getByRole('alert').filter({hasText:'节点尚未保存'}).waitFor()
    await center.getByLabel('上传技能文件',{exact:true}).setInputFiles(mockSkill)
    await preview.waitFor()
    const legacyMode=preview.getByRole('radio',{name:/兼容旧项目/})
    const waits=(await preview.getByText(/节点尚未保存/).isVisible()) &&
      !(await legacyMode.isChecked()) && (await findButton('等待项目能力',preview).isDisabled())
    await report('A8','项目尚未保存时，不应默认转为本机兼容导入',waits,legacyMode)
    await page.evaluate(()=>{ window.capAudit.pendingSave=false })
    if (observing) {
      await findButton('取消',preview).click()
      await refresh()
    } else {
      await findButton('安装此版本',preview).waitFor({ timeout:4000 })
      assert.equal(await legacyMode.isChecked(), false)
      assert.equal(await findButton('安装此版本',preview).isEnabled(),true)
      assert.equal(await page.evaluate(()=>window.capAudit.actions.filter(a=>a==='install-skill').length),0)
      await shot('10-自动校验恢复项目安装-1024-系统亮色偏好')
      await findButton('取消',preview).click()

      // An explicit compatibility choice survives the same automatic read.
      await findButton('完成管理',center).click()
      await page.evaluate(()=>{ window.capAudit.pendingSave=true })
      await findButton('能力中心').click()
      await center.getByRole('alert').filter({hasText:'节点尚未保存'}).waitFor()
      await center.getByLabel('上传技能文件',{exact:true}).setInputFiles(mockSkill)
      await legacyMode.check()
      await page.evaluate(()=>{ window.capAudit.pendingSave=false })
      await preview.getByRole('radio',{name:/安装到当前项目/}).waitFor({timeout:4000})
      assert.equal(await legacyMode.isChecked(),true)
      assert.equal(await findButton('导入兼容技能',preview).isEnabled(),true)
      await findButton('取消',preview).click()
    }

    await page.setViewportSize({width:360,height:640})
    await center.getByLabel('上传技能文件',{exact:true}).setInputFiles(mockSkill)
    await preview.waitFor()
    await shot('06-技能审核-360-系统亮色偏好')
    await findButton('安装此版本',preview).click()
    await center.getByRole('status').filter({hasText:/已安装/}).waitFor()
    await findButton('完成管理',center).click()
    await pick()
    await picker.getByRole('checkbox',{name:/项目技能 分镜技能 01/}).waitFor()
    await shot('07-长技能选择-360-系统亮色偏好')
    await picker.getByRole('checkbox',{name:/项目技能 分镜技能 02/}).check()
    await picker.getByRole('checkbox',{name:/允许 Agent 按需安装/}).check()
    await picker.getByText(/本次清单：待安装已核准技能/).waitFor()
    const footer = picker.locator('.modal-shell-footer')
    const footerFit = await footer.evaluate(e=>Array.from(e.querySelectorAll('button')).every(b=>{
      const r=b.getBoundingClientRect(), box=e.getBoundingClientRect()
      return b.scrollHeight<=b.clientHeight && r.left>=box.left && r.right<=box.right
    }))
    await report('A6','窄屏授权按钮文字不可挤成多行',footerFit,findButton('授权并应用',picker))
    const authorize = findButton('授权并应用',picker)
    const getContrast = () => authorize.evaluate(button=>{
      const style=getComputedStyle(button)
      const rgb=s=>s.match(/[\d.]+/g).slice(0,3).map(Number)
      const luminance=components=>components.reduce((sum,component,index)=>{
        const c=component/255
        return sum+(c<=0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4)*[0.2126,0.7152,0.0722][index]
      },0)
      const ink=luminance(rgb(style.color))
      const stops=[...style.backgroundImage.matchAll(/rgb\(([^)]+)\)/g)].map(match=>luminance(rgb(match[1])))
      if(stops.length!==3) throw new Error('能力主按钮不是约定的三段青色渐变')
      return Math.min(...stops.map(stop=>(Math.max(stop,ink)+0.05)/(Math.min(stop,ink)+0.05)))
    })
    const normalContrast = await getContrast()
    await authorize.hover()
    const hoverContrast = await getContrast()
    const minContrast = Math.min(normalContrast,hoverContrast)
    await report('A9',`系统亮色偏好下按钮文字对比度 ${minContrast.toFixed(2)}:1（要求至少 4.5:1）`,
      minContrast>=4.5,authorize)
    await picker.getByRole('button',{name:/MCP 工具/}).click()
    const pickSearch = picker.getByRole('searchbox',{name:'搜索可用能力'})
    await pickSearch.fill('catalog-1-0')
    await picker.getByRole('checkbox',{name:'素材服务 02 · catalog-1-0',exact:true}).check()
    await shot('08-工具选择-360-系统亮色偏好')
    await findButton('授权并应用',picker).click()
    await picker.waitFor({state:'hidden'})
    assert.equal(await page.locator('.cap-summary').textContent(),'技能 1 · MCP 工具 1 · 按需安装')
    await page.setViewportSize({width:1366,height:768})
    await setSystemSchemeAndAssertDark(page, 'dark')
    await settings('chat')
    await pick()
    await picker.getByRole('checkbox',{name:/项目技能 分镜技能 02/}).waitFor()
    assert.equal(await picker.getByRole('checkbox',{name:/项目技能 分镜技能 02/}).isChecked(),false)
    await picker.getByRole('button',{name:/MCP 工具/}).click()
    assert.equal(await picker.getByRole('checkbox',{name:'素材服务 02 · catalog-1-0',exact:true}).isChecked(),false)
    await page.keyboard.press('Escape')
    await picker.waitFor({state:'hidden'})
    await settings('ai-process')
    await pick()
    await picker.getByRole('checkbox',{name:/项目技能 分镜技能 02/}).waitFor()
    assert.equal(await picker.getByRole('checkbox',{name:/项目技能 分镜技能 02/}).isChecked(),true)
    await findButton('撤销节点授权',picker).click()
    await shot('09-撤销确认-1366-深')
    await page.keyboard.press('Escape')
    await dialog('撤销节点授权').waitFor({state:'hidden'})
    assert.equal(await picker.getByRole('checkbox',{name:/项目技能 分镜技能 02/}).isChecked(),true)
    await findButton('撤销节点授权',picker).click()
    await findButton('撤销授权').click()
    await picker.waitFor({state:'hidden'})
    assert.equal(await page.locator('.cap-summary').textContent(),'技能 0 · MCP 工具 0')
    assert.deepEqual(errors,[])
    fs.writeFileSync(path.join(output,'report.json'), JSON.stringify({checks,screenshots,errors},null,2))
    if (!observing) assert.ok(checks.every(({passed})=>passed),JSON.stringify(checks))
    console.log('能力中心与节点权限验收：外网/真实服务/模型请求 0。')
  } catch (error) {
    await shot('unexpected-failure').catch(()=>{})
    throw error
  } finally {
    await browser.close()
  }
})().catch(error=>{console.error(error);process.exitCode=1})
