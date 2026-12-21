// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { abortDesktopProjectTasks, registerDesktopTask } from '@renderer/canvas/desktop-routing'
import { runAdmittedWholeCanvas, planWholeCanvas } from '@renderer/engine/whole-canvas-run'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  buildFlowEditor,
  installWindowApi,
  resetEnginePhase
} from './helpers/flowHarness'

beforeAll(() => {
  vi.stubGlobal('crypto', webcrypto)
  registerAllNodeTypes()
})
afterAll(() => vi.unstubAllGlobals())
beforeEach(resetEnginePhase)

it('does not claim human handoff or resubmit when the child ledger cannot verify the wait', async () => {
  const verify = vi.fn(async () => ({ ok: false, error: { code: 'UNAVAILABLE' } }))
  const newRun = vi.fn()
  const restoreApi = installWindowApi({ composite: { runGet: verify, run: newRun } })
  const restoreFee = approveAllConfirms()
  try {
    const { editor } = buildFlowEditor([
      {
        id: 'shape:flow',
        nodeType: 'composite',
        meta: {
          compositeRunId: 'prior-run',
          compositeWaiting: true,
          nodeRun: { runId: 'prior', status: 'skipped', startedAt: 1, inputs: {} }
        }
      }
    ])
    const plan = await planWholeCanvas(editor, 'p')
    await expect(
      runAdmittedWholeCanvas(
        editor,
        'p',
        [],
        {
          expectedGraphVersion: 1,
          expectedScopeHash: plan.scopeHash,
          getGraphVersion: () => 1,
          abortSignal: new AbortController().signal
        },
        plan
      )
    ).rejects.toThrow('HUMAN_WAIT_UNVERIFIED')
    expect(verify).toHaveBeenCalledWith('prior-run')
    expect(newRun).not.toHaveBeenCalled()
  } finally {
    restoreFee()
    restoreApi()
  }
})

it('unmount aborts only this project’s precommit whole runs', () => {
  const whole = registerDesktopTask('a', 'w', true)!
  const committed = registerDesktopTask('a', 'c', true)!
  const targeted = registerDesktopTask('a', 't')!
  const other = registerDesktopTask('b', 'w', true)!
  try {
    committed.committing()
    abortDesktopProjectTasks('a')
    expect([whole, committed, targeted, other].map((task) => task.signal.aborted)).toEqual([
      true,
      false,
      false,
      false
    ])
  } finally {
    for (const task of [whole, committed, targeted, other]) task.finish()
  }
})
