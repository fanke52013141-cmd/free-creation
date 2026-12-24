// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { complementaryFlows } from '@shared/official-flows/complementary'
import type { OfficialFlowDefinition } from '@shared/official-flows/types'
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
  stubProviders
} from './helpers/flowHarness'
import { runWorkflow } from '@renderer/engine/executor'

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(resetEnginePhase)
const project = 'p-official-story'
const source = '孩子低头看手机。切过肩，让观众看到手机上的天气图标。'
const storyboard = {
  shots: [
    {
      id: 'S01',
      scene: '正面只见手机背壳',
      dialogue: '',
      duration: '3s',
      camera: '正面近景',
      firstFramePrompt: '孩子低头看手机，镜头从正面只见手机背壳',
      assetIds: ['hero']
    },
    {
      id: 'S02',
      scene: '过肩镜头可见屏幕',
      dialogue: '',
      duration: '2s',
      camera: '肩后特写',
      firstFramePrompt: '过肩看到屏幕上的天气图标',
      assetIds: ['phone']
    }
  ]
}

function open(flow: OfficialFlowDefinition, input: string) {
  return buildFlowEditor(
    flow.nodes.map((n, i) => ({ ...n, id: 's' + i, text: i === 0 ? input : n.text })),
    flow.edges.map((e) => ({
      ...e,
      from: 's' + e.fromIdx,
      to: 's' + e.toIdx,
      fromPort: e.fromPort!,
      toPort: e.toPort!
    }))
  )
}
const story = complementaryFlows.find((f) => f.id === 'official-script-storyboard-v1')!
const frames = complementaryFlows.find((f) => f.id === 'official-shot-first-frames-v1')!

it('materializes a real editable storyboard via text model binding and typed JSON data edge; image gateway never used', async () => {
  const { editor, node } = open(story, source)
  const chat = makeChatGatewayApi({ reply: JSON.stringify(storyboard) }).gateway as {
    chatStart: () => unknown
  }
  const messages: unknown[] = []
  const imageGenerate = vi.fn()
  const restore = installWindowApi({
    ...fullModelCatalogApi(),
    gateway: {
      ...chat,
      imageGenerate,
      chatStart: (request: unknown) => {
        messages.push(request)
        return chat.chatStart()
      }
    }
  })
  const undo = approveAllConfirms()
  try {
    expect(await runWorkflow(editor, project, stubProviders())).toBe('completed')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      providerId: 'stub-text',
      modelId: 'm-chat',
      messages: [{ role: 'user', content: source }]
    })
    expect(imageGenerate).not.toHaveBeenCalled()
    expect(runStateOf(node('s2')).run).toBe('success')
    expect(JSON.parse(node('s2')!.props.text).shots).toEqual(storyboard.shots)
  } finally {
    restore()
    undo()
  }
})

it('an installation with image-only credentials does not submit a script to image or text endpoints', async () => {
  const { editor, node } = open(story, source)
  const chatStart = vi.fn(),
    imageGenerate = vi.fn()
  const restore = installWindowApi({
    ...modelCatalogApi({
      'image.generate': {
        providerId: 'stub-image',
        modelId: 'm-image',
        modelKey: 'stub-image::m-image'
      }
    }),
    gateway: { chatStart, imageGenerate }
  })
  const undo = approveAllConfirms()
  try {
    await runWorkflow(
      editor,
      project,
      stubProviders().filter((p) => p.id === 'stub-image')
    )
    expect(chatStart).not.toHaveBeenCalled()
    expect(imageGenerate).not.toHaveBeenCalled()
    expect(runStateOf(node('s1')).run).not.toBe('success')
    expect(node('s2')!.props.text).toBe('')
  } finally {
    restore()
    undo()
  }
})

