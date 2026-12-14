import { createRequire } from 'node:module'
import { it, expect } from 'vitest'
const { auditWorkflowSegments } = createRequire(import.meta.url)('../../scripts/agent-flow-workflow-audit.cjs')

const start = { event: 'workflow.started', traceId: 'trace', spanId: 'first' }
const pause = { ...start, event: 'workflow.waiting' }
const resume = { ...start, spanId: 'second' }
const completed = { ...resume, event: 'workflow.completed' }

it('checks each workflow segment independently even with interleaved traces', () => {
  expect(auditWorkflowSegments([start, resume, completed, pause])).toEqual({
    ok: true, starts: 2, endings: 2, pauses: 1, unpaired: []
  })
})

it.each([
  ['empty', []],
  ['missing', [start]],
  ['duplicate and orphan', [start, start, pause, completed]],
  ['orphan pause', [pause]],
  ['false success', [start, { ...pause, status: 'success' }]],
  ['second terminal', [start, pause, { ...pause, event: 'workflow.cancelled' }]],
  ['mismatched trace', [start, { ...pause, traceId: 'other' }]],
  ['missing span', [{ ...start, spanId: '' }, { ...pause, spanId: '' }]]
])('rejects %s workflow evidence', (_, events) => {
  expect(auditWorkflowSegments(events).ok).toBe(false)
})
