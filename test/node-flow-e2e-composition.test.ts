// @vitest-environment jsdom
// 节点流端到端组合测试（2026-11-20）。
//
// 与既有测试的分工：
// - composite-runtime.test.ts：纯函数（端口映射/输出收集/预算守卫）；
// - composite-executor.test.ts：composite 执行器边界（宿主注入桩）；
// - flow-matrix-basic.test.ts：主画布图引擎（串行/扇出/扇入/菱形）。
// 本文件补上真正的零覆盖缺口：runCompositeIsolated 隔离编排器全链——
// 即用户核心关切「节点串行/并行组合 → 封装为节点流 → 作为独立单元以
// 稳定输入/输出被外部调用」。使用真实 tldraw 隔离编辑器 + window.api 台账桩，
// 与真实桌面执行路径（GUI/headless 共用同一编排器）同口径。
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as canvasGraph from '@renderer/canvas/graph'
import * as topology from '@renderer/engine/topology'
import { runCompositeIsolated } from '@renderer/composite/run-composite'
import { compositeContentHash } from '@shared/composite/manifest'
import { nodeContract } from '@shared/agent-access/node-contracts'
import type { CompositeManifest } from '@shared/composite/manifest'
import type { NodeValue, NodeValuePacket, ContractInputMap } from '@shared/engine/inputs'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  installWindowApi,
  resetEnginePhase,
  stubProviders
} from './helpers/flowHarness'
import { setResourceLimit, useResourceQueue } from '@renderer/engine/resource-queue'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(() => {
  resetEnginePhase()
  return approveAllConfirms()
})

// ---------------------------------------------------------------- 脚手架

type LedgerCall = { op: string; payload: Record<string, unknown> }

/** 台账桩：记录全部调用（runStart/runStep/runFinish…），支持登记已发布版本。 */
function installLedger(maxReadsPerVersion = Number.POSITIVE_INFINITY): {
  calls: LedgerCall[]
  publish: (manifest: CompositeManifest, contentHash: string) => void
  restore: () => void
} {
  const calls: LedgerCall[] = []
  const versions = new Map<string, { manifest: CompositeManifest; contentHash: string }>()
  const readCounts = new Map<string, number>()
  const record =
    (op: string): ((payload: Record<string, unknown>) => Promise<{ ok: true; data: true }>) =>
    async (payload) => {
      calls.push({ op, payload })
      return { ok: true, data: true }
    }
  const api = {
    composite: {
      runStart: record('runStart'),
      runStep: record('runStep'),
      runStepOutput: record('runStepOutput'),
      runWait: record('runWait'),
      runFinish: record('runFinish'),
      versionGet: async (payload: { capabilityId: string; version: string }) => {
        calls.push({ op: 'versionGet', payload })
        const key = `${payload.capabilityId}@${payload.version}`
        const reads = (readCounts.get(key) ?? 0) + 1
        readCounts.set(key, reads)
        const hit = reads <= maxReadsPerVersion ? versions.get(key) : undefined
        return hit
          ? { ok: true, data: hit }
          : { ok: false, error: { code: 'COMPOSITE_VERSION_NOT_FOUND', message: '版本不存在' } }
      }
    }
  }
  return {
    calls,
    publish: (manifest, contentHash) =>
      versions.set(`${manifest.capabilityId}@${manifest.version}`, { manifest, contentHash }),
    restore: installWindowApi(api)
  }
}

function textValue(text: string): NodeValue {
  return { kind: 'text', text }
}
function jsonValue(data: unknown): NodeValue {
  return { kind: 'json', data }
}

function packet(value: NodeValue): NodeValuePacket {
  return {
    type: value.kind === 'markdown' ? 'text' : value.kind,
    value,
    source: { nodeId: 'external', portId: 'external-in', runId: 'e2e-test' },
    createdAt: 0
  }
}

/** 外部调用约定：按公开输入端口喂值（portId 不带 in- 前缀，调用方传裸 ID）。 */
function inputMap(entries: Array<[string, NodeValue[]]>): ContractInputMap {
  return new Map(entries.map(([id, values]) => [`in-${id}`, values.map(packet)]))
}

// Ordinary v2 topology tests represent complete contemporary node contracts. They
// are deliberately in-memory fixtures, not the separately verified legacy recovery tests.
function registeredSnapshot(type: string): NonNullable<CompositeManifest['graph']['nodes'][number]['ports']> {
  const spec=nodeContract(type)!
  return [...spec.ports.in,...spec.ports.out].map(p=>{
    const [id,version]=p.schema?.split('@')??[]
    return {id:p.id,name:p.name??p.id,dir:p.dir,type:p.type as NonNullable<CompositeManifest['graph']['nodes'][number]['ports']>[number]['type'],
      cardinality:p.cardinality,required:p.required,...(id?{schemaRef:{id,version:Number(version)}}:{})}
  })
}
function textNode(id: string, text = ''): CompositeManifest['graph']['nodes'][number] {
  return {
    id,
    nodeType: 'text',
    contractVersion: 3,
    title: `文本-${id}`,
    dx: 0,
    dy: 0,
    w: 340,
    h: 260,
    ports: registeredSnapshot('text'),
    text
  }
}
function jsonNode(id: string): CompositeManifest['graph']['nodes'][number] {
  return {
    id,
    nodeType: 'json',
    ports: registeredSnapshot('json'),
    contractVersion: 1,
    title: `JSON-${id}`,
    dx: 0,
    dy: 0,
    w: 340,
    h: 260
  }
}

