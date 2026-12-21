import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectiveSnapshotProposal as visible, mayAdvanceSnapshotProposal as advance, reconcileSnapshotProposal as reconcile } from '../src/renderer/src/canvas/snapshot-proposal-state.ts'
const r = { projectId:'p', snapshotId:'s', proposalId:'id', expiresAt:100 }
test('offering is not applying or restoring; approval must pass preview', () => {
  assert.equal(advance({...r,status:'preparing'},'applying',{restoreId:'r'}), false)
  assert.equal(advance({...r,status:'preparing'},'restored',{graphVersion:4,checkpointSnapshotId:'c'}), false)
  assert.equal(advance({...r,status:'preparing'},'awaiting_confirmation',{}), true)
})
test('approval requires live preview, original host and a reconciliation ID', () => {
  const pending = {...r,status:'awaiting_confirmation'}
  for (const [sameHost, now] of [[true,100],[false,0]]) {
    assert.equal(advance(visible(pending,sameHost,now),'applying',{restoreId:'r'}),false)
  }
  assert.equal(advance(visible(pending,true,99),'applying',{}),false)
  assert.equal(advance(visible(pending,true,99),'applying',{restoreId:'r'}),true)
})
test('restored demands both independently confirmed version and checkpoint; terminal states cannot recur', () => {
  const applying = {...r,status:'applying'}
  assert.equal(advance(applying,'restored',{graphVersion:2}),false)
  assert.equal(advance(applying,'restored',{checkpointSnapshotId:'c'}),false)
  assert.equal(advance(applying,'restored',{graphVersion:2,checkpointSnapshotId:'c'}),true)
  for (const status of ['restored','cancelled','failed','blocked','stale','unknown']) {
    assert.equal(advance({...r,status},'applying',{restoreId:'r'}),false)
    assert.equal(advance({...r,status},'restored',{graphVersion:2,checkpointSnapshotId:'c'}),false)
  }
})
test('lost in-flight receipt after restart is unknown, never failed or rerunnable', () => {
  assert.deepEqual(visible({...r,status:'applying',restoreId:'r'},false,1), {
    ...r,status:'unknown',restoreId:'r',reason:'CHECK_RESTORE_RECEIPT'
  })
  assert.equal(visible({...r,status:'restored'},false,999).status,'restored')
})
test('reconciles only matching durable facts, never ambiguous or unrelated receipts', () => {
  const unknown = {...r,status:'unknown',restoreId:'r1',reason:'CHECK_RESTORE_RECEIPT'}
  const fact = { projectId:r.projectId, snapshotId:r.snapshotId, restoreId:'r1', outcome:'applied', graphVersion:5, checkpointSnapshotId:'c1' }
  assert.deepEqual(reconcile(unknown,fact),{...unknown,status:'restored',graphVersion:5,checkpointSnapshotId:'c1',reason:undefined})
  assert.equal(reconcile(unknown,{...fact,outcome:'not-applied'}).reason,'RESTORE_NOT_APPLIED')
  for (const rejected of [{...fact,snapshotId:'other'},{...fact,projectId:'other'},{...fact,restoreId:'other'},
    {...fact,checkpointSnapshotId:undefined},{...fact,graphVersion:-1},{...fact,outcome:'unknown'},null]) {
    assert.equal(reconcile(unknown,rejected),unknown)
  }
  assert.equal(reconcile({...unknown,status:'applying'},fact).status,'applying')
})
