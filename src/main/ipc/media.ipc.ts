import { LITE_IMAGE_EDITION, LITE_MEDIA_EDITION } from '../../shared/edition'
import { mimeForExtension } from '../../shared/mime'
import { missingProjectImages } from './check-project-images'
import { getDataDir } from '../store/db'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
// 媒体 IPC：拖拽导入 + 系统对话框选择导入（见《技术框架与规范》§10）
import { dialog, clipboard, shell, nativeImage } from 'electron'
import { ipcMain } from '../security/license/business-ipc'
import log from 'electron-log/main'
import { constants as fsConstants } from 'fs'
import { copyFile, lstat, mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, extname, join } from 'path'
import { IPC } from '../../shared/contracts'
import { redactDiagnosticText } from '../../shared/diagnostics'
import type { IpcEnvelope } from '../../shared/contracts'
import type {
  AudioWaveformInput,
  AudioWaveformResult,
  ImageCropTransformInput,
  ImageSplitTransformInput,
  ImportMediaBufferInput,
  TtsGenerateInput,
  VoiceCloneResult,
  VideoAudioTransformInput,
  SoundAdjustTransformInput,
  SilenceTrimTransformInput,
  VideoClipTransformInput,
  VideoFrameTransformInput,
  VideoProbeInput,
  VideoThumbnailsInput,
  VideoThumbnailsResult,
  TimelineComposeInput,
  MediaMetadataProbeInput,
  MediaMetadataProbeResult,
  IndexTtsRuntimeInfo,
  IndexTtsSynthesizeInput,
  VocalSeparateInput
} from '../../shared/contracts'
import type { MediaAsset, MediaImportError, MediaImportResult } from '../../shared/types'
import {
  deleteMedia,
  getMediaAbsPath,
  importMedia,
  listMedia,
  readProjectFileAssetForReuse,
  saveBufferAsset,
  saveFileAsset,
  updateMediaMetadata
} from '../store/media.repo'
import { getDb } from '../store/db'
import { artifactRecipeSchema } from '../../shared/artifact-recipe'
import { saveArtifactRecipe, getArtifactRecipe } from '../store/artifact-recipes.repo'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newSpanId, newTraceId } from '../../shared/observability'
import { transformImageCrop, transformImageSplit } from '../media/image-transform'
import { transformTts } from '../media/tts-transform'
import { runGenerationRequest } from './generation-requests'
import {
  cancelMediaJobs,
  isMediaCancelled,
  MEDIA_TRANSFORM_CANCELLED,
  mediaScopeKey,
  runWithMediaScope
} from '../media/cancellation'
import {
  transformVideoAudio,
  transformSoundAdjust,
  transformVideoClip,
  transformVideoFrame,
  probeVideo,
  separateVocals,
  generateVideoThumbnails,
  generateAudioWaveform,
  getLocalMediaCapabilities
} from '../media/video-transform'
import { transformSilenceTrim } from '../media/silence-trim'
import {
  cancelVideoConversion,
  convertVideoClay,
  convertVideoDepth,
  getVideoEngineStatus,
  installVideoEngine
} from '../media/video-conversion'
import { probeMedia } from '../media/media-probe'
import { composeTimeline } from '../media/timeline-compose'
import { normalizeSubtitleStyle } from '../../shared/subtitle-layout'
import { projectMediaPath, resolveTimelineClips, validTimelineAsrClips, validTimelineInput } from './timeline-input'
import { detectIndexTts, synthesizeWithIndexTts } from '../media/indextts-engine'
import {
  ensureCanvasFontsRegistered,
  importCustomFontFile,
  readFontBufferByKey
} from '../media/font-registry'
import { downloadSenseVoiceModel, getAsrLocalStatus } from '../media/asr-sherpa'
import { runAsrTranscribe } from '../media/asr-service'
import type { AsrTranscribeInput, FontListItem } from '../../shared/contracts'

function ok<T>(data: T): IpcEnvelope<T> {
  return { ok: true, data }
}

function err(code: string, message: string): IpcEnvelope<never> {
  return { ok: false, error: { code, message } }
}

/** 媒体作用域内的取消哨兵：把「已停止」与普通失败区分开，不泄露底层异常文本。 */
const MEDIA_CANCELLED_SIGNAL = Symbol('media-cancelled')

/** mediaId → 媒体表相对路径 → 绝对路径。素材被删或索引缺失时返回 null。 */
function mediaAbsPathById(mediaId: string): string | null {
  const row = getDb().prepare('SELECT path FROM media WHERE id = ?').get(mediaId) as
    { path?: string } | undefined
  if (!row?.path) return null
  return getMediaAbsPath(row.path)
}

/**
 * 把一次本地媒体变换放进可取消作用域（P1-A 运行中停止）。
 * 执行器传入 nodeId 时，停止工作流可通过 media:cancel-transforms 终止该节点
 * 名下仍在执行的 ffmpeg 子进程/拆分循环；终止后返回稳定的
 * MEDIA_TRANSFORM_CANCELLED 信封。未传 nodeId 保持旧行为。
 */
async function runCancellableTransform<T>(
  input: { projectId?: string; nodeId?: string; executionId?: string },
  transform: () => Promise<T>,
  failureCode: string
): Promise<IpcEnvelope<T>> {
  const key = mediaScopeKey(input?.projectId, input?.nodeId, input?.executionId)
  try {
    return ok(
      await runWithMediaScope(key, async () => {
        try {
          return await transform()
        } catch (error) {
          if (
            isMediaCancelled() ||
            (error instanceof Error && error.message === MEDIA_TRANSFORM_CANCELLED)
          ) {
            throw MEDIA_CANCELLED_SIGNAL
          }
          throw error
        }
      })
    )
  } catch (error) {
    if (error === MEDIA_CANCELLED_SIGNAL) {
      return err(MEDIA_TRANSFORM_CANCELLED, '本地媒体任务已停止')
    }
    return err(failureCode, error instanceof Error ? error.message : String(error))
  }
}

