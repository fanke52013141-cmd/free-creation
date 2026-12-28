// Verify the exported bridge and actual main-process registration with a controlled
// Electron transport. These are not a substitute for native portable launch tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import { ACCESS_TASK_REPORT } from '../src/shared/agent-access/task-report-channel'
import type { Api } from '../src/preload'
import { liteBridgePolicy } from '../src/shared/lite-bridge-policy'

const st = vi.hoisted(() => ({
  edition: 'image' as 'image' | 'media',
  exposed: new Map<string, Api>(),
  invoke: vi.fn(),
  send: vi.fn(),
  externalReport: vi.fn(),
  received: new Map<string, (...args: any[]) => unknown>(),
  save: vi.fn(),
  pick: vi.fn(),
  importMedia: vi.fn()
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, value: Api) => st.exposed.set(name, value) },
  ipcRenderer: { send: st.send, invoke: st.invoke, on: vi.fn(), off: vi.fn() },
  webUtils: { getPathForFile: () => '/selected' },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => unknown) =>
      st.received.set(channel, handler),
    on: (channel: string, handler: (...args: any[]) => unknown) => st.received.set(channel, handler)
  },
  app: { on: vi.fn(), isPackaged: true },
  nativeImage: {},
  dialog: { showOpenDialog: st.pick },
  safeStorage: {},
  clipboard: {},
  shell: {}
}))
vi.mock('../src/main/agent-access/runs', () => ({ reportExternalRun: st.externalReport }))
vi.mock('@electron-toolkit/preload', () => ({ electronAPI: {} }))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../src/shared/edition', async (orig) => ({
  ...(await orig<typeof import('../src/shared/edition')>()),
  LITE_EDITION: true,
  get LITE_IMAGE_EDITION() {
    return st.edition === 'image'
  },
  get LITE_MEDIA_EDITION() {
    return st.edition === 'media'
  }
}))
vi.mock('../src/main/store/media.repo', async (orig) => ({
  ...(await orig<typeof import('../src/main/store/media.repo')>()),
  importMedia: st.importMedia,
  saveBufferAsset: st.save
}))
const ctx = Object.getOwnPropertyDescriptor(process, 'contextIsolated')
beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  st.received.clear()
  st.exposed.clear()
  st.edition = 'image'
  Object.defineProperty(process, 'contextIsolated', { configurable: true, value: true })
})
afterEach(() => {
  if (ctx) Object.defineProperty(process, 'contextIsolated', ctx)
  else Reflect.deleteProperty(process, 'contextIsolated')
})

