// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest'
import type { Editor } from 'tldraw'
import { planGraphPatch } from '@renderer/canvas/graph-patch'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { nodeContract } from '../src/shared/agent-access/node-contracts'
import { NODE_CATALOG_OUTPUTS } from '../src/shared/agent-access/ops/node-catalog'
import { DEFAULT_IMAGE_CROP_CONFIG, parseImageCropConfig } from '../src/shared/image-crop'
import { parseSilenceTrimConfig } from '../src/shared/silence-trim'
import { parseVideoDepthConfig, parseVideoClayConfig } from '../src/shared/video-conversion'
import { parseVoiceDesignConfig } from '../src/shared/voice-design'
import { parseTtsConfig } from '../src/shared/tts'
import { parseIterate } from '../src/shared/engine/executors/iterate'
import { parseProcessor } from '../src/shared/engine/executors/processor'
import { parseAsrSubtitleConfig } from '../src/shared/engine/executors/asrSubtitle'
import { parseStructuredDataConfig } from '../src/shared/structured-data'
import { readWebsiteLink } from '../src/shared/website-link'
import type { ActiveNodeTypeId } from '../src/shared/types'

type Config = Record<string, unknown>
type Case = [ActiveNodeTypeId, (config: string) => unknown, Config, Config, string]
const cases: Case[] = [
  [
    'image-crop',
    parseImageCropConfig,
    { mode: 'quad', points: DEFAULT_IMAGE_CROP_CONFIG.points },
    { points: [] },
    'points'
  ],
  [
    'website',
    readWebsiteLink,
    { name: '示例', url: 'https://example.org/' },
    { url: 'ftp://example.org/' },
    'url'
  ],
  [
    'video-depth',
    parseVideoDepthConfig,
    { maxResolution: 1024, nearColor: 'black' },
    { maxResolution: 720 },
    'maxResolution'
  ],
  [
    'video-clay',
    parseVideoClayConfig,
    { version: 2, preset: 'studio', fieldOfView: 90 },
    { fieldOfView: 91 },
    'fieldOfView'
  ],
  [
    'silence-trim',
    parseSilenceTrimConfig,
    { engine: 'vad', minGapMs: 0, vadThreshold: 0.95 },
    { vadThreshold: 0.96 },
    'vadThreshold'
  ],
  [
    'asr-subtitle',
    parseAsrSubtitleConfig,
    { backend: 'local', language: 'yue', maxDurationMs: 15000 },
    { maxDurationMs: 999 },
    'maxDurationMs'
  ],
  [
    'voice-design',
    parseVoiceDesignConfig,
    { previewText: '试听', aigcWatermark: true },
    { previewText: 'a'.repeat(501) },
    'previewText'
  ],
  [
    'tts',
    parseTtsConfig,
    { voiceId: 'Example-01', accuracy: 1, textValidation: '' },
    { voiceId: 'short' },
    'voiceId'
  ],
  [
    'processor',
    parseProcessor,
    { valueType: 'object', operation: 'pick', path: 'shot.id' },
    { operation: 'puck' },
    'operation'
  ],
  [
    'structured',
    parseStructuredDataConfig,
    { schema: { id: 'list.items', version: 1 } },
    { schema: { id: 'list.items', version: 2 } },
    'schema'
  ],
  [
    'iterate',
    parseIterate,
    { onFailure: 'skip', runMode: 'changed', concurrency: 4 },
    { concurrency: 5 },
    'concurrency'
  ]
]

beforeAll(registerAllNodeTypes)
function canvas() {
  const shapes: { id: string; props: { config: string } }[] = []
  const editor = {
    getCurrentPageShapes: () => shapes,
    getBindingsFromShape: () => [],
    getShape: (id: string) => shapes.find((s) => s.id === id),
    createShape: (shape: (typeof shapes)[number]) => shapes.push(shape),
    markHistoryStoppingPoint: () => undefined,
    run: (fn: () => void) => fn()
  } as unknown as Editor
  return { editor, shapes }
}

