// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { deriveGraph } from '@renderer/canvas/graph'
import { ensureCanvasSaved } from '@renderer/canvas/flow-asset-actions'
import {
  runPreparedFlowNodeCommand,
  executeFlowCommandGrant
} from '@renderer/engine/flow-command-bridge'
import { useAppStore } from '@renderer/stores/app'
import { useEditorStore } from '@renderer/stores/editor'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { probeMedia } from '../src/main/media/media-probe'
import { composeTimeline, type TimelineComposeClip } from '../src/main/media/timeline-compose'
import {
  cancelMediaJobs,
  mediaScopeKey,
  runWithMediaScope,
  isMediaCancelled,
  MEDIA_TRANSFORM_CANCELLED
} from '../src/main/media/cancellation'
import { segmentWordsToSubtitle } from '../src/shared/subtitle-segmenter'
import { createEmptyTimeline, serializeTimeline } from '../src/shared/timeline'
import type { TimelineComposeInput, AsrTranscribeInput } from '../src/shared/contracts'
import type { ProjectFile } from '../src/shared/types'
import type { FlowCommandGrant, NodeExecuteCommand } from '../src/shared/agent-flow/commands'
import {
  installWindowApi,
  buildFlowEditor,
  approveAllConfirms,
  resetEnginePhase
} from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

vi.mock('@renderer/canvas/flow-asset-actions', async (original) => ({
  ...(await original<typeof import('@renderer/canvas/flow-asset-actions')>()),
  ensureCanvasSaved: vi.fn()
}))

const p = 'flow-local-media-qa'
const id = {
  agent: 'shape:agent',
  audio: 'shape:audio',
  video: 'shape:video',
  second: 'shape:second',
  subtitle: 'shape:subtitle',
  asr: 'shape:asr',
  timeline: 'shape:timeline',
  consumer: 'shape:consumer'
}
const clean: Array<() => void> = []
const srt = segmentWordsToSubtitle([
  { text: 'CUT', start_time: 100, end_time: 220 },
  { text: 'SAFE', start_time: 220, end_time: 380 }
])
const tools =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0

beforeAll(() => registerAllNodeTypes())
afterEach(() => {
  for (const dispose of clean.splice(0).reverse()) dispose()
  useEditorStore.getState().setEditor(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

type FixtureOptions = {
  asr?: 'audio' | 'video' | 'both' | 'none'
  backend?: 'local' | 'volc-flash'
  timeline?: 'auto' | 'manual' | 'missing' | 'bad-subtitle'
  staleAsr?: boolean
  staleTimeline?: boolean
  probeFailure?: boolean
  composeFailure?: boolean
  canvasList?: boolean
  timelineUsesAsr?: boolean
  stopCompose?: boolean
}

function mediaArgs(args: string[], output: string): void {
  const generated = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-y', ...args, output],
    { encoding: 'utf8' }
  )
  expect(generated.status, generated.stderr).toBe(0)
}
function ffProbe(path: string): {
  duration: number
  streams: string[]
  frames: number
  rate: string | undefined
} {
  const result = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,nb_frames,avg_frame_rate',
      '-of',
      'json',
      path
    ],
    { encoding: 'utf8' }
  )
  expect(result.status, result.stderr).toBe(0)
  const data = JSON.parse(result.stdout) as {
    format: { duration: string }
    streams: Array<{ codec_type: string; nb_frames?: string; avg_frame_rate?: string }>
  }
  const video = data.streams.find((stream) => stream.codec_type === 'video')
  return {
    frames: Number(video?.nb_frames),
    rate: video?.avg_frame_rate,
    duration: Number(data.format.duration),
    streams: data.streams.map((stream) => stream.codec_type)
  }
}
function envelope<T>(data: T) {
  return { ok: true as const, data }
}

