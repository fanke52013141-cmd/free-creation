// 模型网关客户端抽象（契约规范 P3 / 路线图 R1）
//
// 把执行器对 window.api.gateway 的直接依赖抽象为接口，使其可在
// Electron main/headless 和 renderer 两种环境中运行。
//
// renderer 实现：包装 window.api.gateway（IPC 调用）。
// main 实现：直接调用 gateway 模块（chat/image/video/audio）。
import type {
  IpcEnvelope,
  GatewayEvent,
  LocalMediaCapabilities,
  VideoConversionInput,
  VideoEngineStatus,
  ResolveModelFeatureInput,
  ResolvedModelFeature
} from '../contracts'
import type {
  ChatStartInput,
  ImageGenerateInput,
  ImageEditInput,
  VideoSubmitInput,
  VideoSubmitResult,
  AudioGenerateInput,
  ImageCropTransformInput,
  ImageSplitTransformInput,
  MediaCancelTransformsInput,
  MediaCancelTransformsResult,
  VideoFrameTransformInput,
  VideoClipTransformInput,
  VideoAudioTransformInput,
  SoundAdjustTransformInput,
  SilenceTrimTransformInput,
  VocalSeparateInput,
  VocalSeparationResult,
  TtsGenerateInput,
  VoiceCloneResult,
  SpeechGenerateInput,
  SpeechGenerateResult,
  VoiceDesignInput,
  VoiceDesignResult,
  TimelineComposeInput,
  MediaMetadataProbeInput,
  MediaMetadataProbeResult
} from '../contracts'
import type { MediaAsset, ProviderSummary, VideoTaskInfo } from '../types'

/**
 * 执行器调用的宿主 API 表面。
 *
 * 包含两类方法：
 * 1. 模型网关（chat/image/video/audio 生成）—— 对应 preload window.api.gateway
 * 2. 本地媒体处理（裁剪/拆分/取帧/截取/提音/TTS/人声分离）—— 对应 preload window.api 顶层方法
 *
 * 方法签名与 preload 完全一致，确保同一份执行器代码在 renderer（IPC）和
 * main（直调）下行为等价。renderer 注入 IPC 包装；headless 注入直调实现。
 */
export interface GatewayClient {
  reviewFlowAssets?(
    input: import('../agent-flow/review').ReviewRequest
  ): Promise<IpcEnvelope<import('../agent-flow/node-contracts').ReviewDecision>>
  buildFlowAgent?(
    input: import('../agent-flow/builder').BuildRequest
  ): Promise<IpcEnvelope<import('../agent-flow/builder').BuildPreview | null>>
  stopFlowAgent?(input: import('../agent-flow/desktop-tasks').FlowAgentStop): Promise<IpcEnvelope<import('../agent-flow/desktop-tasks').FlowAgentView | null>>
  runFlowAgent?(
    input: import('../agent-flow/method-contracts').FlowMethodGuiRun
  ): Promise<IpcEnvelope<import('../agent-flow/desktop-tasks').FlowAgentReply>>
  // ── 模型网关 ──
  listProviders(): Promise<IpcEnvelope<ProviderSummary[]>>
  /** Resolves a product-owned feature key to an exact, verified model target. */
  resolveModelFeature?(input: ResolveModelFeatureInput): Promise<IpcEnvelope<ResolvedModelFeature>>
  chatStart(input: ChatStartInput): Promise<IpcEnvelope<{ taskId: string }>>
  chatCancel(taskId: string): Promise<IpcEnvelope<boolean>>
  imageGenerate(input: ImageGenerateInput): Promise<IpcEnvelope<MediaAsset>>
  imageEdit(input: ImageEditInput): Promise<IpcEnvelope<MediaAsset>>
  videoSubmit(input: VideoSubmitInput): Promise<IpcEnvelope<VideoSubmitResult>>
  /** traceId：运行中查询/取消携带节点运行根 trace；缺失时主进程显式标记关联缺失。 */
  videoCancel(taskId: string, traceId?: string): Promise<IpcEnvelope<boolean>>
  videoTask(taskId: string, traceId?: string): Promise<IpcEnvelope<VideoTaskInfo | null>>
  audioGenerate(input: AudioGenerateInput): Promise<IpcEnvelope<MediaAsset>>
  /** 配音节点：按 config.backend 走 MiniMax 异步或火山语音合成 1.0。 */
  speechGenerate(input: SpeechGenerateInput): Promise<IpcEnvelope<SpeechGenerateResult>>
  /** 本地 IndexTTS 2.5：探测本机运行时（解释器 / 模型目录）。 */
  indexttsRuntime?(): Promise<IpcEnvelope<import('../contracts').IndexTtsRuntimeInfo>>
  /** 本地 IndexTTS 2.5：用参考音频克隆音色合成。 */
  indexttsSynthesize?(
    input: import('../contracts').IndexTtsSynthesizeInput
  ): Promise<IpcEnvelope<import('../types').MediaAsset>>
  /** 音色设计：返回试听音频资产与可复用的 voice_id。 */
  voiceDesign(input: VoiceDesignInput): Promise<IpcEnvelope<VoiceDesignResult>>
  /** 订阅网关事件（流式分片 / 视频进度），返回取消订阅函数。 */
  onEvent(cb: (event: GatewayEvent) => void): () => void

