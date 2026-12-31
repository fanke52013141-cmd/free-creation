/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
'use strict'
const assert=require('node:assert/strict')
const {test}=require('node:test')
const {nativeExtraPass}=require('./e6-extra-native-verifier.cjs')
// Fabricated *shape controls*, never native fixture receipts.
function control(){
  let n=0;const nonce=()=>String(++n),identity=()=>({taskId:nonce(),rootNodeId:nonce(),waitRevision:1,
    commandIds:[nonce(),nonce()],runIds:[nonce(),nonce()],childTasks:[nonce(),nonce()],commandReceiptHashes:['c'.repeat(64),'d'.repeat(64)]})
  const ref=()=>({versionId:nonce(),assetId:nonce(),sourceNodeId:nonce(),sourcePortId:'out-value'})
  const projectId='fixture-only',matrix=[]
  const reopens=[]
  for(const surface of ['GUI','CLI','MCP']){
    const rounds=[false,true].map(reverse=>{
      const imageRef=ref(),i=identity()
      return {...i,order:reverse?'committed-then-skipped':'skipped-then-committed',rootState:'completed',
        commandStates:reverse?['committed','skipped']:['skipped','committed'],transitionCommand:i.commandIds[0],
        skipRefCount:0,supplierRequests:1,imageSha256:'a'.repeat(64),imageRef,imageVersion:imageRef.versionId,exit:reverse?[ref()]:[imageRef]}
    })
    const reviews=[false,true].map(empty=>{
      const current=ref()
      return {...identity(),case:empty?'rework-empty-rejected':'rework-valid',state:empty?'blocked':'completed',rootCode:empty?'AGENT_MODEL_FAILED':null,
        commandStates:['committed','committed'],oldRefs:[ref()],currentRefs:[current],reviewState:empty?'reworking':'passed',
        audit:{starts:2,finishes:empty?1:2,reviews:empty?1:2,emptyAttempts:empty?1:0},
        reviewedRefs:empty?[]:[current],downstreamInputRefs:empty?[]:[current],downstreamCommandIds:empty?[]:[nonce()],
        downstreamCommands:empty?0:1,exit:empty?[]:[current,ref()]}
    })
    for(const entry of [{surface,scenario:'round-skip',rounds},{surface,scenario:'rework-and-empty',reviews}]){
      matrix.push({...entry,reconciled:['CLI','MCP']})
      for(const sub of entry.rounds??entry.reviews){
        const state=sub.rootState??sub.state
        reopens.push({surface,scenario:entry.scenario,case:sub.order??sub.case,taskId:sub.taskId,rootNodeId:sub.rootNodeId,state,
          commandIds:sub.commandIds,runIds:sub.runIds,commandReceiptHashes:sub.commandReceiptHashes,commandStates:sub.commandStates,gui:{taskId:sub.taskId,state,refs:sub.exit},
          transports:['CLI','MCP'].map(surface=>({surface,status:state,state,taskId:sub.taskId,expectedTaskId:sub.taskId,refs:sub.exit}))})
      }
    }
  }
  return [{model:'fixture',status:'pass',report:{projectId,matrix,fixture:'isolated-autonomous-only',humanApproval:'not-performed'}},
    {model:'fixture',status:'pass',report:{projectId,reopen:true,results:reopens,commandsBefore:35,commandsAfter:35}},
    {before:40,after:40,addedRequests:0},structuredClone(matrix)]
}
test('E6 independent receipt accepts only exact six rows, twelve subcases and reopened identities',()=>{
  assert.equal(nativeExtraPass(...control()),true)
  const tests=[
    c=>{c[0].report.matrix.pop()},
    c=>{c[0].report.humanApproval='true'},
    c=>{c[0].report.matrix[0].rounds[0].commandIds[1]=c[0].report.matrix[0].rounds[0].commandIds[0]},
    c=>{c[0].report.matrix[0].rounds[1].exit=[c[0].report.matrix[0].rounds[1].imageRef]},
    c=>{c[0].report.matrix[1].reviews[1].downstreamCommands=1},
    c=>{c[0].report.matrix[1].reviews[1].exit=c[0].report.matrix[1].reviews[1].oldRefs},
    c=>{c[0].report.matrix[1].reviews[1].rootCode='OTHER'},
    c=>{c[1].report.results[0].commandIds=['forged','different']},
    c=>{c[1].report.results[0].gui.refs=[]},
    c=>{c[1].report.results[0].transports.splice(1)},
    c=>{c[1].report.commandsAfter++},
    c=>{c[2].after++},
    c=>{c[3].splice(1)}
  ]
  for(const change of tests){const fixture=control();change(fixture);assert.equal(nativeExtraPass(...fixture),false)}
})
