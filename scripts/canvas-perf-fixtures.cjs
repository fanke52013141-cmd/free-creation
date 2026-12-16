/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createTLSchema, toRichText } = require('@tldraw/tlschema')

const SCENARIOS = ['sparse', 'dense', 'star', 'agent-flow']
const ANCHOR = 'shape:b0-node-00000'
const REFERENCE = 'shape:b0-node-00001'
const SIZE = { w: 340, h: 300 }
const CAMERA_WINDOW = [
  [305, 145], [725, 145], [305, 515], [725, 515]
]
const TYPES = {
  sparse: ['text', 'image-gen', 'video', 'text', 'chat', 'ai-process'],
  dense: ['text', 'ai-process', 'chat', 'image-gen', 'video', 'text'],
  star: ['text', 'ai-process', 'chat', 'text', 'image-gen', 'video'],
  'agent-flow': ['text', 'agent', 'human-task', 'ai-review', 'ai-process', 'state-machine']
}
const CONFIG = {
  agent: { schemaVersion: 1, role: 'specialist', interactionMode: 'collaborative', skills: [],
    tools: [], allowedNodeIds: [], maxSteps: 12, relations: [] },
  'human-task': { schemaVersion: 1, outputType: 'text', instructions: '核对本轮交付物' },
  'ai-review': { schemaVersion: 1, rulesVersion: 'rules-1', rejectPolicy: 'rework',
    maxReworks: 3, subjectSources: [], gatedNodeIds: [], relations: [] },
  'state-machine': { schemaVersion: 1, initialState: 'draft',
    states: ['draft', 'working', 'reviewing', 'completed', 'stopped'], transitions: [], relations: [] },
  video: { modelKey: '', mode: 'reference', params: {} }
}
const VERSIONS = { text: 3, 'image-gen': 3, video: 7 }
const PAGE = 'page:page'
const index = (n) => 'a1' + n.toString(36).padStart(6, '0') + '1'
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const schema = () => {
  const current = createTLSchema().serialize()
  current.sequences['com.tldraw.shape.node-card'] = 1
  return current
}
function seededRandom(seed) {
  let x = (seed >>> 0) || 0x9e3779b9
  return (max) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % max
  }
}

function createFixture(count, scenario, seed) {
  assert.ok(Number.isSafeInteger(count) && count >= 12 && count <= 10000)
  assert.ok(SCENARIOS.includes(scenario))
  const next = seededRandom(seed)
  const name = `B0 ${scenario} ${count} 夹具`
  const store = {
    'document:document': { id: 'document:document', typeName: 'document', name, gridSize: 10, meta: {} },
    [PAGE]: { id: PAGE, typeName: 'page', name: 'Page 1', index: 'a1', meta: {} }
  }
  const nodes = Array.from({ length: count }, (_, i) => {
    const kind = TYPES[scenario][i % TYPES[scenario].length]
    const id = `shape:b0-node-${String(i).padStart(5, '0')}`
    const text = kind === 'text' ? `验收输入 ${i + 1}：固定种子与视口，检验真实节点拖动。` : ''
    const title = `B0 ${i + 1} · ${kind}`
    const [x, y] = CAMERA_WINDOW[i] ?? [
      100 + ((i - CAMERA_WINDOW.length) % 12) * 430 + next(11),
      975 + Math.floor((i - CAMERA_WINDOW.length) / 12) * 350 + next(11)
    ]
    const config = CONFIG[kind]
    store[id] = {
      id, typeName: 'shape', type: 'node-card', x, y, rotation: 0, index: index(i),
      parentId: PAGE, isLocked: false, opacity: 1, meta: {},
      props: { ...SIZE, nodeType: kind, title, text, config: config ? JSON.stringify(config) : '',
        mediaId: '', mediaPath: '', mediaMime: '', exec: 'idle' }
    }
    return { id, type: kind, contractVersion: VERSIONS[kind] ?? 1, x, y, ...SIZE, title,
      ports: [], params: config ? { config } : {}, content: text ? { kind: 'text', text } : { kind: 'empty' },
      exec: { status: 'idle' }, meta: { source: 'input', createdAt: 0 } }
  })
  const edges = []
  const addEdge = (a, b, fromPort = 'out-text', toPort = 'in-text') => {
    assert.ok(a < b && b < nodes.length, 'fixture edge must point forward')
    const from = nodes[a], to = nodes[b]
    const id = `shape:b0-edge-${edges.length}`
    const x = from.x + from.w, y = from.y + from.h / 2
    store[id] = {
      id, typeName: 'shape', type: 'arrow', x, y, rotation: 0, index: index(count + edges.length),
      parentId: PAGE, isLocked: false, opacity: 1, meta: { fromPort, toPort },
      props: { kind: 'arc', elbowMidPoint: 0.5, dash: 'solid', size: 'm', fill: 'none',
        color: 'blue', labelColor: 'black', bend: 0, start: { x: 0, y: 0 },
        end: { x: to.x - x, y: to.y + to.h / 2 - y }, arrowheadStart: 'none',
        arrowheadEnd: 'arrow', richText: toRichText(''), labelPosition: 0.5, font: 'draw', scale: 1 }
    }
    const bind = (terminal, nodeId, anchor) => {
      const binding = `binding:b0-${edges.length}-${terminal}`
      store[binding] = { typeName: 'binding', type: 'arrow', id: binding, fromId: id, toId: nodeId,
        props: { terminal, normalizedAnchor: { x: anchor, y: 0.5 }, isExact: false,
          isPrecise: true, snap: 'none' }, meta: {} }
    }
    bind('start', from.id, 0.98)
    bind('end', to.id, 0.02)
    edges.push({ id, from: { nodeId: from.id, portId: fromPort }, to: { nodeId: to.id, portId: toPort } })
  }
  if (scenario === 'sparse') {
    for (let i = 0; i + 2 < count; i += 6) {
      addEdge(i, i + 1)
      addEdge(i + 1, i + 2, 'out-image', 'in-images')
    }
  } else if (scenario === 'dense') {
    const sources = []
    for (let i = 0; i < count; i++) {
      // 5 independent valid text inputs; short and medium spans, no duplicate pair.
      for (const jump of [1, 2, 4, 7, 13]) if (sources.length >= jump) addEdge(sources.at(-jump), i)
      if (['text', 'ai-process', 'chat'].includes(nodes[i].type)) sources.push(i)
    }
  } else if (scenario === 'star') {
    for (let i = 1; i < count; i++) addEdge(0, i)
  } else {
    for (let i = 0; i < count; i += 6) {
      const edge = (a, b, from, to) => { if (i + b < count) addEdge(i + a, i + b, from, to) }
      edge(0, 1)
      edge(1, 2)
      edge(1, 3)
      edge(2, 3)
      edge(3, 4, 'out-feedback')
      edge(4, 5, 'out-json', 'in-json')
      if (i > 0 && i + 1 < count) addEdge(i - 2, i + 1)
    }
  }
  const data = { tldrawSnapshot: { schema: schema(), store }, graph: { nodes, edges, groups: [] } }
  return {
    name, data, hash: hash(data), bytes: Buffer.byteLength(JSON.stringify(data)),
    nodeCount: count, edgeCount: edges.length, recordCount: Object.keys(store).length,
    fixedPrefix: CAMERA_WINDOW.map((_, i) => nodes[i].id)
  }
}

module.exports = { SCENARIOS, ANCHOR, REFERENCE, createFixture, hash }
