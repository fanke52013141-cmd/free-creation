/** D6 original named gate. Real builder + SQLite, isolated source, no network and no simulated adoption. */
import { it, expect } from 'vitest'
import { runHostControls } from '../scripts/acceptance/agent-flow-plan-host'
import { FlowPlanRequest } from '../src/shared/agent-flow/flow-plan'
import { resolveTemplateIntent, SHORT_FILM_GOAL } from '../src/shared/agent-flow/plan-recipe-intent'
it('U13/E26/E27 technical controls: five illegal proposals, revision CAS, isolation, cancel, expiry; no business execution', async () => {
  await runHostControls()
})
it('does not silently compile a partly recognized request with appended operations', () => {
  expect(resolveTemplateIntent({ goal: SHORT_FILM_GOAL + '，确认之后自动发布' }).ok).toBe(false)
  expect(resolveTemplateIntent({ recipe: 'text-refinement', roleMode: 'human' }).ok).toBe(false)
})
it('does not accept implicit history, caller-supplied catalog, or execution approval', () => {
  const value = {
    projectId: 'p',
    intentId: 'a',
    requestId: 'b',
    expectedPlanRevision: 0,
    inputSource: 'human-at-run',
    specialistModel: 'test',
    goal: SHORT_FILM_GOAL,
    maxSteps: 40,
    maxActiveMs: 600000,
    maxParallelTasks: 3
  }
  expect(FlowPlanRequest.safeParse(value).success).toBe(true)
  for (const extra of [
    { history: true },
    { allowedTools: [] },
    { paid: true },
    { humanConfirmed: true }
  ])
    expect(FlowPlanRequest.safeParse({ ...value, ...extra }).success).toBe(false)
})