it('one reference per shot: missing named and unnamed bindings do not dispatch; only repaired shots submit, preserving identity', async () => {
  const input = {
    shots: [...storyboard.shots, { id: 'S03', scene: '阴天的院子', camera: '全景', duration: '3s' }]
  }
  const { editor, node } = open(frames, JSON.stringify(input))
  const image = (id: string) => ({
    id,
    kind: 'image',
    path: 'projects/' + project + '/media/' + id + '.png',
    mime: 'image/png'
  })
  const observed: string[][] = []
  const files = new Set(['hero', 'phone', 'yard'])
  const checked: string[][] = []
  const restore = installWindowApi({
    ...fullModelCatalogApi(),
    listMedia: async () => ({ ok: true, data: [...files].map(image) }),
    checkProjectMediaFiles: async (projectId: string, ids: string[]) => {
      checked.push([...ids])
      return {
        ok: true,
        data: { missingMediaIds: ids.filter((id) => projectId !== project || !files.has(id)) }
      }
    },
    gateway: {
      ...(makeChatGatewayApi().gateway as object),
      imageGenerate: async (r: { referenceMediaIds: string[] }) => {
        observed.push(r.referenceMediaIds)
        const id = 'out-' + observed.length
        files.add(id)
        return mediaEnvelopeOk(id, 'projects/' + project + '/media/' + id + '.png', 'image/png')
      }
    }
  })
  const undo = approveAllConfirms()
  const pin = (id: string) => [{ assetId: id, mediaId: id, role: '图像参考' }]
  const set = (refs: Record<string, ReturnType<typeof pin>>) =>
    editor.updateShape({
      id: node('s0')!.id,
      type: 'node-card',
      meta: { storyboardFrameRefs: refs }
    })
  const run = async () => {
    resetEnginePhase()
    await runWorkflow(editor, project, stubProviders())
    const r = runStateOf(node('s1')).result as {
      items: { source: { itemId: string }; status: string; error?: string; outputs?: object }[]
    }
    expect(r.items).toHaveLength(3)
    return r.items
  }
  try {
    set({ S01: pin('hero') })
    const pending = await run()
    expect(pending.map((i) => i.status)).toEqual(['done', 'failed', 'failed'])
    expect(pending[1].error).toContain('phone')
    expect(pending[2].error).toContain('参考图')
    expect(observed).toEqual([['hero']])
    set({ S01: pin('hero'), S02: pin('phone'), S03: pin('yard') })
    const repaired = await run()
    expect(repaired.map((i) => [i.source.itemId, i.status])).toEqual([
      ['S01', 'reused'],
      ['S02', 'done'],
      ['S03', 'done']
    ])
    expect(observed.map((i) => i.join(',')).sort()).toEqual(['hero', 'phone', 'yard'])
    expect((await run()).every((i) => i.status === 'reused')).toBe(true)
    expect(observed).toHaveLength(3)
    expect(checked.map((ids) => [...ids].sort())).toEqual([['out-1'], ['out-1', 'out-2', 'out-3']])
  } finally {
    restore()
    undo()
  }
})

it.each(complementaryFlows.filter((f) => f.category === 'media').map((f, i) => [i, f] as const))(
  'built-in media graph %s matches the graph in the verified, portable native canvasflow file',
  (i, flow) => {
    const dir = 'docs/examples/short-media-flows'
    const file = readdirSync(dir)
      .filter((n) => n.endsWith('.canvasflow'))
      .sort()[i]
    const graph = JSON.parse(readFileSync(join(dir, file), 'utf8')).graph as {
      nodes: {
        id: string
        type: string
        title: string
        x: number
        y: number
        w: number
        h: number
        params: { config?: string }
      }[]
      edges: { from: { nodeId: string; portId: string }; to: { nodeId: string; portId: string } }[]
    }
    const indices = new Map(graph.nodes.map((n, j) => [n.id, j]))
    expect(
      flow.nodes.map((n) => [n.nodeType, n.title, n.w, n.h, n.config ? JSON.parse(n.config) : null])
    ).toEqual(
      graph.nodes.map((n) => [
        n.type,
        n.title,
        n.w,
        n.h,
        n.params.config ? JSON.parse(n.params.config) : null
      ])
    )
    expect(flow.edges.map((e) => [e.fromIdx, e.fromPort, e.toIdx, e.toPort])).toEqual(
      graph.edges.map((e) => [
        indices.get(e.from.nodeId),
        e.from.portId,
        indices.get(e.to.nodeId),
        e.to.portId
      ])
    )
  }
)
