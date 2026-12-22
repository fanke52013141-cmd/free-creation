// Acceptance only. The status read is made through the real MCP client by its caller.
const assert = require('node:assert/strict')

function assertAbandonedProposal(envelope, abandoned) {
  assert.equal(envelope?.operationId, 'history.restore.status')
  // A hard kill can lose the latest Chromium proposal-cache write. The status API
  // uses the renderer's specific code, not the generic project/resource NOT_FOUND.
  if (envelope.status === 'failed') {
    assert.equal(envelope.error?.code, 'PROPOSAL_NOT_FOUND')
    assert.equal(envelope.error.phase, 'desktop-handshake')
    assert.equal(envelope.data, undefined)
    return
  }
  assert.equal(envelope.status, 'completed')
  assert.equal(envelope.error, undefined)
  const receipt = envelope.data
  assert(receipt, 'missing abandoned proposal receipt')
  for (const field of ['projectId', 'snapshotId', 'proposalId']) {
    assert.equal(receipt[field], abandoned[field], 'abandoned proposal receipt identity mismatch')
  }
  assert(['stale', 'cancelled', 'unknown'].includes(receipt.status),
    'unconfirmed proposal was spuriously applied/re-authorized after a hard process stop')
}

module.exports = { assertAbandonedProposal }