  /**
   * 本机媒体能力探测。执行器将它作为运行前提示/门禁使用；保留为可选方法，
   * 兼容旧版 headless 调用方与纯执行器单测注入的最小 Gateway mock。
   */
  getLocalMediaCapabilities?: () => Promise<IpcEnvelope<LocalMediaCapabilities>>
  getVideoEngineStatus?: () => Promise<IpcEnvelope<VideoEngineStatus>>
  installVideoEngine?: () => Promise<IpcEnvelope<{ started: boolean }>>
  convertVideoDepth?: (input: VideoConversionInput) => Promise<IpcEnvelope<MediaAsset>>
  convertVideoClay?: (input: VideoConversionInput) => Promise<IpcEnvelope<MediaAsset>>
  cancelVideoConversion?: (jobId: string) => Promise<IpcEnvelope<boolean>>

  // ── 本地媒体处理 ──
  cropImage(input: ImageCropTransformInput): Promise<IpcEnvelope<MediaAsset>>
  splitImageGrid(input: ImageSplitTransformInput): Promise<IpcEnvelope<MediaAsset[]>>
  extractVideoFrame(input: VideoFrameTransformInput): Promise<IpcEnvelope<MediaAsset>>
  clipVideo(input: VideoClipTransformInput): Promise<IpcEnvelope<MediaAsset>>
  extractVideoAudio(input: VideoAudioTransformInput): Promise<IpcEnvelope<MediaAsset>>
  soundAdjust(input: SoundAdjustTransformInput): Promise<IpcEnvelope<MediaAsset>>
  /** 去气口：检测并剪掉音频中的静音/呼吸气口，生成新音频资产。 */
  silenceTrim(input: SilenceTrimTransformInput): Promise<IpcEnvelope<MediaAsset>>
  /** 时间线合成：把多段视频/图片/音频按时间线合成为一条 MP4 资产。 */
  composeTimeline?(input: TimelineComposeInput): Promise<IpcEnvelope<MediaAsset>>
  /** 双模式语音转字幕（本地 SenseVoice / 线上火山极速版）。 */
  asrTranscribe?(
    input: import('../contracts').AsrTranscribeInput
  ): Promise<IpcEnvelope<import('../contracts').AsrTranscribeResult>>
  /** 探测本地 ASR 运行时与模型状态。 */
  asrStatus?(): Promise<IpcEnvelope<import('../contracts').AsrLocalStatus>>
  /** 下载本地 SenseVoice 模型。 */
  asrDownloadModel?(): Promise<IpcEnvelope<import('../contracts').AsrLocalStatus>>
  /** 时间线素材元数据（时长/宽高/音轨）；只读探测，未接线时调用方按未知时长处理。 */
  /** Bounded timeline lists must resolve against the current project's asset catalogue. */
  listProjectMedia?(projectId: string): Promise<IpcEnvelope<MediaAsset[]>>
  probeMediaMetadata?(input: MediaMetadataProbeInput): Promise<IpcEnvelope<MediaMetadataProbeResult>>
  separateVocals(input: VocalSeparateInput): Promise<IpcEnvelope<VocalSeparationResult>>
  /** Best-effort cleanup for intermediate assets created inside a composite media operation. */
  deleteMedia?(mediaId: string): Promise<IpcEnvelope<boolean>>
  /**
   * 运行中停止：终止该节点仍在执行的本地媒体变换（ffmpeg 子进程、拆分循环）。
   * 返回实际收到终止信号的作业数量；主进程不可用时调用方静默降级为旧行为。
   */
  cancelMediaTransforms?(input: MediaCancelTransformsInput): Promise<IpcEnvelope<MediaCancelTransformsResult>>
  ttsGenerate(input: TtsGenerateInput): Promise<IpcEnvelope<VoiceCloneResult>>
}
