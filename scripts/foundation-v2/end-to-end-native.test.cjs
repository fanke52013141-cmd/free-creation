/* eslint-disable @typescript-eslint/no-require-imports */
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { nativePass } = require('./windows-ci.cjs')
const source = fs.readFileSync(path.join(__dirname, '../../test/harness/agent-flow/desktop-electron.ts'), 'utf8')
const section = source.slice(source.indexOf('} else if (endToEndGraph) {'), source.indexOf('} else if (mediaReviewGraph) {', source.indexOf('} else if (endToEndGraph) {')))
function scriptBetween(start, end) {
  const i = section.indexOf(start)
  const j = section.indexOf(end, i + start.length)
  assert.ok(i >= 0 && j > i, 'isolate the actual native renderer program')
  return section.slice(i, j)
}
const runLoop = () => new Function('inspectNode','collaborate','publicRun','value','window','projectId','delay',
  'return (async()=>{' + scriptBetween("let root=await inspectNode('shape:e2-main')", "if(root?.state!=='completed'){") + 'return root;})()')
const round = taskId => ({ state:'waiting', taskId, waitRevision:1, waitKind:'human' })
test('prepared rework surfaces the live coordinator terminal state instead of spending 600 polls on an old observation', async () => {
  let delays=0, rootReads=0
  const inspectNode = async id => id.endsWith('main')
    ? ++rootReads === 1 ? {state:'waiting'} : {state:'failed',code:'FLOW_PUBLICATION_UNCONFIRMED'}
    : {state:'ready',prepared:true,taskId:'rework'}
  const run = runLoop()(inspectNode, () => { throw Error('UNEXPECTED_DECISION') }, async () => ({state:'running'}),
    x => x, {api:{runFlowAgent:async() => ({})}}, 'fixture', async() => {if(++delays > 3)throw Error('STALE_ROOT_POLLED')})
  await assert.rejects(run,/^Error: FLOW_PUBLICATION_UNCONFIRMED$/)
  assert.ok(delays < 3)
})
test('a synthetic wait and its parent must both be observable before acting; an unchanged gate is never submitted twice', async () => {
  let rootReads=0, submissions=0, delays=0
  const waitingRoot = {...round('root'), children:[{nodeId:'shape:e2-org',taskId:'org',state:'waiting'}]}
  const inspection = async id => id.endsWith('main') ? ++rootReads===1 ? {state:'running'} : rootReads<5 ? waitingRoot : {state:'completed'} : round('org')
  const run=await runLoop()(inspection, async action => {if(action==='submit'){assert.ok(rootReads>=2);submissions++}},
    async()=>waitingRoot,x=>x,{},'fixture',async()=>{if(++delays>21)throw Error('STALLED')})
  assert.equal(run.state,'completed');assert.equal(submissions,1)
})
test('the Windows verifier rejects a desktop-graph summary without fixed-generation, rework and downstream readbacks', () => {
  const report={status:'pass',model:'fixture',report:{status:'pass',projectId:'fixture',rootTaskId:'root',collaborationRounds:2,reviewRevision:1,
    localRework:{impacted:['shape:e2-review','shape:e2-down'],keptDeliveries:2,oldDownstreamTask:'old',newDownstreamTask:'new'},
    finalOutput:'交付：private-e2-material',checks:['one','two','three','four','five']}}
  assert.equal(nativePass('desktop-graph',report),true)
  assert.equal(nativePass('desktop-graph',{status:'pass',model:'fixture'}),false)
  for(const mutate of [x=>{x.collaborationRounds=1},x=>{x.reviewRevision=0},x=>{x.localRework.newDownstreamTask='old'},x=>{x.finalOutput='not delivered'},
    x=>{x.localRework.impacted.reverse()},x=>{x.localRework.keptDeliveries=0}]) {
    const broken=structuredClone(report);mutate(broken.report);assert.equal(nativePass('desktop-graph',broken),false)
  }
})
