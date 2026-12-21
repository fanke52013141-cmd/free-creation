/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Independent protocol client, smoke testing full-profile MCP from the wire (no SDK).
// It uses only a fixed built-in Free Creation entry and caller's isolated QA data directory.
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
async function startWireClient(dir, opts={}) {
  const cli = opts.cli ?? path.resolve(__dirname, '../../../out/main/local-agent.js')
  const child = spawn(process.execPath, [cli, 'mcp','serve','--stdio','--profile','full','--data-dir',dir], {
    stdio:['pipe','pipe','ignore'], windowsHide:true, env:{...process.env, ELECTRON_RUN_AS_NODE:'1'}
  })
  const pending = new Map()
  let id=0, failed
  const fail = (err) => {
    failed=err
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(err) }
    pending.clear()
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.on('exit', () => fail(new Error('MCP wire process exited')))
  const reader=createInterface({input:child.stdout})
  reader.on('line', line => {
    let message
    try { message=JSON.parse(line) } catch { fail(new Error('Invalid MCP stdout frame')); return }
    const slot=pending.get(message.id)
    if (!slot) return
    pending.delete(message.id); clearTimeout(slot.timer)
    if (message.error) slot.reject(new Error('MCP protocol error: '+message.error.code))
    else slot.resolve(message.result)
  })
  const request = (method, params) => new Promise((resolve,reject) => {
    if (failed) return reject(failed)
    const n=++id
    const timer=setTimeout(()=>{pending.delete(n);reject(new Error('MCP request timeout: '+method))},45000)
    pending.set(n,{resolve,reject,timer})
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n')
  })
  const close = () => { reader.close(); child.stdin.end(); child.kill(); fail(new Error('MCP client closed')) }
  try {
    const hello = await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fc-independent-wire-qa',version:'1'}})
    if (hello.protocolVersion!=='2025-11-25'||!hello.capabilities?.tools) throw new Error('MCP capability negotiation failed')
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n')
    const {tools} = await request('tools/list',{})
    if (!tools.some(t=>t.name==='composite_execute')) throw new Error('composite_execute not listed')
    return {
      call: async (op,input) => {
        const result=await request('tools/call',{name:op.replaceAll('.','_'),arguments:{input,idempotencyKey:Date.now()+':'+randomUUID()}})
        if (!result.structuredContent) throw new Error('Missing structured operation receipt')
        return result.structuredContent
      },close
    }
  } catch (err) { close(); throw err }
}
module.exports={startWireClient}
