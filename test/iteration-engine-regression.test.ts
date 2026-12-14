// @vitest-environment jsdom
// ENG-01..09: exercise the real graph entry points; the editor and providers are offline doubles.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { deriveGraph } from '@renderer/canvas/graph'
import {
  runNodeManually,
  runWorkflow,
  runWorkflowForNodes,
  workflowPaidReruns
} from '@renderer/engine/executor'
import { useEngineStore } from '@renderer/engine/store'
import { useConfirmStore } from '@renderer/stores/confirm'
import { parseIterateResult } from '@shared/engine/executors/iterate'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  fullModelCatalogApi,
  installWindowApi,
  makeChatGatewayApi,
  mediaEnvelopeOk,
  modelCatalogApi,
  resetEnginePhase,
  runStateOf,
  stubProviders,
  type FlowEditorHandle,
  type FlowNodeInit,
  type FlowEdgeInit
} from './helpers/flowHarness'

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(() => {
  resetEnginePhase()
  return approveAllConfirms()
})

const defaultList = ['A', 'B', 'C', 'D'].map((id) => ({ id, scene: id }))
const listSchema = { schema: { id: 'list.items', version: 1 } }
const templateSchema = { schema: { id: 'prompt.bundle', version: 1 } }

interface Scenario {
  items?: Record<string, unknown>[]
  image?: boolean
  dual?: boolean
  failedLoop?: string
  concurrency?: number
  bodyId?: string
  history?: string
  style?: boolean
  trial?: number
  mode?: string
}

function shuffled<T>(items: T[], seed: number): T[] {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const other = seed % (index + 1)
    ;[copy[index], copy[other]] = [copy[other], copy[index]]
  }
  return copy
}

function build(options: Scenario = {}): FlowEditorHandle {
  const items = options.items ?? defaultList
  const nodes: FlowNodeInit[] = [
    { id: 'list', nodeType: 'structured', text: JSON.stringify(items), config: listSchema }
  ]
  const edges: FlowEdgeInit[] = []
  if (options.style) {
    nodes.push({ id: 'style', nodeType: 'text', text: 'red' }, { id: 'pass', nodeType: 'text' })
    edges.push({ from: 'style', to: 'pass', fromPort: 'out-text', toPort: 'in-text' })
  }
  for (const loop of options.dual ? ['L1', 'L2'] : ['loop']) {
    const body = options.bodyId ?? (options.dual ? loop + 'body' : 'body')
    const scene = options.failedLoop === loop ? 'absent' : 'scene'
    const version = options.style ? '{{text}}' : 'V1'
    nodes.push(
      {
        id: loop,
        nodeType: 'iterate',
        config: { runMode: options.mode ?? 'all', concurrency: options.concurrency ?? 2 },
        ...(options.history ? { meta: { nodeResult: options.history } } : {})
      },
      {
        id: body,
        nodeType: 'structured',
        text: JSON.stringify({ prompt: version + ':{{input[0].' + scene + '}}' }),
        config: templateSchema
      }
    )
    edges.push(
      { from: 'list', to: loop, fromPort: 'out-json', toPort: 'in-list' },
      { from: loop, to: body, fromPort: 'out-item', toPort: 'in-context' }
    )
    if (options.style)
      edges.push({ from: 'pass', to: body, fromPort: 'out-text', toPort: 'in-text' })
    if (options.image) {
      nodes.push({ id: loop + 'gen', nodeType: 'image-gen' })
      edges.push({ from: body, to: loop + 'gen', fromPort: 'out-json', toPort: 'in-prompt' })
    }
  }
  const h =
    options.trial === undefined
      ? buildFlowEditor(nodes, edges)
      : buildFlowEditor(shuffled(nodes, options.trial + 1), shuffled(edges, options.trial + 41))
  if (options.dual) Object.assign(h.node('L2')!, { x: 3200, y: 1800 })
  return h
}

function changeMode(h: FlowEditorHandle, runMode: string): void {
  const loop = h.node('loop')!
  const config = JSON.stringify({ ...JSON.parse(loop.props.config), runMode })
  h.editor.updateShape({ id: loop.id, type: 'node-card', props: { config } })
}

function ledger(h: FlowEditorHandle, id = 'loop') {
  const meta = h.node(id)!.meta
  return parseIterateResult(String(meta.nodeResult), meta.iterationCheckpoint)!
}

function prompts(h: FlowEditorHandle): Array<string | undefined> {
  return ledger(h).items.map(
    (row) => (row.outputs?.body?.['out-json'] as { data?: { prompt?: string } })?.data?.prompt
  )
}

