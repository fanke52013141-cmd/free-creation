// @vitest-environment jsdom
// Runtime reproduction of the new native scenario, using real local HTTP SDK,
// renderer command bridge and disk SQLite. IPC and editor transport are fixtures.
import { createRequire } from 'node:module'
import { beforeEach, expect, it } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import {
  mount,
  projectId,
  sendTool,
  useNodeFetchAbortSignals
} from './helpers/agent-flow-minimum-input-fixture'
import { reviewGraph } from './harness/agent-flow/v2-extra-scenarios'
const require = createRequire(import.meta.url)
const { extraFixture } = require('../scripts/foundation-v2/e6-native-extra-fixture.cjs')
beforeEach(useNodeFetchAbortSignals)
it.each([false, true])(
  'E6 actual scoped review and versioned rework; empty second finish=%s',
  async (empty) => {
    const key = 'v2-rework' + (empty ? '-empty' : '') + '-gui',
      id = (part: string) => 'shape:' + key + '-' + part
    const f = await mount(reviewGraph(key).graph, {
      scopedModel: (url, assets, taskId) => {
        const transport = createScopedAgentFetchTransport(
          (fetch) =>
            createOpenAICompatible({ name: 'e6-fixture', baseURL: url, fetch }).chatModel(
              'fixture'
            ),
          fetch
        )
        return new AgentSdkModel(
          transport.model,
          projectId,
          assets,
          { traceId: 'e6-local', taskId },
          undefined,
          transport
        )
      },
      respond: (raw, response, index) => {
        const body = JSON.parse(raw)
        const user = body.messages.filter((m: { role: string }) => m.role === 'user').at(-1).content
        const names = body.tools.map((t: { function: { name: string } }) => t.function.name)
        const decision = fixture.decide(user, names)
        if (!decision) throw Error('MISSING_FIXTURE_DECISION')
        sendTool(response, decision.name, decision.args, index)
      }
    })
    const fixture = extraFixture(f.directory)
    f.card(id('a')).props.config = JSON.stringify({
      operation: 'pass',
      valueType: 'string',
      fallback: key
    })
    let error: unknown
    try {
      const done = await f.start()
      expect(done.task.state).toBe('completed')
      expect(empty).toBe(false)
    } catch (e) {
      if (!empty) throw e
      error = e
    }
    const run = f.coordinator.store.latest(projectId, f.root)!
    const commands = f.observed.filter((x) => x.grant.command.targetNodeId === id('tool'))
    const sink = f.observed.filter((x) => x.grant.command.targetNodeId === id('sink'))
    expect(commands).toHaveLength(2)
    expect(commands.every((c) => c.receipt.state === 'committed')).toBe(true)
    expect(commands[0].receipt.outputRefs[0].versionId).not.toBe(
      commands[1].receipt.outputRefs[0].versionId
    )
    const review = run.reviews?.find((c) => c.nodeId === id('review'))
    expect(review?.round).toBe(1)
    expect(
      run.children.find((c) => c.nodeId === id('writer'))?.effectiveInputPlan?.receipt.scope.round
    ).toBe(2)
    expect(review?.reworkTaskId).toBe(commands[1].grant.command.taskId)
    expect(review?.originalInputs).toEqual(commands[0].receipt.outputRefs)
    if (empty) {
      expect(error).toMatchObject({ code: 'AGENT_MODEL_FAILED' })
      expect(run.state).toBe('blocked')
      expect(run.code).toBe('AGENT_MODEL_FAILED')
      expect(run.outputs).toEqual([])
      expect(sink).toEqual([])
      expect(review?.state).not.toBe('passed')
      expect(run.children.find((c) => c.nodeId === id('writer'))?.outputs).toEqual([])
    } else {
      expect(review?.state).toBe('passed')
      expect(review?.decision?.subjects).toEqual(commands[1].receipt.outputRefs)
      expect(sink).toHaveLength(1)
      expect(run.outputs).toEqual([
        ...commands[1].receipt.outputRefs,
        ...sink[0].receipt.outputRefs
      ])
    }
  },
  20000
)
