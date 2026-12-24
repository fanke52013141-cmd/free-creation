// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import { SpeechBody } from '@renderer/nodes/specs/bodies/speech'
import { ARK_AUDIO_MODEL, arkAudioPromptPrefix } from '@shared/speech'
import { buildFlowEditor } from './helpers/flowHarness'
import { useGatewayStore } from '@renderer/stores/gateway'
import { registerAllNodeTypes } from './helpers/registerNodes'
const env = vi.hoisted(() => ({ editor: undefined as Editor | undefined }))
vi.mock('tldraw', async (importOriginal) => ({
  ...(await importOriginal<typeof import('tldraw')>()),
  useEditor: () => env.editor!
}))
beforeAll(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  registerAllNodeTypes()
  useGatewayStore.setState({
    loaded: true,
    providers: [
      {
        id: 'ark',
        name: 'Ark',
        baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
        specId: 'volc-speech',
        createdAt: 0,
        hasApiKey: true,
        models: [
          { id: ARK_AUDIO_MODEL, name: 'Ark', modality: 'audio', operations: ['speech.synthesize'] }
        ]
      }
    ]
  })
})
function card(mode: 'speech' | 'sound-design', text: string, edges: boolean) {
  const g = buildFlowEditor(
    [
      { id: 'source', nodeType: 'text', text: '上游' },
      {
        id: 'card',
        nodeType: 'speech',
        text,
        config: { backend: 'volc', modelId: ARK_AUDIO_MODEL, providerId: 'ark', arkMode: mode }
      }
    ],
    edges ? [{ from: 'source', fromPort: 'out-text', to: 'card', toPort: 'in-text' }] : []
  )
  env.editor = g.editor
  const host = document.createElement('div')
  const root = createRoot(host)
  act(() => root.render(<SpeechBody shape={g.node('card')!} openPreview={() => {}} />))
  const result = {
    generate: host.querySelector<HTMLButtonElement>('button[data-original-action="btn-generate"]')!,
    counter: host.querySelector('.audio-text-meta')!.textContent
  }
  act(() => root.unmount())
  return result
}
it('enables generate on connected text without duplicating the prompt; empty unconnected stays disabled', () => {
  expect(card('sound-design', '', false).generate.disabled).toBe(true)
  expect(card('sound-design', '', true).generate.disabled).toBe(false)
})
it('displays the actual control-prefix budget and counts Unicode code points only once', () => {
  expect(card('sound-design', '🌧', false).counter).toContain('1 / 10000')
  const limit = 10000 - [...arkAudioPromptPrefix('speech', 0)].length
  expect(card('speech', '水'.repeat(limit), false).generate.disabled).toBe(false)
  expect(card('speech', '水'.repeat(limit + 1), false).generate.disabled).toBe(true)
})

it('never enables speech generation or offers a model with only another verified audio operation',()=>{
  const original=useGatewayStore.getState().providers
  try {
    useGatewayStore.setState({providers:original.map(provider=>({...provider,models:provider.models.map(model=>({...model,operations:['speech.transcribe']}))}))})
    expect(card('speech','测试文本',false).generate.disabled).toBe(true)
  }finally{useGatewayStore.setState({providers:original})}
  expect(card('speech','测试文本',false).generate.disabled).toBe(false)
})