function projection(h: FlowEditorHandle): NodeCardShape[] {
  return [...h.shapes.values()].filter(
    (card): card is NodeCardShape => card.type === 'node-card' && !!card.meta.iterationLaneLoopId
  )
}

function images(h: FlowEditorHandle): NodeCardShape[] {
  return projection(h).filter((shape) => !!shape.props.mediaId)
}

function gateway(fail = false, unbound = false) {
  const calls: string[] = []
  const chat = makeChatGatewayApi().gateway as { chatStart: () => Promise<unknown> }
  const restore = installWindowApi({
    gateway: {
      ...chat,
      chatStart: async () => {
        calls.push('chat')
        return chat.chatStart()
      },
      imageGenerate: async ({ prompt }: { prompt: string }) => {
        const n = calls.push(prompt)
        if (fail && n === 2)
          return {
            ok: false,
            error: { code: 'GENERATION_REJECTED', message: 'generation refused before submission' }
          }
        return mediaEnvelopeOk('gen-' + n, 'D:/fixture/gen-' + n + '.png', 'image/png')
      }
    },
    ...(unbound ? modelCatalogApi() : fullModelCatalogApi())
  })
  return { calls, restore }
}

it('ENG-01 confirms direct, text AI and paid loop costs; free local graphs stay silent', async () => {
  const confirms: Array<{ title: string; message: string }> = []
  const release = approveAllConfirms(confirms)
  const model = gateway()
  try {
    const ai = buildFlowEditor(
      [
        { id: 'src', nodeType: 'text', text: 'scene' },
        { id: 'ai', nodeType: 'ai-process' }
      ],
      [{ from: 'src', to: 'ai', fromPort: 'out-text', toPort: 'in-text' }]
    )
    const direct = buildFlowEditor([{ id: 'gen', nodeType: 'image-gen', text: 'scene' }])
    for (const h of [direct, ai, build({ image: true }), build()]) {
      await runWorkflow(h.editor, 'cost', stubProviders())
    }
    expect(confirms.map((message) => message.title)).toEqual(Array(3).fill('运行整个画布'))
    expect(confirms[2].message).toContain('最多 4 项')
    expect(model.calls).toHaveLength(6)
    expect(model.calls.filter((call) => call === 'chat')).toHaveLength(1)
  } finally {
    release()
    model.restore()
  }
})

it('ENG-01 full, selected, card and CLI/MCP checks agree; refusal sends zero requests', async () => {
  const model = gateway()
  const confirm = vi.fn(async () => false)
  useConfirmStore.setState({ confirm })
  try {
    const h = build({ image: true })
    const graph = deriveGraph(h.editor)
    for (const mode of ['single', 'subgraph'] as const)
      expect(workflowPaidReruns(graph, ['loop'], mode).map((entry) => entry.id)).toEqual([
        'loopgen'
      ])
    expect(workflowPaidReruns(graph, ['list'], 'subgraph')).toEqual([])
    await runWorkflow(h.editor, 'decline', stubProviders())
    await runWorkflowForNodes(h.editor, 'decline', stubProviders(), [h.node('loop')!.id])
    const declined = await runNodeManually(h.editor, 'decline', stubProviders(), h.node('loop')!.id)
    expect(declined.status).toBe('skipped')
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(model.calls).toEqual([])
    expect(projection(h)).toHaveLength(0)
    expect(h.node('loop')!.meta.nodeResult).toBeUndefined()
    await runWorkflowForNodes(h.editor, 'approved', stubProviders(), [h.node('loop')!.id], {
      confirmPaidRerun: true
    })
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(model.calls).toHaveLength(4)
  } finally {
    model.restore()
  }
})

it('ENG-01 missing model produces no request or fake successful image', async () => {
  const model = gateway(false, true)
  try {
    const h = build({ image: true })
    await runWorkflow(h.editor, 'model-missing', [])
    expect(model.calls).toEqual([])
    expect(ledger(h).items.some((row) => row.outputs?.loopgen)).toBe(false)
    const stages = projection(h).filter((card) => card.meta.iterationLaneRole === 'image-gen')
    expect(stages).toHaveLength(4)
    expect(
      stages.every((card) => ['failed', 'skipped'].includes(String(card.meta.iterationLaneStatus)))
    ).toBe(true)
  } finally {
    model.restore()
  }
})

