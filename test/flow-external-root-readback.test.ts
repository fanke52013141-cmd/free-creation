import { describe, it, expect, vi } from 'vitest'
import type { ProjectFile } from '../src/shared/types'
import type { FlowAgentReply, FlowAgentRun } from '../src/shared/agent-flow/desktop-tasks'
import { runWithRootReadback } from '../src/main/agent-flow/external-root-projection'
import {
  terminalAgentResult,
  savedRootMatches,
  type ExternalRootProjection
} from '../src/shared/agent-flow/external-root-projection'
import { projectAgentOutputs } from '../src/shared/agent-flow/agent-outputs'

const input = {
  projectId: 'p',
  nodeId: 'shape:root',
  action: 'start',
  traceId: 'trace',
  spanId: 'span'
} as FlowAgentRun
function setup() {
  const metadata: Record<string, unknown> = {}
  const shape = {
    id: input.nodeId,
    type: 'node-card',
    props: { nodeType: 'agent', title: 'A' },
    meta: metadata
  }
  const file = {
    meta: { id: 'p' },
    nodes: [{ id: shape.id, type: 'agent', ports: [], title: 'A' }],
    edges: [],
    tldrawSnapshot: { store: { [shape.id]: shape } }
  } as unknown as ProjectFile
  const receipt: FlowAgentReply = {
    task: {
      taskId: 't',
      state: 'completed',
      waitKind: null,
      waitRevision: 2,
      tools: 0,
      decisions: 0
    },
    outputs: { 'out-text': { kind: 'text', text: 'fixture' } },
    refs: []
  }
  let stamp = 0
  const write = (g: ExternalRootProjection) => {
    metadata.nodeRun = { status: 'success', runId: g.taskId, startedAt: 1, inputs: {} }
    metadata.agentTask = JSON.stringify(g.receipt.task)
    metadata.nodeResult = terminalAgentResult(g.receipt)
    stamp++
  }
  const ports = {
    file: () => file,
    active: () => true,
    run: vi.fn(async () => receipt),
    inspect: () => receipt.task,
    send: vi.fn(write),
    revisionStamp: () => String(stamp),
    wait: async () => {},
    timeoutMs: 5
  }
  return { shape, file, receipt, ports, write, metadata }
}
describe('external root projection uses a committed host receipt, never a second node execution', () => {
  it.each(['cli', 'mcp'])(
    'stores complete %s outputs and the original task; reopen uses only the saved result',
    async (client) => {
      const f = setup()
      await expect(
        runWithRootReadback({ ...input, runOrigin: 'external', externalClientId: client }, f.ports)
      ).resolves.toEqual(f.receipt)
      expect(f.ports.run).toHaveBeenCalledTimes(1)
      expect(savedRootMatches(JSON.parse(JSON.stringify(f.metadata)), f.receipt)).toBe(true)
      expect(projectAgentOutputs(f.shape as never)).toEqual(f.receipt.outputs)
      await runWithRootReadback({ ...input, action: 'reconcile' }, f.ports)
      expect(f.ports.send).toHaveBeenCalledTimes(1)
    }
  )
  it('cannot report success for a missing saved result or altered output body', async () => {
    const f = setup()
    f.ports.send.mockImplementation((g) => {
      f.write(g)
      f.metadata.nodeResult = JSON.stringify({
        schemaVersion: 1,
        taskId: 't',
        refs: [],
        outputs: {}
      })
    })
    await expect(runWithRootReadback(input, f.ports)).rejects.toMatchObject({
      code: 'FLOW_PUBLICATION_UNCONFIRMED'
    })
    expect(f.ports.run).toHaveBeenCalledTimes(1)
  })
  it('historical receipts never replace a newer card', async () => {
    const f = setup()
    f.receipt.historicalReplay = true
    await runWithRootReadback(input, f.ports)
    expect(f.ports.send).not.toHaveBeenCalled()
  })
  it('does not dispatch after the project or authoritative task changed', async () => {
    for (const mode of ['project', 'identity', 'revision']) {
      const f = setup()
      if (mode === 'project') f.ports.active = () => false
      if (mode === 'identity') f.ports.inspect = () => ({ ...f.receipt.task, taskId: 'newer' })
      if (mode === 'revision')
        f.ports.run.mockImplementation(async () => {
          f.shape.props.title = 'edited'
          return f.receipt
        })
      await expect(runWithRootReadback(input, f.ports)).rejects.toMatchObject({
        code: 'FLOW_PUBLICATION_UNCONFIRMED'
      })
      expect(f.ports.send).not.toHaveBeenCalled()
    }
  })
})