function humanTaskNode(id: string): CompositeManifest['graph']['nodes'][number] {
  return {
    id,
    nodeType: 'human-task',
    ports: registeredSnapshot('human-task'),
    contractVersion: 1,
    title: `人工-${id}`,
    dx: 0,
    dy: 0,
    w: 340,
    h: 260,
    config: JSON.stringify({ schemaVersion: 1, outputType: 'text' })
  }
}

function twoHumanManifest(first: 'h1' | 'h2'): CompositeManifest {
  const second = first === 'h1' ? 'h2' : 'h1'
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: `e2e-human-${first}`,
    version: '1.0',
    name: '两个人工任务',
    inputs: [],
    outputs: [
      {
        id: 'h1',
        label: '人工一',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'h1', portId: 'out-text' }
      },
      {
        id: 'h2',
        label: '人工二',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'h2', portId: 'out-text' }
      }
    ],
    graph: { nodes: [humanTaskNode(first), humanTaskNode(second)], edges: [] },
    executionPolicy: { requiresManualGate: true, maxConcurrency: 4, onBranchFailure: 'continue' }
  }
}

const RUN_REQUEST_BASE = { headless: true as const }

function runFlow(
  manifest: CompositeManifest,
  inputs: ContractInputMap,
  ledger?: ReturnType<typeof installLedger>
): Promise<import('@shared/engine/composite-run-contract').CompositeRunOutcome> {
  return runCompositeIsolated({} as never, 'e2e-project', stubProviders(), {
    manifest,
    inputs,
    ...RUN_REQUEST_BASE
  }).then((outcome) => {
    void ledger
    return outcome
  })
}

function finishCall(calls: LedgerCall[]): Record<string, unknown> | undefined {
  return calls.find((call) => call.op === 'runFinish')?.payload
}

// ---------------------------------------------------------------- manifests

/** M1 单节点流：一个文本节点原样透传（最小可封装单元）。 */
function echoManifest(): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'e2e-echo',
    version: '1.0',
    name: '回声流',
    inputs: [
      {
        id: 'msg',
        label: '输入文本',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: [{ nodeId: 'n1', portId: 'in-text' }]
      }
    ],
    outputs: [
      {
        id: 'echo',
        label: '输出文本',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'n1', portId: 'out-text' }
      }
    ],
    graph: { nodes: [textNode('n1')], edges: [] }
  }
}

/** M2 串行流：文本透传 → JSON 解析（两段依赖链，输出类型 text→json 变换）。 */
function serialManifest(): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'e2e-serial',
    version: '1.0',
    name: '串行流',
    inputs: [
      {
        id: 'payload',
        label: 'JSON 文本',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: [{ nodeId: 'n1', portId: 'in-text' }]
      }
    ],
    outputs: [
      {
        id: 'parsed',
        label: '解析结果',
        type: 'json',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'n2', portId: 'out-json' }
      }
    ],
    graph: {
      nodes: [textNode('n1'), jsonNode('n2')],
      edges: [
        { from: { nodeId: 'n1', portId: 'out-text' }, to: { nodeId: 'n2', portId: 'in-text' } }
      ]
    }
  }
}

/** M3 并行流：一份输入广播到两条并行分支，分支结果各自公开，再扇入汇聚。 */
function parallelManifest(): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'e2e-parallel',
    version: '1.0',
    name: '并行流',
    inputs: [
      {
        id: 'msg',
        label: '广播文本',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: [
          { nodeId: 'b1', portId: 'in-text' },
          { nodeId: 'b2', portId: 'in-text' }
        ]
      }
    ],
    outputs: [
      {
        id: 'left',
        label: '左分支',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'b1', portId: 'out-text' }
      },
      {
        id: 'right',
        label: '右分支',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'b2', portId: 'out-text' }
      },
      {
        id: 'merged',
        label: '汇聚结果',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'fanin', portId: 'out-text' }
      }
    ],
    graph: {
      nodes: [textNode('b1'), textNode('b2'), textNode('fanin')],
      edges: [
        { from: { nodeId: 'b1', portId: 'out-text' }, to: { nodeId: 'fanin', portId: 'in-text' } },
        { from: { nodeId: 'b2', portId: 'out-text' }, to: { nodeId: 'fanin', portId: 'in-text' } }
      ]
    }
  }
}

/**
 * M4 外层流：内部嵌一个 echo 子流（子流即节点）。
 * mode='ref'：config 存固定版本引用（需发布仓库解析）；mode='inline'：config 直接内嵌 manifest。
 * childOutputPort：子流的公开输出端口 ID（echo 流为 out-echo）。
 */