it.each([1, 2, 4])(
  'ENG-02 cancelled V2 never resumes V1 outputs at concurrency %i',
  async (concurrency) => {
    const h = build({ concurrency })
    await runWorkflow(h.editor, 'versions', [])
    const before = ledger(h)
    h.node('body')!.props.text = '{"prompt":"V2:{{input[0].scene}}"}'
    const original = h.editor.updateShape
    let stopped = false
    h.editor.updateShape = (patch) => {
      const result = original(patch)
      if (!stopped && patch.meta?.iterationLaneStatus === 'running') {
        stopped = true
        useEngineStore.getState().stop?.()
      }
      return result
    }
    expect(await runWorkflow(h.editor, 'versions', [])).toBe('cancelled')
    h.editor.updateShape = original
    expect(ledger(h).bodyFingerprint).not.toBe(before.bodyFingerprint)
    expect(ledger(h).items.some((row) => row.status === 'reused')).toBe(false)
    const reopened = build({
      mode: 'resume',
      concurrency,
      history: String(h.node('loop')!.meta.nodeResult)
    })
    reopened.node('body')!.props.text = h.node('body')!.props.text
    await runWorkflow(reopened.editor, 'versions', [])
    expect(prompts(reopened)).toEqual(defaultList.map((item) => 'V2:' + item.scene))
  }
)

it('ENG-03 replaced node IDs invalidate results even when the template is identical', async () => {
  const h = build()
  await runWorkflow(h.editor, 'replace', [])
  const history = String(h.node('loop')!.meta.nodeResult)
  const next = build({ bodyId: 'replacement', mode: 'resume', history })
  await runWorkflow(next.editor, 'replace', [])
  expect(runStateOf(next.node('loop')).run).toBe('failed')
  expect(next.node('loop')!.meta.nodeResult).toEqual(history)
  changeMode(next, 'all')
  await runWorkflow(next.editor, 'replace', [])
  for (const item of ledger(next).items) expect(Object.keys(item.outputs!)).toEqual(['replacement'])
})

it.each(['L1', 'L2'])(
  'ENG-04/09 isolates sibling projections and truthful local roles: %s fails',
  async (failedLoop) => {
    const h = build({ dual: true, failedLoop, items: defaultList.slice(0, 2) })
    await runWorkflow(h.editor, 'dual', [])
    const lanes = projection(h)
    expect(lanes).toHaveLength(8)
    expect(new Set(lanes.map((card) => card.meta.artifactRunId)).size).toBe(4)
    expect(new Set(lanes.map((card) => card.meta.iterationLaneRole))).toEqual(
      new Set(['structured', 'iterate'])
    )
    for (const card of lanes) {
      const loop = String(card.meta.iterationLaneLoopId)
      expect(card.meta.iterationLaneStatus).toBe(failedLoop === loop ? 'failed' : 'done')
      expect(card.meta.artifactRunId).toBe(
        ledger(h, loop).items[Number(card.meta.iterationLaneIndex)].runId
      )
    }
  }
)

it('ENG-04 dual loop artifacts have four distinct positions, IDs, and correct provenance', async () => {
  const h = build({ dual: true, items: defaultList.slice(0, 2), image: true })
  const model = gateway()
  try {
    await runWorkflow(h.editor, 'dual-images', stubProviders())
    const cards = images(h)
    expect(model.calls).toHaveLength(4)
    expect(cards).toHaveLength(4)
    expect(new Set(cards.map((card) => [card.x, card.y].join(','))).size).toBe(4)
    expect(new Set(cards.map((card) => card.meta.artifactRunId)).size).toBe(4)
    for (const card of cards) {
      const producer = h.node(String(card.meta.artifactProducerId))!
      expect(producer.meta.iterationLaneLoopId).toBe(card.meta.iterationLaneLoopId)
      expect(producer.meta.artifactRunId).toBe(card.meta.artifactRunId)
      expect(producer.meta.iterationLaneRole).toBe('image-gen')
    }
  } finally {
    model.restore()
  }
})

it('ENG-05 reused, ineligible and incompatible runs preserve every existing asset and its ID', async () => {
  const h = build({ image: true })
  const model = gateway()
  try {
    await runWorkflow(h.editor, 'resume-images', stubProviders())
    const ids = projection(h).map((shape) => shape.id)
    expect(images(h)).toHaveLength(4)
    for (const mode of ['resume', 'failed', 'changed']) {
      changeMode(h, mode)
      if (mode === 'changed') h.node('body')!.props.text = '{"prompt":"other"}'
      const outcome = await runNodeManually(
        h.editor,
        'resume-images',
        stubProviders(),
        h.node('loop')!.id
      )
      expect(outcome.status).toBe(mode === 'resume' ? 'done' : 'failed')
      expect(projection(h).map((shape) => shape.id)).toEqual(ids)
      expect(ledger(h).progress?.reused).toBe(4)
    }
    expect(model.calls).toHaveLength(4)
  } finally {
    model.restore()
  }
})

