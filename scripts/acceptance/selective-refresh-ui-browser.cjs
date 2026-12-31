// L1: real Chromium/production React with synthetic, counted host. Not native approval or a live provider.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict'),
  {createRequire}=require('node:module'),{chromium}=require('playwright')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||fs.mkdtempSync(path.join(os.tmpdir(),'d5-ui-')))
const mode=process.env.D5_UI_CASE||'partial'
async function main(){
  fs.mkdirSync(out,{recursive:true})
  const build=createRequire(require.resolve('vite/package.json'))('esbuild')
  const result=await build.build({entryPoints:[path.join(root,'test/harness/agent-flow/selective-refresh-ui/renderer.tsx')],
    outdir:'unused',write:false,bundle:true,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},tsconfig:path.join(root,'tsconfig.web.json')})
  const js=result.outputFiles.find(f=>f.path.endsWith('.js')).text,css=result.outputFiles.find(f=>f.path.endsWith('.css')).text
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,args:['--disable-dev-shm-usage','--no-sandbox']})
  try{
    for(const [w,h,z] of [[1366,768,1],[1366,768,1.25],[1920,1080,1],[680,700,1]]){
      const ctx=await browser.newContext({viewport:{width:Math.floor(w/z),height:Math.floor(h/z)},deviceScaleFactor:z})
      try{
        const page=await ctx.newPage(),errors=[]
        page.setDefaultTimeout(11000);page.on('pageerror',e=>errors.push(e.message))
        const html=path.join(out,'fixture.html')
        fs.writeFileSync(html,'<!doctype html><html lang=zh><meta charset=utf-8><style>:root{--card:#171b22;--txt:#edf0f4;--canvas-surface:#1c222a;--canvas-raised-surface:#242b34;--accent:#83cfc4;--node-edge:#536170;--line:#48505a;--border:#48505a;--control-hover:#303a46;color-scheme:dark}body{margin:0;background:var(--card);color:var(--txt);font:14px sans-serif}button{font:inherit}</style><style>'+css+'</style><div id=root></div></html>')
        await page.goto('file://'+html)
        await page.evaluate(mode=>{
          const scope={projectId:'project-a',coordinatorId:'flow',runId:'run-a'}
          const match=(q,extra)=>Object.entries(scope).every(([k,v])=>q[k]===v)&&Object.keys(q).sort().join(',')===[...Object.keys(scope),...extra].sort().join(',')
          const ref=(id,v)=>({assetId:id,versionId:id+'-v'+v,sourceNodeId:id,sourcePortId:'out'})
          const ok=data=>({ok:true,data:structuredClone(data)}),fail=code=>({ok:false,error:{code,message:code}})
          const fixture=window.fixtureRefresh={beforeResumeCalls:0,opened:[]}
          const calls=window.calls={discover:0,inspect:0,preview:0,apply:0,recover:0,resume:0,history:0,paid:0,legacy:0,executed:[],
            unknown:false,malformed:false,expired:false,cancel:false,lost:false,badHistory:false,lease:true}
          const data=window.d5State={stale:mode==='human'?['human']:['prep','board','other'],receipt:null}
          const wait={nodeId:'human',taskId:'human-new',waitRevision:3}
          let decision=null
          const done=(ids,op,retained)=>({operationId:op,state:retained.length?'partial':'completed',approvedNodeIds:ids,
            completed:ids.map(nodeId=>({nodeId,taskId:nodeId+'-new',outputRefs:[ref(nodeId,2)]})),retainedStale:retained})
          window.api={
            flowStageRefreshDiscover:async q=>{
              calls.discover++;if(!match(q,[]))throw Error('invalid discover scope')
              return ok({selectiveRefreshNodeIds:['waiting','recovery_required'].includes(data.receipt?.state)?[]:data.stale,receipt:data.receipt,resumeAvailable:!!(data.receipt?.state==='waiting'&&calls.lease),
                staleStageBindings:data.stale.map(nodeId=>({nodeId,stageKey:nodeId,oldOutputRefs:[ref(nodeId,1)],
                  inputs:[{sourceStageKey:'role-stage',sourceStageNodeId:'role',sourceNodeId:'role-tool',sourcePortId:'out-value',previousVersionId:'role-v1',previousOrdinal:1,currentVersionId:'role-v2',currentOrdinal:2}]}))})
            },
            flowStageRefreshInspect:async q=>{
              calls.inspect++;if(!match(q,['operationId']))throw Error('invalid inspect scope')
              return ok(data.receipt?.operationId===q.operationId?data.receipt:null)
            },
            flowStageRefreshPreview:async q=>{
              calls.preview++
              if(!match(q,['operationId','selectedNodeIds'])||q.selectedNodeIds.some(id=>!data.stale.includes(id)))throw Error('invalid preview scope')
              if(calls.unknown)return fail('FLOW_REFRESH_COST_UNVERIFIED')
              const selected=q.selectedNodeIds,required=selected.includes('board')&&data.stale.includes('prep')?['prep']:[],
                approved=[...new Set([...required,...selected])],retained=data.stale.filter(id=>!approved.includes(id)),
                expiresAt=Date.now()+(calls.expired?-1000:60000),
                plan={selected,required,approvedCandidate:approved,retainedStale:retained,ready:required.length?required:selected,
                  skipped:[],blockers:[],reasons:required.map(nodeId=>({nodeId,neededBy:'board',reason:'data'}))}
              decision={operationId:q.operationId,approved,retained}
              if(calls.malformed)plan.approvedCandidate=[...approved,'outside-run']
              return ok({operationId:q.operationId,plan,quote:{kind:'bounded',quoteId:'q',currency:'CNY',maxMinorUnits:12,expiresAt},expiresAt})
            },
            flowStageRefreshApply:async q=>{
              calls.apply++;if(!match(q,['operationId'])||decision?.operationId!==q.operationId)throw Error('invalid native apply boundary')
              if(calls.cancel){calls.cancel=false;data.receipt={operationId:q.operationId,state:'cancelled',approvedNodeIds:[],completed:[],retainedStale:data.stale};return ok(data.receipt)}
              if(mode==='human'){data.receipt={operationId:q.operationId,state:'waiting',humanWait:wait,approvedNodeIds:['human'],completed:[],retainedStale:['human']};return ok(data.receipt)}
              calls.executed.push(...decision.approved)
              if(mode==='recovery'){data.receipt={operationId:q.operationId,state:'recovery_required',approvedNodeIds:decision.approved,completed:[],retainedStale:data.stale,code:'FLOW_REFRESH_RECOVERY_REQUIRED'};return ok(data.receipt)}
              data.stale=decision.retained;data.receipt=done(decision.approved,q.operationId,data.stale)
              if(calls.lost){calls.lost=false;throw Error('夹具：保存后未收到回执')}
              return ok(data.receipt)
            },
            flowStageRefreshRecover:async q=>{
              calls.recover++;if(!match(q,['operationId'])||q.operationId!==data.receipt?.operationId)throw Error('wrong recovery')
              data.stale=decision.retained;data.receipt=done(decision.approved,q.operationId,data.stale);return ok(data.receipt)
            },
            flowStageRefreshResume:async q=>{
              calls.resume++
              if(!match(q,['operationId','nodeId','taskId','waitRevision'])||q.operationId!==data.receipt?.operationId||!calls.lease||
                q.nodeId!==wait.nodeId||q.taskId!==wait.taskId||q.waitRevision!==wait.waitRevision||
                fixture.submitted?.taskId!==wait.taskId||fixture.submitted?.waitRevision!==wait.waitRevision)throw Error('wrong C4 resume')
              calls.executed.push('human');data.stale=[];data.receipt=done(['human'],q.operationId,[]);return ok(data.receipt)
            },
            readFlowAsset:async q=>{
              calls.history++;if(q.projectId!==scope.projectId||q.versionId!=='board-v1')throw Error('invalid history scope')
              return ok({ref:ref(calls.badHistory?'other':'board',1),value:{kind:'text',text:'旧分镜：橙色星标'}})
            },
            flowStageApplyAdoption:async()=>{calls.legacy++;throw Error('not D4 adoption')},
            flowAgentStageRework:async()=>{calls.legacy++;throw Error('not old rework')},
            flowStageDiscuss:async()=>{calls.paid++;throw Error('no model')}
          }
        },mode)
        await page.addScriptTag({content:js})
        const launch=page.getByRole('button',{name:'更新待更新环节',exact:true}),
          dialog=page.getByRole('dialog',{name:'选择性更新',exact:true}),
          native=dialog.getByRole('button',{name:'前往桌面确认',exact:true}),
          check=dialog.getByRole('button',{name:'核对范围与费用',exact:true})
        await launch.waitFor()
        if(mode!=='human'){
          await page.locator('[data-agent-delivery-state="historical"]').waitFor()
          await page.getByText('role-v1',{exact:true}).waitFor();await page.getByText('role-v2',{exact:true}).waitFor()
          await page.getByText('基于角色 V1',{exact:true}).waitFor();await page.getByText('当前角色 V2',{exact:true}).waitFor()
          assert.equal(await page.getByText(/基于role-tool/).count(),0)
          if(mode==='blocked')await page.evaluate(()=>window.calls.badHistory=true)
          await page.getByRole('button',{name:'查看旧版本'}).click()
          if(mode==='blocked')await page.getByText('旧版本正文暂不可核实，不展示其他稿件。').waitFor()
          else await page.getByText('旧分镜：橙色星标',{exact:true}).waitFor()
          assert.equal(await page.locator('[data-agent-delivery-state="confirmed"]').count(),0)
          await page.screenshot({path:path.join(out,mode+'-history-'+w+'-'+h+'-'+z+'.png')})
        }
        await launch.click()
        assert.equal(await check.isEnabled(),false)
        const target=mode==='human'?'人工复核':'分镜汇总'
        const choose=()=>dialog.getByRole('checkbox',{name:new RegExp(target)}).check()
        await choose()
        if(mode==='blocked'){
          await page.evaluate(()=>window.calls.unknown=true);await check.click()
          await dialog.getByText('费用未知，禁止提交或继续本次更新。').waitFor();assert.equal(await native.count(),0)
          await page.evaluate(()=>{window.calls.unknown=false;window.calls.malformed=true});await check.click()
          await dialog.getByText('范围、版本或费用凭据已变化。请重新核对，不能沿用旧预览。').waitFor();assert.equal(await native.count(),0)
          await page.evaluate(()=>{window.calls.malformed=false;window.calls.expired=true});await check.click()
          await dialog.getByText('预览或报价已过期。请取消后重新核对。').waitFor();assert.equal(await native.isEnabled(),false)
          await page.screenshot({path:path.join(out,'blocked-'+w+'-'+h+'-'+z+'.png')})
          assert.equal(await page.evaluate(()=>window.calls.apply),0)
          await dialog.getByRole('button',{name:'取消预览'}).click()
        }else{
          await check.click();await dialog.getByText('CNY 0.12（12 最小货币单位）',{exact:true}).waitFor()
          if(mode!=='human'){
            const plan=dialog.getByRole('region',{name:'更新核对清单'})
            await plan.getByText('构图前置',{exact:true}).first().waitFor();await plan.getByText('另一个出口',{exact:true}).waitFor()
          }
          await page.screenshot({path:path.join(out,mode+'-plan-'+w+'-'+h+'-'+z+'.png')})
          if(mode==='partial'){
            await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
            assert.equal(await page.evaluate(()=>window.calls.apply),0);assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'更新待更新环节')
            await launch.click();await choose();await check.click();await page.evaluate(()=>window.calls.cancel=true);await native.click()
            await dialog.getByRole('heading',{name:'已取消，未执行更新'}).waitFor()
            assert.deepEqual(await page.evaluate(()=>window.calls.executed),[])
            await choose();await check.click();await page.evaluate(()=>window.calls.lost=true);await native.click()
            await dialog.getByText('夹具：保存后未收到回执',{exact:true}).waitFor()
            await dialog.getByText('关闭',{exact:true}).click();await page.keyboard.press('Escape')
            await page.getByRole('button',{name:'重开工作台'}).click()
            await page.getByRole('status').filter({hasText:'选中范围已更新，仍有环节待更新'}).waitFor()
            assert.deepEqual(await page.evaluate(()=>[window.d5State.stale,window.calls.apply,window.calls.recover,window.calls.executed]),[['other'],2,0,['prep','board']])
          }else if(mode==='recovery'){
            await native.click();await dialog.getByRole('heading',{name:'本次执行结果待核对'}).waitFor()
            await dialog.getByText('关闭',{exact:true}).click();await page.keyboard.press('Escape')
            await page.getByRole('button',{name:'重开工作台'}).click();await page.getByRole('button',{name:'核对更新记录'}).click()
            await dialog.getByRole('button',{name:'核对原回执'}).click()
            assert.equal(await page.evaluate(()=>window.calls.recover),0)
            await dialog.getByRole('button',{name:'核对已提交结果'}).click()
            await dialog.getByRole('heading',{name:'选中范围已更新，仍有环节待更新'}).waitFor()
            assert.deepEqual(await page.evaluate(()=>[window.calls.apply,window.calls.recover,window.calls.executed]),[1,1,['prep','board']])
          }else{
            await native.click();await dialog.getByRole('heading',{name:'等待本轮人工提交'}).waitFor()
            const go=dialog.getByRole('button',{name:'继续本次更新'})
            assert.equal(await go.isEnabled(),false)
            await dialog.getByRole('button',{name:'打开待提交环节'}).click()
            await page.evaluate(()=>window.fixtureRefresh.submitted={nodeId:'human',taskId:'old',waitRevision:2})
            await page.getByRole('button',{name:'夹具：读取本轮人工提交'}).click()
            await page.getByRole('button',{name:'核对更新记录'}).click()
            assert.equal(await go.isEnabled(),false)
            await dialog.getByText('关闭',{exact:true}).click()
            await page.evaluate(()=>{window.fixtureRefresh.submitted={nodeId:'human',taskId:'human-new',waitRevision:3};window.calls.lease=false})
            await page.getByRole('button',{name:'夹具：读取本轮人工提交'}).click()
            await page.getByRole('button',{name:'夹具：重新读取范围'}).click()
            await page.getByRole('button',{name:'核对更新记录'}).click()
            await dialog.getByText('原执行授权当前不可用。只能核对原回执，不会自动续跑。').waitFor()
            assert.equal(await go.isEnabled(),false)
            await dialog.getByText('关闭',{exact:true}).click()
            await page.evaluate(()=>window.calls.lease=true)
            await page.getByRole('button',{name:'夹具：重新读取范围'}).click()
            await page.getByRole('button',{name:'核对更新记录'}).click();await go.click()
            await dialog.getByRole('heading',{name:'本次确认范围已更新'}).waitFor()
            assert.deepEqual(await page.evaluate(()=>[window.calls.resume,window.calls.apply,window.fixtureRefresh.beforeResumeCalls,window.fixtureRefresh.opened]),[1,1,1,['human']])
          }
        }
        const calls=await page.evaluate(()=>window.calls);assert.equal(calls.paid+calls.legacy,0);assert.deepEqual(errors,[])
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true)
        console.log(JSON.stringify({case:mode,w,h,z,calls,level:'L1 synthetic host only'}))
      }finally{await ctx.close()}
    }
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
