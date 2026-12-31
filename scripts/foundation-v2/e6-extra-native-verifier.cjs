/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
'use strict'
const assert=require('node:assert/strict')
// Independent strict shape/relationship checking of actual runner receipts.
// Test-generated controls only validate this gate, never establish native evidence.
function nativeExtraPass(execute,reopen,requests,partial) {
  try {
    const ids=x=>Array.isArray(x)&&x.length>0&&x.every(y=>typeof y==='string'&&y.trim())&&new Set(x).size===x.length
    const refs=x=>Array.isArray(x)&&x.length>0&&x.every(r=>r&&['assetId','versionId','sourceNodeId','sourcePortId'].every(k=>typeof r[k]==='string'&&r[k].trim()))
    const two=x=>ids(x)&&x.length===2
    const choices=['GUI','CLI','MCP']
    assert.equal(execute.status,'pass');assert.equal(execute.model,'fixture')
    assert.equal(execute.report.fixture,'isolated-autonomous-only');assert.equal(execute.report.humanApproval,'not-performed')
    assert.equal(reopen.status,'pass');assert.equal(reopen.model,'fixture');assert.equal(reopen.report.reopen,true)
    assert.ok(typeof execute.report.projectId==='string'&&execute.report.projectId)
    assert.equal(reopen.report.projectId,execute.report.projectId)
    const matrix=execute.report.matrix
    assert.deepEqual(partial,matrix)
    assert.deepEqual(matrix.map(row=>row.scenario+':'+row.surface).sort(),['round-skip','rework-and-empty'].flatMap(s=>choices.map(c=>s+':'+c)).sort())
    assert.equal(reopen.report.results.length,12)
    assert.ok(Number.isSafeInteger(requests.before)&&requests.before>0&&requests.before===requests.after&&requests.addedRequests===0)
    assert.ok(Number.isSafeInteger(reopen.report.commandsBefore)&&reopen.report.commandsBefore>0&&reopen.report.commandsBefore===reopen.report.commandsAfter)
    const allCommands=[],allTasks=[],allRuns=[],rootIds=[]
    for(const row of matrix){
      assert.deepEqual(row.reconciled,['CLI','MCP'])
      const subcases=row.scenario==='round-skip'?row.rounds:row.reviews
      assert.deepEqual(subcases.map(c=>c.order??c.case),row.scenario==='round-skip'?['skipped-then-committed','committed-then-skipped']:['rework-valid','rework-empty-rejected'])
      for(const sub of subcases){
        assert.ok(two(sub.commandIds)&&two(sub.childTasks)&&two(sub.runIds))
        assert.ok(two(sub.commandReceiptHashes)&&sub.commandReceiptHashes.every(h=>/^[a-f0-9]{64}$/.test(h)))
        assert.ok(ids([sub.taskId,sub.rootNodeId]));assert.ok(Number.isSafeInteger(sub.waitRevision)&&sub.waitRevision>=0)
        allCommands.push(...sub.commandIds);allTasks.push(sub.taskId,...sub.childTasks);allRuns.push(...sub.runIds);rootIds.push(sub.rootNodeId)
        const phase=sub.rootState??sub.state
        if(row.scenario==='round-skip'){
          const reverse=sub.order==='committed-then-skipped'
          assert.equal(phase,'completed')
          assert.deepEqual(sub.commandStates,reverse?['committed','skipped']:['skipped','committed'])
          assert.equal(sub.transitionCommand,sub.commandIds[0]);assert.equal(sub.skipRefCount,0);assert.equal(sub.supplierRequests,1)
          assert.ok(/^[a-f0-9]{64}$/.test(sub.imageSha256));assert.ok(refs([sub.imageRef])&&refs(sub.exit))
          assert.equal(sub.imageRef.versionId,sub.imageVersion)
          if(reverse)assert.ok(sub.exit.every(ref=>ref.versionId!==sub.imageVersion))
          else assert.deepEqual(sub.exit,[sub.imageRef])
        }else{
          const empty=sub.case==='rework-empty-rejected'
          assert.ok(refs(sub.oldRefs)&&refs(sub.currentRefs)&&sub.oldRefs.length===1&&sub.currentRefs.length===1)
          assert.notEqual(sub.oldRefs[0].versionId,sub.currentRefs[0].versionId)
          assert.equal(sub.audit.starts,2);assert.deepEqual(sub.commandStates,['committed','committed'])
          if(empty){
            assert.equal(phase,'blocked');assert.equal(sub.rootCode,'AGENT_MODEL_FAILED');assert.notEqual(sub.reviewState,'passed')
            assert.equal(sub.audit.finishes,1);assert.equal(sub.audit.reviews,1);assert.ok(sub.audit.emptyAttempts>0)
            assert.deepEqual(sub.exit,[]);assert.deepEqual(sub.reviewedRefs,[]);assert.deepEqual(sub.downstreamInputRefs,[])
            assert.deepEqual(sub.downstreamCommandIds,[]);assert.equal(sub.downstreamCommands,0)
          }else{
            assert.equal(phase,'completed');assert.equal(sub.reviewState,'passed')
            assert.deepEqual(sub.audit,{starts:2,finishes:2,reviews:2,emptyAttempts:0})
            assert.equal(sub.downstreamCommands,1);assert.ok(ids(sub.downstreamCommandIds)&&sub.downstreamCommandIds.length===1)
            allCommands.push(...sub.downstreamCommandIds)
            assert.deepEqual(sub.reviewedRefs,sub.currentRefs);assert.deepEqual(sub.downstreamInputRefs,sub.currentRefs)
            assert.ok(refs(sub.exit)&&sub.exit.length===2);assert.deepEqual(sub.exit[0],sub.currentRefs[0])
            assert.ok(sub.exit.every(ref=>ref.versionId!==sub.oldRefs[0].versionId))
          }
        }
        const recovered=reopen.report.results.filter(r=>r.surface===row.surface&&r.scenario===row.scenario&&r.case===(sub.order??sub.case))
        assert.equal(recovered.length,1)
        const replay=recovered[0]
        assert.equal(replay.taskId,sub.taskId);assert.equal(replay.rootNodeId,sub.rootNodeId);assert.equal(replay.state,phase)
        assert.deepEqual(replay.commandIds,sub.commandIds);assert.deepEqual(replay.runIds,sub.runIds)
        assert.deepEqual(replay.commandStates,sub.commandStates);assert.deepEqual(replay.commandReceiptHashes,sub.commandReceiptHashes)
        assert.deepEqual(replay.gui,{taskId:sub.taskId,state:phase,refs:sub.exit})
        assert.deepEqual(replay.transports.map(t=>t.surface),['CLI','MCP'])
        for(const result of replay.transports){
          if(phase==='completed'){
            assert.equal(result.status,'completed');assert.equal(result.taskId,sub.taskId);assert.equal(result.state,'completed')
          }else if(result.taskId!==null){
            assert.equal(result.taskId,sub.taskId);assert.ok(['waiting','blocked','failed'].includes(result.state))
          }else {assert.ok(typeof result.code==='string'&&result.code);assert.equal(result.state,null)}
          assert.equal(result.expectedTaskId,sub.taskId);assert.deepEqual(result.refs,sub.exit)
        }
      }
    }
    assert.ok(ids(allCommands)&&ids(allTasks)&&ids(allRuns)&&ids(rootIds))
    return true
  }catch{return false}
}
module.exports={nativeExtraPass}