it('ENG-05 a new successful row cannot delete an asset with a user connection', async () => {
  const model = gateway()
  try {
    const h = build({ image: true })
    await runWorkflow(h.editor, 'wired', stubProviders())
    const first = images(h)[0]
    const bindings = h.editor.getBindingsFromShape
    h.shapes.set('user-edge', { id: 'user-edge', type: 'arrow', meta: { fromPort: 'out-image' } })
    h.editor.getBindingsFromShape = ((id: string, type: string) =>
      id === 'user-edge'
        ? [{ toId: first.id, props: { terminal: 'start' } }]
        : bindings(id as never, type as never)) as typeof bindings
    await runNodeManually(h.editor, 'wired', stubProviders(), h.node('loop')!.id)
    expect(h.node(first.id)!.props.mediaId).toEqual(first.props.mediaId)
    expect(h.shapes.has('user-edge')).toBe(true)
    expect(images(h)).toHaveLength(5)
  } finally {
    model.restore()
  }
})

it.each([1, 2, 4])(
  'ENG-06 initial, retry, reopen and resume submit 4+1+0 at concurrency %i',
  async (concurrency) => {
    const model = gateway(true)
    try {
      const h = build({ concurrency, image: true })
      await runWorkflow(h.editor, 'retry', stubProviders())
      expect(model.calls).toHaveLength(4)
      expect(ledger(h).progress?.failed).toBe(1)
      const successfulCards = images(h).map((card) => card.id)
      changeMode(h, 'failed')
      const retry = await runNodeManually(h.editor, 'retry', stubProviders(), h.node('loop')!.id)
      expect(retry.status).toBe('done')
      expect(model.calls).toHaveLength(5)
      expect(model.calls[4]).toBe(model.calls[1])
      expect(ledger(h).progress).toMatchObject({ done: 1, reused: 3, failed: 0, concurrency })
      expect(images(h)).toHaveLength(4)
      for (const id of successfulCards) expect(h.shapes.has(id)).toBe(true)
      const reopened = build({
        mode: 'resume',
        image: true,
        concurrency,
        history: String(h.node('loop')!.meta.nodeResult)
      })
      await runWorkflow(reopened.editor, 'retry', stubProviders())
      expect(
        ledger(reopened).items.every(
          (entry) => entry.status === 'reused' && !!entry.outputs?.loopgen
        )
      ).toBe(true)
      expect(model.calls).toHaveLength(5)
    } finally {
      model.restore()
    }
  }
)

it.each([undefined, '', 7, 'duplicate'])(
  'ENG-07 retry without unique, stable ID %s never overwrites history',
  async (id) => {
    const h = build({
      items: [
        { id, scene: 'x' },
        { id, missing: true }
      ]
    })
    await runWorkflow(h.editor, 'missing-id', [])
    expect(ledger(h).progress?.failed).toBe(1)
    const before = h.node('loop')!.meta.nodeResult
    changeMode(h, 'failed')
    const result = await runNodeManually(h.editor, 'missing-id', [], h.node('loop')!.id)
    expect(result.status).toBe('failed')
    expect(result.reason).toContain('ID')
    expect(h.node('loop')!.meta.nodeResult).toBe(before)
  }
)

it('ENG-03/08 an external input is part of the version, but geometry is not', async () => {
  const h = build({ style: true })
  await runWorkflow(h.editor, 'style', [])
  const fingerprint = ledger(h).bodyFingerprint
  expect(prompts(h)[0]).toBe('red:A')
  h.node('body')!.x += 100
  changeMode(h, 'changed')
  await runWorkflow(h.editor, 'style', [])
  expect(ledger(h).progress?.reused).toBe(4)
  h.node('style')!.props.text = 'blue'
  await runWorkflow(h.editor, 'style', [])
  expect(runStateOf(h.node('loop')).run).toBe('failed')
  changeMode(h, 'all')
  await runWorkflow(h.editor, 'style', [])
  expect(prompts(h)[0]).toBe('blue:A')
  expect(ledger(h).bodyFingerprint).not.toBe(fingerprint)
})

it('ENG-08 shuffled sources and edges give the same full, selected and manual results', async () => {
  for (let trial = 0; trial < 20; trial++) {
    const h = build({ style: true, trial, items: defaultList.slice(0, 2) })
    const expected = ['red:A', 'red:B']
    await runWorkflow(h.editor, 'order', [])
    expect(prompts(h)).toEqual(expected)
    await runWorkflowForNodes(h.editor, 'order', [], [h.node('loop')!.id])
    expect(prompts(h)).toEqual(expected)
    await runNodeManually(h.editor, 'order', [], h.node('loop')!.id)
    expect(prompts(h)).toEqual(expected)
    expect(ledger(h).progress?.done).toBe(2)
  }
})
