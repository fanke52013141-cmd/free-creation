import { expect, it } from 'vitest'
import { prepareHumanTaskManifest } from '../src/main/agent-flow/human-task-input'
import { contextManifestBlocking } from '../src/shared/agent-flow/context-manifest'

const next = {
  nodeId: 'check',
  inputs: {
    selectors: [{ sourceStageKey: 'writer', path: 'text', required: true }],
    budgetBytes: 1024
  }
}
const facts = (text: string) => [
  { stageKey: 'writer', nodeId: 'writer', humanDecided: true, outputs: [{ kind: 'text', text }] }
]

it('E: use UTF-8 bytes of the required selection including its JSON representation', () => {
  const admitted = prepareHumanTaskManifest(next, facts('文'.repeat(340) + 'ab'))!
  expect(admitted.budget).toMatchObject({ usedBytes: 1024, exceeded: false })
  for (const value of ['文'.repeat(341), 'x'.repeat(2048)])
    expect(() => prepareHumanTaskManifest(next, facts(value))).toThrow('FLOW_CONTEXT_OVER_BUDGET')
})

it('E: missing fields stay blocked; scoped declarations are never downgraded to V1', () => {
  expect(() => prepareHumanTaskManifest(next, [], 'fallback')).toThrow('FLOW_CONTEXT_REQUIRED_MISSING')
  expect(() =>
    prepareHumanTaskManifest({ ...next, scopedInputs: { selectors: [], budgetBytes: 0 } }, [])
  ).toThrow('FLOW_SCOPED_INPUT_INVALID')
})

it('E: over-budget ask-human waits; replacement must fit and cannot preserve the rejected original', () => {
  const ask = { ...next, inputs: { ...next.inputs, overflow: 'ask-human' as const } }
  const source = facts('x'.repeat(2048))
  expect(contextManifestBlocking(prepareHumanTaskManifest(ask, source)!)).toBe(true)
  expect(contextManifestBlocking(prepareHumanTaskManifest(ask, source, 'y'.repeat(1024))!)).toBe(true)
  const accepted = prepareHumanTaskManifest(ask, source, 'approved')!
  expect(contextManifestBlocking(accepted)).toBe(false)
  expect(accepted.entries).toMatchObject([{ value: 'approved', sourceStageKey: 'human:context' }])
  expect(JSON.stringify(accepted)).not.toContain('x'.repeat(2048))
})
