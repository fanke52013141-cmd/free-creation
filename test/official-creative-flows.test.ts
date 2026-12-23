// @vitest-environment jsdom
// Real tldraw insertion + shared GUI graph runner. Remote vision/image calls are recorded substitutes.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor, createTLStore, defaultBindingUtils, defaultTools, defaultShapeUtils } from 'tldraw'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { addNodeLibraryEntry } from '@renderer/canvas/node-library'
import { runWorkflow } from '@renderer/engine/executor'
import { getOfficialFlowTemplate } from '@shared/official-flows'
import { creativeFlows } from '@shared/official-flows/creative'
import { agentNodeConfigIssue } from '@shared/agent-access/node-config-fields'
import { validateNodeParams } from '@shared/agent-flow/node-params'
import {
  imageCapabilitiesFor,
  imageGenerationIssues,
  normalizeImageGenerationConfig
} from '@shared/image-capabilities'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  fullModelCatalogApi,
  installWindowApi,
  makeChatGatewayApi,
  modelCatalogApi,
  mediaEnvelopeOk,
  resetEnginePhase,
  runStateOf,
  stubProviders
} from './helpers/flowHarness'

const shapeUtils = [
  ...defaultShapeUtils.filter((u) => u.type !== 'arrow'),
  CarrierArrowUtil,
  NodeCardUtil
]
function editor() {
  return new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: 'select',
    getContainer: () => document.createElement('div')
  })
}
const anchor = {
  mediaId: 'private-user-selected-anchor',
  mediaMime: 'image/png',
  mediaPath: 'media/test-only-anchor.png'
}
const feature = '测试夹具：左肩蓝色背带'
function wire(textOnly = false) {
  const chat = makeChatGatewayApi({ reply: feature }).gateway as {
    chatStart: () => Promise<unknown>
  }
  const chatStart = vi.fn((_request: { messages: { images?: { mediaId: string }[] }[] }) =>
    chat.chatStart()
  )
  let seq = 0
  const imageGenerate = vi.fn(async (_request: { referenceMediaIds: string[]; prompt: string }) => {
    const id = 'output-' + ++seq
    return mediaEnvelopeOk(id, 'media/' + id + '.png', 'image/png')
  })
  const restore = installWindowApi({
    ...(textOnly
      ? modelCatalogApi({
          'image.generate': {
            providerId: 't2i',
            modelId: 'gpt-image-2.6',
            modelKey: 't2i::gpt-image-2.6'
          }
        })
      : fullModelCatalogApi()),
    gateway: { ...chat, chatStart, imageGenerate }
  })
  return { imageGenerate, chatStart, restore }
}
beforeAll(registerAllNodeTypes)
beforeEach(() => {
  resetEnginePhase()
  return approveAllConfirms()
})
describe('官方图片节点流（真实画布插入和运行、隔离模型）', () => {
  for (const flow of creativeFlows) {
    it(
      flow.name + '：每个分支实际发送同一张原图，结果互不串联',
      async () => {
        const ed = editor(),
          api = wire()
        try {
          const template = getOfficialFlowTemplate(flow.id)!
          const inserted = addNodeLibraryEntry(ed, template)
          expect(inserted.skippedEdges).toBe(0)
          const source = inserted.nodeIds[0]
          ed.updateShape({ id: source, type: 'node-card', props: anchor })
          await runWorkflow(ed, 'creative-project', stubProviders())
          for (const id of inserted.nodeIds) {
            const state = runStateOf(ed.getShape<NodeCardShape>(id))
            expect(state.run, JSON.stringify(state)).toBe('success')
          }
          const branches = flow.nodes.filter((n) => n.nodeType === 'image-gen')
          expect(api.imageGenerate).toHaveBeenCalledTimes(branches.length)
          const submitted = api.imageGenerate.mock.calls.map(([v]) => v)
          expect(
            submitted.every(
              (v) => JSON.stringify(v.referenceMediaIds) === JSON.stringify([anchor.mediaId])
            )
          ).toBe(true)
          expect(new Set(submitted.map((v) => v.prompt)).size).toBe(branches.length)
          for (const n of branches)
            expect(submitted.some((r) => r.prompt.includes(n.text!))).toBe(true)
          const vision = flow.nodes.some((n) => n.nodeType === 'ai-process')
          expect(api.chatStart).toHaveBeenCalledTimes(vision ? 1 : 0)
          if (vision) {
            expect(
              api.chatStart.mock.calls[0][0].messages[0].images?.map((i) => i.mediaId)
            ).toEqual([anchor.mediaId])
            expect(submitted[0].prompt).toContain(feature)
          }
        } finally {
          api.restore()
          ed.dispose()
        }
      },
      20000
    )
  }
  it('手动断开输入边后再次运行，参考图分支一张也不生成', async () => {
    const ed = editor(),
      api = wire()
    try {
      const selected = getOfficialFlowTemplate('official-character-turnaround-v1')!
      const { nodeIds } = addNodeLibraryEntry(ed, selected)
      ed.deleteShapes([nodeIds[0]]) // no edges remain: general-purpose image-gen would accept its own text.
      await runWorkflow(ed, 'missing-material-project', stubProviders())
      expect(api.imageGenerate).not.toHaveBeenCalled()
      for (const id of nodeIds.slice(1)) {
        expect(runStateOf(ed.getShape<NodeCardShape>(id)).reason).toMatch(/参考图/)
      }
    } finally {
      api.restore()
      ed.dispose()
    }
  }, 20000)
  it('残留路径不是有效参考图：不能用空 ID 透传到网关再降级', async () => {
    const ed = editor(),
      api = wire()
    try {
      const { nodeIds } = addNodeLibraryEntry(
        ed,
        getOfficialFlowTemplate('official-product-reference-v1')!
      )
      ed.updateShape({ id: nodeIds[0], type: 'node-card', props: { ...anchor, mediaId: '' } })
      await runWorkflow(ed, 'lost-ref-project', stubProviders())
      expect(api.imageGenerate).not.toHaveBeenCalled()
      expect(
        nodeIds.slice(1).map((id) => runStateOf(ed.getShape<NodeCardShape>(id)).run)
      ).not.toContain('success')
    } finally {
      api.restore()
      ed.dispose()
    }
  }, 20000)
  it('真参考图和纯文生图模型不匹配，保留母版，三个视角均不提交', async () => {
    const ed = editor(),
      api = wire(true)
    try {
      const selected = getOfficialFlowTemplate('official-character-turnaround-v1')!
      const { nodeIds } = addNodeLibraryEntry(ed, selected)
      ed.updateShape({ id: nodeIds[0], type: 'node-card', props: anchor })
      await runWorkflow(ed, 'wrong-model-project', [
        {
          ...stubProviders()[1],
          id: 't2i',
          specId: 'image-relay-999',
          baseURL: 'https://api.999555999.com/v1',
          models: [
            {
              id: 'gpt-image-2.6',
              name: 'text only',
              modality: 'image',
              operations: ['image.generate']
            }
          ]
        }
      ])
      expect(api.imageGenerate).not.toHaveBeenCalled()
      expect(ed.getShape<NodeCardShape>(nodeIds[0])?.props.mediaId).toBe(anchor.mediaId)
      for (const id of nodeIds.slice(1))
        expect(runStateOf(ed.getShape<NodeCardShape>(id)).reason).toMatch(/文生图|参考图/)
    } finally {
      api.restore()
      ed.dispose()
    }
  }, 20000)
  it('设置只接受布尔值；切模型和保存仍保留要求，普通文生图仍正常', () => {
    const caps = imageCapabilitiesFor('relay')
    expect(agentNodeConfigIssue('image-gen', { requireReference: 'yes' }, '{}')).toMatch(
      /requireReference/
    )
    expect(validateNodeParams('image-gen', { requireReference: true }).ok).toBe(true)
    expect(validateNodeParams('image-gen', { requireReference: 2 }).ok).toBe(false)
    const saved = normalizeImageGenerationConfig({ requireReference: true }, caps)
    expect(JSON.parse(JSON.stringify(saved)).requireReference).toBe(true)
    expect(imageGenerationIssues(caps, saved, { prompt: 'P', referenceImageCount: 0 })).toEqual([
      expect.stringContaining('先连接')
    ])
    expect(imageGenerationIssues(caps, saved, { prompt: 'P', referenceImageCount: 1 })).toEqual([])
    expect(imageGenerationIssues(caps, {}, { prompt: 'P', referenceImageCount: 0 })).toEqual([])
  })
})