function fixture(opts: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'canvas-flow-actual-media-'))
  const oldRoot = process.env.CANVAS_DATA_DIR
  process.env.CANVAS_DATA_DIR = root
  const db = new Database(join(root, 'fixture.sqlite'))
  clean.push(() => {
    db.close()
    if (oldRoot === undefined) delete process.env.CANVAS_DATA_DIR
    else process.env.CANVAS_DATA_DIR = oldRoot
    rmSync(root, { recursive: true, force: true })
  })
  db.pragma('foreign_keys=ON')
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    p,
    'Synthetic media'
  )
  const inner = 'projects/' + p + '/media/'
  mkdirSync(join(root, inner), { recursive: true })
  const rel = (name: string): string => inner + name
  const path = (name: string): string => join(root, rel(name))
  const st = db.prepare(
    'INSERT INTO media(id,kind,mime,path,size_bytes,created_at) VALUES (?,?,?,?,?,0)'
  )
  const register = (mediaId: string, kind: 'audio' | 'video', name: string) => {
    const mime = kind === 'audio' ? 'audio/wav' : 'video/mp4'
    st.run(mediaId, kind, mime, rel(name), statSync(path(name)).size)
    return {
      id: mediaId,
      kind,
      mime,
      path: rel(name),
      name,
      sizeBytes: statSync(path(name)).size,
      createdAt: 0
    }
  }
  mediaArgs(
    ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=0.5', '-c:a', 'pcm_s16le'],
    path('source.wav')
  )
  for (const [name, color] of [
    ['source.mp4', 'navy'],
    ['second.mp4', 'green']
  ]) {
    mediaArgs(
      [
        '-f',
        'lavfi',
        '-i',
        `color=c=${color}:s=96x64:r=20:d=0.5`,
        '-i',
        path('source.wav'),
        '-shortest',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac'
      ],
      path(name)
    )
  }
  const audio = register('audio', 'audio', 'source.wav')
  const video = register('video', 'video', 'source.mp4')
  const second = register('second', 'video', 'second.mp4')
  const manual = opts.timeline === 'manual' || opts.timeline === 'missing'
  const timeline = createEmptyTimeline()
  const doc = manual
    ? serializeTimeline({
        ...timeline,
        frameRate: 20,
        clips: [
          {
            id: 'cut',
            trackId: timeline.tracks[0].id,
            kind: 'video',
            mediaId: opts.timeline === 'missing' ? 'not-granted-media' : video.id,
            mediaPath: 'untrusted-document-path',
            name: 'cut',
            startMs: 0,
            durationMs: 400,
            inMs: 30,
            sourceDurationMs: 500,
            volume: 0.8
          }
        ]
      })
    : serializeTimeline({ ...timeline, frameRate: 20 })
  const { editor, node } = buildFlowEditor(
    [
      {
        id: id.agent,
        nodeType: 'agent',
        text: 'Fixture local work',
        config: {
          schemaVersion: 1,
          role: 'specialist',
          interactionMode: 'autonomous',
          skills: [],
          tools: [{ id: 'node.execute', version: '1' }],
          allowedNodeIds: [id.asr, id.timeline, id.consumer],
          maxSteps: 16,
          relations: []
        }
      },
      {
        id: id.audio,
        nodeType: 'audio',
        mediaId: audio.id,
        mediaPath: audio.path,
        mediaMime: audio.mime
      },
      {
        id: id.video,
        nodeType: 'video-asset',
        mediaId: video.id,
        mediaPath: video.path,
        mediaMime: video.mime
      },
      {
        id: id.second,
        nodeType: 'video-asset',
        mediaId: second.id,
        mediaPath: second.path,
        mediaMime: second.mime
      },
      {
        id: id.asr,
        nodeType: 'asr-subtitle',
        config: { backend: opts.backend ?? 'local', language: 'en' }
      },
      {
        id: id.subtitle,
        nodeType: 'json',
        text: JSON.stringify(opts.timeline === 'bad-subtitle' ? { junk: true } : srt)
      },
      {
        id: id.timeline,
        nodeType: 'timeline',
        config: { assembleMode: manual ? 'manual' : 'auto', render: { width: 96, height: 64 } },
        text: doc
      },
      { id: id.consumer, nodeType: 'processor', config: { operation: 'pass' } }
    ],
    [
      ...(opts.asr === 'audio' || opts.asr === 'both'
        ? [{ from: id.audio, fromPort: 'out-audio', to: id.asr, toPort: 'in-audio' }]
        : []),
      ...(opts.asr === 'video' || opts.asr === 'both'
        ? [{ from: id.video, fromPort: 'out-video', to: id.asr, toPort: 'in-video' }]
        : []),
      {
        from: id.video,
        fromPort: 'out-video',
        to: id.timeline,
        toPort: 'in-video',
        connectOrder: 1
      },
      ...(!manual
        ? [
            {
              from: id.second,
              fromPort: 'out-video',
              to: id.timeline,
              toPort: 'in-video',
              connectOrder: 2
            },
            { from: id.audio, fromPort: 'out-audio', to: id.timeline, toPort: 'in-audio' },
            {
              from: opts.timelineUsesAsr ? id.asr : id.subtitle,
              fromPort: opts.timelineUsesAsr ? 'out-subtitle' : 'out-json',
              to: id.timeline,
              toPort: 'in-subtitle'
            }
          ]
        : []),
      ...(opts.canvasList ? [{ from: id.subtitle, fromPort: 'out-json', to: id.timeline, toPort: 'in-items' }] : []),
      { from: id.asr, fromPort: 'out-text', to: id.consumer, toPort: 'in-value' }
    ]
  )

  const readSnapshot = () => ({
    store: Object.fromEntries(editor.getCurrentPageShapes().map((shape) => [shape.id, shape]))
  })
  Object.assign(editor, { store: { getStoreSnapshot: readSnapshot } })
  const meta = { id: p, name: 'media QA', graphVersion: 1, createdAt: 0, updatedAt: 0 }
  const file = (): ProjectFile => ({
    version: 1,
    meta,
    ...deriveGraph(editor),
    tldrawSnapshot: readSnapshot() as ProjectFile['tldrawSnapshot']
  })
  const open = (proj: string) => (proj === p ? file() : null)
  useAppStore.getState().openProject(meta)
  useEditorStore.getState().setEditor(editor)
  resetEnginePhase()
  clean.push(approveAllConfirms())
  vi.mocked(ensureCanvasSaved).mockImplementation(async () => {
    meta.graphVersion++
  })
  const assets = new FlowAssetStore(db, open)
  const ledger = new FlowCommandLedger(db, open)
  const dispatch = <D>(fn: () => D) => {
    try {
      return envelope(fn())
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'FIXTURE'
      return { ok: false as const, error: { code, message: code } }
    }
  }
  const asrRequests: AsrTranscribeInput[] = []
  const composeRequests: TimelineComposeInput[] = []
  const probeRequests: string[] = []
  let stopObserved = false
  const preparedFixture = () =>
    installWindowApi({
      openProject: async (proj: string) => envelope(open(proj)),
      checkFlowCommand: async (input: Parameters<FlowCommandLedger['check']>[0]) =>
        dispatch(() => ledger.check(input)),
      commitFlowCommand: async (input: Parameters<FlowCommandLedger['commit']>[0]) =>
        dispatch(() => {
          if (opts.staleAsr && input.commandId === 'asr') {
            const shape = node(id.asr)!
            const extra = JSON.parse(String(shape.meta.nodeExtra))
            shape.meta.nodeExtra = JSON.stringify({ ...extra, asrRunId: 'previous-run' })
          }
          if (opts.staleTimeline && input.commandId === 'timeline') {
            const shape = node(id.timeline)!
            const existing = JSON.parse(String(shape.meta.nodeResult))
            existing.results.at(-1).runId = 'previous-run'
            shape.meta.nodeResult = JSON.stringify(existing)
          }
          return ledger.commit(input)
        }),
      markFlowCommandUnknown: async (input: Parameters<FlowCommandLedger['unknown']>[0]) =>
        dispatch(() => ledger.unknown(input)),
      abortUnstartedFlowCommand: async (
        input: Parameters<FlowCommandLedger['abortUnstarted']>[0]
      ) => dispatch(() => ledger.abortUnstarted(input)),
      getLocalMediaCapabilities: async () =>
        envelope({ ffmpeg: { available: true }, ffprobe: { available: true } }),
      probeMediaMetadata: async (input: { mediaId: string }) => {
        probeRequests.push(input.mediaId)
        const v = [audio, video, second].find((item) => item.id === input.mediaId)!
        // Use the same stream-based duration probe as the timeline IPC handler.
        const result = await probeMedia(join(root, v.path), 'primary')
        if (!result.ok || (opts.probeFailure && v.id === second.id))
          return { ok: false, error: { code: 'MEDIA_PROBE_FAILED', message: 'fixture blocked' } }
        return envelope(result.meta)
      },
      cancelMediaTransforms: async () => envelope({ cancelled: 0 }),
      asrTranscribe: async (input: AsrTranscribeInput) => {
        asrRequests.push(input)
        const fixed = [audio, video].find((asset) => asset.id === input.sourceMediaId)
        if (!fixed || fixed.kind !== input.kind || input.config.backend !== 'local')
          throw new Error('Source must be an admitted local fixture')
        // This verifies actual WAV/MP4 input, not real speech recognition quality.
        expect(readFileSync(join(root, fixed.path)).byteLength).toBeGreaterThan(500)
        return envelope({
          subtitle: srt,
          text: srt.text,
          backend: 'local',
          chunkCount: 1,
          durationMs: 500
        })
      },
      composeTimeline: async (input: TimelineComposeInput) => {
        composeRequests.push(input)
        if (opts.composeFailure)
          return {
            ok: false,
            error: { code: 'TIMELINE_COMPOSE_FAILED', message: 'fixture blocked' }
          }
        const map = (clip: TimelineComposeInput['clips'][number]): TimelineComposeClip => {
          const media = [audio, video, second].find((item) => item.id === clip.mediaId)
          if (!media || media.kind !== clip.kind)
            throw new Error('Unadmitted media seen by compositor')
          return { ...clip, sourcePath: join(root, media.path) }
        }
        const newName = `composed-${composeRequests.length}.mp4`
        const key = mediaScopeKey(input.projectId, input.nodeId, input.executionId)
        const result = await runWithMediaScope(key, async () => {
          const outcome = await composeTimeline({
            ...input,
            outputPath: path(newName),
            clips: input.clips.map(map),
            audioClips: (input.audioClips ?? []).map(map),
            ...(opts.stopCompose
              ? {
                  onProgress: ({ stage, done }) => {
                    // Let FFmpeg complete one segment, then request cancellation in that
                    // execution's actual media scope before the remaining work.
                    if (stage === 'prepare' && done === 1 && !stopObserved) {
                      cancelMediaJobs(key)
                      stopObserved = true
                    }
                  }
                }
              : {})
          })
          return isMediaCancelled()
            ? { ok: false as const, missingTool: false, reason: MEDIA_TRANSFORM_CANCELLED }
            : outcome
        })
        if (!result.ok)
          return {
            ok: false,
            error: {
              code:
                result.reason === MEDIA_TRANSFORM_CANCELLED
                  ? MEDIA_TRANSFORM_CANCELLED
                  : 'TIMELINE_COMPOSE_FAILED',
              message: result.reason
            }
          }
        return envelope(register(`output-${composeRequests.length}`, 'video', newName))
      }
    })
  clean.push(preparedFixture())
  const published = new Map<string, NodeExecuteCommand['inputs'][number]['assets'][number]>()
  const keyFor = (nodeId: string, portId: string): string => JSON.stringify([nodeId, portId])
  function command(targetNodeId: string, commandId: string): NodeExecuteCommand {
    const saved = file()
    const target = saved.nodes.find((entry) => entry.id === targetNodeId)!
    const traceId = 'fixture',
      spanId = 'media'
    const incoming = saved.edges.filter((edge) => edge.to.nodeId === targetNodeId)
    const refs = new Map<string, NodeExecuteCommand['inputs'][number]['assets']>()
    for (const edge of incoming) {
      const source = keyFor(edge.from.nodeId, edge.from.portId)
      const ref =
        published.get(source) ??
        assets.submit({
          projectId: p,
          nodeId: edge.from.nodeId,
          portId: edge.from.portId,
          submissionId: 'fixture-in:' + edge.from.nodeId + ':' + edge.from.portId,
          expectedGraphVersion: meta.graphVersion,
          traceId,
          spanId
        }).ref
      published.set(source, ref)
      refs.set(edge.to.portId, [...(refs.get(edge.to.portId) ?? []), ref])
    }
    return {
      schemaVersion: 1,
      kind: 'node.execute',
      projectId: p,
      commandId,
      taskId: 'fixture-task',
      agentNodeId: id.agent,
      targetNodeId,
      expectedSemanticRevision: projectSemanticRevision(saved),
      contractVersion: target.contractVersion,
      traceId,
      spanId,
      routedInputEdgeIds: incoming.map((edge) => edge.id),
      inputs: [...refs].map(([targetPortId, assets]) => ({ targetPortId, assets }))
    }
  }
  const run = async (targetNodeId: string, commandId: string) => {
    const prepared = ledger.prepare(command(targetNodeId, commandId))
    if (prepared.state !== 'ready') throw new Error('Expected an authorized first grant')
    const receipt = await runPreparedFlowNodeCommand(editor, p, [], prepared.grant)
    if (receipt.state === 'committed')
      for (const ref of receipt.outputRefs)
        published.set(keyFor(ref.sourceNodeId, ref.sourcePortId), ref)
    return receipt
  }
  return {
    ledger,
    assets,
    command,
    run,
    file,
    node,
    editor,
    root,
    asrRequests,
    composeRequests,
    probeRequests,
    stopped: () => stopObserved,
    db
  }
}