describe('config discovery and canvas writes use the same node options', () => {
  it.each(cases)(
    '%s: advertised write survives the actual parser; bad update rejects the entire batch',
    (type, parse, good, bad, field) => {
      const d = nodeContract(type)
      const wire = JSON.parse(JSON.stringify(d))
      expect(wire.configContract).toEqual(d!.configContract)
      expect(NODE_CATALOG_OUTPUTS['node.type.get'].safeParse(wire).success).toBe(true)
      const c = d!.configContract!
      expect(c.coverage).toBe('listed-fields')
      expect(Object.keys(c.schema.properties as Config)).toEqual(
        expect.arrayContaining(Object.keys(good))
      )
      // Same defaults as a new GUI node (clay is created at v2; legacy unversioned clay remains v1).
      if (Object.keys(c.defaults).length)
        expect(parse(d!.initialConfig || '{}')).toMatchObject(c.defaults)
      const { editor, shapes } = canvas()
      const create = {
        action: 'node.create' as const,
        ref: 'new',
        nodeType: type,
        x: 0,
        y: 0,
        config: good
      }
      const invalid = planGraphPatch(
        editor,
        [create, { action: 'node.update', nodeId: 'new', config: bad }],
        []
      )
      expect(invalid).toMatchObject({
        ok: false,
        issue: { index: 1, code: 'CONFIG_INVALID', detail: expect.stringContaining(field) }
      })
      expect(shapes).toHaveLength(0)
      const valid = planGraphPatch(editor, [create], [])
      expect(valid).toMatchObject({ ok: true })
      if (!valid.ok) return
      valid.plan.apply(editor)
      expect(shapes).toHaveLength(1)
      expect(parse(shapes[0].props.config)).toMatchObject(good)
    }
  )
  it('checks only changed crop fields, using effective geometry when activating quad mode', () => {
    const { editor } = canvas()
    const rect = { x: 0.5, y: 0, width: 0.8, height: 1 }
    const points = Array.from({ length: 4 }, () => ({ x: 0.2, y: 0.3 }))
    const create = {
      action: 'node.create' as const,
      ref: 'new',
      nodeType: 'image-crop' as const,
      x: 0,
      y: 0
    }
    expect(planGraphPatch(editor, [{ ...create, config: { rect } }], [])).toMatchObject({
      ok: false,
      issue: { code: 'CONFIG_INVALID' }
    })
    expect(
      planGraphPatch(
        editor,
        [
          { ...create, config: { mode: 'rect', points } },
          { action: 'node.update', nodeId: 'new', config: { mode: 'quad' } }
        ],
        []
      )
    ).toMatchObject({ ok: false, issue: { index: 1, detail: expect.stringContaining('points') } })
    expect(
      planGraphPatch(
        editor,
        [
          { ...create, config: { mode: 'rect', points } },
          {
            action: 'node.update',
            nodeId: 'new',
            config: { mode: 'quad', points: null, oldExtension: true }
          }
        ],
        []
      )
    ).toMatchObject({ ok: true })
    const c = nodeContract('image-crop')!.configContract!
    expect(c.schema.properties).toMatchObject({
      rect: { default: DEFAULT_IMAGE_CROP_CONFIG.rect },
      points: { default: DEFAULT_IMAGE_CROP_CONFIG.points }
    })
  })
  it('rejects an effective legacy clone model / language pair rather than dropping the language silently', () => {
    const { editor } = canvas()
    const create = {
      action: 'node.create' as const,
      ref: 'voice',
      nodeType: 'tts' as const,
      x: 0,
      y: 0,
      config: { modelId: 'speech-01-turbo' }
    }
    expect(
      planGraphPatch(
        editor,
        [create, { action: 'node.update', nodeId: 'voice', config: { languageBoost: 'Tamil' } }],
        []
      )
    ).toMatchObject({
      ok: false,
      issue: { index: 1, detail: expect.stringContaining('languageBoost') }
    })
    expect(
      planGraphPatch(
        editor,
        [
          create,
          {
            action: 'node.update',
            nodeId: 'voice',
            config: { modelId: null, languageBoost: 'Tamil' }
          }
        ],
        []
      )
    ).toMatchObject({ ok: true })
  })
})