describe.each(['image', 'media'] as const)('portable %s', (edition) => {
  beforeEach(() => {
    st.edition = edition
  })
  it('exposes only explicitly enabled operations; real chat and project/asset routes keep their exact channel', async () => {
    await import('../src/preload/index')
    const api = st.exposed.get('api')!
    expect([...st.exposed.keys()]).toEqual(['api'])
    expect(api.getDroppedFilePath({} as File)).toBe('/selected')
    for (const name of [
      'composite',
      'runFlowAgent',
      'manageFlowPiSkillGrant',
      'captureLibraryNodes',
      'dispatchFlowCommand',
      'onLocalAgentDesktopRequest',
      'activateFlowCanvas',
      'replyLocalAgentDesktop',
      'ttsGenerate',
      'convertVideoClay',
      'separateVocals'
    ])
      expect(api).not.toHaveProperty(name)
    expect(api.workspace).not.toHaveProperty('saveTemplate')
    expect(api.gateway).not.toHaveProperty('voiceDesign')
    for (const method of ['exportReceiveCredential', 'listKeyConnections', 'sealKeyPackage', 'previewKeyPackage', 'importKeyPackage'])
      expect(api.gateway).not.toHaveProperty(method)
    await api.listProjects()
    await api.listLibraryFolders()
    await api.piCapabilities({} as never)
    await api.gateway.chatStart({} as never)
    await api.cropImage({} as never)
    expect(st.invoke.mock.calls.map(([channel]) => channel)).toEqual([
      IPC.project.list,
      IPC.library.listFolders,
      IPC.piCapabilities.manage,
      IPC.gateway.chatStart,
      IPC.media.imageCrop
    ])
    expect(typeof api.gateway.qianwenLoginOpen).toBe(edition === 'media' ? 'function' : 'undefined')
    expect(typeof api.gateway.videoSubmit).toBe(edition === 'media' ? 'function' : 'undefined')
    expect(typeof api.composeTimeline).toBe(edition === 'media' ? 'function' : 'undefined')
    // The retained video-clip node supports the “仅音频” output. Its executor
    // calls this internal media transform, NOT a removed standalone node.
    expect(typeof api.extractVideoAudio).toBe(edition === 'media' ? 'function' : 'undefined')
    if (edition === 'media') {
      const input = { projectId: 'p', sourceMediaId: 'video', config: {
        version: 2, startMs: 600, endMs: 1800, format: 'wav', sampleRate: 44100
      }} as const
      await api.extractVideoAudio(input)
      expect(st.invoke).toHaveBeenLastCalledWith(IPC.media.videoAudio, input)
    }
    expect(typeof api.gateway.speechGenerate).toBe(edition === 'media' ? 'function' : 'undefined')
  })
  it('routes resource favorites from the actual preload to the registered library handler', async () => {
    // One isolated transport, no user database. The persistence suite exercises
    // SQLite separately; native acceptance tests the same action in the app.
    const repo = await import('../src/main/store/library.repo')
    const update = vi.spyOn(repo, 'setResourceFavorite').mockReturnValue(true)
    try {
      const { registerLibraryIpc } = await import('../src/main/ipc/library.ipc')
      registerLibraryIpc()
      await import('../src/preload/index')
      const api = st.exposed.get('api')!
      expect(typeof api.setLibraryResourceFavorite).toBe('function')
      const handler = st.received.get(IPC.library.setFavorite)
      expect(handler).toBeTypeOf('function')
      for (const favorite of [true, false]) {
        const input = { resourceId: 'isolated-fixture', favorite }
        st.invoke.mockImplementationOnce((channel, value) => {
          expect(channel).toBe(IPC.library.setFavorite)
          return handler!({}, value)
        })
        await expect(Promise.resolve(api.setLibraryResourceFavorite(input))).resolves.toEqual({ ok: true, data: favorite })
        expect(update).toHaveBeenLastCalledWith(input.resourceId, favorite)
      }
      expect(handler!({}, { resourceId: '', favorite: true })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      expect(update).toHaveBeenCalledTimes(2)
    } finally {
      update.mockRestore()
    }
  })
  it('does not register unlisted handlers/listeners, including unknown future operations', async () => {
    const { ipcMain } = await import('../src/main/security/license/business-ipc')
    for (const channel of [
      IPC.project.open,
      IPC.media.imageSplit,
      IPC.media.videoClip,
      IPC.media.videoAudio,
      IPC.flowAgents.run,
      IPC.gateway.keys.exportCredential,
      IPC.gateway.keys.importPackage,
      IPC.workspace.saveTemplate,
      IPC.composite.publish,
      'future:command',
      'access:desktop:commit'
    ]) {
      ipcMain.handle(channel, () => 'handled')
      ipcMain.on(channel, () => undefined)
    }
    expect([...st.received.keys()]).toEqual([
      IPC.project.open,
      IPC.media.imageSplit,
      ...(edition === 'media' ? [IPC.media.videoClip, IPC.media.videoAudio] : [])
    ])
  })
  it('tracks active GUI work while ignoring external runs and wrong-frame reports', async () => {
    await import('../src/preload/index')
    const api = st.exposed.get('api')!
    const { registerLocalAgentTaskReports } = await import('../src/main/agent-access/reports')
    const { isGuiRunBusy } = await import('../src/main/agent-access/gui-busy')
    const frame = {}
    const webContents = { mainFrame: frame, once: vi.fn() }
    const sender = { sender: webContents, senderFrame: frame }
    const activeWindow = { webContents }
    registerLocalAgentTaskReports(() => activeWindow as never, false)
    st.send.mockImplementation((channel, raw) => st.received.get(channel)?.(sender, raw))
    api.reportLocalAgentTask({ taskId: 'gui-local:run-1', projectId: 'p', status: 'running' })
    expect(isGuiRunBusy('p')).toBe(true)
    st.received.get(ACCESS_TASK_REPORT)!(
      { ...sender, senderFrame: {} },
      { taskId: 'gui-local:run-1', projectId: 'p', status: 'completed' }
    )
    expect(isGuiRunBusy('p')).toBe(true)
    api.reportLocalAgentTask({ taskId: 'external-run-1', projectId: 'p', status: 'completed' })
    expect(st.externalReport).not.toHaveBeenCalled()
    expect(isGuiRunBusy('p')).toBe(true)
    api.reportLocalAgentTask({ taskId: 'gui-local:run-1', projectId: 'p', status: 'completed' })
    expect(isGuiRunBusy('p')).toBe(false)
  })
  it('never downgrades to a non-isolated renderer', async () => {
    Object.defineProperty(process, 'contextIsolated', { configurable: true, value: false })
    vi.stubGlobal('window', {})
    try {
      await import('../src/preload/index')
      expect(window).not.toHaveProperty('api')
      expect(window).not.toHaveProperty('electron')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
it('image import and file picker reject audio/video *before* saving; document files still reach normal validation', async () => {
  const { registerMediaIpc } = await import('../src/main/ipc/media.ipc')
  registerMediaIpc()
  st.importMedia.mockResolvedValue({ ok: false, reason: 'normal document parser' })
  const paths = ['/demo/not-opened.MP4', '/demo/clip.WAV', '/demo/note.txt']
  const reply = (await st.received.get(IPC.media.import)!({}, { projectId: 'p', paths })) as {
    data: { errors: unknown[] }
  }
  expect(reply.data.errors).toHaveLength(3)
  expect(st.importMedia.mock.calls).toEqual([['p', '/demo/note.txt']])
  st.pick.mockResolvedValue({ cancelled: false, filePaths: [paths[0]] })
  await st.received.get(IPC.media.pick)!({}, 'p')
  const filters = st.pick.mock.calls[0][0].filters as Array<{ extensions: string[] }>
  expect(filters.flatMap((f) => f.extensions)).toContain('png')
  expect(filters.flatMap((f) => f.extensions)).not.toContain('mp4')
  expect(st.importMedia).toHaveBeenCalledTimes(1)
  expect(
    await st.received.get(IPC.media.importBuffer)!(
      {},
      { projectId: 'p', mime: 'video/mp4', data: Uint8Array.of(0) }
    )
  ).toMatchObject({ ok: false, error: { code: 'EDITION_UNSUPPORTED' } })
  expect(st.save).not.toHaveBeenCalled()
})
it('unknown/public method drift fails closed', () => {
  expect(liteBridgePolicy(false).allowsChannel('gateway:new-model')).toBe(false)
  expect(() => liteBridgePolicy(true).expose({})).toThrow('LITE_BRIDGE_METHOD_MISSING')
})

it('media ASR rejects standalone requests and local-model downloads; the allowed route is cloud subtitles from timeline clips only', async () => {
  st.edition = 'media'
  const { registerMediaIpc } = await import('../src/main/ipc/media.ipc')
  registerMediaIpc()
  expect(st.received.has(IPC.media.asrDownloadModel)).toBe(false)
  const transcribe = st.received.get(IPC.media.asrTranscribe)!
  expect(
    await transcribe(
      {},
      {
        projectId: 'p',
        nodeId: 'n',
        sourceMediaId: 'standalone',
        config: { backend: 'volc-flash' }
      }
    )
  ).toMatchObject({ ok: false, error: { code: 'EDITION_UNSUPPORTED' } })
  expect(
    await transcribe(
      {},
      { projectId: 'p', nodeId: 'n', timelineAudioClips: [{}], config: { backend: 'local' } }
    )
  ).toMatchObject({ ok: false, error: { code: 'EDITION_UNSUPPORTED' } })
  expect(
    await transcribe(
      {},
      { projectId: 'p', nodeId: 'n', timelineAudioClips: [{}], config: { backend: 'volc-flash' } }
    )
  ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
})


it('portable video-clip rejects an imported human-voice-separation setting before creating media', async () => {
  st.edition = 'media'
  const { videoClipExecutor } = await import('@shared/engine/executors/videoTransforms')
  const gateway = { clipVideo: vi.fn(), extractVideoAudio: vi.fn(), separateVocals: vi.fn() }
  const ctx = {
    projectId: 'p',
    node: { id: 'clip', type: 'video-clip' },
    shape: { props: { config: JSON.stringify({
      version: 3, startMs: 600, endMs: 1800, keepVideo: false, keepAudio: true,
      audioFormat: 'wav', audioSampleRate: 44100, extractVocals: true, vocalMode: 'fast'
    }) }, meta: {} },
    inputs: new Map([['in-video', [{ value: { kind: 'video', mediaId: 'v', mediaPath: 'projects/p/media/v.mp4', mime: 'video/mp4' } }]]]),
    signal: { cancelled: false },
    gateway, updateResult: vi.fn(), emitArtifact: vi.fn()
  } as unknown as Parameters<typeof videoClipExecutor>[0]
  expect(await videoClipExecutor(ctx)).toEqual({
    status: 'failed', reason: '当前便携版不支持人声分离，请选择保留原音频'
  })
  expect(gateway.clipVideo).not.toHaveBeenCalled()
  expect(gateway.extractVideoAudio).not.toHaveBeenCalled()
  expect(gateway.separateVocals).not.toHaveBeenCalled()
  expect(ctx.updateResult).not.toHaveBeenCalled()
  expect(ctx.emitArtifact).not.toHaveBeenCalled()
})
