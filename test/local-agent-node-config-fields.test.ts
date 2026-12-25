import { describe, expect, it } from 'vitest'
import {
  agentNodeConfigContract,
  agentNodeConfigIssue
} from '../src/shared/agent-access/node-config-fields'
import { NODE_CATALOG_OUTPUTS } from '../src/shared/agent-access/ops/node-catalog'
import { nodeContract } from '../src/shared/agent-access/node-contracts'

const cases: [string, Record<string, unknown>, Record<string, unknown>, string][] = [
  ['image-gen', { count: 9 }, { count: 10 }, 'count'],
  ['image-edit', { resolution: '1.5k' }, { resolution: '8k' }, 'resolution'],
  ['image-split', { rows: 8, columns: 8 }, { rows: 8, columns: 9 }, 'columns'],
  [
    'video',
    { mode: 'reference', params: { duration: 5 } },
    { params: { duration: '5' } },
    'params.duration'
  ],
  ['video-frame', { mode: 'last' }, { timeMs: -1 }, 'timeMs'],
  ['video-clip', { quality: 'balanced' }, { keepAudio: 'true' }, 'keepAudio'],
  ['speech', { backend: 'indextts', speed: 1 }, { speed: 0 }, 'speed'],
  ['sound-adjust', { mode: 'rate', rate: 4 }, { rate: 4.01 }, 'rate'],
  ['ai-process', { temperature: 0, mode: 'json' }, { mode: 'xml' }, 'mode']
]
describe('external Agent node configuration contract', () => {
  it.each(cases)('%s exposes its actual preflight field types', (id, good, bad, field) => {
    const contract = nodeContract(id)
    expect(NODE_CATALOG_OUTPUTS['node.type.get'].safeParse(contract).success).toBe(true)
    expect(contract?.configContract?.schema).toMatchObject({ type: 'object' })
    expect(agentNodeConfigIssue(id, good, JSON.stringify(good))).toBeUndefined()
    expect(agentNodeConfigIssue(id, bad, JSON.stringify(bad))).toContain(field)
  })
  it('keeps backwards-compatible fields and explicit removals, including a nested params replacement', () => {
    expect(agentNodeConfigContract('text')).toBeUndefined()
    expect(
      agentNodeConfigIssue('speech', { oldField: 42, speed: null }, '{"oldField":42}')
    ).toBeUndefined()
    expect(agentNodeConfigIssue('video', { params: { durtion: 5 } }, '{}')).toContain('params')
  })
  it('checks the actual merged split size, not only the patch', () => {
    expect(agentNodeConfigIssue('image-split', { columns: 9 }, '{"rows":8,"columns":9}')).toContain(
      '64'
    )
    expect(agentNodeConfigIssue('image-split', { rows: null }, '{"columns":64}')).toContain('64')
  })
})

it('projects the effective Image 2.6 GIF profile, not all portable enum values', () => {
  const agent = nodeContract('image-gen', {
    provider: 'vidu',
    modelId: 'vidu-image-3.2_image_2_6_pro',
    outputFormat: 'gif'
  })
  expect(agent?.modelProfile).toMatchObject({
    source: 'offline-adapter-rules',
    availableOptions: { ratios: ['1:1'], resolutions: ['1k'] }
  })
  expect(NODE_CATALOG_OUTPUTS['node.type.get'].safeParse(agent).success).toBe(true)
  expect(
    nodeContract('video', { provider: 'vidu', modelId: 'not-in-catalog' })?.modelProfile
      ?.availableOptions
  ).toMatchObject({ modes: [] })
})


it('advertises exact relay crop opt-in separately from native ratios', () => {
  const settings = nodeContract('image-gen', { provider: 'image-relay-999', modelId: 'gpt-image-2.5' })
  expect(settings?.modelProfile?.availableOptions).toMatchObject({
    nativeRatios: ['1:1', '4:3'],
    localCropAspectRatioSizes: { '16:9': '1536x1024', '21:9': '1536x1024', '9:16': '1024x1024', '3:4': '1024x1024' },
    localCropRequiresExplicitOptIn: true
  })
  expect(agentNodeConfigIssue('image-gen', { localCropAspectRatio: '16:9' }, '{}')).toBeUndefined()
  expect(agentNodeConfigIssue('image-gen', { localCropAspectRatio: '1:1' }, '{}')).toContain('localCropAspectRatio')
  const generic = nodeContract('image-gen', { provider: 'relay', modelId: 'gpt-image-2.5' })
  expect(generic?.modelProfile?.availableOptions).not.toHaveProperty('localCropAspectRatioSizes')
})
