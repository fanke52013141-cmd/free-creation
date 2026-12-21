// Isolated OS-process fixtures. No app data, remote calls, or native Windows claim.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: wait } = require('node:timers/promises')
const { test } = require('node:test')
const {
  withDeadline,
  hasLiveProcess,
  windowsTreeStop,
  stopElectronTree
} = require('./acceptance/lib/snapshot-native-process.cjs')

test('bounds a stuck fixture, preserving the failing phase', async () => {
  await assert.rejects(
    withDeadline(() => new Promise(() => {}), 'reopen-test', 20),
    { message: 'SNAPSHOT_FIXTURE_TIMEOUT:reopen-test' }
  )
  assert.equal(await withDeadline(async () => 7, 'normal', 1000), 7)
})

test('Windows forced tree stop uses only the validated owned PID; no executable search', () => {
  assert.deepEqual(windowsTreeStop(123, 'D:\\Windows'), {
    file: 'D:\\Windows\\System32\\taskkill.exe',
    args: ['/PID', '123', '/T', '/F']
  })
  for (const pid of [-1, 1, 0, null, '123', Infinity]) {
    assert.throws(() => windowsTreeStop(pid), { message: 'INVALID_TEST_PROCESS_PID' })
  }
})

function startPipeHoldingChild() {
  return spawn(process.execPath, ['-e', [
    'const { spawn } = require("node:child_process")',
    'const nested = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],',
    '  { stdio: ["ignore", 1, "ignore"] });',
    'nested.once("spawn", () => process.stdout.write("ready\\n"));',
    'setInterval(() => {}, 1000);'
  ].join('\n')], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
}

function cleanupGroup(child) {
  // Cleanup only our test-created detached group, including assertion failure.
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  } finally {
    child.stdout.destroy()
  }
}

async function withOwnedGroup(exercise) {
  const child = startPipeHoldingChild()
  try {
    await withDeadline(() => once(child.stdout, 'data'), 'nested-process-ready', 2000)
    await exercise(child)
  } finally {
    cleanupGroup(child)
  }
}

const posix = { skip: process.platform === 'win32' }
test('control: parent-only SIGKILL causes an exit but leaves the inherited pipe open', posix, async () => {
  await withOwnedGroup(async (child) => {
    const exit = once(child, 'exit')
    let pipeClosed = false
    child.once('close', () => { pipeClosed = true })
    assert(child.kill('SIGKILL'))
    const [, signal] = await withDeadline(() => exit, 'parent-exit', 2000)
    assert.equal(signal, 'SIGKILL')
    await wait(100)
    assert.equal(pipeClosed, false)
  })
})

test('force-stopping the owned tree drains inherited pipes and proves the parent exited', posix, async () => {
  await withOwnedGroup(async (child) => {
    const fixtureApp = {
      process: () => child,
      waitForEvent: (name) => once(child, name)
    }
    assert(hasLiveProcess(fixtureApp))
    await stopElectronTree(fixtureApp)
    assert.equal(child.signalCode, 'SIGKILL')
    assert(!hasLiveProcess(fixtureApp))
  })
})

const { assertAbandonedProposal } = require('./acceptance/lib/snapshot-restart-evidence.cjs')
const abandoned = { projectId: 'project-a', snapshotId: 'snapshot-a', proposalId: 'proposal-a' }
const statusRead = { operationId: 'history.restore.status' }
const missing = { ...statusRead, status: 'failed', error: { code: 'PROPOSAL_NOT_FOUND', phase: 'desktop-handshake' } }
const observed = (status, overrides = {}) => ({
  ...statusRead, status: 'completed', data: { ...abandoned, status, ...overrides }
})

test('post-crash status accepts only the actual missing-proposal error or a matching inactive receipt', () => {
  assert.doesNotThrow(() => assertAbandonedProposal(missing, abandoned))
  for (const status of ['stale', 'cancelled', 'unknown']) {
    assert.doesNotThrow(() => assertAbandonedProposal(observed(status), abandoned))
  }
})

test('post-crash status rejects reauthorization, another receipt, generic lookup and transport errors', () => {
  for (const status of ['preparing', 'awaiting_confirmation', 'applying', 'restored', 'failed']) {
    assert.throws(() => assertAbandonedProposal(observed(status), abandoned))
  }
  for (const field of Object.keys(abandoned)) {
    assert.throws(() => assertAbandonedProposal(observed('stale', { [field]: 'other' }), abandoned))
  }
  for (const malformed of [
    { ...missing, operationId: 'history.restore.request' },
    { ...missing, error: { ...missing.error, code: 'NOT_FOUND' } },
    { ...missing, error: { ...missing.error, phase: 'precheck' } },
    { ...missing, data: observed('stale').data },
    { ...missing, status: 'unknown' },
    { ...observed('stale'), error: missing.error },
    { ...statusRead, status: 'failed', error: { code: 'DESKTOP_TIMEOUT' } },
    { ...statusRead, status: 'completed' },
    null
  ]) {
    assert.throws(() => assertAbandonedProposal(malformed, abandoned))
  }
})
