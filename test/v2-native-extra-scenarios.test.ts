import { describe, it, expect } from 'vitest'
import { reviewGraph, roundGraph } from './harness/agent-flow/v2-extra-scenarios'

describe('E6 native extra declarations', () => {
  it.each(['gui', 'cli', 'mcp'])(
    'compiles both loop orders and the autonomous review independently: %s',
    (surface) => {
      for (const { graph, compiled } of [
        roundGraph('v2-round-skip-' + surface),
        roundGraph('v2-round-skip-reverse-' + surface, true),
        reviewGraph('v2-rework-' + surface),
        reviewGraph('v2-rework-empty-' + surface)
      ]) {
        expect(compiled.runtimeErrors).toEqual([])
        expect(
          graph.nodes.every((n) => n.participation === 'autonomous' && n.decider !== 'human')
        ).toBe(true)
        expect(compiled.runnable).toBe(true)
      }
    }
  )
})