;(tools ? describe : describe.skip)(
  'local media command admission and fixed delivery (true FFmpeg, stub ASR)',
  () => {
    it.each(['audio', 'video'] as const)(
      'ASR freezes both actual ports from one %s source and downstream consumes text',
      async (kind) => {
        const f = fixture({ asr: kind })
        const command = f.command(id.asr, 'asr')
        const receipt = await f.run(id.asr, 'asr')
        expect(receipt.state).toBe('committed')
        expect(f.asrRequests).toHaveLength(1)
        expect(f.asrRequests[0]).toMatchObject({ kind, sourceMediaId: kind })
        expect(receipt.outputRefs.map((ref) => ref.sourcePortId)).toEqual([
          'out-subtitle',
          'out-text'
        ])
        expect(new Set(receipt.outputRefs.map((ref) => ref.versionId)).size).toBe(2)
        expect(f.assets.resolveInputs(p, receipt.outputRefs).map((v) => v.value)).toEqual([
          { kind: 'json', data: srt },
          { kind: 'text', text: srt.text }
        ])
        expect(f.ledger.prepare(command)).toMatchObject({
          state: 'committed',
          receipt: { outputRefs: receipt.outputRefs }
        })
        expect(f.asrRequests).toHaveLength(1)
        const downstream = await f.run(id.consumer, 'sink')
        expect(downstream.state).toBe('committed')
        expect(f.assets.resolveInputs(p, downstream.outputRefs)[0].value).toEqual({
          kind: 'text',
          text: srt.text
        })
      },
      20000
    )

    it.each(['both', 'none'] as const)(
      'rejects %s ASR source at prepare, before recognition',
      (asr) => {
        const f = fixture({ asr })
        expect(() => f.ledger.prepare(f.command(id.asr, 'asr'))).toThrow(
          'FLOW_ASR_SINGLE_SOURCE_REQUIRED'
        )
        expect(f.asrRequests).toEqual([])
      }
    )

    it('does not silently route configured cloud ASR into the local-only flow contract', () => {
      const f = fixture({ asr: 'audio', backend: 'volc-flash' })
      expect(() => f.ledger.prepare(f.command(id.asr, 'asr'))).toThrow('FLOW_TYPE_UNSUPPORTED')
      expect(f.asrRequests).toEqual([])
    })

    it.each(['auto', 'manual'] as const)(
      'composes a %s timeline into a fresh fixed MP4, never mutating its saved document',
      async (timeline) => {
        const f = fixture({ timeline })
        const text = f.node(id.timeline)!.props.text
        const receipt = await f.run(id.timeline, 'timeline')
        expect(receipt.state).toBe('committed')
        expect(f.composeRequests).toHaveLength(1)
        expect(f.composeRequests[0].clips.map((c) => c.mediaId)).toEqual(
          timeline === 'auto' ? ['video', 'second'] : ['video']
        )
        if (timeline === 'auto') expect(f.composeRequests[0].subtitles).toHaveLength(1)
        expect(f.node(id.timeline)!.props.text).toEqual(text)
        expect(receipt.outputRefs.map((ref) => ref.sourcePortId)).toEqual(['out-video'])
        const version = f.assets.resolveInputs(p, receipt.outputRefs)[0].value
        expect(version).toMatchObject({
          kind: 'video',
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
        })
        if (version.kind !== 'video') throw new Error('Expected video')
        const actual = ffProbe(join(f.root, version.mediaPath))
        expect(actual.streams).toEqual(expect.arrayContaining(['video', 'audio']))
        expect(actual.duration).toBeGreaterThan(timeline === 'auto' ? 0.8 : 0.25)
        // A successful command must preserve frame rate and the actual edit length.
        const frames = timeline === 'auto' ? 20 : 8
        expect(actual.rate).toBe('20/1')
        expect(actual.frames).toBe(frames)
        expect(Math.abs(actual.duration - frames / 20)).toBeLessThanOrEqual(1 / 20)
        expect(f.probeRequests).toEqual(timeline === 'auto' ? ['video', 'second', 'audio'] : [])
      },
      20000
    )

    it.each([
      ['missing', 'FLOW_TIMELINE_SOURCE_UNBOUND'],
      ['bad-subtitle', 'FLOW_TIMELINE_SUBTITLE_INVALID']
    ] as const)('rejects %s input before composing or making any output', (timeline, code) => {
      const f = fixture({ timeline })
      expect(() => f.ledger.prepare(f.command(id.timeline, 'timeline'))).toThrow(code)
      expect(f.composeRequests).toEqual([])
    })

    it('matches the physical v3 list schema but never grants that port for a scoped media command', () => {
      const f = fixture({ canvasList: true })
      const target = f.file().nodes.find((node) => node.id === id.timeline)!
      expect(target.contractVersion).toBe(3)
      expect(target.ports.find((port) => port.id === 'in-items')).toMatchObject({
        type: 'json', cardinality: 'one', schema: { id: 'list.items', version: 1 }
      })
      const command = f.command(id.timeline, 'timeline')
      expect(command.inputs.map((entry) => entry.targetPortId)).toContain('in-items')
      expect(() => f.ledger.prepare(command)).toThrow('FLOW_INPUT_MANIFEST_INCOMPLETE')
      expect(f.composeRequests).toEqual([])
      expect(f.assets.list(p, id.timeline, 'out-video')).toEqual([])
    })

    it('renderer refuses a canvas-only input added to either side of a media grant', async () => {
      const f = fixture({ timeline: 'manual' })
      const prepared = f.ledger.prepare(f.command(id.timeline, 'timeline'))
      if (prepared.state !== 'ready') throw new Error('Expected a first media grant')
      for (const side of ['inputs', 'command'] as const) {
        const grant = structuredClone(prepared.grant)
        if (side === 'inputs') grant.inputs[0].targetPortId = 'in-items'
        else grant.command.inputs[0].targetPortId = 'in-items'
        await expect(executeFlowCommandGrant(f.editor, p, [], grant, f.file())).rejects.toThrow(
          'FLOW_INPUT_CONTRACT_INVALID'
        )
      }
      expect(f.composeRequests).toEqual([])
      expect(f.assets.list(p, id.timeline, 'out-video')).toEqual([])
    })

    it('executes ASR subtitle → timeline using the actual immutable subtitle receipt', async () => {
      const f = fixture({ asr: 'video', timeline: 'auto', timelineUsesAsr: true })
      const sentenceReceipt = await f.run(id.asr, 'asr')
      expect(sentenceReceipt.state).toBe('committed')
      const command = f.command(id.timeline, 'timeline')
      const chained = f.assets.resolveInputs(
        p,
        command.inputs.find((input) => input.targetPortId === 'in-subtitle')!.assets
      )
      expect(chained[0].value).toEqual({ kind: 'json', data: srt })
      // AssetStore identifies upstream by its actual ASR output version (never the text port).
      expect(chained[0].ref.sourceNodeId).toBe(id.asr)
      expect(chained[0].ref).toEqual(sentenceReceipt.outputRefs[0])
      const rendered = await f.run(id.timeline, 'timeline')
      expect(rendered.state).toBe('committed')
      expect(f.asrRequests).toHaveLength(1)
      expect(f.composeRequests[0].subtitles).toHaveLength(1)
      expect(rendered.outputRefs).toHaveLength(1)
    }, 20000)

    it.each(['probeFailure', 'composeFailure'] as const)(
      'does not publish, fall back or execute the same command twice after %s',
      async (failure) => {
        const f = fixture({ timeline: 'auto', [failure]: true })
        const command = f.command(id.timeline, 'timeline')
        const original = f.node(id.timeline)!.props.text
        const result = await f.run(id.timeline, 'timeline')
        expect(result.state).not.toBe('committed')
        expect(result.outputRefs).toEqual([])
        expect(f.assets.list(p, id.timeline, 'out-video')).toEqual([])
        expect(f.node(id.timeline)!.props.text).toEqual(original)
        expect(f.ledger.prepare(command)).toMatchObject({ state: result.state })
        expect(f.probeRequests).toEqual(
          failure === 'probeFailure' ? ['video', 'second'] : ['video', 'second', 'audio']
        )
        expect(f.composeRequests).toHaveLength(failure === 'probeFailure' ? 0 : 1)
      },
      20000
    )

    it('after cancellation during actual composition, no output is published and the same command never replays', async () => {
      const f = fixture({ timeline: 'auto', stopCompose: true })
      const command = f.command(id.timeline, 'timeline')
      const cancelled = await f.run(id.timeline, 'timeline')
      expect(f.stopped()).toBe(true)
      expect(cancelled.state).not.toBe('committed')
      expect(cancelled.outputRefs).toEqual([])
      expect(f.assets.list(p, id.timeline, 'out-video')).toEqual([])
      expect(f.ledger.prepare(command)).toMatchObject({ state: cancelled.state })
      expect(f.composeRequests).toHaveLength(1)
    }, 20000)

    it('rolls back the subtitle version when the transcript version cannot be written', async () => {
      const f = fixture({ asr: 'audio' })
      f.db.exec(`CREATE TRIGGER reject_fixture_transcript BEFORE INSERT ON flow_asset_versions
      WHEN NEW.node_id='shape:asr' AND NEW.port_id='out-text'
      BEGIN SELECT RAISE(ABORT, 'synthetic second-output persistence failure'); END`)
      const result = await f.run(id.asr, 'asr')
      expect(result.state).not.toBe('committed')
      expect(result.outputRefs).toEqual([])
      expect(f.assets.list(p, id.asr, 'out-subtitle')).toEqual([])
      expect(f.assets.list(p, id.asr, 'out-text')).toEqual([])
      expect(f.asrRequests).toHaveLength(1)
    })

    it('does not publish former ASR subtitle data as this command’s committed result', async () => {
      const f = fixture({ asr: 'audio', staleAsr: true })
      const result = await f.run(id.asr, 'asr')
      expect(result.state).not.toBe('committed')
      expect(result.outputRefs).toEqual([])
      expect(f.asrRequests).toHaveLength(1)
    })

    it('does not expose an older timeline media item through the new successful run', async () => {
      const f = fixture({ timeline: 'manual', staleTimeline: true })
      const result = await f.run(id.timeline, 'timeline')
      expect(result.state).not.toBe('committed')
      expect(result.outputRefs).toEqual([])
      expect(f.composeRequests).toHaveLength(1)
    }, 20000)

    it('recovers one saved render without re-running the ASR operation', async () => {
      const f = fixture({ asr: 'audio' })
      const lookup = { projectId: p, commandId: 'asr' }
      const first = f.ledger.prepare(f.command(id.asr, 'asr'))
      expect(first.state).toBe('ready')
      const grant = (first as { grant: FlowCommandGrant }).grant
      await executeFlowCommandGrant(f.editor, p, [], grant, f.file())
      await ensureCanvasSaved()
      const received = f.ledger.commit(lookup)
      expect(received.state).toBe('committed')
      expect(received.outputRefs).toHaveLength(2)
      expect(f.ledger.commit(lookup)).toEqual(received)
      expect(f.asrRequests).toHaveLength(1)
    })
  }
)
