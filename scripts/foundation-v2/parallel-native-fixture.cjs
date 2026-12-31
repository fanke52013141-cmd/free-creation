/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
'use strict'
// Private QA only; never contacts a model provider. Requires both branches to
// reach the SDK concurrently; slow branch can finish only after the desktop
// observer has seen the fast child's committed task in its own project DB.
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const prefix = /^shape:(v2-parallel-(forward|reverse)-(?:gui|cli|mcp))-tool-(left|right)$/
function createParallelFixture(directory, waitMs = 20000) {
  const groups = new Map()
  const wait = async fn => {
    const until = Date.now() + waitMs
    while (!fn()) {
      if (Date.now() >= until) throw Error('V2_PARALLEL_BARRIER_TIMEOUT')
      await new Promise(r => setTimeout(r, 20))
    }
  }
  return async function decide(input) {
    const target = input.targets?.[0]?.nodeId
    const match = typeof target === 'string' && prefix.exec(target)
    if (!match) return null
    const [,key,order,side] = match
    const group = groups.get(key) ?? { started:new Set(), finished:[] }
    groups.set(key, group)
    if (!Array.isArray(input.receipts)) throw Error('V2_PARALLEL_INVALID_RECEIPTS')
    if (input.receipts.length === 0) {
      if (group.started.has(side)) throw Error('V2_PARALLEL_DUPLICATE_START')
      group.started.add(side)
      await wait(()=>group.started.size===2)
      return { name:'execute_node', args:{targetNodeId:target} }
    }
    const receipt = input.receipts[0]
    if (input.receipts.length!==1 || receipt.targetNodeId!==target || receipt.state!=='committed' || receipt.outputRefs.length!==1 || group.finished.includes(side))
      throw Error('V2_PARALLEL_BAD_EXECUTION')
    const first = order==='forward'?'left':'right'
    if (side!==first) await wait(()=>existsSync(join(directory,key+'-first-committed')))
    group.finished.push(side)
    if (group.finished[0]!==first) throw Error('V2_PARALLEL_WRONG_SETTLEMENT')
    return {name:'finish_task',args:{outputs:receipt.outputRefs}}
  }
}
module.exports={createParallelFixture}