function nestedOuterManifest(
  child: {
    capabilityId: string
    version: string
    contentHash?: string
    manifest?: CompositeManifest
  },
  options: { capabilityId?: string; childOutputPort?: string } = {}
): CompositeManifest {
  const config = child.manifest
    ? { manifest: child.manifest }
    : {
        ref: {
          capabilityId: child.capabilityId,
          version: child.version,
          ...(child.contentHash ? { contentHash: child.contentHash } : {})
        }
      }
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: options.capabilityId ?? 'e2e-outer',
    version: '1.0',
    name: '外层流',
    inputs: [
      {
        id: 'msg',
        label: '外层输入',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: [{ nodeId: 'c1', portId: 'in-msg' }]
      }
    ],
    outputs: [
      {
        id: 'final',
        label: '外层输出',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'c1', portId: options.childOutputPort ?? 'out-echo' }
      }
    ],
    graph: {
      nodes: [
        {
          id: 'c1',
          nodeType: 'composite',
          ports: [
            {id:'in-msg',name:'msg',dir:'in',type:'text',required:true,cardinality:'one'},
            {id:options.childOutputPort ?? 'out-echo',name:'output',dir:'out',type:'text',required:true,cardinality:'one'}
          ],
          contractVersion: 1,
          title: '子流-echo',
          dx: 0,
          dy: 0,
          w: 340,
          h: 260,
          config: JSON.stringify(config)
        }
      ],
      edges: []
    }
  }
}

// ---------------------------------------------------------------- P1 单节点流

