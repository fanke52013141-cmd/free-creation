// Test fixture only. Owns only a live process launched by Playwright in this run.
const { execFile } = require('node:child_process')
const path = require('node:path')
const { promisify } = require('node:util')

const exec = promisify(execFile)

function withDeadline(operation, label, timeout) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('SNAPSHOT_FIXTURE_TIMEOUT:' + label)), timeout)
  })
  return Promise.race([Promise.resolve().then(operation), limit]).finally(() => clearTimeout(timer))
}

function hasLiveProcess(app) {
  const child = app.process()
  return Number.isSafeInteger(child?.pid) && child.pid > 1
    && child.exitCode === null && child.signalCode === null
}

function windowsTreeStop(pid, systemRoot = process.env.SystemRoot || 'C:\\Windows') {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('INVALID_TEST_PROCESS_PID')
  return {
    file: path.win32.join(systemRoot, 'System32', 'taskkill.exe'),
    args: ['/PID', String(pid), '/T', '/F']
  }
}

async function stopElectronTree(app) {
  if (!hasLiveProcess(app)) throw new Error('EXPECTED_LIVE_TEST_ELECTRON')
  const child = app.process()
  // Playwright waits for ChildProcess "close" (all stdio) rather than only process "exit".
  // Terminating just the parent can strand pipes held by Chromium children. Stop the entire
  // owned Windows tree, or the detached process group created by Playwright on other OSes.
  const closed = app.waitForEvent('close', { timeout: 12_000 })
  await withDeadline(async () => {
    const terminate = async () => {
      if (process.platform === 'win32') {
        const { file, args } = windowsTreeStop(child.pid)
        await exec(file, args, { timeout: 8_000, windowsHide: true })
      } else {
        process.kill(-child.pid, 'SIGKILL')
      }
    }
    await Promise.all([closed, terminate()])
  }, 'stop-electron-tree', 13_000)
  if (child.exitCode === null && child.signalCode === null)
    throw new Error('TEST_ELECTRON_DID_NOT_EXIT')
}

module.exports = { withDeadline, hasLiveProcess, windowsTreeStop, stopElectronTree }
