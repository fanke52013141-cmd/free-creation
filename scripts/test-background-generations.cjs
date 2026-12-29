// Real Chromium + renderer + project navigation. Isolated browser storage, local IPC fixtures;
// no real user files, model calls or credentials. Run from repo root.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
const operations = process.argv.slice(2)
async function main() {
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
  const server = await createServer({ configFile: path.resolve('vite.browser.config.ts'),
    server: { host: '127.0.0.1', port: Number(process.env.QA_TEST_PORT || 5293), strictPort: true }, logLevel: 'error' })
  await server.listen()
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) })
  try {
    for (const operation of operations.length ? operations : ['video', 'speech', 'ai-process', 'image-gen', 'chat']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      const failures = []
      page.on('pageerror', e => failures.push(String(e)))
      page.setDefaultTimeout(20000)
      await page.route('**/*', r => {
        const u = new URL(r.request().url())
        return u.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(u.protocol) ? r.continue() : r.abort()
      })
      try {
        await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
        await page.locator('.tl-canvas').first().waitFor()
        await page.evaluate(async (type) => {
          const editorStore = (await import('/src/stores/editor.ts')).useEditorStore
          const app = (await import('/src/stores/app.ts')).useAppStore
          const saver = (await import('/src/stores/save-coordinator.ts')).useSaveCoordinator
          const queue = await import('/src/engine/resource-queue.ts')
          const { runNodeManually } = await import('/src/engine/executor.ts')
          const p = (await window.api.gateway.listProviders()).data.map(x => ({ ...x, models: [...x.models] }))
          p.find(x => x.id === 'mock-minimax').models.push({ id:'speech-2.8-hd', modality:'audio' })
          const bindings = { 'speech.synthesize': ['mock-minimax','speech-2.8-hd'], 'video.generate':['mock-seedance','Seedance-2.0'], 'text.process':['mock-relay','gpt-5.2'], 'chat.generate':['mock-relay','gpt-5.2'], 'image.generate':['mock-relay','gpt-image-2'] }
          const oldResolve = window.api.models.resolveBinding
          window.api.models.resolveBinding = async (x) => {
            const model = bindings[x.featureKey]
            return !model ? oldResolve(x) : { ok:true, data:{ ...x, providerId:model[0], modelId:model[1], modelKey:model.join('::') } }
          }
          const s = window.bgTest = { submitted:[], cancelled:[], release:false, type, id:'shape:bg-work', editorStore, app, saver }
          const handlers = new Set()
          const gate = new Promise(resolve => { s.finish = () => { s.release = true; resolve() } })
          const api = window.api.gateway
          api.onEvent = f => { handlers.add(f); return () => handlers.delete(f) }
          api.chatStart = async x => {
            s.submitted.push(x.projectId)
            gate.then(() => { for (const f of handlers) {
              f({kind:'chat-delta',taskId:'fixture-ai',text:'private-A-answer'})
              f({kind:'chat-done',taskId:'fixture-ai'})
            } })
            return {ok:true,data:{taskId:'fixture-ai'}}
          }
          api.videoSubmit = async x => { s.submitted.push(x.projectId); return {ok:true,data:{taskId:'fixture-video'}} }
          api.videoTask = async () => s.release ? {ok:true,data:{status:'success',mediaId:'fixture-video-asset',mediaPath:'projects/demo/media/test.mp4'}} : {ok:true,data:{status:'running'}}
          for (const method of ['chatCancel','videoCancel','cancelPendingGeneration']) api[method] = async id => {s.cancelled.push(id);return {ok:true,data:true}}
          api.speechGenerate = async x => { s.submitted.push(x.projectId); await gate; return {ok:true,data:{asset:{id:'fixture-audio-asset',mime:'audio/wav',path:'projects/demo/media/audio.wav',name:'test'}}} }
          api.imageGenerate = async x => { s.submitted.push(x.projectId); await gate; return {ok:true,data:{id:'fixture-image-asset',mime:'image/png',path:'projects/demo/media/image.png',name:'test'}} }
          s.b = (await window.api.createProject({ name:'Project B' })).data.id
          function create(id,nodeType,text,config,opts={}) {
            const ed = editorStore.getState().editor
            ed.createShape({id,type:'node-card',x:220,y:120,props:{nodeType,title:text,text,config:JSON.stringify(config),...opts}})
          }
          s.create = create
          const cfg = type === 'speech' ? { backend:'minimax', providerId:'mock-minimax',modelId:'speech-2.8-hd',voiceId:'fixture' } :
            type === 'video' ? {modelKey:'mock-seedance::Seedance-2.0',mode:'text'} : {}
          create(s.id,type,type === 'chat' ? JSON.stringify({ messages: [{role:'user', content:'fixture prompt'}], modelKey:'mock-relay::gpt-5.2' }) : 'fixture prompt',cfg)
          const opts = type === 'ai-process' ? {inputs:[{nodeId:s.id,portId:'in-text',value:{kind:'text',text:'fixture input'}}]} : undefined
          s.start = () => runNodeManually(editorStore.getState().editor,'demo',p,s.id,undefined,undefined,undefined,opts)
          s.run = s.start().then(result => (s.outcome=result))
          s.live = () => ({
            project:app.getState().currentProject?.id, exec:editorStore.getState().editor?.getShape(s.id)?.props.exec,
            queued:queue.hasNodeTask('demo',s.id), submit:s.submitted, cancel:s.cancelled, outcome:s.outcome,
            mounted:saver.getState().deps?.projectId,
            status:editorStore.getState().editor?.getShape(s.id)?.meta.nodeRun?.status
          })
        }, operation)
        await page.waitForFunction(() => window.bgTest.submitted.length || window.bgTest.outcome)
        const running = await page.evaluate(() => window.bgTest.live())
        assert.deepEqual(running.submit,['demo'],JSON.stringify(running))
        const switchDirect = ['video','ai-process','chat'].includes(operation)
        await page.evaluate(() => window.bgTest.create('shape:edit-before','text','A pending edit',{}))
        if (switchDirect) {
          await page.getByRole('button',{name:'项目',exact:true}).click()
          await page.getByRole('region',{name:'切换项目'}).getByRole('button',{name:'Project B',exact:true}).click()
        } else {
          await page.getByRole('button',{name:'回到主页',exact:true}).click()
          const homeA = page.getByRole('button',{name:'打开项目 浏览器演示项目',exact:true})
          await homeA.waitFor()
          assert.match(await homeA.textContent(),/生成中 1/)
          const reload = page.getByRole('button',{name:/重载/})
          await reload.click()
          await page.getByText('后台生成尚未结束，暂时不能重载界面',{exact:true}).waitFor()
          assert.deepEqual((await page.evaluate(() => window.bgTest.live())).submit,['demo'])
          await page.getByRole('button',{name:'打开项目 Project B',exact:true}).click()
        }
        await page.waitForFunction(() => window.bgTest.live().mounted === window.bgTest.b)
        assert.equal(await page.evaluate(() => Boolean(window.bgTest.editorStore.getState().editor.getShape('shape:edit-before'))),false)
        await page.evaluate(() => window.bgTest.create('shape:bg-work','text','B same-id sentinel',{}))
        if (switchDirect) await page.evaluate(() => window.bgTest.finish())
        if (switchDirect) await page.waitForFunction(() => window.bgTest.outcome)
        assert.equal(await page.evaluate(() => window.bgTest.editorStore.getState().editor.getShape('shape:bg-work').props.text),'B same-id sentinel')
        await page.getByRole('button',{name:'项目',exact:true}).click()
        await page.getByRole('region',{name:'切换项目'}).getByRole('button',{name:'浏览器演示项目',exact:true}).click()
        await page.waitForFunction(() => window.bgTest.live().mounted === 'demo')
        assert.equal(await page.evaluate(() => window.bgTest.editorStore.getState().editor.getShape('shape:edit-before').props.text),'A pending edit')
        if (!switchDirect) {
          assert.equal((await page.evaluate(() => window.bgTest.live())).queued,true)
          assert.deepEqual(await page.evaluate(async () => (await window.bgTest.start()).status),'skipped')
          await page.evaluate(() => { window.bgTest.create('shape:after','text','A edit after reopening',{}); window.bgTest.finish() })
        }
        await page.waitForFunction(() => window.bgTest.outcome && window.bgTest.live().status === 'success')
        const result = await page.evaluate(async () => {
          const s=window.bgTest
          // Browser adapter's openProject reads the stored document, not the live editor.
          const a=(await window.api.openProject('demo')).data.tldrawSnapshot.store
          const b=(await window.api.openProject(s.b)).data.tldrawSnapshot.store
          return {...s.live(), persisted:a[s.id].meta.nodeRun.status,
            after:a['shape:after']?.props.text || null, foreign:b[s.id].props.text, result:JSON.stringify(a[s.id].meta.nodeResult),
            foreignResult:b[s.id].meta.nodeResult || null, originText:a[s.id].props.text}
        })
        assert.equal(result.outcome.status,'done')
        assert.deepEqual(result.submit,['demo'])
        assert.deepEqual(result.cancel,[])
        assert.equal(result.persisted,'success')
        assert.equal(result.foreign,'B same-id sentinel')
        assert.equal(result.foreignResult,null)
        if (!switchDirect) assert.equal(result.after,'A edit after reopening')
        if (operation === 'chat') {
          assert.match(result.originText, /private-A-answer/)
          assert.equal(JSON.parse(result.originText).messages.at(-1).completion, 'complete')
        } else assert.match(result.result, /fixture-(video|audio|image)-asset|private-A-answer/)
        assert.deepEqual(failures,[])
        console.log(JSON.stringify({operation,navigation:switchDirect?'switch-finish-reopen':'home-reopen-finish',...result}))
      } catch(error) {
        console.error(operation, await page.evaluate(() => ({state:window.bgTest?.live?.(),notice:document.querySelector('[role=status]')?.textContent,notifications:document.querySelector('.toast')?.textContent})).catch(()=>null))
        throw error
      } finally { await page.close() }
    }
  } finally { await browser.close(); await server.close() }
}
main().catch(error=>{console.error(error);process.exitCode=1})
