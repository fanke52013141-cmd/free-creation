// The renderer's fake clock, Electron main and synchronous worker code cannot
// suspend this parent clock. No payload, stderr, user path or token crosses IPC.
const { fork, spawnSync } = require('node:child_process')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir, constants } = require('node:os')
const { join } = require('node:path')

const stages = new Set([
  'setup', 'launch', 'first-window', 'descriptor', 'create', 'second-owner',
  'capabilities', 'mcp-connect', 'mcp-list', 'query-fixture', 'query-mcp',
  'query-cli', 'missing-run', 'library-create', 'library-mcp', 'library-search',
  'library-conflict', 'library-invalid', 'replay', 'rename', 'save', 'export',
  'ui-rename', 'stale-write', 'open', 'readback', 'capture', 'edit', 'active-update',
  'active-save', 'clock-install', 'clock-pause', 'clock-edit', 'dirty-export',
  'clock-resume', 'switch', 'reopen', 'reopen-capture', 'clone', 'clone-replay',
  'precheck', 'unconfirmed-delete', 'invalid-token', 'delete', 'delete-replay',
  'deletion-readback', 'mcp-close', 'desktop-close', 'offline', 'restart',
  'restart-window', 'restart-descriptor', 'restart-replay', 'restart-close',
  'diagnostics', 'cleanup-mcp', 'cleanup-transport', 'cleanup-desktop', 'report'
])

