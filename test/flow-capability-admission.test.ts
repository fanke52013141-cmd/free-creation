import { describe, expect, it } from 'vitest'

import {
  buildCapabilityCatalog,
  capabilityCatalogDto,
  findCapability,
  planCapabilityCatalog
} from '../src/shared/agent-flow/capability-catalog'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import {
  compileFlowGraph,
  FlowGraphCompileError
} from '../src/shared/agent-flow/flow-graph-compiler'

import { flowTargetContract } from '../src/shared/agent-flow/video-adapter'
import type { CanvasNode, ProjectFile } from '../src/shared/types'
import { flowLocalMediaInputIssue } from '../src/shared/agent-flow/local-media-target'
import { parseAsrSubtitleConfig } from '../src/shared/engine/executors/asrSubtitle'
import { readTimelineRenderConfig } from '../src/shared/engine/executors/timeline'
import { segmentWordsToSubtitle } from '../src/shared/subtitle-segmenter'
import { exportCanvasFlowGraph } from '../src/main/agent-flow/graph-canvas-export'

const localMedia = [
  { kind: 'node', id: 'asr-subtitle', version: '1', outputPort: 'out-subtitle' },
  { kind: 'node', id: 'timeline', version: '2', outputPort: 'out-video' }
] as const

describe('FlowGraph capability admission matches the actual direct adapters', () => {
  it('every schedulable direct descriptor matches an executable target contract', () => {
    for (const { capabilityRef, carrier, agentSchedulable } of buildCapabilityCatalog()) {
      if (capabilityRef.kind !== 'node' || !agentSchedulable) continue
      expect(carrier, capabilityRef.id).toBeDefined()
      if (!carrier) continue
      const node: CanvasNode = {
        id: 'test-target',
        type: carrier.type as CanvasNode['type'],
        contractVersion: carrier.contractVersion,
        title: 'target',
        x: 0,
        y: 0,
        w: 1,
        h: 1,
        ports: [],
        params: { config: carrier.config },
        content: { kind: 'text', text: '' },
        exec: { status: 'idle' },
        meta: { source: 'input', createdAt: 0 }
      }
      const runtime = flowTargetContract(node)
      expect(runtime?.inputs, capabilityRef.id).toContain(carrier.inputPort)
      expect(runtime?.output, capabilityRef.id).toBe(carrier.outputPort)
    }
  })

  it.each(localMedia)(
    '$id is available to typed graphs only, without claiming legacy single-port Builder support',
    (entry) => {
      const catalog = buildCapabilityCatalog()
      const descriptor = findCapability(catalog, entry)
      expect(descriptor?.inputs.some(({ portId }) => portId === 'in-video')).toBe(true)
      expect(descriptor?.outputs.some(({ portId }) => portId === entry.outputPort)).toBe(true)
      expect(descriptor?.agentSchedulable).toBe(true)
      expect(descriptor?.network).toBe('none')
      expect(descriptor?.cost).toBe('none')
      expect(descriptor?.outputs.every((port) => port.required)).toBe(true)
      expect(descriptor?.carrier).toMatchObject({
        type: entry.id,
        contractVersion: Number(entry.version),
        outputPort: entry.outputPort
      })
      expect(descriptor?.plan).toBeUndefined()
      expect(descriptor?.reason).toBeUndefined()
      expect(
        capabilityCatalogDto(catalog).find(({ capabilityRef }) => capabilityRef.id === entry.id)
      ).toMatchObject({ agentSchedulable: true, description: expect.stringContaining('仅') })
      // The historical plan reader must still recognize the original IDs.
      expect(planCapabilityCatalog().some(({ id }) => id === entry.id + '@' + entry.version)).toBe(
        true
      )
    }
  )

  it.each(localMedia)(
    '$id compiles a fixed video route but refuses unavailable backends and injected timeline documents',
    (entry) => {
      const graph = FlowGraphSchema.parse({
        schemaVersion: 1,
        graphId: 'no-false-admission',
        name: '受控能力验证',
        goal: '读入真实人工作品',
        nodes: [
          {
            nodeId: 'input',
            title: '导入',
            goal: '导入视频',
            completion: '有视频',
            participation: 'human',
            kind: 'human-task',
            humanOutputType: 'video'
          },
          {
            nodeId: 'task',
            title: '处理',
            goal: '处理视频',
            completion: '有输出',
            participation: 'autonomous',
            kind: 'capability',
            capabilityRef: { kind: entry.kind, id: entry.id, version: entry.version }
          }
        ],
        edges: [
          {
            from: { nodeId: 'input', portId: 'out-video' },
            to: { nodeId: 'task', portId: 'in-video' }
          }
        ],
        entry: 'input',
        exits: ['task']
      })
      expect(validateFlowGraph(graph)).toEqual({ ok: true })
      const compiled = compileFlowGraph(graph)
      expect(compiled.runnable).toBe(true)
      const target = compiled.nodes.find((node) => node.type === entry.id)!
      const settings = JSON.parse(target.config)
      if (entry.id === 'asr-subtitle') {
        expect(settings.backend).toBe('local')
        graph.nodes[1]!.params = { backend: 'volc-flash' }
      } else {
        expect(settings.assembleMode).toBe('auto')
        expect(target.text).toBe('')
        graph.nodes[1]!.params = { assembleMode: 'manual', clips: [] }
      }
      expect(validateFlowGraph(graph)).toMatchObject({
        ok: false,
        errors: expect.arrayContaining([
          expect.objectContaining({ code: 'CAPABILITY_PARAMS_UNSUPPORTED', nodeId: 'task' })
        ])
      })
      expect(() => compileFlowGraph(graph)).toThrow(FlowGraphCompileError)
    }
  )
})

