import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const guardPath = require.resolve('../scripts/local-agent-qa-guard.cjs')
const { bounded, closeDesktop, stopOwnedTree, supervise, withPausedClock } = require(guardPath)
const { runPlan } = require('../scripts/verification-plan.cjs')

// A real fork and IPC, not a simulated successful desktop session. Never touch
// credentials, the application profile, or a process not started by this test.
async function fixture(source: string, options: Record<string, number> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'local-qa-guard-test-'))
  const file = join(directory, 'fixture.cjs')
  const output: string[] = []
  writeFileSync(file, source)
  try {
    const passed = await supervise(file, directory, {
      startupMs: 7000,
      idleMs: 750,
      totalMs: 8500,
      graceMs: 1000,
      drainMs: 1000,
      log: (line: string) => output.push(line),
      ...options
    }).then(
      () => true,
      () => false
    )
    return { passed, output: output.join('\n'), cleaned: existsSync(join(directory, 'cleaned')) }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

describe('real local Agent acceptance watchdog', () => {
  it('requires both the final receipt and a zero exit; never relays raw output', async () => {
    const success = await fixture(
      "console.error('SECRET'); process.send('launch'); process.send('report');process.send('complete')"
    )
    expect(success.passed).toBe(true)
    expect(success.output).toContain('stage=launch')
    expect(success.output).not.toContain('SECRET')
  })

  it.each([
    ['missing receipt', "process.send('launch')"],
    ['missing report', "process.send('complete')"],
    ['non-zero exit', "process.send('report');process.send('complete');process.exitCode=1"],
    ['earlier failure', "process.send('failed');process.send('report');process.send('complete')"]
  ])('fails closed on %s', async (_label, source) => {
    expect((await fixture(source)).passed).toBe(false)
  })

  it('rejects unexpected IPC content without logging it', async () => {
    const result = await fixture(
      "process.send('SECRET-PRIVATE-PATH'); process.send('report');process.send('complete')"
    )
    expect(result.passed).toBe(false)
    expect(result.output).toContain('BAD_STAGE')
    expect(result.output).not.toContain('SECRET')
  })

  it('reports only allowlisted second-owner exit facts, preserving the failed gate', async () => {
    const result = await fixture(
      "process.send('second-owner'); process.send({kind:'second-owner',code:1,signal:null,reason:'active-owner'}); process.send('failed'); process.send('report'); process.exitCode=1"
    )
    expect(result.passed).toBe(false)
    expect(result.output).toContain('SECOND_OWNER_EXIT code=1 signal=null reason=active-owner')
  })

  it.each([
    { kind: 'second-owner', code: 1, signal: null, reason: 'SECRET-PATH' },
    { kind: 'second-owner', code: 1, signal: 'SECRET-PATH', reason: 'active-owner' },
    { kind: 'second-owner', code: 'SECRET-PATH', signal: null, reason: 'active-owner' }
  ])('rejects non-allowlisted diagnostic fields', async (message) => {
    const result = await fixture(
      "process.send('second-owner'); process.send(" + JSON.stringify(message) + "); process.send('report'); process.send('complete')"
    )
    expect(result.passed).toBe(false)
    expect(result.output).toContain('BAD_STAGE')
    expect(result.output).not.toContain('SECRET-PATH')
  })

  it('interrupts a hung evaluate, runs finally, and does not block later verification', async () => {
    const result = await fixture(
      'const {runWorker}=require(' +
        JSON.stringify(guardPath) +
        ');' +
        'runWorker(async (dir, {mark,step})=>{ try {' +
        "await step('capture',()=>new Promise(()=>{}))" +
        "} finally {mark('cleanup-desktop');require('node:fs').writeFileSync(require('node:path').join(dir,'cleaned'),'ok')} " +
        '},process.argv[2]).catch(()=>{process.exitCode=1})'
    )
    expect(result).toMatchObject({ passed: false, cleaned: true })
    expect(result.output).toContain('STAGE_TIMEOUT stage=capture')
    expect(result.output).not.toContain('FORCED')
    const { exitCode, results } = runPlan((name: string) =>
      name === 'test:local-agent-access' && !result.passed ? 1 : 0
    )
    expect(exitCode).toBe(1)
    expect(results.at(-1)).toMatchObject({ script: 'build:production', status: 'passed' })
  })

  it('can reap its own blocked worker even when the worker event loop stalls', async () => {
    const result = await fixture(
      "process.send('desktop-close',()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8000))"
    )
    expect(result.passed).toBe(false)
    expect(result.output).toContain('STAGE_TIMEOUT stage=desktop-close')
    expect(result.output).toMatch(/FORCED|CLEANUP_UNCONFIRMED/)
  })

  it('repeated progress cannot reset the independent wall clock', async () => {
    const result = await fixture(
      "process.on('message',()=>process.exit(0)); setInterval(()=>process.send('edit'),30)",
      { totalMs: 1200, idleMs: 3000 }
    )
    expect(result.passed).toBe(false)
    expect(result.output).toContain('TOTAL_TIMEOUT')
  })

  it('never passes a completion receipt if the worker fails to exit', async () => {
    const result = await fixture(
      "process.on('message',()=>process.exit(0)); process.send('report');process.send('complete');setInterval(()=>{},500)",
      { drainMs: 150 }
    )
    expect(result.passed).toBe(false)
    expect(result.output).toContain('STAGE_TIMEOUT')
  })

  it('resumes renderer time after an export failure, without masking that failure as success', async () => {
    const order: string[] = []
    const stage = {
      mark: (name: string) => order.push(name),
      step: (name: string, operation: () => any) => {
        order.push(name)
        return operation()
      },
      failed: () => order.push('failed')
    }
    const clock = { install: vi.fn(), pauseAt: vi.fn(), resume: vi.fn() }
    await expect(
      withPausedClock(clock, stage, async () => {
        stage.mark('dirty-export')
        throw new Error('DIRTY_EXPORT_FAILED')
      })
    ).rejects.toThrow('DIRTY_EXPORT_FAILED')
    expect(clock.resume).toHaveBeenCalledTimes(1)
    expect(order).toEqual([
      'clock-install',
      'clock-pause',
      'dirty-export',
      'failed',
      'clock-resume'
    ])
    clock.resume.mockRejectedValueOnce(new Error('RESUME_FAILED'))
    await expect(withPausedClock(clock, stage, async () => {})).rejects.toThrow('RESUME_FAILED')
  })

  it('waits for the actual close event, not just a resolved quit command, and fails on forced cleanup', async () => {
    const order: string[] = []
    const stop = vi.fn()
    const child = {}
    const app = {
      process: () => child,
      waitForEvent: (name: string) => {
        order.push(name)
        return Promise.resolve()
      },
      close: () => {
        order.push('quit')
        return Promise.resolve()
      }
    }
    await closeDesktop(app, 100, stop)
    expect(order).toEqual(['close', 'quit'])
    expect(stop).not.toHaveBeenCalled()
    for (const key of ['close', 'waitForEvent']) {
      await expect(
        closeDesktop({ ...app, [key]: () => new Promise(() => {}) }, 40, stop)
      ).rejects.toThrow('QA_STAGE_TIMEOUT')
    }
    expect(stop).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledWith(child, true, false)
    await expect(bounded(() => Promise.reject(new Error('FAILED')), 100)).rejects.toThrow('FAILED')
  })

  it('never sends a tree kill for stale, missing, self or already exited handles', () => {
    const run = vi.fn(() => ({ status: 0 }))
    const child = {
      pid: process.pid + 1,
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: vi.fn()
    }
    for (const variation of [
      { pid: 0 },
      { pid: 1 },
      { pid: process.pid },
      { exitCode: 0 },
      { signalCode: 'SIGTERM' },
      { killed: true }
    ]) {
      expect(stopOwnedTree({ ...child, ...variation }, true, false, 'win32', run)).toBe(false)
    }
    expect(stopOwnedTree(child, false, false, 'win32', run)).toBe(false)
    expect(stopOwnedTree(child, true, true, 'win32', run)).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(stopOwnedTree(child, true, false, 'win32', run)).toBe(true)
    expect(run).toHaveBeenCalledWith(
      expect.stringMatching(/System32[\\/]taskkill\.exe$/),
      ['/PID', String(child.pid), '/T', '/F'],
      expect.objectContaining({ shell: false, timeout: 3000, stdio: 'ignore' })
    )
    expect(child.kill).not.toHaveBeenCalled()
  })
})