async function bounded(task, ms, signal) {
  if (signal?.aborted) throw new Error('QA_STOPPED')
  let timer, stop
  const deadline = new Promise((_, reject) => {
    stop = () => reject(new Error('QA_STOPPED'))
    timer = setTimeout(() => reject(new Error('QA_STAGE_TIMEOUT')), ms)
    signal?.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([Promise.resolve().then(task), deadline])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

// Only call for our own supervised fork or Playwright's launched process.
// Playwright 1.62 runs a cmd wrapper on Windows; on POSIX both are detached.
function stopOwnedTree(child, spawned, exited, platform = process.platform, run = spawnSync) {
  const live = () => spawned && !exited && child && !child.killed &&
    child.exitCode === null && child.signalCode === null &&
    Number.isSafeInteger(child.pid) && child.pid > 1 && child.pid !== process.pid
  if (!live()) return false
  try {
    if (platform === 'win32') {
      const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      const result = run(exe, ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, shell: false, stdio: 'ignore', timeout: 3000
      })
      if (result.status === 0) return true
    } else {
      process.kill(-child.pid, 'SIGKILL')
      return true
    }
  } catch { /* Try the live child handle, never a cached PID or image name. */ }
  try { if (live()) child.kill('SIGKILL') } catch { /* Still a failed gate. */ }
  return false
}

async function closeDesktop(app, ms = 15000, stop = stopOwnedTree) {
  const child = app.process()
  try {
    await bounded(() => Promise.all([
      app.waitForEvent('close', { timeout: ms }),
      app.close()
    ]), ms)
  } catch (error) {
    stop(child, true, false)
    throw error // Forced shutdown must never pass as a normal restart.
  }
}

async function withPausedClock(clock, { mark, step, failed }, edit) {
  const now = Date.now()
  await step('clock-install', () => clock.install({ time: now - 60000 }))
  try {
    await step('clock-pause', () => clock.pauseAt(now))
    await edit()
  } catch (error) {
    failed()
    throw error
  } finally {
    mark('clock-resume')
    await bounded(() => clock.resume(), 5000)
  }
}

async function runWorker(run, directory, channel = process) {
  const controller = new AbortController()
  const onMessage = message => { if (message === 'stop') controller.abort() }
  channel.on('message', onMessage)
  let current = 'setup', failureStage
  const mark = stage => {
    if (!stages.has(stage)) throw new Error('QA_INVALID_STAGE')
    if (controller.signal.aborted && stage !== 'clock-resume' &&
        !stage.startsWith('cleanup-') && stage !== 'report') throw new Error('QA_STOPPED')
    current = stage
    channel.send(stage)
  }
  const step = (stage, task, ms = 30000) => {
    mark(stage)
    return bounded(task, ms, controller.signal)
  }
  const observeSecondOwner = (code, signal, reason) => {
    if (current !== 'second-owner') throw new Error('QA_INVALID_STAGE')
    channel.send({ kind: 'second-owner', code, signal, reason })
  }
  const failed = () => {
    if (!failureStage) {
      failureStage = current
      channel.send('failed')
    }
    return failureStage
  }
  try {
    await run(directory, { mark, step, failed, observeSecondOwner })
    if (controller.signal.aborted || failureStage || current !== 'report') throw new Error('QA_FAILED')
    channel.send('complete')
  } finally {
    channel.off('message', onMessage)
  }
}

function supervise(file, directory, {
  idleMs = 75000, startupMs = idleMs, totalMs = 300000, graceMs = 35000, drainMs = 5000,
  log = line => process.stdout.write(line + '\n')
} = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(file, [directory], {
      detached: process.platform !== 'win32', windowsHide: true, execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    const started = Date.now()
    let stage = 'bootstrap', spawned = false, exited = false, complete = false
    let failed = false, stopping = false, settled = false, failureStage, idle, grace, reap
    const report = event => log('LOCAL_AGENT_QA ' + event + ' stage=' + stage + ' elapsedMs=' + (Date.now() - started))
    const total = setTimeout(() => stop('TOTAL_TIMEOUT'), totalMs)
    function finish(code) {
      if (settled) return
      settled = true
      for (const timer of [total, idle, grace, reap]) clearTimeout(timer)
      if (failed || !complete || code !== 0) {
        stage = failureStage || stage
        report('FAILED')
        reject(new Error('LOCAL_AGENT_QA_FAILED'))
      } else resolve()
    }
    function stop(reason) {
      if (settled || stopping) return
      stopping = failed = true
      failureStage ||= stage
      report(reason)
      // First let a suspended wait reject and unwind through the real finally.
      if (child.connected) {
        try { child.send('stop', () => {}) } catch { /* may already be closing */ }
      }
      grace = setTimeout(() => {
        report(stopOwnedTree(child, spawned, exited) ? 'FORCED' : 'CLEANUP_UNCONFIRMED')
        // Never leave the verifier blocked on IPC/close after a failed kill.
        reap = setTimeout(() => {
          if (child.connected) child.disconnect()
          child.channel?.unref()
          child.unref()
          finish(null)
        }, drainMs)
      }, graceMs)
    }
    function arm() {
      clearTimeout(idle)
      idle = setTimeout(() => stop('STAGE_TIMEOUT'), complete ? drainMs : stage === 'bootstrap' ? startupMs : idleMs)
    }
    arm()
    child.once('spawn', () => { spawned = true })
    child.once('exit', () => { exited = true })
    child.once('error', () => spawned ? stop('CHILD_ERROR') : finish(null))
    child.once('close', code => { exited = true; finish(code) })
    child.on('message', message => {
      if (settled) return
      if (complete) return stop('BAD_SEQUENCE')
      if (message && typeof message === 'object' && message.kind === 'second-owner') {
        const {code, signal, reason} = message
        if (stage !== 'second-owner' || ![null, ...Object.keys(constants.signals)].includes(signal) ||
            !(code === null || Number.isInteger(code) && code >= -2147483648 && code <= 4294967295) ||
            !['active-owner','startup-error','unobserved'].includes(reason)) return stop('BAD_STAGE')
        log(`LOCAL_AGENT_QA SECOND_OWNER_EXIT code=${code} signal=${signal} reason=${reason}`)
        return
      }
      if (message === 'failed') {
        failureStage ||= stage
        failed = true
        report('CHECK_FAILED')
        return
      }
      if (message === 'complete' && stage === 'report') complete = true
      else if (stages.has(message)) { stage = message; report('START') }
      else return stop('BAD_STAGE')
      if (!stopping) arm()
    })
  })
}

async function runGuarded() {
  // Only the parent creates and deletes this path, even on a hung worker.
  const directory = await mkdtemp(join(tmpdir(), 'canvas-local-agent-desktop-'))
  try {
    await supervise(__filename, directory)
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

module.exports = { isQaStage: value => stages.has(value), runGuarded, runWorker, supervise, bounded, closeDesktop, stopOwnedTree, withPausedClock }

if (require.main === module) {
  if (!process.send) throw new Error('QA_WORKER_REQUIRES_PARENT')
  runWorker(require('./test-local-agent-access.cjs'), process.argv[2])
    .catch(() => { process.exitCode = 1 })
}