const MEDIA_FILTERS = [
  {
    name: '媒体文件',
    extensions: [
      'png',
      'jpg',
      'jpeg',
      'webp',
      'gif',
      'bmp',
      'svg',
      'mp4',
      'webm',
      'mov',
      'mkv',
      'avi',
      'mp3',
      'wav',
      'ogg',
      'opus',
      'm4a',
      'flac',
      'aac',
      'pcm',
      'ulaw',
      'txt',
      'md',
      'json'
    ]
  },
  {
    // 文件节点的专用过滤器：Excel / Word / PDF / Markdown 等常见文档。
    name: '文档文件',
    extensions: [
      'pdf',
      'doc',
      'docx',
      'xls',
      'xlsx',
      'ppt',
      'pptx',
      'csv',
      'txt',
      'md',
      'markdown',
      'json',
      'zip'
    ]
  }
]

// 允许 shell.openPath 直接打开的扩展名白名单。
// 拖拽导入（importMedia）不对扩展名做白名单，用户可把 .exe/.bat 等拖入成为
// file 媒体；为避免「系统默认程序打开」执行任意可执行文件，open 操作按媒体类型
// 放行。reveal（资源管理器定位）与 copyPath 仅定位/复制路径、不执行文件，不受限。
const OPENABLE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'svg',
  'mp4',
  'webm',
  'mov',
  'mkv',
  'avi',
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'flac',
  'aac',
  'txt',
  'md',
  'markdown',
  'json',
  'csv',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx'
])