function scopedMediaGraph() {
  const step = { title: '素材', goal: '基于原始视频生成字幕成片', completion: '交付固定版本' }
  const grant = (
    sourceStageKey: string,
    sourcePortId: string,
    nodeId: string,
    targetPortId: string
  ) => ({
    sourceStageKey,
    sourcePortId,
    path: '',
    required: true,
    consumer: { kind: 'tool', nodeId, targetPortId }
  })
  const src = grant('input', 'out-video', 'asr', 'in-video')
  const video = grant('input', 'out-video', 'assembly', 'in-video')
  const subtitle = grant('asr', 'out-subtitle', 'assembly', 'in-subtitle')
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'typed-media',
    name: '识别与拼片',
    goal: '本地合成',
    inputProtocol: 'scoped-v2',
    entry: 'input',
    exits: ['assembly'],
    nodes: [
      {
        ...step,
        nodeId: 'input',
        kind: 'human-task',
        participation: 'human',
        humanOutputType: 'video',
        scopedInputs: { budgetBytes: 0, selectors: [] }
      },
      {
        ...step,
        nodeId: 'asr',
        kind: 'capability',
        participation: 'autonomous',
        capability: 'asr-subtitle@1',
        scopedInputs: { budgetBytes: 4096, selectors: [src] },
        params: { backend: 'local', language: 'yue', maxCharsPerLine: 6, maxDurationMs: 15000 },
        professional: {
          profile: 'professional-v1',
          outputs: [
            {
              portId: 'out-subtitle',
              kind: 'json',
              schemaRef: { id: 'voice.subtitle', version: 1 },
              minCount: 1,
              maxCount: 1
            },
            { portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }
          ]
        }
      },
      {
        ...step,
        nodeId: 'assembly',
        kind: 'capability',
        joinPolicy: 'all',
        participation: 'autonomous',
        capability: 'timeline@2',
        params: { assembleMode: 'auto', render: { width: 640, height: 360 } },
        scopedInputs: { budgetBytes: 65536, selectors: [video, subtitle] }
      }
    ],
    edges: [src, video, subtitle].map(({ sourceStageKey, sourcePortId, consumer }) => ({
      from: { nodeId: sourceStageKey, portId: sourcePortId },
      to: { nodeId: consumer.nodeId, portId: consumer.targetPortId }
    }))
  })
}