describe('P1 · 单节点流（最小封装单元）', () => {
  it('文本透传流：外部输入 → 公开输出端到端可达', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(
      echoManifest(),
      inputMap([['msg', [textValue('你好节点流')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('done')
    expect(outcome.outputs?.echo).toEqual({ kind: 'text', text: '你好节点流' })
    expect(outcome.stepCount).toBe(1)
    expect(finishCall(ledger.calls)?.status).toBe('completed')
    expect(finishCall(ledger.calls)?.outputPorts).toEqual([{ portId: 'out-echo', kind: 'text' }])
  })

  it('不带 in- 前缀的端口约定：外部按裸 ID 喂值', async () => {
    const ledger = installLedger()
    const manifest = echoManifest()
    const outcome = await runCompositeIsolated({} as never, 'e2e-project', stubProviders(), {
      manifest,
      inputs: inputMap([['msg', [textValue('裸端口 ID')]]]),
      ...RUN_REQUEST_BASE
    })
    ledger.restore()
    expect(outcome.status).toBe('done')
    expect(outcome.outputs?.echo).toMatchObject({ text: '裸端口 ID' })
  })
})

// ---------------------------------------------------------------- P2 串行流

describe('P2 · 串行组合（多节点依赖链）', () => {
  it('text→json 两段链：上游输出经内部边进入下游，类型按端口变换', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(
      serialManifest(),
      inputMap([['payload', [textValue('{"name":"节点流","n":2}')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('done')
    expect(outcome.outputs?.parsed).toEqual({ kind: 'json', data: { name: '节点流', n: 2 } })
    expect(outcome.stepCount).toBe(2)
    const steps = ledger.calls.filter(
      (call) => call.op === 'runStep' && call.payload.status === 'completed'
    )
    expect(steps.map((call) => call.payload.stepKey)).toEqual(['n1', 'n2'])
  })

  it('空输入 → 显式 INPUT_REQUIRED，不静默跑内部图', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(serialManifest(), inputMap([]), ledger)
    ledger.restore()
    expect(outcome.status).toBe('failed')
    expect(outcome.failure?.code).toBe('INPUT_REQUIRED')
    expect(outcome.failure?.phase).toBe('input')
    expect(outcome.reason).toContain('缺少必需输入')
    expect(finishCall(ledger.calls)?.errorCode).toBe('INPUT_REQUIRED')
    // 输入阶段失败：不应有任何内部步骤进入 running。
    expect(ledger.calls.filter((call) => call.op === 'runStep')).toHaveLength(0)
  })

  it('内部节点失败 → NODE_FAILED 定位到具体节点，错误可沿封装边界透传', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(
      serialManifest(),
      inputMap([['payload', [textValue('这不是合法 JSON')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('failed')
    expect(outcome.failure?.code).toBe('NODE_FAILED')
    expect(outcome.failure?.nodeId).toBe('n2')
    expect(outcome.reason).toContain('JSON 输入格式无效')
    expect(finishCall(ledger.calls)?.failureNodeId).toBe('n2')
    expect(finishCall(ledger.calls)?.failurePhase).toBe('step')
  })

  it('内部节点 skipped 后，下游必填输入按 skipped 传播而不是 not-run', async () => {
    const ledger = installLedger()
    const manifest: CompositeManifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'e2e-skip-propagation',
      version: '1.0',
      name: '跳过传播',
      inputs: [],
      outputs: [
        {
          id: 'result',
          label: '结果',
          type: 'image',
          required: true,
          cardinality: 'one',
          source: { nodeId: 'n2', portId: 'out-image' }
        }
      ],
      graph: {
        nodes: [
          {
            id: 'n1',
            nodeType: 'processor',
            ports: registeredSnapshot('processor'),
            contractVersion: 1,
            title: '数据处理',
            dx: 0,
            dy: 0,
            w: 340,
            h: 260,
            config: JSON.stringify({ operation: 'pass' })
          },
          {
            id: 'n2',
            // 使用受支持的必填输入节点验证 skipped 传播；迭代专用端口不允许封装。
            nodeType: 'image-crop',
            ports: registeredSnapshot('image-crop'),
            contractVersion: 2,
            title: '裁剪',
            dx: 0,
            dy: 0,
            w: 340,
            h: 260
          }
        ],
        edges: [
          { from: { nodeId: 'n1', portId: 'out-value' }, to: { nodeId: 'n2', portId: 'in-image' } }
        ]
      },
      dependencies: [
        { kind: 'node', id: 'processor', contractVersion: 1 },
        { kind: 'node', id: 'image-crop', contractVersion: 2 }
      ],
      executionPolicy: { maxConcurrency: 1 }
    }
    const outcome = await runFlow(manifest, new Map(), ledger)
    ledger.restore()
    expect(outcome.status).toBe('failed')
    const downstream = ledger.calls.find(
      (call) => call.op === 'runStep' && call.payload.stepKey === 'n2' && call.payload.status === 'skipped'
    )
    expect(downstream, JSON.stringify(ledger.calls)).toBeDefined()
    expect(downstream?.payload.reason).toContain('上游已跳过')
    expect(downstream?.payload.reason).not.toContain('尚未运行')
  })
})

// ---------------------------------------------------------------- P3 并行流

describe('P3 · 并行组合（广播 + 分支隔离 + 扇入）', () => {
  it('一份输入广播两条分支：分支输出各自公开且互不串扰', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(
      parallelManifest(),
      inputMap([['msg', [textValue('并行输入')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('done')
    expect(outcome.outputs?.left).toEqual({ kind: 'text', text: '并行输入' })
    expect(outcome.outputs?.right).toEqual({ kind: 'text', text: '并行输入' })
  })

  it('两分支扇入汇聚节点：两路输出都进入合并文本', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(
      parallelManifest(),
      inputMap([['msg', [textValue('并行输入')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('done')
    const merged = String((outcome.outputs?.merged as { kind: string; text?: string })?.text ?? '')
    expect(merged).toContain('并行输入')
    expect(merged).toContain('$$$')
    // 广播 + 分支 + 扇入 = 3 个内部步骤全部完成
    expect(outcome.stepCount).toBe(3)
  })

  it('显式扇入顺序覆盖节点流边的声明顺序', async () => {
    const manifest = parallelManifest()
    const [first, second] = manifest.graph.edges
    first.order = 2
    second.order = 1
    manifest.graph.nodes.find((node) => node.id === first.from.nodeId)!.text = '左分支'
    manifest.graph.nodes.find((node) => node.id === second.from.nodeId)!.text = '右分支'
    const ledger = installLedger()
    try {
      const outcome = await runFlow(manifest, inputMap([['msg', [textValue('共享')]]]), ledger)
      expect(outcome.status).toBe('done')
      const output = outcome.outputs?.merged
      expect(output?.kind).toBe('text')
      if (output?.kind !== 'text') throw new Error('缺少合并输出')
      expect(output.text.indexOf('右分支')).toBeLessThan(output.text.indexOf('左分支'))
    } finally {
      ledger.restore()
    }
  })

  it('分支文本各自合并外部输入与自身正文（虚拟上游语义）', async () => {
    const manifest = parallelManifest()
    // 给分支节点写上自己的正文：汇聚结果应是「外部输入 + 自身正文」的合并。
    manifest.graph.nodes = manifest.graph.nodes.map((node) =>
      node.id === 'b1' ? { ...node, text: '左分支正文' } : node
    )
    const ledger = installLedger()
    const outcome = await runFlow(manifest, inputMap([['msg', [textValue('外部')]]]), ledger)
    ledger.restore()
    expect(outcome.status).toBe('done')
    expect((outcome.outputs?.left as { text?: string })?.text).toContain('外部')
    expect((outcome.outputs?.left as { text?: string })?.text).toContain('左分支正文')
  })
})

// ------------------------------------------------------- 调度策略与人工等待

describe('调度策略与人工等待', () => {
  it('H01：continue 下失败节点仅认领一次，独立分支仍完成', async () => {
    const manifest = serialManifest()
    manifest.executionPolicy = { onBranchFailure: 'continue', maxConcurrency: 2 }
    manifest.graph.nodes.push(textNode('independent', '独立分支结果'))
    manifest.outputs.push({
      id: 'independent',
      label: '独立分支',
      type: 'text',
      required: false,
      cardinality: 'one',
      source: { nodeId: 'independent', portId: 'out-text' }
    })
    const ledger = installLedger()
    try {
      const outcome = await runFlow(
        manifest,
        inputMap([['payload', [textValue('这不是合法 JSON')]]]),
        ledger
      )
      expect(outcome.status).toBe('failed')
      expect(outcome.failure).toMatchObject({ code: 'NODE_FAILED', nodeId: 'n2' })
      const runningSteps = ledger.calls.filter(
        (call) => call.op === 'runStep' && call.payload.status === 'running'
      )
      expect(runningSteps.filter((call) => call.payload.stepKey === 'n2')).toHaveLength(1)
      const completedSteps = ledger.calls.filter(
        (call) => call.op === 'runStep' && call.payload.status === 'completed'
      )
      expect(completedSteps.map((call) => call.payload.stepKey)).toEqual(
        expect.arrayContaining(['n1', 'independent'])
      )
      expect(finishCall(ledger.calls)).toMatchObject({ status: 'failed', errorCode: 'NODE_FAILED' })
    } finally {
      ledger.restore()
    }
  })

  it.each([
    ['h1', 'h2'],
    ['h2', 'h1']
  ] as const)('H09：maxConcurrency=4 也只有一个未满足人工等待，两种提交顺序均完成', async (first, second) => {
    const manifest = twoHumanManifest(first)
    const ledger = installLedger()
    const runId = `human-run-${first}`
    const submissions = {
      h1: { kind: 'text' as const, text: '人工一完成' },
      h2: { kind: 'text' as const, text: '人工二完成' }
    }
    try {
      const firstOutcome = await runCompositeIsolated({} as never, 'e2e-project', stubProviders(), {
        manifest,
        inputs: inputMap([]),
        ownRunId: runId,
        headless: true
      })
      expect(firstOutcome).toMatchObject({ status: 'waiting', waitingStepKey: first })
      expect(
        ledger.calls.filter((call) => call.op === 'runWait').map((call) => call.payload.stepKey)
      ).toEqual([first])

      const secondOutcome = await runCompositeIsolated({} as never, 'e2e-project', stubProviders(), {
        manifest,
        inputs: inputMap([]),
        resumeRunId: runId,
        humanSubmissions: { [first]: submissions[first] },
        headless: true
      })
      expect(secondOutcome).toMatchObject({ status: 'waiting', waitingStepKey: second })
      expect(
        ledger.calls.filter((call) => call.op === 'runWait').map((call) => call.payload.stepKey)
      ).toEqual([first, second])

      const checkpoint = ledger.calls.find(
        (call) => call.op === 'runStepOutput' && call.payload.nodeId === first
      )
      if (!checkpoint) throw new Error('第一个人工任务缺少续跑 checkpoint')
      const nodeResult = checkpoint.payload.nodeResult
      const humanTask = checkpoint.payload.humanTask
      if ((nodeResult !== null && typeof nodeResult !== 'string') || typeof humanTask !== 'string')
        throw new Error('第一个人工任务 checkpoint 内容不完整')

      const finalOutcome = await runCompositeIsolated({} as never, 'e2e-project', stubProviders(), {
        manifest,
        inputs: inputMap([]),
        resumeRunId: runId,
        humanSubmissions: submissions,
        completedSteps: [first],
        stepOutputs: {
          [first]: {
            nodeResult,
            ...(typeof checkpoint.payload.nodeExtra === 'string'
              ? { nodeExtra: checkpoint.payload.nodeExtra }
              : {}),
            humanTask,
            nodeRun: checkpoint.payload.nodeRun
          }
        },
        headless: true
      })
      expect(finalOutcome.reason).toBeUndefined()
      expect(finalOutcome.failure).toBeUndefined()
      expect(finalOutcome).toMatchObject({ status: 'done' })
      expect(finalOutcome.outputs).toEqual({ h1: submissions.h1, h2: submissions.h2 })
      expect(
        ledger.calls.filter((call) => call.op === 'runWait').map((call) => call.payload.stepKey)
      ).toEqual([first, second])
      const runningSteps = ledger.calls.filter(
        (call) => call.op === 'runStep' && call.payload.status === 'running'
      )
      expect(runningSteps.filter((call) => call.payload.stepKey === first)).toHaveLength(1)
      expect(runningSteps.filter((call) => call.payload.stepKey === second)).toHaveLength(1)
    } finally {
      ledger.restore()
    }
  })
})

// ---------------------------------------------------------------- P4 嵌套子流

describe('P4 · 子流即节点（封装后可被其他流调用）', () => {
  it('引用形态：外层流内嵌 echo-flow@1.0，输入输出端到端贯通', async () => {
    const ledger = installLedger()
    const inner = echoManifest()
    const hash = await compositeContentHash(inner)
    ledger.publish(inner, hash)
    const outcome = await runFlow(
      nestedOuterManifest({ capabilityId: 'e2e-echo', version: '1.0', contentHash: hash }),
      inputMap([['msg', [textValue('穿过两层')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('done')
    expect(outcome.outputs?.final).toEqual({ kind: 'text', text: '穿过两层' })
    // 子流解析发生过一次（外层构建期）
    expect(ledger.calls.some((call) => call.op === 'versionGet')).toBe(true)
  })

  it('内嵌形态：config 直接携带 manifest，不经发布仓库即可运行', async () => {
    const ledger = installLedger()
    const outer = nestedOuterManifest({
      capabilityId: 'unused',
      version: '1.0',
      contentHash: '0'.repeat(64)
    })
    const withInline = {
      ...outer,
      graph: {
        ...outer.graph,
        nodes: outer.graph.nodes.map((node) =>
          node.id === 'c1'
            ? { ...node, config: JSON.stringify({ manifest: echoManifest() }) }
            : node
        )
      }
    }
    const outcome = await runFlow(
      withInline,
      inputMap([['msg', [textValue('内嵌 manifest')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('done')
    expect(outcome.outputs?.final).toMatchObject({ text: '内嵌 manifest' })
  })

  it('引用无法解析 → COMPOSITE_REF_NOT_RESOLVED 显式失败', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(
      nestedOuterManifest({
        capabilityId: 'missing-flow',
        version: '1.0',
        contentHash: '0'.repeat(64)
      }),
      inputMap([['msg', [textValue('任意')]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('failed')
    expect(outcome.failure?.code).toBe('COMPOSITE_REF_NOT_RESOLVED')
    expect(outcome.reason).toContain('missing-flow@1.0')
  })

  it.each(['fixed-version', 'inline'] as const)(
    'H10：三层旧 %s 快照没有人工门传播标记也在运行前明确拒绝',
    async (mode) => {
      const ledger = installLedger()
      const leaf = echoManifest()
      leaf.capabilityId = 'e2e-legacy-human-leaf'
      // 旧叶节点只有直接 graph 事实，没有 executionPolicy.requiresManualGate 传播标记。
      leaf.graph.nodes = [humanTaskNode('n1')]
      const hashLeaf = await compositeContentHash(leaf)
      ledger.publish(leaf, hashLeaf)
      const mid = nestedOuterManifest(
        {
          capabilityId: leaf.capabilityId,
          version: leaf.version,
          contentHash: hashLeaf,
          ...(mode === 'inline' ? { manifest: leaf } : {})
        },
        { capabilityId: 'e2e-legacy-human-mid' }
      )
      const hashMid = await compositeContentHash(mid)
      ledger.publish(mid, hashMid)
      const top = nestedOuterManifest(
        {
          capabilityId: mid.capabilityId,
          version: mid.version,
          contentHash: hashMid,
          ...(mode === 'inline' ? { manifest: mid } : {})
        },
        { capabilityId: 'e2e-legacy-human-top' }
      )
      try {
        const outcome = await runFlow(top, inputMap([['msg', [textValue('三层旧快照')]]]), ledger)
        expect(outcome.status).toBe('failed')
        expect(outcome.failure).toMatchObject({
          code: 'NESTED_MANUAL_GATE_UNSUPPORTED',
          phase: 'input',
          nodeId: 'c1'
        })
        expect(outcome.reason).toContain('e2e-legacy-human-leaf@1.0')
        expect(outcome.reason).toContain('暂不支持嵌套')
        expect(ledger.calls.filter((call) => call.op === 'runStep')).toHaveLength(0)
        expect(finishCall(ledger.calls)).toMatchObject({
          status: 'failed',
          errorCode: 'NESTED_MANUAL_GATE_UNSUPPORTED'
        })
      } finally {
        ledger.restore()
      }
    }
  )

  it('三层嵌套：A→B→C 逐层贯通，输出仍按公开端口稳定投影', async () => {
    const ledger = installLedger(1)
    const inner = echoManifest()
    const hashInner = await compositeContentHash(inner)
    ledger.publish(inner, hashInner)
    // 中层：收 msg → 子流 echo → 公开输出端口 out-mid
    const mid: CompositeManifest = {
      ...nestedOuterManifest(
        { capabilityId: 'e2e-echo', version: '1.0', contentHash: hashInner },
        { capabilityId: 'e2e-mid', childOutputPort: 'out-echo' }
      ),
      outputs: [
        {
          id: 'mid',
          label: '中层输出',
          type: 'text',
          required: true,
          cardinality: 'one',
          source: { nodeId: 'c1', portId: 'out-echo' }
        }
      ]
    }
    const hashMid = await compositeContentHash(mid)
    ledger.publish(mid, hashMid)
    // 外层引用中层：输出端口是中层的公开端口 out-mid
    const outer = nestedOuterManifest(
      { capabilityId: 'e2e-mid', version: '1.0', contentHash: hashMid },
      { capabilityId: 'e2e-top', childOutputPort: 'out-mid' }
    )
    const original = useResourceQueue.getState().limits.local
    setResourceLimit('local', 1)
    try {
      const outcome = await runFlow(outer, inputMap([['msg', [textValue('三层穿透')]]]), ledger)
      expect(outcome.status).toBe('done')
      expect(outcome.outputs?.final).toEqual({ kind: 'text', text: '三层穿透' })
      expect(ledger.calls.filter(({ op }) => op === 'versionGet')).toHaveLength(2)
      expect(useResourceQueue.getState().tasks).toHaveLength(0)
    } finally {
      ledger.restore()
      setResourceLimit('local', original)
    }
  })

  it.each(['missing', 'wrong-content'] as const)(
    '缺失或损坏的孙流（%s）在独立分支开始前结束整个运行',
    async (mode) => {
      const ledger = installLedger()
      try {
        const grandchild = echoManifest()
        const hash = await compositeContentHash(grandchild)
        if (mode === 'wrong-content') {
          // 读取源携带原摘要，但正文已改变；不能仅比较返回的两个摘要字段。
          ledger.publish({ ...grandchild, name: '不同快照' }, hash)
        }
        const child = nestedOuterManifest({ ...grandchild, contentHash: hash }, {
          capabilityId: 'e2e-middle'
        })
        const childHash = await compositeContentHash(child)
        ledger.publish(child, childHash)
        const root = nestedOuterManifest({ ...child, contentHash: childHash }, {
          capabilityId: 'e2e-top', childOutputPort: 'out-final'
        })
        root.executionPolicy = { maxConcurrency: 4 }
        root.graph.nodes.unshift(textNode('independent', '不应执行'))
        const result = await runFlow(root, inputMap([['msg', [textValue('闭包预检')]]]), ledger)
        expect(result).toMatchObject({
          status: 'failed', stepCount: 0,
          failure: { code: 'COMPOSITE_REF_NOT_RESOLVED', phase: 'input', nodeId: 'c1' }
        })
        expect(ledger.calls.filter(({ op }) => op === 'runStep')).toHaveLength(0)
        expect(finishCall(ledger.calls)).toMatchObject({
          status: 'failed', errorCode: 'COMPOSITE_REF_NOT_RESOLVED', failureNodeId: 'c1'
        })
      } finally {
        ledger.restore()
      }
    }
  )

  it.each([[5, 40], [25, 200]])(
    '历史超预算节点流 %i 个子实例，额度 %i，0 内部步骤',
    async (repeats, limit) => {
      const ledger = installLedger()
      try {
        const child = echoManifest()
        child.graph.nodes.push(...Array.from({ length: 7 }, (_, i) => textNode('extra-' + i, '样例')))
        const hash = await compositeContentHash(child)
        ledger.publish(child, hash)
        const root = nestedOuterManifest({ ...child, contentHash: hash })
        root.executionPolicy = { maxExpandedNodes: limit, maxConcurrency: 4 }
        const prototype = root.graph.nodes[0]
        for (let i = 2; i <= repeats; i++) {
          const id = 'c' + i
          root.graph.nodes.push({ ...prototype, id })
          root.inputs[0].targets.push({ nodeId: id, portId: 'in-msg' })
        }
        const result = await runFlow(root, inputMap([['msg', [textValue('旧发布快照')]]]), ledger)
        expect(result).toMatchObject({
          status: 'failed', stepCount: 0,
          failure: { code: 'EXPANSION_BUDGET_EXCEEDED', phase: 'runtime' }
        })
        expect(ledger.calls.filter(({ op }) => op === 'runStep')).toHaveLength(0)
        expect(ledger.calls.filter(({ op }) => op === 'versionGet')).toHaveLength(1)
      } finally {
        ledger.restore()
      }
    }
  )

  it('两个子流互相引用成环 → 运行期 RECURSIVE_COMPOSITE 守卫拒绝', async () => {
    const ledger = installLedger()
    // A、B 均以发布引用形态互相引用（ref 不带 contentHash，规避哈希循环定义）；
    // 环在运行期由预算守卫发现并拒绝，而不是无限递归。
    const flowA = nestedOuterManifest(
      { capabilityId: 'e2e-cycle-b', version: '1.0' },
      { capabilityId: 'e2e-cycle-a' }
    )
    const flowB = nestedOuterManifest(
      { capabilityId: 'e2e-cycle-a', version: '1.0' },
      { capabilityId: 'e2e-cycle-b' }
    )
    ledger.publish(flowA, await compositeContentHash(flowA))
    ledger.publish(flowB, await compositeContentHash(flowB))
    const outcome = await runFlow(flowA, inputMap([['msg', [textValue('成环')]]]), ledger)
    ledger.restore()
    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('递归')
  })
})

// ------------------------------------------------------- 历史运行语义兼容

describe('历史 runtimeVersion=1 兼容', () => {
  it('旧内嵌媒体流 headless 成功也落 outputSummary/outputValues，GUI 返回结构不变', async () => {
    const legacy: CompositeManifest = {
      schemaVersion: 1,
      capabilityId: 'e2e-legacy-headless-media',
      version: '1.0',
      name: '旧版固定图片',
      inputs: [],
      outputs: [
        {
          id: 'picture',
          label: '图片',
          type: 'image',
          required: true,
          cardinality: 'one',
          source: { nodeId: 'n1', portId: 'out-image' }
        }
      ],
      graph: {
        nodes: [
          {
            id: 'n1',
            nodeType: 'image',
            contractVersion: 3,
            title: '旧图片',
            dx: 0,
            dy: 0,
            w: 340,
            h: 300,
            mediaRefs: [
              {
                mediaId: 'legacy-media',
                mediaPath: 'projects/legacy.png',
                mime: 'image/png'
              }
            ],
            ports: [
              {
                id: 'out-image',
                name: '图片',
                dir: 'out',
                type: 'image',
                required: true,
                cardinality: 'one'
              }
            ]
          }
        ],
        edges: []
      },
      dependencies: [{ kind: 'node', id: 'image', contractVersion: 3 }]
    }
    const ledger = installLedger()
    try {
      const outcome = await runFlow(legacy, inputMap([]), ledger)
      expect(outcome).toMatchObject({
        status: 'done',
        media: {
          mediaId: 'legacy-media',
          mediaPath: 'projects/legacy.png',
          mime: 'image/png'
        }
      })
      // 不把 outputs 新增到旧 GUI 返回结构，避免额外触发旧实例的产物物化分支。
      expect(outcome.outputs).toBeUndefined()
      expect(finishCall(ledger.calls)).toMatchObject({
        status: 'completed',
        outputPorts: [{ portId: 'out-picture', kind: 'image' }],
        outputValues: {
          picture: {
            kind: 'image',
            mediaId: 'legacy-media',
            mediaPath: 'projects/legacy.png',
            mime: 'image/png'
          }
        }
      })
    } finally {
      ledger.restore()
    }
  })
})

// ---------------------------------------------------------------- P5 稳定性

describe('P5 · 输入输出稳定性（封装单元的函数语义）', () => {
  it('同一流 + 相同输入重复运行三次：输出逐字节一致', async () => {
    const manifest = serialManifest()
    const inputs = inputMap([['payload', [textValue('{"stable":true,"round":1}')]]])
    const snapshots: string[] = []
    for (let index = 0; index < 3; index++) {
      const ledger = installLedger()
      const outcome = await runFlow(manifest, inputs, ledger)
      ledger.restore()
      expect(outcome.status).toBe('done')
      snapshots.push(JSON.stringify(outcome.outputs))
    }
    expect(new Set(snapshots).size).toBe(1)
    expect(JSON.parse(snapshots[0]!)).toEqual({
      parsed: { kind: 'json', data: { stable: true, round: 1 } }
    })
  })

  it('不同输入 → 不同输出（无上一轮结果残留）', async () => {
    const manifest = serialManifest()
    const ledgerA = installLedger()
    const a = await runFlow(manifest, inputMap([['payload', [textValue('{"round":1}')]]]), ledgerA)
    ledgerA.restore()
    const ledgerB = installLedger()
    const b = await runFlow(manifest, inputMap([['payload', [textValue('{"round":2}')]]]), ledgerB)
    ledgerB.restore()
    expect(a.outputs?.parsed).toEqual({ kind: 'json', data: { round: 1 } })
    expect(b.outputs?.parsed).toEqual({ kind: 'json', data: { round: 2 } })
  })

  it('并行流重复运行同样稳定（广播 + 扇入全链确定性）', async () => {
    const manifest = parallelManifest()
    const inputs = inputMap([['msg', [textValue('稳定输入')]]])
    const snapshots: string[] = []
    for (let index = 0; index < 3; index++) {
      const ledger = installLedger()
      const outcome = await runFlow(manifest, inputs, ledger)
      ledger.restore()
      expect(outcome.status).toBe('done')
      snapshots.push(JSON.stringify(outcome.outputs))
    }
    expect(new Set(snapshots).size).toBe(1)
  })

  it('输入类型不符 → INPUT_TYPE_UNSUPPORTED（规范边界先于执行拒绝）', async () => {
    const ledger = installLedger()
    const outcome = await runFlow(
      serialManifest(),
      inputMap([['payload', [jsonValue({ a: 1 })]]]),
      ledger
    )
    ledger.restore()
    expect(outcome.status).toBe('failed')
    expect(outcome.failure?.code).toBe('INPUT_TYPE_UNSUPPORTED')
    expect(outcome.failure?.phase).toBe('input')
  })
})

describe('隔离节点流拓扑复用', () => {
  it('并发扇入与 JSON 正文写回仅派生一张图，按步确认真实台账，不跨调用复用', async () => {
    const derive = vi.spyOn(canvasGraph, 'deriveGraph')
    const compile = vi.spyOn(topology, 'compileIterationGraph')
    const ledger = installLedger()
    try {
      const parallel = parallelManifest()
      parallel.executionPolicy = { maxConcurrency: 2 }
      parallel.graph.edges[0].order = 2
      parallel.graph.edges[1].order = 1
      parallel.graph.nodes[0].text = '左'
      parallel.graph.nodes[1].text = '右'
      const serial = serialManifest()
      serial.graph.nodes.push(jsonNode('n3'))
      serial.graph.edges.push({
        from: { nodeId: 'n2', portId: 'out-json' },
        to: { nodeId: 'n3', portId: 'in-json' }
      })
      serial.outputs[0].source.nodeId = 'n3'
      const [p, s] = await Promise.all([
        runFlow(parallel, inputMap([['msg', [textValue('共享')]]]), ledger),
        runFlow(serial, inputMap([['payload', [textValue('{"V":2}')]]]), ledger)
      ])
      expect(p.outputs?.merged).toEqual(textValue(['共享', '右', '共享', '左'].join('\n$$$\n')))
      expect(s.outputs?.parsed).toEqual(jsonValue({ V: 2 }))
      expect(derive).toHaveBeenCalledTimes(2)
      expect(compile).toHaveBeenCalledTimes(2)
      expect(p.runId).not.toBe(s.runId)
      for (const run of [p, s]) {
        expect(run.status).toBe('done')
        const calls = ledger.calls.filter((entry) => entry.payload.runId === run.runId)
        expect(calls.filter((entry) => entry.op === 'runStepOutput')).toHaveLength(3)
        expect(calls.filter((entry) => entry.op === 'runStep')).toHaveLength(6)
        expect(calls.filter((entry) => entry.op === 'runFinish')).toHaveLength(1)
        const attempts = calls.map((entry) => entry.payload.attemptId).filter(Boolean)
        expect(new Set(attempts).size).toBe(1)
      }
    } finally {
      ledger.restore()
      derive.mockRestore()
      compile.mockRestore()
    }
  })
})