async function importAll(projectId: string, paths: string[]): Promise<MediaImportResult> {
  const assets: MediaAsset[] = []
  const errors: MediaImportError[] = []
  for (const p of paths) {
    if (LITE_IMAGE_EDITION && (typeof p !== 'string' || /^(audio|video)\//.test(mimeForExtension(extname(p))))) {
      errors.push({ path: typeof p === 'string' ? p : '', reason: '图片版不支持导入音频或视频。' })
      continue
    }
    const r = await importMedia(projectId, p)
    if (r.ok) {
      assets.push(r.asset)
      // 导入成功即可返回；元数据回填异步进行，失败只意味着少一份时长/尺寸，
      // 不改变导入结果（时间线在缺少元数据时按占位长度摆放，探测到后再裁）。
      void backfillMediaMetadata(r.asset)
    } else errors.push({ path: p, reason: r.reason })
  }
  return { assets, errors }
}

/** 导入后回填媒体元数据：一次 ffprobe 拿到时长/宽高，写回 media 表。 */
async function backfillMediaMetadata(asset: MediaAsset): Promise<void> {
  if (asset.kind !== 'image' && asset.kind !== 'video' && asset.kind !== 'audio') return
  try {
    const abs = getMediaAbsPath(asset.path)
    if (!abs) return
    if (LITE_IMAGE_EDITION) {
      // No FFprobe or external PATH dependency in the portable image edition.
      if (asset.kind !== 'image' || asset.sizeBytes > 20 * 1024 * 1024 || asset.mime === 'image/svg+xml') return
      const { loadImage } = await import('@napi-rs/canvas')
      const image = await loadImage(await readFile(abs))
      updateMediaMetadata(asset.id, { width: image.width, height: image.height, durationSec: null })
      return
    }
    const probe = await probeMedia(abs)
    if (!probe.ok) return
    updateMediaMetadata(asset.id, {
      width: probe.meta.width,
      height: probe.meta.height,
      durationSec: probe.meta.durationMs === null ? null : probe.meta.durationMs / 1000
    })
  } catch {
    // 探测/写库失败不阻断导入；调用方仍可用占位时长。
  }
}

export function registerMediaIpc(): void {
  ipcMain.handle(IPC.media.saveRecipe, (_event, input) => {
    // P1-B：执行器保存生成来源时携带运行根 traceId；旧调用没有 trace 时
    // 由 emitGatewayEvent 自动标记 correlationMissing，不补造关联。
    const recipeCorrelation = {
      projectId: input?.projectId,
      runId: input?.runId,
      nodeId: input?.producerNodeId,
      ...(input?.traceId ? { traceId: input.traceId } : {})
    }
    emitGatewayEvent('artifact.recipe_started', '开始保存生成来源', recipeCorrelation)
    try {
      const outcome = saveArtifactRecipe(artifactRecipeSchema.parse(input))
      // 引用形态产物（发布快照 mediaRef / headless 直写素材）本次运行并未生成，
      // 没有生成来源可记：跳过不是失败，如实记 skipped，运行继续
      // （2026-11-17 媒体资产节点流回归修复）。
      if (outcome === 'skipped') {
        emitGatewayEvent(
          'artifact.recipe_skipped',
          '生成来源跳过：产物为引用形态，媒体库无此资产',
          recipeCorrelation
        )
      } else {
        emitGatewayEvent('artifact.recipe_saved', '生成来源已保存', recipeCorrelation)
      }
      return ok(true)
    } catch {
      emitGatewayEvent('artifact.recipe_failed', '生成来源保存失败', recipeCorrelation)
      return err('RECIPE_SAVE_FAILED', '生成来源保存失败')
    }
  })
  ipcMain.handle(IPC.media.getRecipe, (_event, input: { projectId: string; mediaId: string }) => {
    try {
      return ok(getArtifactRecipe(input.projectId, input.mediaId))
    } catch {
      emitGatewayEvent('artifact.recipe_read_failed', '生成来源读取失败', {
        projectId: input?.projectId,
        correlationMissing: true
      })
      return err('RECIPE_READ_FAILED', '生成来源读取失败')
    }
  })
  ipcMain.handle(
    IPC.media.videoEngineStatus,
    async (): Promise<IpcEnvelope<import('../../shared/contracts').VideoEngineStatus>> => {
      try {
        return ok(await getVideoEngineStatus())
      } catch (error) {
        return err(
          'VIDEO_ENGINE_STATUS_FAILED',
          error instanceof Error ? error.message : String(error)
        )
      }
    }
  )
  ipcMain.handle(
    IPC.media.videoEngineInstall,
    async (): Promise<IpcEnvelope<{ started: boolean }>> => {
      try {
        return ok(await installVideoEngine())
      } catch (error) {
        return err(
          'VIDEO_ENGINE_INSTALL_FAILED',
          error instanceof Error ? error.message : String(error)
        )
      }
    }
  )
  ipcMain.handle(
    IPC.media.videoConvertDepth,
    async (
      _event,
      input: import('../../shared/contracts').VideoConversionInput
    ): Promise<IpcEnvelope<MediaAsset>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.jobId || !input.config)
        return err('INVALID_INPUT', '缺少深度视频转换参数')
      try {
        return ok(await convertVideoDepth(input as Parameters<typeof convertVideoDepth>[0]))
      } catch (error) {
        return err('VIDEO_DEPTH_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )
  ipcMain.handle(
    IPC.media.videoConvertClay,
    async (
      _event,
      input: import('../../shared/contracts').VideoConversionInput
    ): Promise<IpcEnvelope<MediaAsset>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.jobId || !input.config)
        return err('INVALID_INPUT', '缺少白模视频转换参数')
      try {
        return ok(await convertVideoClay(input as Parameters<typeof convertVideoClay>[0]))
      } catch (error) {
        return err('VIDEO_CLAY_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )
  ipcMain.handle(
    IPC.media.videoConvertCancel,
    (_event, input: { jobId?: string }): IpcEnvelope<boolean> => {
      return ok(typeof input?.jobId === 'string' ? cancelVideoConversion(input.jobId) : false)
    }
  )
  ipcMain.handle(
    IPC.media.localCapabilities,
    async (): Promise<IpcEnvelope<import('../../shared/contracts').LocalMediaCapabilities>> => {
      try {
        return ok(await getLocalMediaCapabilities())
      } catch (error) {
        return err(
          'LOCAL_CAPABILITIES_FAILED',
          error instanceof Error ? error.message : String(error)
        )
      }
    }
  )
  ipcMain.handle(IPC.media.videoProbe, async (_e, input: VideoProbeInput) => {
    if (!input?.projectId || !input.sourceMediaId) return err('INVALID_INPUT', '缺少视频元数据参数')
    try {
      return ok(await probeVideo(input))
    } catch (error) {
      return err('VIDEO_PROBE_FAILED', error instanceof Error ? error.message : String(error))
    }
  })
  ipcMain.handle(
    IPC.media.import,
    async (
      _e,
      input: { projectId: string; paths: string[] }
    ): Promise<IpcEnvelope<MediaImportResult>> => {
      if (!input?.projectId || !Array.isArray(input.paths))
        return err('INVALID_INPUT', '参数不完整')
      return ok(await importAll(input.projectId, input.paths))
    }
  )

  ipcMain.handle(
    IPC.media.imageSplit,
    async (_e, input: ImageSplitTransformInput): Promise<IpcEnvelope<MediaAsset[]>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.config)
        return err('INVALID_INPUT', '缺少图片宫格拆分参数')
      return runCancellableTransform(input, () => transformImageSplit(input), 'IMAGE_SPLIT_FAILED')
    }
  )

  /** 视频处理端点分开声明，与三个独立节点的一一对应关系保持可追溯。 */
  ipcMain.handle(
    IPC.media.videoFrame,
    async (_e, input: VideoFrameTransformInput): Promise<IpcEnvelope<MediaAsset>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.config)
        return err('INVALID_INPUT', '缺少视频取帧参数')
      return runCancellableTransform(input, () => transformVideoFrame(input), 'VIDEO_FRAME_FAILED')
    }
  )
  ipcMain.handle(
    IPC.media.videoClip,
    async (_e, input: VideoClipTransformInput): Promise<IpcEnvelope<MediaAsset>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.config)
        return err('INVALID_INPUT', '缺少视频截取参数')
      return runCancellableTransform(input, () => transformVideoClip(input), 'VIDEO_CLIP_FAILED')
    }
  )
  ipcMain.handle(
    IPC.media.videoAudio,
    async (_e, input: VideoAudioTransformInput): Promise<IpcEnvelope<MediaAsset>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.config)
        return err('INVALID_INPUT', '缺少音频提取参数')
      return runCancellableTransform(input, () => transformVideoAudio(input), 'VIDEO_AUDIO_FAILED')
    }
  )

  /** 时间线素材元数据：只读探测时长/尺寸/音轨，不产生资产、不落库。 */
  ipcMain.handle(
    IPC.media.probeMetadata,
    async (_e, input: MediaMetadataProbeInput): Promise<IpcEnvelope<MediaMetadataProbeResult>> => {
      if (!input?.projectId || !input?.mediaId) return err('INVALID_INPUT', '缺少素材元数据参数')
      const abs = projectMediaPath(input.projectId, input.mediaId)
      if (!abs) return err('MEDIA_NOT_FOUND', '素材文件不存在或已被删除')
      try {
        const probe = await probeMedia(abs, 'primary')
        if (!probe.ok) {
          return probe.missingTool
            ? err('FFPROBE_MISSING', probe.reason)
            : err('MEDIA_PROBE_FAILED', '素材无法读取，请确认文件完整')
        }
        return ok(probe.meta)
      } catch {
        return err('MEDIA_PROBE_FAILED', '素材元数据读取失败')
      }
    }
  )

  /** 本地 IndexTTS 2.5 运行时探测：只读，不缓存（用户装好后重开面板即生效）。 */
  ipcMain.handle(IPC.media.indexttsDetect, async (): Promise<IpcEnvelope<IndexTtsRuntimeInfo>> => {
    try {
      return ok(await detectIndexTts())
    } catch (error) {
      return err('INDEXTTS_DETECT_FAILED', error instanceof Error ? error.message : String(error))
    }
  })

  /**
   * 本地 IndexTTS 2.5 合成：参考音频 → 本机推理 → 项目音频资产。
   * 解释器与模型目录由引擎模块探测（配置优先、其次环境变量、再次已知安装位置）。
   */
  ipcMain.handle(
    IPC.media.indexttsSynthesize,
    async (_e, input: IndexTtsSynthesizeInput): Promise<IpcEnvelope<MediaAsset>> => {
      if (!input?.projectId || !input?.nodeId || !input?.text || !input?.referenceAudioId) {
        return err('INVALID_INPUT', '缺少本地 IndexTTS 合成参数')
      }
      if (input.text.length > 3000) return err('INVALID_INPUT', '朗读文本超过 3000 字符上限')
      const referenceAbs = mediaAbsPathById(input.referenceAudioId)
      if (!referenceAbs) return err('MEDIA_NOT_FOUND', '参考音频文件不存在或已被删除')
      return runCancellableTransform(
        input,
        async () => {
          const result = await synthesizeWithIndexTts({
            projectId: input.projectId,
            nodeId: input.nodeId,
            text: input.text,
            referenceAudioPath: referenceAbs,
            pythonPath: input.pythonPath,
            modelDir: input.modelDir,
            device: input.device,
            fp16: input.fp16,
            durationFactor: input.durationFactor,
            lang: input.lang
          })
          if (!result.ok) throw new Error(result.reason)
          return result.asset
        },
        'INDEXTTS_SYNTHESIZE_FAILED'
      )
    }
  )

  /**
   * 时间线合成：多段视频/图片/音频 → 一条 MP4。
   * 中间成片写在系统临时目录，登记为项目媒体资产后由 finally 清理临时目录；
   * 用户停止工作流时沿用媒体作用域 kill ffmpeg 子进程，不产生半截产物。
   */
  ipcMain.handle(
    IPC.media.timelineCompose,
    async (_e, input: TimelineComposeInput): Promise<IpcEnvelope<MediaAsset>> => {
      if (!validTimelineInput(input)) return err('INVALID_INPUT', '时间线素材、画布或时间参数无效')
      return runCancellableTransform(
        input,
        async () => {
          const tempDir = await mkdtemp(join(tmpdir(), 'canvas-studio-timeline-out-'))
          try {
            const result = await composeTimeline({
              outputPath: join(tempDir, 'timeline.mp4'),
              width: input.width,
              height: input.height,
              frameRate: input.frameRate,
              clips: resolveTimelineClips(input.projectId, input.clips),
              audioClips: resolveTimelineClips(input.projectId, input.audioClips ?? []),
              requireSourceRange: true,
              subtitles: input.subtitles?.map(({ startMs, endMs, text, style }) => ({
                startMs, endMs, text, style: normalizeSubtitleStyle(style)
              }))
            })
            if (!result.ok) throw new Error(result.reason)
            if (isMediaCancelled()) throw new Error(MEDIA_TRANSFORM_CANCELLED)
            const asset = await saveFileAsset(
              input.projectId, result.outputPath, '.mp4', `时间线-${Date.now()}`
            ).catch(() => { throw new Error('时间线成片写入或登记失败，请检查项目存储空间') })
            // 停止可能正好落在跨盘拷贝与索引提交之间；只回收本次新生成、归属已校验的资产。
            if (isMediaCancelled()) {
              await deleteMedia(asset.id, input.projectId)
              throw new Error(MEDIA_TRANSFORM_CANCELLED)
            }
            return asset
          } finally {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
          }
        },
        'TIMELINE_COMPOSE_FAILED'
      )
    }
  )
  ipcMain.handle(
    IPC.media.listFonts,
    async (): Promise<IpcEnvelope<FontListItem[]>> => {
      try {
        const list = await ensureCanvasFontsRegistered()
        return ok(
          list.map((item) => ({
            family: item.family,
            label: item.label,
            source: item.source,
            ...(item.fileKey ? { fileKey: item.fileKey } : {})
          }))
        )
      } catch (error) {
        return err('FONT_LIST_FAILED', error instanceof Error ? error.message : '读取字体列表失败')
      }
    }
  )
  ipcMain.handle(
    IPC.media.importFont,
    async (): Promise<IpcEnvelope<FontListItem | null>> => {
      try {
        const picked = await dialog.showOpenDialog({
          title: '选择本地字体文件',
          properties: ['openFile'],
          filters: [{ name: '字体文件', extensions: ['ttf', 'otf', 'ttc', 'woff2'] }]
        })
        if (picked.canceled || !picked.filePaths[0]) return ok(null)
        const entry = await importCustomFontFile(picked.filePaths[0])
        return ok({
          family: entry.family,
          label: entry.label,
          source: entry.source,
          ...(entry.fileKey ? { fileKey: entry.fileKey } : {})
        })
      } catch (error) {
        return err('FONT_IMPORT_FAILED', error instanceof Error ? error.message : '导入字体失败')
      }
    }
  )
  ipcMain.handle(
    IPC.media.readFont,
    async (_e, input: { fileKey?: string }): Promise<IpcEnvelope<{ base64: string } | null>> => {
      try {
        if (!input?.fileKey) return ok(null)
        const buf = await readFontBufferByKey(input.fileKey)
        if (!buf) return ok(null)
        return ok({ base64: buf.toString('base64') })
      } catch (error) {
        return err('FONT_READ_FAILED', error instanceof Error ? error.message : '读取字体失败')
      }
    }
  )
  ipcMain.handle(IPC.media.asrStatus, async () => {
    try {
      return ok(await getAsrLocalStatus())
    } catch (error) {
      return err('ASR_STATUS_FAILED', error instanceof Error ? error.message : '探测 ASR 状态失败')
    }
  })
  ipcMain.handle(IPC.media.asrDownloadModel, async () => {
    try {
      return ok(await downloadSenseVoiceModel())
    } catch (error) {
      return err('ASR_MODEL_DOWNLOAD_FAILED', error instanceof Error ? error.message : '下载本地 ASR 模型失败')
    }
  })
  /** 双模式语音转字幕：本地 SenseVoice / 线上火山极速版（日志严格脱敏，不含正文/路径/密钥）。 */
  ipcMain.handle(
    IPC.media.asrTranscribe,
    async (_e, input: AsrTranscribeInput) => {
      // Lite retains only the timeline's cloud subtitles command, not a standalone
      // ASR node or a downloadable local speech recognition runtime.
      if (LITE_MEDIA_EDITION && (input?.sourceMediaId || !input?.timelineAudioClips?.length || input.config?.backend !== 'volc-flash'))
        return err('EDITION_UNSUPPORTED', '影音版仅支持轨道线内的云端字幕识别。')
      const backend = input?.config?.backend === 'volc-flash' ? 'volc-flash' : 'local'
      const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: input?.projectId }
      emitGatewayEvent('media.asr.started', '语音转字幕开始', context, {
        attributes: { backend }
      })
      if (
        !input?.projectId ||
        !input?.nodeId ||
        (input.sourceMediaId
          ? Boolean(input.timelineAudioClips?.length)
          : !input.timelineAudioClips || !validTimelineAsrClips(input.timelineAudioClips))
      ) {
        emitGatewayEvent('media.asr.failed', '语音转字幕参数无效', context, {
          status: 'failed',
          phase: 'input',
          attributes: { backend }
        })
        return err('INVALID_INPUT', '缺少可识别的音频/视频来源')
      }
      try {
        const outcome = await runCancellableTransform(
          input,
          async () => {
            const sourcePath = input.sourceMediaId
              ? projectMediaPath(input.projectId, input.sourceMediaId, input.kind ? [input.kind] : ['video', 'audio']) ?? undefined
              : undefined
            const timelineAudioClips =
              input.timelineAudioClips && input.timelineAudioClips.length > 0
                ? resolveTimelineClips(input.projectId, input.timelineAudioClips)
                : undefined
            if (!sourcePath && (!timelineAudioClips || timelineAudioClips.length === 0)) {
              throw new Error('找不到对应的音频或视频素材文件')
            }
            return runAsrTranscribe(input, { sourcePath, timelineAudioClips })
          },
          'ASR_TRANSCRIBE_FAILED'
        )
        if (!outcome.ok) {
          if (outcome.error.code !== 'MEDIA_TRANSFORM_CANCELLED') {
            emitGatewayEvent('media.asr.failed', '语音转字幕失败', context, {
              status: 'failed',
              phase: 'execution',
              attributes: { backend }
            })
          }
          return outcome
        }
        emitGatewayEvent('media.asr.completed', '语音转字幕完成', context, {
          status: 'success',
          attributes: {
            backend,
            chunkCount: outcome.data.chunkCount,
            sentenceCount: outcome.data.subtitle.sentences.length,
            durationMs: outcome.data.durationMs
          }
        })
        return outcome
      } catch (error) {
        emitGatewayEvent('media.asr.failed', '语音转字幕异常', context, {
          status: 'failed',
          phase: 'execution',
          attributes: { backend }
        })
        return err('ASR_TRANSCRIBE_FAILED', error instanceof Error ? error.message : '语音转字幕失败')
      }
    }
  )

  ipcMain.handle(
    IPC.media.soundAdjust,
    async (_e, input: SoundAdjustTransformInput): Promise<IpcEnvelope<MediaAsset>> => {
      if (
        !input?.projectId ||
        !input.sourceMediaId ||
        !input.config ||
        !['audio', 'video'].includes(input.kind)
      )
        return err('INVALID_INPUT', '缺少声音调整参数')
      return runCancellableTransform(
        input,
        () => transformSoundAdjust(input),
        'SOUND_ADJUST_FAILED'
      )
    }
  )
  /** 去气口：检测并剪掉音频中的静音/呼吸气口，输出独立新音频资产。
   * 取消终态由公共执行器 node.cancelled 独占；这里只记 started/completed/failed。 */
  ipcMain.handle(
    IPC.media.silenceTrim,
    async (_e, input: SilenceTrimTransformInput): Promise<IpcEnvelope<MediaAsset>> => {
      const engine = input?.config?.engine === 'vad' ? 'vad' : 'silence'
      const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: input?.projectId }
      const startedAt = Date.now()
      emitGatewayEvent('media.silence_trim.started', '去气口处理开始', context, {
        attributes: { engine }
      })
      if (!input?.projectId || !input.sourceMediaId || !input.config) {
        emitGatewayEvent('media.silence_trim.failed', '去气口参数无效', context, {
          status: 'failed',
          phase: 'input',
          attributes: { engine }
        })
        return err('INVALID_INPUT', '缺少去气口参数')
      }
      try {
        const outcome = await runCancellableTransform(
          input,
          () => transformSilenceTrim(input),
          'SILENCE_TRIM_FAILED'
        )
        if (!outcome.ok) {
          // 取消走公共执行器 node.cancelled 终态，不重复记 failed。
          if (outcome.error.code !== MEDIA_TRANSFORM_CANCELLED) {
            emitGatewayEvent('media.silence_trim.failed', '去气口处理失败', context, {
              status: 'failed',
              phase: 'transform',
              durationMs: Date.now() - startedAt,
              attributes: { engine }
            })
          }
          return outcome
        }
        emitGatewayEvent('media.silence_trim.completed', '去气口处理完成', context, {
          status: 'success',
          durationMs: Date.now() - startedAt,
          attributes: {
            engine,
            gapCount: outcome.data.gapCount,
            removedMs: outcome.data.removedMs
          }
        })
        return ok(outcome.data.asset)
      } catch (error) {
        emitGatewayEvent('media.silence_trim.failed', '去气口处理失败', context, {
          status: 'failed',
          phase: 'transform',
          durationMs: Date.now() - startedAt,
          attributes: { engine }
        })
        return err(
          'SILENCE_TRIM_FAILED',
          error instanceof Error ? error.message : String(error)
        )
      }
    }
  )
  /** 时间轴缩略图：均匀采样指定数量的帧，返回 base64 JPEG data URL 数组。 */
  ipcMain.handle(
    IPC.media.videoThumbnails,
    async (_e, input: VideoThumbnailsInput): Promise<IpcEnvelope<VideoThumbnailsResult>> => {
      const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: input?.projectId }
      const startedAt = Date.now()
      emitGatewayEvent('media.video_thumbnails.started', '视频缩略图生成开始', context)
      if (!input?.projectId || !input.sourceMediaId || !input.count) {
        emitGatewayEvent('media.video_thumbnails.failed', '视频缩略图参数无效', context, {
          status: 'failed',
          phase: 'input'
        })
        return err('INVALID_INPUT', '缺少缩略图参数')
      }
      try {
        const result = await generateVideoThumbnails(input)
        emitGatewayEvent('media.video_thumbnails.completed', '视频缩略图生成完成', context, {
          status: 'success',
          durationMs: Date.now() - startedAt,
          attributes: { count: result.thumbnails.filter(Boolean).length }
        })
        return ok(result)
      } catch (error) {
        emitGatewayEvent('media.video_thumbnails.failed', '视频缩略图生成失败', context, {
          status: 'failed',
          phase: 'generate',
          durationMs: Date.now() - startedAt
        })
        return err(
          'VIDEO_THUMBNAILS_FAILED',
          error instanceof Error ? error.message : String(error)
        )
      }
    }
  )
  /** 音频波形：解码为 PCM 并采样峰值，返回归一化振幅数组。 */
  ipcMain.handle(
    IPC.media.audioWaveform,
    async (_e, input: AudioWaveformInput): Promise<IpcEnvelope<AudioWaveformResult>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.samples)
        return err('INVALID_INPUT', '缺少波形参数')
      try {
        return ok(await generateAudioWaveform(input))
      } catch (error) {
        return err('AUDIO_WAVEFORM_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )
  ipcMain.handle(IPC.media.vocalSeparate, async (_e, input: VocalSeparateInput) => {
    if (!input?.projectId || !input.sourceMediaId || !input.config)
      return err('INVALID_INPUT', '缺少人声分离参数')
    return runCancellableTransform(input, () => separateVocals(input), 'VOCAL_SEPARATE_FAILED')
  })

  /** 运行中停止：终止该节点名下仍在执行的本地媒体变换，返回终止的作业数量。 */
  ipcMain.handle(
    IPC.media.cancelTransforms,
    async (_e, input: { projectId: string; nodeId: string; executionId?: string }) => {
      if (!input?.projectId || !input.nodeId) return err('INVALID_INPUT', '缺少取消关联参数')
      const cancelled = cancelMediaJobs(mediaScopeKey(input.projectId, input.nodeId, input.executionId))
      if (cancelled > 0) {
        log.info(
          JSON.stringify({
            event: 'media.transform.cancelled',
            at: new Date().toISOString(),
            projectId: input.projectId,
            nodeId: input.nodeId,
            cancelled
          })
        )
      }
      return ok({ cancelled })
    }
  )

  ipcMain.handle(
    IPC.media.importBuffer,
    async (_e, input: ImportMediaBufferInput): Promise<IpcEnvelope<MediaAsset>> => {
      const context = { traceId: newTraceId(), spanId: newSpanId(), projectId: input?.projectId }
      emitGatewayEvent('media.buffer_import.started', '媒体附件导入开始', context)
      if (
        !input?.projectId ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(input.projectId) ||
        (!input.mime?.startsWith('image/') && !input.mime?.startsWith('video/')) ||
        !(input.data instanceof Uint8Array)
      ) {
        emitGatewayEvent('media.buffer_import.failed', '媒体附件导入参数无效', context, {
          status: 'failed',
          phase: 'input'
        })
        return err('INVALID_INPUT', '仅支持图片或视频缓冲数据')
      }
      if (LITE_IMAGE_EDITION && !input.mime.startsWith('image/'))
        return err('EDITION_UNSUPPORTED', '图片版不支持导入音频或视频。')
      const buffer = Buffer.from(input.data)
      if (buffer.length === 0 || buffer.length > 200 * 1024 * 1024) {
        emitGatewayEvent('media.buffer_import.failed', '媒体附件体积无效', context, {
          status: 'failed',
          phase: 'input'
        })
        return err('INVALID_INPUT', '媒体缓冲为空或超过 200MB')
      }
      const extByMime: Record<string, string> = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/webp': '.webp',
        'image/gif': '.gif',
        'image/bmp': '.bmp',
        'image/svg+xml': '.svg',
        'video/webm': '.webm',
        'video/mp4': '.mp4'
      }
      const ext = extByMime[input.mime] ?? '.png'
      try {
        const asset = await saveBufferAsset(
          input.projectId,
          buffer,
          ext,
          input.name?.replace(/\.[^.]+$/, '') || '粘贴图片'
        )
        emitGatewayEvent('media.buffer_import.completed', '媒体附件导入完成', context, {
          status: 'success',
          mediaId: asset.id,
          byteSize: buffer.length,
          mime: asset.mime
        })
        return ok(asset)
      } catch (error) {
        emitGatewayEvent('media.buffer_import.failed', '媒体附件保存失败', context, {
          status: 'failed',
          phase: 'persist',
          error
        })
        return err('MEDIA_WRITE_FAILED', '附件保存失败，请检查项目存储空间')
      }
    }
  )

  /** M0：裁剪只接受“当前项目内已登记的图片资产”，不开放任意磁盘路径给渲染进程。 */
  ipcMain.handle(
    IPC.media.imageCrop,
    async (_e, input: ImageCropTransformInput): Promise<IpcEnvelope<MediaAsset>> => {
      if (!input?.projectId || !input.sourceMediaId || !input.config) {
        return err('INVALID_INPUT', '缺少图片裁剪参数')
      }
      return runCancellableTransform(input, () => transformImageCrop(input), 'IMAGE_CROP_FAILED')
    }
  )

  /** 本地 ComfyUI 语音复刻：同步等待合成完成（轮询在主进程内完成）。 */
  ipcMain.handle(
    IPC.media.ttsGenerate,
    async (event, input: TtsGenerateInput, requestId?: string): Promise<IpcEnvelope<VoiceCloneResult>> => {
      const startedAt = Date.now()
      const privateValues = [
        input?.config?.promptText ?? '',
        input?.config?.voiceId ?? '',
        input?.referenceAudioId ?? '',
        input?.config?.promptMediaId ?? ''
      ]
      const logEvent = (level: 'info' | 'error', message: string): void => {
        const event = {
          event: 'voice-clone-ipc',
          at: new Date().toISOString(),
          runId: input?.runId ?? 'unavailable',
          nodeId: input?.nodeId ?? 'unavailable',
          phase: 'ipc',
          level,
          message: redactDiagnosticText(message, 500, privateValues),
          backend: input?.config?.backend,
          providerId: input?.config?.providerId,
          modelId: input?.config?.modelId,
          hasReferenceAudio: Boolean(input?.referenceAudioId)
        }
        if (level === 'error') log.error(JSON.stringify(event))
        else log.info(JSON.stringify(event))
      }
      logEvent('info', '收到语音克隆请求')
      if (!input?.projectId || !input.referenceAudioId) {
        logEvent('error', '请求校验失败：缺少项目或参考音频')
        return err('INVALID_INPUT', '缺少参考音频')
      }
      if (!input.config || typeof input.config !== 'object') {
        logEvent('error', '请求校验失败：克隆配置不完整')
        return err('INVALID_INPUT', '克隆配置不完整')
      }
      try {
        const result = await runGenerationRequest(event, requestId,
          (signal) => transformTts(input, signal))
        logEvent('info', `语音克隆请求完成，耗时 ${Date.now() - startedAt} ms`)
        return ok(result)
      } catch (error) {
        const message = redactDiagnosticText(
          error instanceof Error ? error.message : String(error),
          500,
          privateValues
        )
        logEvent('error', `语音克隆请求失败，耗时 ${Date.now() - startedAt} ms：${message}`)
        if (error instanceof Error && 'code' in error && error.code === 'GENERATION_QUEUE_CANCELLED')
          return err('GENERATION_QUEUE_CANCELLED', message)
        return err('TTS_FAILED', message)
      }
    }
  )

  ipcMain.handle(
    IPC.media.pick,
    async (_e, projectId: string): Promise<IpcEnvelope<MediaImportResult>> => {
      if (!projectId) return err('INVALID_INPUT', '参数不完整')
      const result = await dialog.showOpenDialog({
        title: '选择要上传的文件',
        properties: ['openFile', 'multiSelections'],
        filters: LITE_IMAGE_EDITION ? MEDIA_FILTERS.map(filter => ({ ...filter, extensions: filter.extensions.filter(ext => !/^(audio|video)\//.test(mimeForExtension('.' + ext))) })) : MEDIA_FILTERS
      })
      if (result.canceled || result.filePaths.length === 0) return ok({ assets: [], errors: [] })
      return ok(await importAll(projectId, result.filePaths))
    }
  )

  ipcMain.handle(
    IPC.media.checkProjectFiles,
    async (_e, projectId: string, imageIds?: unknown): Promise<IpcEnvelope<{ missingMediaIds: string[] }>> => {
      if (typeof projectId !== 'string' || !projectId) return err('INVALID_INPUT', '项目身份无效')
      try {
        if (imageIds !== undefined) {
          if (!Array.isArray(imageIds) || imageIds.length > 64 ||
              imageIds.some(id => typeof id !== 'string' || !id || id.length > 256)) {
            return err('INVALID_INPUT', '图片校验批次无效')
          }
          const missingMediaIds = await missingProjectImages(projectId, imageIds)
          emitDomainEvent('media.files_preflight', '项目图片预检完成', {
            status: 'success', attributes: { projectId, missingCount: missingMediaIds.length }
          })
          return ok({ missingMediaIds })
        }
        // 异步并发 stat：打开大项目时不再用同步 fs 逐个阻塞主进程事件循环。
        const assets = listMedia(projectId)
        const checks = await Promise.all(
          assets.map(async (asset) => {
            const absolute = join(getDataDir(), asset.path)
            const isFile = await lstat(absolute)
              .then((stat) => stat.isFile())
              .catch(() => false)
            return isFile ? null : asset.id
          })
        )
        const missingMediaIds = checks.filter((id): id is string => id !== null)
        emitDomainEvent('media.files_preflight', '项目媒体文件预检完成', {
          status: 'success',
          attributes: { projectId, missingCount: missingMediaIds.length }
        })
        return ok({ missingMediaIds })
      } catch (error) {
        emitDomainEvent('media.files_preflight_failed', '项目媒体文件预检失败', {
          error,
          attributes: { projectId }
        })
        return err('READ_FAILED', '无法检查媒体文件，请稍后重试')
      }
    }
  )
  ipcMain.handle(
    IPC.media.list,
    (_e, projectId: string, options?: unknown): IpcEnvelope<MediaAsset[]> | Promise<IpcEnvelope<MediaAsset[]>> => {
      if (!projectId) return err('INVALID_INPUT', '参数不完整')
      if (options === undefined) return ok(listMedia(projectId))
      // Only this renderer-specific opt-in returns a single file body. Existing
      // metadata list and Agent service contracts are unchanged.
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).length !== 1 || !('textAssetId' in options) ||
        typeof options.textAssetId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(options.textAssetId) ||
        typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(projectId))
        return err('INVALID_INPUT', '素材正文请求参数无效')
      return readProjectFileAssetForReuse(projectId, options.textAssetId)
        .then((asset): IpcEnvelope<MediaAsset[]> => asset
          ? ok([asset])
          : err('MEDIA_NOT_FOUND', '当前项目中没有可读取的文件素材'))
        .catch(() => err('READ_FAILED', '文件素材已缺失或无法读取，请重新导入'))
    }
  )

  ipcMain.handle(
    IPC.media.delete,
    async (_e, mediaId: string, projectId: string): Promise<IpcEnvelope<boolean>> => {
      if (typeof mediaId !== 'string' || !mediaId || typeof projectId !== 'string' || !projectId)
        return err('INVALID_INPUT', '缺少项目或媒体标识')
      try {
        const deleted = await deleteMedia(mediaId, projectId)
        return deleted ? ok(true) : err('MEDIA_NOT_FOUND', '当前项目中没有此素材')
      } catch {
        return err('WRITE_FAILED', '删除素材失败，请重试')
      }
    }
  )

  // 从 media.db 查绝对路径（mediaId 需有效），返回 null 表示媒体不存在或路径不合法。
  function resolveAbsPath(mediaId: string): string | null {
    if (!mediaId) return null
    const row = getDb().prepare('SELECT path FROM media WHERE id = ?').get(mediaId) as
      { path: string } | undefined
    if (!row) return null
    return getMediaAbsPath(row.path)
  }

  // 在资源管理器中定位文件（选中，不打开）
  ipcMain.handle(IPC.media.reveal, (_e, mediaId: string): IpcEnvelope<boolean> => {
    const abs = resolveAbsPath(mediaId)
    if (!abs) return err('MEDIA_NOT_FOUND', '媒体文件不存在或路径不合法')
    shell.showItemInFolder(abs)
    return ok(true)
  })

  // 复制文件绝对路径到剪贴板
  ipcMain.handle(IPC.media.copyPath, (_e, mediaId: string): IpcEnvelope<boolean> => {
    const abs = resolveAbsPath(mediaId)
    if (!abs) return err('MEDIA_NOT_FOUND', '媒体文件不存在或路径不合法')
    clipboard.writeText(abs)
    return ok(true)
  })

  // 把图片本身（位图 + PNG）写入系统剪贴板，可贴到聊天工具、画布等任何接受图片的位置
  ipcMain.handle(IPC.media.copyImage, (_e, mediaId: string): IpcEnvelope<boolean> => {
    const abs = resolveAbsPath(mediaId)
    if (!abs) return err('MEDIA_NOT_FOUND', '媒体文件不存在或路径不合法')
    const image = nativeImage.createFromPath(abs)
    if (image.isEmpty()) return err('MEDIA_UNREADABLE', '不是可读取的图片文件')
    clipboard.writeImage(image)
    return ok(true)
  })

  // 读系统剪贴板里的图片：统一转成 PNG 字节交给渲染层走既有 importMediaBuffer 落盘
  ipcMain.handle(
    IPC.media.readClipboardImage,
    (): IpcEnvelope<{ mime: 'image/png'; name: string; data: number[] } | null> => {
      const image = clipboard.readImage()
      if (image.isEmpty()) return ok(null)
      const size = image.getSize()
      return ok({
        mime: 'image/png',
        name: `剪贴板图片 ${size.width}x${size.height}.png`,
        data: Array.from(image.toPNG())
      })
    }
  )

  // 用系统默认程序打开文件
  ipcMain.handle(IPC.media.open, async (_e, mediaId: string): Promise<IpcEnvelope<boolean>> => {
    const abs = resolveAbsPath(mediaId)
    if (!abs) return err('MEDIA_NOT_FOUND', '媒体文件不存在或路径不合法')
    // 安全白名单：拒绝直接打开可执行 / 脚本类文件，避免用户拖入的 .exe/.bat 被执行。
    const ext = extname(abs).slice(1).toLowerCase()
    if (!OPENABLE_EXTS.has(ext)) {
      return err(
        'UNSUPPORTED_TYPE',
        `出于安全考虑不直接打开 .${ext || '未知'} 文件，请改用「在资源管理器中定位」`
      )
    }
    const error = await shell.openPath(abs)
    if (error) return err('OPEN_FAILED', error)
    return ok(true)
  })

  // 批量导出：只允许导出当前项目的资产；以 COPYFILE_EXCL 写入，绝不覆盖目标目录
  // 中已有文件。重名时自动加序号，避免重复导出或同名素材丢失。
  ipcMain.handle(
    IPC.media.batchExport,
    async (
      _e,
      input: { projectId: string; mediaIds?: string[] }
    ): Promise<IpcEnvelope<{ exported: number; failed: number; targetDir: string }>> => {
      if (!input?.projectId) return err('INVALID_INPUT', '参数不完整')
      emitDomainEvent('media.export_started', '媒体导出开始', {
        attributes: { projectId: input.projectId, count: input.mediaIds?.length ?? 0 }
      })
      try {
        const result = await dialog.showOpenDialog({
          title: '选择导出目录',
          properties: ['openDirectory', 'createDirectory']
        })
        if (result.canceled || result.filePaths.length === 0) {
          emitDomainEvent('media.export_cancelled', '媒体导出已取消', {
            status: 'cancelled',
            attributes: { projectId: input.projectId }
          })
          return ok({ exported: 0, failed: 0, targetDir: '' })
        }
        const targetDir = result.filePaths[0]
        const projectAssets = listMedia(input.projectId)
        const requestedIds = Array.isArray(input.mediaIds)
          ? new Set(
              input.mediaIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
            )
          : null
        const assets = requestedIds
          ? projectAssets.filter((asset) => requestedIds.has(asset.id))
          : projectAssets
        let exported = 0
        let failed = 0
        for (const asset of assets) {
          const src = getMediaAbsPath(asset.path)
          if (!src) {
            failed++
            continue
          }
          const ext = extname(asset.path)
          const rawName = asset.name ? `${asset.name}${ext}` : basename(asset.path)
          const baseName = rawName.replace(/[\\/:*?"<>|]+/g, '-').trim() || `${asset.id}${ext}`
          const extIndex = baseName.lastIndexOf('.')
          const stem = extIndex > 0 ? baseName.slice(0, extIndex) : baseName
          const suffix = extIndex > 0 ? baseName.slice(extIndex) : ''
          let copied = false
          for (let attempt = 0; attempt < 1000; attempt += 1) {
            const destName = attempt === 0 ? `${stem}${suffix}` : `${stem} (${attempt})${suffix}`
            try {
              await copyFile(src, join(targetDir, destName), fsConstants.COPYFILE_EXCL)
              exported++
              copied = true
              break
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code
              if (code !== 'EEXIST') break
            }
          }
          if (!copied) failed++
        }
        emitDomainEvent('media.export_completed', '媒体导出完成', {
          status: failed ? 'failed' : 'success',
          attributes: { projectId: input.projectId, exported, failed }
        })
        return ok({ exported, failed, targetDir })
      } catch (error) {
        emitDomainEvent('media.export_failed', '媒体导出失败', {
          status: 'failed',
          error,
          attributes: { projectId: input.projectId }
        })
        return err('EXPORT_FAILED', '媒体导出失败，请检查目标目录')
      }
    }
  )
}