describe('typed local media static admission and saved-canvas round trip', () => {
  it('hands the real executors only exact local settings and an intact subtitle route', () => {
    const graph = scopedMediaGraph()
    const compiled = compileFlowGraph(graph)
    expect(compiled.runnable).toBe(true)
    const asr = compiled.nodes.find((node) => node.type === 'asr-subtitle')!
    const timeline = compiled.nodes.find((node) => node.type === 'timeline')!
    expect(parseAsrSubtitleConfig(asr.config)).toEqual(graph.nodes[1]!.params)
    expect(readTimelineRenderConfig(timeline.config)).toEqual({
      assembleMode: 'auto',
      width: 640,
      height: 360
    })
    const inputs = [
      {
        targetPortId: 'in-video',
        values: [
          {
            kind: 'video' as const,
            mime: 'video/mp4',
            mediaId: 'video',
            mediaPath: 'fixed',
            contentSha256: 'f'.repeat(64)
          }
        ]
      },
      {
        targetPortId: 'in-subtitle',
        values: [
          {
            kind: 'json' as const,
            data: segmentWordsToSubtitle([{ text: '字幕', start_time: 90, end_time: 250 }])
          }
        ]
      }
    ]
    expect(
      flowLocalMediaInputIssue(
        {
          type: 'timeline',
          contractVersion: timeline.contractVersion,
          params: { config: timeline.config }
        },
        timeline.text,
        inputs
      )
    ).toBeNull()
    const preview = {
      ...compiled,
      nodeId: compiled.coordinatorNodeId,
      source: 'graph' as const,
      projectId: 'p',
      state: 'committed' as const,
      semanticRevision: 'checked',
      buildId: 'build',
      graph
    }
    const store = Object.fromEntries(
      compiled.nodes.map(({ id, type, title, text, config }) => [
        id,
        { props: { nodeType: type, title, text, config }, meta: { flowBuildId: preview.buildId } }
      ])
    )
    const file = {
      nodes: compiled.nodes,
      edges: compiled.edges,
      tldrawSnapshot: { store }
    } as unknown as ProjectFile
    const exported = exportCanvasFlowGraph(file, preview, buildCapabilityCatalog())
    expect(exported.graph.nodes.find((node) => node.nodeId === 'assembly')!.goal).toBe(
      graph.nodes[2]!.goal
    )
    expect(exported.compiled.nodes.find((node) => node.type === 'timeline')!.text).toBe('')
    store[timeline.id]!.props.text = JSON.stringify({ clips: [{ mediaId: 'stale' }] })
    expect(() => exportCanvasFlowGraph(file, preview, buildCapabilityCatalog())).toThrow(
      'FLOW_CANVAS_EXPORT_UNSUPPORTED'
    )
  })

  it.each([
    ['asr', { backend: 'volc-flash' }],
    ['asr', { providerId: 'cloud' }],
    ['asr', { language: 'unsupported' }],
    ['asr', { maxCharsPerLine: 5 }],
    ['asr', { maxCharsPerLine: 61 }],
    ['asr', { maxDurationMs: 999 }],
    ['asr', { maxDurationMs: 15001 }],
    ['assembly', { assembleMode: 'manual' }],
    ['assembly', { render: { width: 641, height: 360 } }],
    ['assembly', { render: { width: 64, height: 62 } }],
    ['assembly', { render: { width: 7682, height: 1080 } }],
    ['assembly', { mediaPath: 'ignored' }]
  ] as const)('refuses unsupported or silently normalized params on %s: %j', (nodeId, params) => {
    const graph = scopedMediaGraph()
    graph.nodes.find((node) => node.nodeId === nodeId)!.params = params
    expect(validateFlowGraph(graph)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([
        expect.objectContaining({ nodeId, code: expect.stringMatching(/^CAPABILITY_PARAMS_/) })
      ])
    })
    expect(() => compileFlowGraph(graph)).toThrow(FlowGraphCompileError)
  })

  it.each([
    'missing-visual',
    'ungranted-source',
    'optional-source',
    'partial-media',
    'missing-transcript',
    'dual-input'
  ] as const)('fails before dispatch: %s', (problem) => {
    const graph = scopedMediaGraph()
    const asr = graph.nodes[1]!
    const timeline = graph.nodes[2]!
    if (problem === 'missing-visual') {
      graph.edges.splice(1, 1)
      timeline.scopedInputs!.selectors.shift()
    }
    if (problem === 'ungranted-source') asr.scopedInputs!.selectors = []
    if (problem === 'optional-source') timeline.scopedInputs!.selectors[0]!.required = false
    if (problem === 'partial-media') asr.scopedInputs!.selectors[0]!.path = 'mediaId'
    if (problem === 'missing-transcript') asr.professional!.outputs.pop()
    if (problem === 'dual-input')
      graph.edges.push({ ...graph.edges[0]!, to: { nodeId: 'asr', portId: 'in-audio' } })
    const code =
      problem === 'missing-transcript' ? 'PROFESSIONAL_OUTPUT_PORT_INVALID' : 'PORT_CARDINALITY'
    expect(validateFlowGraph(graph)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([expect.objectContaining({ code })])
    })
    expect(() => compileFlowGraph(graph)).toThrow(FlowGraphCompileError)
  })
})
