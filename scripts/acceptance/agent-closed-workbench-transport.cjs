/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Isolated no-desktop acceptance. Runs production CLI + two distinct stdio clients.
// Requires the compiled out/main/local-agent.js; does NOT require Electron/GUI/sockets or vendor access.
const { spawnSync }=require('node:child_process')
const { mkdtemp, rm, readdir }=require('node:fs/promises')
const path=require('node:path'), os=require('node:os'), assert=require('node:assert/strict')
const { randomUUID }=require('node:crypto')
const { Client }=require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport }=require('@modelcontextprotocol/sdk/client/stdio.js')
const { startWireClient }=require('./lib/mcp-wire-client.cjs')
async function main(){
  const dir=await mkdtemp(path.join(os.tmpdir(),'fc-closed-qa-'))
  const cli=path.resolve(__dirname,'../../out/main/local-agent.js')
  const input={capabilityId:'qa-offline',version:'1.0',confirmCost:true,inputs:[]}
  const envelope=()=>({input,idempotencyKey:Date.now()+':'+randomUUID()})
  function refused(res){ assert.equal(res.status,'failed');assert.equal(res.error?.code,'APP_NOT_RUNNING');assert.equal(res.error?.phase,'connect');assert.equal(res.data?.runId,undefined) }
  let sdk, transport, wire
  try{
    const result=spawnSync(process.execPath,[cli,'composite','execute','--data-dir',dir],{input:JSON.stringify(envelope()),encoding:'utf8',timeout:45000})
    if(result.error)throw result.error
    assert.notEqual(result.status,0);refused(JSON.parse(result.stdout))
    transport=new StdioClientTransport({command:process.execPath,args:[cli,'mcp','serve','--stdio','--profile','core','--data-dir',dir],stderr:'ignore'})
    sdk=new Client({name:'fc-sdk-core-host',version:'1'},{capabilities:{}})
    await sdk.connect(transport)
    const tools=await sdk.listTools()
    assert(tools.tools.some(t=>t.name==='canvas_ops_call'))
    refused((await sdk.callTool({name:'canvas_ops_call',arguments:{operationId:'composite.execute',...envelope()}})).structuredContent)
    wire=await startWireClient(dir,{cli})
    refused(await wire.call('composite.execute',input))
    assert.deepEqual(await readdir(dir),[], 'rejected call must not create project, bootstrap service, or reserve work')
    console.log(JSON.stringify({ok:true,desktop:'absent',cli:'APP_NOT_RUNNING',mcpSdkCore:'APP_NOT_RUNNING',mcpWireFull:'APP_NOT_RUNNING',newFiles:0,paidCalls:0}))
  }finally{
    wire?.close();await sdk?.close().catch(()=>{});await transport?.close().catch(()=>{})
    await rm(dir,{recursive:true,force:true})
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
