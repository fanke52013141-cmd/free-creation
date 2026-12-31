// IPC 契约：通道名 + payload 类型 + 统一信封（见《技术框架与规范》§10）

import type {
  ChatMessage,
  GatewayModelInfo,
  ProviderSpecId,
  VideoGenerationMode,
  VideoGenParams
} from '../types'
import type { ImageCropConfig } from '../image-crop'
import type { ImageSplitConfig } from '../image-split'
import type { ImageEditConfig } from '../image-edit'
import type { TtsConfig } from '../tts'
import type { SpeechConfig } from '../speech'
import type { VoiceDesignConfig } from '../voice-design'
import type { SoundAdjustConfig } from '../sound-adjust'
import type { SilenceTrimConfig } from '../silence-trim'
import type {
  VideoFrameConfig,
  VideoClipConfig,
  VideoAudioConfig,
  VocalSeparationConfig
} from '../video-transform'
import type { PalettePreferences } from '../palette-preferences'
import type { WorkspaceProfile } from '../workspace-profile'
import type {
  CreateLibraryCollectionInput,
  CreateLibraryFolderInput,
  RenameLibraryFolderInput,
  CreateLibraryResourceInput,
  CaptureProjectMediaInput,
  CaptureProjectNodesInput,
  LibraryCollection,
  LibraryFolder,
  LibraryResourceDetail,
  LibraryResourceSummary,
  LibraryFavoriteInput,
  LibrarySearchInput,
  PublishLibraryRevisionInput,
  SetLibraryCollectionsInput
} from '../library/types'
import type {
  Capability,
  Connection,
  JsonValue,
  ModelDefinition,
  ModelOperation
} from '@free-creation/model-contracts'

export const IPC = {
  flowStage: {
    list: 'flow-stage:list',
    get: 'flow-stage:get',
    open: 'flow-stage:open',
    save: 'flow-stage:save',
    fork: 'flow-stage:fork',
    archive: 'flow-stage:archive',
    context: 'flow-stage:context',
    discuss: 'flow-stage:discuss',
    discussionScope: 'flow-stage:discussionScope',
    authorizeDiscussion: 'flow-stage:authorizeDiscussion',
    revokeDiscussion: 'flow-stage:revokeDiscussion',
    requestAccess: 'flow-stage:requestAccess',
    revokeAccess: 'flow-stage:revokeAccess',
    feature: 'flow-stage:feature',
    listRevisionHistory: 'flow-stage:listRevisionHistory',
    cloneRevisionHistory: 'flow-stage:cloneRevisionHistory',
    refreshPreview: 'flow-stage:refreshPreview',
    refreshApply: 'flow-stage:refreshApply',
    refreshInspect: 'flow-stage:refreshInspect',
    refreshRecover: 'flow-stage:refreshRecover',
    refreshDiscover: 'flow-stage:refreshDiscover',
    refreshResume: 'flow-stage:refreshResume',
    previewAdoption: 'flow-stage:previewAdoption',
    applyAdoption: 'flow-stage:applyAdoption',
    inspectAdoption: 'flow-stage:inspectAdoption',
    recoverAdoption: 'flow-stage:recoverAdoption',
    cancelAdoption: 'flow-stage:cancelAdoption',
  },
  piCapabilities: { manage: 'pi-capabilities:manage' },
  skillLibrary: {
    catalog: 'skill-library:catalog',
    flowPiGrant: 'skill-library:flow-pi-grant',
    list: 'skill-library:list',
    install: 'skill-library:install'
  },
  flowAgents: {
    methodExport: 'flow-method:export', methodInspect:'flow-method:inspect', methodImportPreview:'flow-method:import-preview',
    review: 'flow-agents:review',
    build: 'flow-agents:build',
    pause: 'flowAgents:pause',
    publication: 'flowAgents:publication',
    // O1：协调器可信状态投影（main→renderer，正常模式可用；来源 agent，仅内部）。
    stateProjection: 'flowAgents:stateProjection',
    run: 'flow-agents:run',
    adoptionPreview:'flow-agents:adoption-preview',
    adoptionReceipt:'flow-agents:adoption-receipt',
    inspect: 'flow-agents:inspect',
    // 流程总览（只读投影）：与外部 flowRun.overview 同一 CoordinationStore.overview 实现。
    overview: 'flow-agents:overview',
    stop: 'flow-agents:stop',
    catalog: 'flow-agents:catalog',
    collaboration: 'flow-agents:collaboration',
    cooperate: 'flow-agents:cooperate',
    stageContextPreview: 'flow-agents:stage-context-preview',
    stageRework: 'flow-agents:stage-rework',
    stageReworkPreview: 'flow-agents:stage-rework-preview',
    definitionPublish: 'flow-agents:definition-publish',
    definitionList: 'flow-agents:definition-list',
    definitionGet: 'flow-agents:definition-get',
    definitionDiff: 'flow-agents:definition-diff',
    // P5：外部 FlowGraph 建图预览（list/preview/authorize/confirm/discard），与外部 op 同一宿主。
    graph: 'flow-agents:graph'
  },
  flowCommands: {
    attach: 'flow-commands:attach',
    detach: 'flow-commands:detach',
    availability: 'flow-commands:availability',
    dispatch: 'flow-commands:dispatch',
    grant: 'flow-commands:grant',
    cancel: 'flow-commands:cancel',
    prepare: 'flow-commands:prepare',
    check: 'flow-commands:check',
    commit: 'flow-commands:commit',
    lookup: 'flow-commands:lookup',
    unknown: 'flow-commands:unknown',
    abort: 'flow-commands:abort'
  },
  flowAssets: {
    submit: 'flow-assets:submit',
    list: 'flow-assets:list',
    read: 'flow-assets:read'
  },
  app: {
    bootstrap: 'app:bootstrap',
    // 纯窗口外观控制：节点流全屏编辑时隐藏 Windows 标题栏覆盖按钮（最小化/最大化/关闭）。
    setTitleBarOverlay: 'app:set-title-bar-overlay'
  },
  project: {
    list: 'project:list',
    create: 'project:create',
    clone: 'project:clone',
    saveWorkspaceProfile: 'project:workspace-profile:save',
    creativeGet: 'project:creative:get',
    creativeUpdate: 'project:creative:update',
    creativeAnchorUpsert: 'project:creative:anchor-upsert',
    creativeAnchorConfirm: 'project:creative:anchor-confirm',
    creativeAnchorDisable: 'project:creative:anchor-disable',
    getConcurrency: 'project:generation-concurrency:get',
    setConcurrency: 'project:generation-concurrency:set',
    concurrencyChanged: 'project:generation-concurrency:changed',
    rename: 'project:rename',
    remove: 'project:delete',
    open: 'project:open',
    save: 'project:save',
    saveSync: 'project:save-sync',
    // T04（F01）：关窗冲突时不再无锁覆盖外部修改，本地最后视图写入恢复副本；
    // 下次打开由用户选择「用恢复副本 / 保留磁盘版」。
    saveRecoveryCopySync: 'project:save-recovery-copy-sync',
    hasRecoveryCopy: 'project:has-recovery-copy',
    readRecoveryCopy: 'project:read-recovery-copy',
    discardRecoveryCopy: 'project:discard-recovery-copy',
    restoreRecoveryCopy: 'project:restore-recovery-copy',
    close: 'project:close',
    export: 'project:export',
    import: 'project:import',
    exportStructure: 'project:export-structure',
    importStructure: 'project:import-structure',
    externalChange: 'project:external-change'
  },
  media: {
    checkProjectFiles: 'media:check-project-files',
    saveRecipe: 'artifact-recipe:save',
    getRecipe: 'artifact-recipe:get',
    import: 'media:import',
    importBuffer: 'media:import-buffer',
    imageCrop: 'media:image-crop',
    imageSplit: 'media:image-split',
    videoFrame: 'media:video-frame',
    videoClip: 'media:video-clip',
    videoAudio: 'media:video-audio',
    soundAdjust: 'media:sound-adjust',
    /** 去气口：静音/呼吸气口检测与裁剪，输出新音频资产。 */
    silenceTrim: 'media:silence-trim',
    videoProbe: 'media:video-probe',
    /** 时间线合成：多段视频/图片/音频按起始毫秒合成为一条 MP4。 */
    timelineCompose: 'media:timeline-compose',
    /** 时间线素材元数据探测（时长/宽高/音轨），只读，不产生资产。 */
    probeMetadata: 'media:probe-metadata',
    videoThumbnails: 'media:video-thumbnails',
    audioWaveform: 'media:audio-waveform',
    vocalSeparate: 'media:vocal-separate',
    localCapabilities: 'media:local-capabilities',
    videoEngineStatus: 'media:video-engine-status',
    videoEngineInstall: 'media:video-engine-install',
    videoConvertDepth: 'media:video-convert-depth',
    videoConvertClay: 'media:video-convert-clay',
    videoConvertCancel: 'media:video-convert-cancel',
    /** 运行中停止：终止该节点仍在执行的本地媒体变换（ffmpeg 子进程/拆分循环）。 */
    cancelTransforms: 'media:cancel-transforms',
    pick: 'media:pick',
    list: 'media:list',
    delete: 'media:delete',
    reveal: 'media:reveal',
    copyPath: 'media:copy-path',
    copyImage: 'media:copy-image',
    readClipboardImage: 'media:read-clipboard-image',
    open: 'media:open',
    batchExport: 'media:batch-export',
    ttsGenerate: 'media:tts-generate',
    /** 本地 IndexTTS 2.5：探测本机运行时。 */
    indexttsDetect: 'media:indextts-detect',
    /** 本地 IndexTTS 2.5：参考音频克隆合成。 */
    indexttsSynthesize: 'media:indextts-synthesize',
    /** 字幕字体列表（内置免费商用 / 已导入本地字体 / 系统字体）。 */
    listFonts: 'media:list-fonts',
    /** 弹出文件框导入用户本地 .ttf/.otf/.ttc/.woff2 字体。 */
    importFont: 'media:import-font',
    /** 按 fileKey 读取字体二进制，供 renderer FontFace 注册以对齐导出。 */
    readFont: 'media:read-font',
    /** 双模式语音转字幕（本地 SenseVoice / 线上火山极速版）。 */
    asrTranscribe: 'media:asr-transcribe',
    /** 探测本地 ASR 运行时与模型可用性。 */
    asrStatus: 'media:asr-status',
    /** 下载本地 SenseVoice int8 模型到 userData/models/sense-voice。 */
    asrDownloadModel: 'media:asr-download-model'
  },
  composite: {
    search: 'composite:search',
    draftGet: 'composite:draft:get',
    draftSave: 'composite:draft:save',
    validate: 'composite:validate',
    publish: 'composite:publish',
    versionGet: 'composite:version:get',
    versionList: 'composite:version:list',
    archive: 'composite:archive',
    references: 'composite:references',
    delete: 'composite:delete',
    verify: 'composite:verify',
    upgradePreview: 'composite:upgrade:preview',
    runStart: 'composite:run:start',
    runStep: 'composite:run:step',
    runFinish: 'composite:run:finish',
    runWait: 'composite:run:wait',
    runStepOutput: 'composite:run:step-output',
    runGet: 'composite:run:get',
    runList: 'composite:run:list'
  },
  workspace: {
    listTemplates: 'workspace:templates:list',
    saveTemplate: 'workspace:templates:save',
    renameTemplate: 'workspace:templates:rename',
    updateTemplate: 'workspace:templates:update',
    deleteTemplate: 'workspace:templates:delete',
    listSnapshots: 'workspace:snapshots:list',
    captureCanvasHistory: 'workspace:canvas-history:capture',
    previewCanvasRestore: 'workspace:canvas-history:preview',
    commitCanvasRestore: 'workspace:canvas-history:commit',
    readCanvasRestore: 'workspace:canvas-history:receipt',
    saveSnapshot: 'workspace:snapshots:save',
    deleteSnapshot: 'workspace:snapshots:delete',
    getPalettePreferences: 'workspace:palette-preferences:get',
    savePalettePreferences: 'workspace:palette-preferences:save',
    recordImageGenerationTiming: 'workspace:image-generation-timing:record',
    getImageGenerationTimings: 'workspace:image-generation-timings:get',
    recordGenerationTiming: 'workspace:generation-timing:record',
    getGenerationTimings: 'workspace:generation-timings:get'
  },
  library: {
    previewFiles: 'library:preview-files',
    listCategories: 'library:categories:list',
    saveCategory: 'library:categories:save',
    deleteCategory: 'library:categories:delete',
    discardMaterialization: 'library:materialize:discard',
    search: 'library:search',
    detail: 'library:detail',
    create: 'library:create',
    captureProjectMedia: 'library:capture-project-media',
    captureProjectNodes: 'library:capture-project-nodes',
    publishRevision: 'library:publish-revision',
    archive: 'library:archive',
    setFavorite: 'library:set-favorite',
    delete: 'library:delete',
    listCollections: 'library:collections:list',
    createCollection: 'library:collections:create',
    setCollections: 'library:collections:set',
    listFolders: 'library:folders:list',
    createFolder: 'library:folders:create',
    renameFolder: 'library:folders:rename',
    deleteFolder: 'library:folders:delete',
    setResourceFolder: 'library:folders:set-resource',
    materialize: 'library:materialize',
    export: 'library:export',
    import: 'library:import'
  },
  gateway: {
    // P2 密钥包通道（.cskeys v2 指定设备发放）。seal 需 credentials.export 能力。
    keys: {
      exportCredential: 'gateway:keys:export-credential',
      listConnections: 'gateway:keys:list-connections',
      sealPackage: 'gateway:keys:seal-package',
      previewPackage: 'gateway:keys:preview-package',
      importPackage: 'gateway:keys:import-package'
    },
    providers: 'gateway:providers:list',
    executableProviders: 'gateway:providers:executable',
    saveProvider: 'gateway:providers:save',
    deleteProvider: 'gateway:providers:delete',
    exportProviders: 'gateway:providers:export',
    importProviders: 'gateway:providers:import',
    testProvider: 'gateway:providers:test',
    probeProvider: 'gateway:providers:probe',
    dreaminaLogout: 'gateway:dreamina:logout',
    dreaminaLoginStart: 'gateway:dreamina:login:start',
    dreaminaLoginCheck: 'gateway:dreamina:login:check',
    qianwenStatus: 'gateway:qianwen:status',
    qianwenLoginOpen: 'gateway:qianwen:login:open',
    qianwenLoginHide: 'gateway:qianwen:login:hide',
    qianwenLogout: 'gateway:qianwen:logout',
    chatStart: 'gateway:chat:start',
    chatCancel: 'gateway:chat:cancel',
    imageGenerate: 'gateway:image:generate',
    cancelPendingGeneration: 'gateway:generation:cancel-pending',
    imageEdit: 'gateway:image:edit',
    videoSubmit: 'gateway:video:submit',
    videoCancel: 'gateway:video:cancel',
    videoTask: 'gateway:video:task',
    audioGenerate: 'gateway:audio:generate',
    speechGenerate: 'gateway:speech:generate',
    voiceDesign: 'gateway:voice:design',
    event: 'gateway:event'
  },
  models: {
    connections: 'models:connections:list',
    saveConnection: 'models:connections:save',
    definitions: 'models:definitions:list',
    saveDefinition: 'models:definitions:save',
    deleteDefinition: 'models:definitions:delete',
    deleteDefinitions: 'models:definitions:delete-many',
    deleteConnection: 'models:connections:delete',
    discover: 'models:connections:discover',
    validate: 'models:definitions:validate',
    validateAgentToolCalling: 'models:definitions:validate-agent-tool-calling',
    saveBinding: 'models:bindings:save',
    bindings: 'models:bindings:list',
    resolveBinding: 'models:bindings:resolve'
  },
  diagnostics: {
    nodeRunEvent: 'diagnostics:node-run:event',
    exportNodeRun: 'diagnostics:node-run:export',
    // L01/L02 统一事件底座：renderer→main 结构化事件、只读查询与健康状态。
    event: 'diagnostics:event',
    query: 'diagnostics:query',
    health: 'diagnostics:health',
    // L05：整流程诊断包导出（manifest/events/summary/coverage）。
    exportBundle: 'diagnostics:export-bundle'
  },
  // 窗口 chrome：真·系统全屏切换与状态回推（仅视图层，不涉及业务数据）。
  windowChrome: {
    setFullscreen: 'window-chrome:set-fullscreen',
    fullscreenState: 'window-chrome:fullscreen-state'
  },
  // 授权窗专用通道：仅注册在锁定/未授权状态的隔离窗口（src/main/ipc/license.ipc.ts），
  // 业务窗口与外部 Agent 没有任何授权操作入口（方案 §3.3）。
  license: {
    getStatus: 'license:get-status',
    probeDevice: 'license:probe-device',
    exportRequest: 'license:export-request',
    importChallenge: 'license:import-challenge',
    exportProof: 'license:export-proof',
    importLicense: 'license:import-license',
    importPolicy: 'license:import-policy',
    getDiagnostic: 'license:get-diagnostic',
    exitApp: 'license:exit-app'
  }
} as const

export type IpcEnvelope<T> =
  { ok: true; data: T } | { ok: false; error: { code: string; message: string } }

export interface LicenseSummary {
  state: 'unlicensed' | 'checking' | 'active' | 'locked'
  capabilities: string[]
  term: 'days' | 'permanent' | null
  expiresAt: number | null
}

export interface BootstrapInfo {
  lastProjectId: string | null
  license: LicenseSummary
}

export interface NodeRunDiagnosticRecord {
  runId: string
  status: string
  startedAt: number
  finishedAt?: number
  durationMs?: number
  inputs: Record<string, Array<{ nodeId: string; portId: string }>>
  outputPorts?: string[]
  error?: { phase: string; reason: string }
  target?: {
    operation: string
    featureKey?: string
    providerId?: string
    providerName?: string
    modelId?: string
    modelName?: string
  }
  trace?: Array<{ at: number; phase: string; level: 'info' | 'error'; message: string }>
}

export interface NodeRunLogEventInput {
  projectId: string
  nodeId: string
  nodeType: string
  runId: string
  phase: string
  level: 'info' | 'error'
  message: string
}

// ── 网关调用的诊断上下文（L03）──────────────────────────────────────────────
// renderer 执行器 → preload → IPC → main gateway 逐层透传；main 侧会重新校验
// 并覆盖自身会话/时间信息。只携带关联 ID 与模型身份，绝不携带请求正文。

export interface GatewayDiagnosticsContext {
  traceId?: string
  spanId?: string
  parentSpanId?: string
  runId?: string
  nodeId?: string
  nodeType?: string
  nodeExecutionId?: string
  /** 一次逻辑网关调用的本地 ID；自动重试期间由调用方保持不变。 */
  requestId?: string
  projectId?: string
  /** 批次/子项（多张生图等）。 */
  batchId?: string
  itemId?: string
  /** 本地异步任务 ID（视频任务恢复等），与 requestId 区分。 */
  taskId?: string
  /** 恢复/旧路径场景：旧 trace 未知，显式标记关联缺失（不补造时间线）。 */
  correlationMissing?: boolean
}

export interface ExportNodeRunDiagnosticsInput {
  projectId: string
  nodeId: string
  nodeType: string
  nodeTitle: string
  runs: NodeRunDiagnosticRecord[]
  /** Values used only to redact older error messages; never written to the report. */
  redactValues?: string[]
}

// ── 统一诊断事件底座（L01/L02）──────────────────────────────────────────────

/** renderer→main 批量上报；事件体由 main 用 zod 校验，未知/非法内容拒绝并计数。 */
export interface ReportDiagnosticsEventsInput {
  events: unknown[]
}

export interface DiagnosticsQueryInput {
  traceId?: string
  runId?: string
  requestId?: string
  nodeId?: string
  level?: 'debug' | 'info' | 'warn' | 'error' | 'fatal'
  /** epoch ms 时间窗（可只给一侧）。 */
  since?: number
  until?: number
  limit?: number
}

export interface DiagnosticsQueryResult {
  events: import('../observability').DiagnosticsEvent[]
  /** 结果是否因达到 limit 被截断。 */
  truncated: boolean
  /** 读取时跳过的坏行（尾部残缺 JSON 等）。 */
  badLines: number
  scannedShards: number
}

export interface ExportDiagnosticsBundleInput {
  /** 导出范围：一次流程（traceId）、一次节点运行（runId）或时间窗；可组合。 */
  scope: {
    traceId?: string
    runId?: string
    since?: number
    until?: number
  }
  /** 可选的人类可读标注（写入 manifest；不含正文）。 */
  label?: string
}

export interface ExportDiagnosticsBundleResult {
  path: string
  totalEvents: number
  truncated: boolean
  bytes: number
  badLines: number
}

export interface DiagnosticsHealthSnapshot {
  available: boolean
  sessionId: string
  degraded: boolean
  received: number
  written: number
  queueDepth: number
  queueBytes: number
  droppedTotal: number
  writeFailures: number
  lastWriteErrorAt?: string
  badLines: number
  /** 有界内存环保存的关键丢失/故障摘要。 */
  incidentLog: Array<{ at: string; kind: string; detail: string }>
}

// ── 新模型模块（与 legacy gateway providers 完全独立）──────────────────────

export interface SaveModelConnectionInput {
  id: string
  name: string
  protocol: Connection['protocol']
  baseUrl: string
  /** 省略时保留已保存的密钥；绝不会回传到 renderer。 */
  apiKey?: string
  headers?: Record<string, string>
  metadata?: Record<string, unknown>
  enabled?: boolean
}

export interface SaveModelDefinitionInput {
  id: string
  connectionId: string
  name: string
  modelId: string
  capabilities: Capability[]
  metadata?: Record<string, unknown>
  enabled?: boolean
}

export interface DeleteModelDefinitionInput {
  modelDefinitionId: string
}

export interface DeleteModelDefinitionsInput {
  modelDefinitionIds: string[]
}

export interface DeleteModelConnectionInput {
  connectionId: string
}

/** A redacted result of the provider's optional OpenAI-compatible /models endpoint. */
export interface DiscoverModelDefinitionsInput {
  connectionId: string
}

export interface DiscoveredModel {
  id: string
  name: string
  /** Local CLI declarations, not proof of account access or validation. */
  modality?: 'image' | 'video'
  capabilities?: Capability[]
}

export interface ValidateModelDefinitionInput {
  connectionId: string
  modelDefinitionId: string
  operation: ModelOperation
  /** 真实验证会按该模型的最低请求计费，调用方必须显式确认。 */
  chatCheck?: import('@free-creation/model-contracts').ChatCheck
  allowCost: true
}

/** A deliberate two-request structured-tool probe that can be reused by Agent runs. */
export interface ValidateAgentToolCallingInput {
  connectionId: string
  modelDefinitionId: string
  /** The probe sends real provider requests and may incur a charge. */
  allowCost: true
}

export interface ModelValidationResult {
  status: 'unverified' | 'validating' | 'verified' | 'failed' | 'unsupported'
  message: string
  action?: string
  checkedAt: string
}

export interface SaveModelFeatureBindingInput {
  featureKey: string
  connectionId: string
  modelDefinitionId: string
  operation: ModelOperation
  enabled?: boolean
  overrides?: Record<string, JsonValue>
}

export interface ResolveModelFeatureInput {
  featureKey: string
  operation: ModelOperation
}

/** Redacted execution target: it deliberately never contains a connection secret. */
export interface ResolvedModelFeature {
  featureKey: string
  providerId: string
  modelId: string
  operation: ModelOperation
  modelKey: string
}

export interface ModelCatalogSnapshot {
  connections: Connection[]
  models: ModelDefinition[]
}

export interface CreateProjectInput {
  name: string
  workspaceProfile?: WorkspaceProfile
}

export interface CloneProjectInput {
  sourceId: string
  name: string
}

export interface SaveWorkspaceProfileInput {
  projectId: string
  workspaceProfile: WorkspaceProfile
}

export interface LibraryMaterializeInput {
  nodeBindings?: Array<{ componentId: string; nodeId: string }>
  projectId: string
  resourceId: string
  revisionId: string
  componentIds: string[]
}

export interface LibrarySearchResult {
  items: LibraryResourceSummary[]
  nextCursor: string | null
}

export interface LibraryMaterializeResult {
  usageId: string
  componentAssets: Array<{ componentId: string; asset: import('../types').MediaAsset }>
  assets: import('../types').MediaAsset[]
  textComponents: import('../library/types').LibraryResourceComponent[]
}

export interface LibraryExportInput {
  resourceIds?: string[]
}

export interface LibraryDetailInput {
  resourceId: string
  revisionId?: string
}

export interface LibraryArchiveInput {
  resourceId: string
  archived: boolean
}

export type {
  CreateLibraryCollectionInput,
  CreateLibraryFolderInput,
  RenameLibraryFolderInput,
  CreateLibraryResourceInput,
  CaptureProjectMediaInput,
  CaptureProjectNodesInput,
  LibraryCollection,
  LibraryFolder,
  LibraryResourceDetail,
  LibraryResourceSummary,
  LibraryFavoriteInput,
  LibrarySearchInput,
  PublishLibraryRevisionInput,
  SetLibraryCollectionsInput
}

export interface RenameProjectInput {
  id: string
  name: string
}

export interface SaveProjectInput {
  id: string
  /** Old image-only clients use the same scoped notification semantics. */
  backgroundImage?: true
  /** Detached execution writes can race a project reopening in the same renderer. */
  backgroundGeneration?: true
  tldrawSnapshot?: unknown
  graph?: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
  /**
   * 乐观锁：renderer 记住上次成功保存返回的 graphVersion，保存前以此校验；
   * 不匹配（画布外有 Agent/其他写入）返回 REVISION_CONFLICT 而不是静默覆盖。
   */
  expectedGraphVersion?: number
}

export interface ExportCanvasStructureInput {
  id: string
  name: string
  snapshot: unknown
  graph: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
}

export interface ImportCanvasStructureResult {
  projectName: string
  nodeCount: number
  graph: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
  tldrawSnapshot: unknown
}

export interface ImportMediaBufferInput {
  projectId: string
  mime: string
  name?: string
  data: Uint8Array
}

/**
 * 本地媒体变换输入的公共字段。
 * `nodeId` 是可选的取消关联：执行器传入发起节点后，运行中停止可以
 * 通过 `media:cancel-transforms` 终止该节点仍在执行的本地变换
 * （ffmpeg 子进程、拆分循环）；不传则该次调用不可取消，行为与旧版一致。
 */
export interface MediaTransformSourceInput {
  projectId: string
  sourceMediaId: string
  /** 发起本次变换的节点 ID；仅用于取消关联，不进入媒体元数据。 */
  nodeId?: string
  /** Per execution cancellation scope; absent for legacy callers. */
  executionId?: string
}

export interface ImageCropTransformInput extends MediaTransformSourceInput {
  config: ImageCropConfig
}

export interface ImageSplitTransformInput extends MediaTransformSourceInput {
  config: ImageSplitConfig
}

export interface VideoTransformSourceInput extends MediaTransformSourceInput {}

export interface VideoFrameTransformInput extends VideoTransformSourceInput {
  config: VideoFrameConfig
}

export interface VideoClipTransformInput extends VideoTransformSourceInput {
  requireExactRange?: boolean
  config: VideoClipConfig
}

export interface VideoAudioTransformInput extends VideoTransformSourceInput {
  sourceKind?: 'video' | 'audio'
  requireExactRange?: boolean
  config: VideoAudioConfig
}

export interface SoundAdjustTransformInput extends VideoTransformSourceInput {
  kind: 'audio' | 'video'
  config: SoundAdjustConfig
}

/** 去气口：只处理音频；engine 等参数在 SilenceTrimConfig。 */
export interface SilenceTrimTransformInput extends VideoTransformSourceInput {
  config: SilenceTrimConfig
}

/** 只读取当前项目内视频的元信息，供时间轴精确显示；不产生媒体资产。 */
export interface VideoProbeInput extends VideoTransformSourceInput {}

export interface VideoProbeResult {
  durationMs: number
  /** 源视频的平均帧率；不可用时为 null，时间轴仍以毫秒为准。 */
  fps: number | null
  hasAudio: boolean
}

/** 时间线合成片段：mediaId 由主进程解析成绝对路径，渲染进程不接触本地绝对路径。 */
export interface TimelineComposeClipInput {
  kind: 'video' | 'image' | 'audio'
  mediaId: string
  /** 时间线起点（毫秒） */
  startMs: number
  /** 时间线上的长度（毫秒） */
  durationMs: number
  /** 源素材内起点（毫秒） */
  inMs?: number
  sourceDurationMs?: number
  /** 0..1；0 表示该片段静音 */
  volume?: number
}

export interface TimelineComposeSubtitleInput {
  startMs: number
  endMs: number
  text: string
  style: import('../subtitle-layout').TimelineSubtitleStyle
}

export interface TimelineComposeInput {
  projectId: string
  nodeId: string
  /** Per execution cancellation scope; absent for legacy callers. */
  executionId?: string
  width: number
  height: number
  frameRate: number
  /** 可见画面轨由底至顶，同轨按时间升序；重叠区间后传入的画面在上 */
  clips: TimelineComposeClipInput[]
  /** 音频轨，各自按 startMs 对齐混入 */
  audioClips?: TimelineComposeClipInput[]
  /** 可选字幕：与预览共用同一排版器渲染透明 PNG 并硬烧录到成片。 */
  subtitles?: TimelineComposeSubtitleInput[]
}

export interface FontListItem {
  family: string
  label: string
  source: 'builtin' | 'custom' | 'system'
  fileKey?: string
}

export type AsrBackendKind = 'local' | 'volc-flash'

export interface AsrTranscribeConfig {
  backend: AsrBackendKind
  /** 线上模式（volc-flash）绑定「模型设置」里的火山供应商 ID（缺省自动取首个 volc-speech / volcengine）。 */
  providerId?: string
  language?: 'auto' | 'zh' | 'en' | 'yue' | 'ja' | 'ko'
  maxCharsPerLine?: number
  maxDurationMs?: number
}

export interface AsrTranscribeInput {
  projectId: string
  nodeId: string
  /** Per execution cancellation scope; absent for legacy callers. */
  executionId?: string
  /** 源媒体 ID（audio 或 video），二选一；或传 audioClips 由轨道线一键识别先混音。 */
  sourceMediaId?: string
  kind?: 'audio' | 'video'
  /** 轨道线一键识别：直接传入时间线音轨/带原声视频片段，主进程混成单条 WAV 后识别。 */
  timelineAudioClips?: TimelineComposeClipInput[]
  config: AsrTranscribeConfig
}

export interface AsrTranscribeResult {
  subtitle: import('../subtitle-segmenter').VoiceSubtitlePayload
  text: string
  backend: AsrBackendKind
  chunkCount: number
  durationMs: number
}

export interface AsrLocalStatus {
  available: boolean
  addonAvailable: boolean
  modelAvailable: boolean
  modelDir: string
  message: string
}

/** 时间线素材元数据：一次探测返回时长、尺寸、帧率与音轨信息。 */
export interface MediaMetadataProbeInput {
  projectId: string
  mediaId: string
}

export interface MediaMetadataProbeResult {
  kind: 'image' | 'video' | 'audio' | 'unknown'
  durationMs: number | null
  width: number | null
  height: number | null
  fps: number | null
  hasAudio: boolean
  sampleRate: number | null
  channels: number | null
}

/** 时间轴缩略图请求：均匀采样指定数量的帧返回 data URL 数组。 */
export interface VideoThumbnailsInput extends VideoTransformSourceInput {
  count: number
}

export interface VideoThumbnailsResult {
  /** 与 count 等长的 data URL 数组（JPEG）。 */
  thumbnails: string[]
}

/** 音频波形采样请求：返回归一化振幅数组供前端绘制。 */
export interface AudioWaveformInput {
  projectId: string
  sourceMediaId: string
  /** 采样点数；建议 200-400。 */
  samples: number
}

export interface AudioWaveformResult {
  /** 归一化到 [0,1] 的峰值数组。 */
  peaks: number[]
  sampleRate: number
}

export interface VocalSeparateInput extends MediaTransformSourceInput {
  config: VocalSeparationConfig
}

/**
 * 运行中停止时终止本地媒体变换。通过 projectId + nodeId + executionId 关联；
 * 主进程终止该节点名下仍在执行的 ffmpeg/拆分作业，已落盘的半成品按
 * 各变换的回滚规则清理，不产生孤儿资产。
 */
export interface MediaCancelTransformsInput {
  projectId: string
  nodeId: string
  /** Per execution cancellation scope; absent for legacy callers. */
  executionId?: string
}

export interface MediaCancelTransformsResult {
  /** 实际收到终止信号的本地作业数量；0 表示该节点没有进行中的本地变换。 */
  cancelled: number
}

export interface VocalSeparationResult {
  vocals: import('../types').MediaAsset
  /** 仅当 config.outputAccompaniment=true 时存在。 */
  accompaniment?: import('../types').MediaAsset
}

/** 本机媒体工具只读探测结果；用于在配置阶段提示，不能替代执行时的真实错误处理。 */
export interface LocalToolCapability {
  available: boolean
  message: string
}

export interface LocalMediaCapabilities {
  ffmpeg: LocalToolCapability
  ffprobe: LocalToolCapability
  audioSeparator: LocalToolCapability
  /** 去气口 vad 引擎：ONNX 运行时可加载且 silero_vad.onnx 模型文件存在。 */
  sileroVad: LocalToolCapability
}

/** State of the app-managed local CUDA runtime used by the video conversion nodes. */
export interface VideoEngineStatus {
  pythonAvailable: boolean
  ready: boolean
  installing: boolean
  progress: string
  message: string
  gpuName?: string
}

export interface VideoConversionInput {
  projectId: string
  sourceMediaId: string
  /** Stable for one run so the UI can cancel its active child process. */
  jobId: string
  config:
    import('../video-conversion').VideoDepthConfig | import('../video-conversion').VideoClayConfig
}

// ── MiniMax 云端语音复刻 ──

export interface TtsGenerateInput {
  projectId: string
  /** Correlates the renderer node run with main-process voice-clone logs. */
  runId?: string
  nodeId?: string
  /** 运行根 trace；主进程阶段事件据此建立祖先关联，缺失时显式标记 correlationMissing。 */
  traceId?: string
  /** 参考音频（音色来源）在本地图库中的 mediaId。 */
  referenceAudioId: string
  /** 云端音色克隆参数。 */
  config: TtsConfig
}

/** 语音复刻结果，包含可复用的 MiniMax voice_id。 */
export interface VoiceCloneResult {
  voiceId: string
  /** 千问音色绑定的目标合成模型（target_model）。 */
  targetModel?: string
  /** 音色审核/部署状态（如 OK、DEPLOYING）。 */
  voiceStatus?: string
}

// ── 本地工作区状态（模板与手动历史版本）──

export interface WorkflowTemplateRecord {
  id: string
  name: string
  createdAt: number
  nodes: unknown[]
  edges: unknown[]
  nodeCount: number
}

export interface SaveWorkflowTemplateInput {
  name: string
  nodes: unknown[]
  edges: unknown[]
  nodeCount: number
}

export interface HistorySnapshotRecord {
  id: string
  label: string
  timestamp: number
  nodeCount: number
  snapshot: unknown
}

export interface SaveHistorySnapshotInput {
  projectId: string
  label: string
  nodeCount: number
  snapshot: unknown
}

/** 本机 UI 偏好；不属于项目文件，导入导出不会携带。 */
export type { PalettePreferences }

/**
 * 单次图片生成请求的本机耗时样本。它刻意不包含 prompt、项目 ID、媒体 ID 或供应商密钥：
 * 这份数据只用于估算同一供应商/模型的完成进度，且不随项目导入导出。
 */
export interface ImageGenerationTimingSample {
  /** 一次生图请求的稳定匿名 ID；主进程以它幂等去重，重载界面不会重复采样。 */
  runId: string
  providerKey: string
  modelKey: string
  /** v1 旧记录无档位。缺失不代表 1K。 */
  resolution?: string
  /** 一次请求的真实输出张数；逐张请求各记录一次，不用整个节点的总时长除张数。 */
  imageCount?: number
  durationMs: number
  recordedAt: number
}

/** 生成任务的匿名工作量特征；不保存提示词、项目或媒体标识。 */
export interface GenerationTimingFeatures {
  textUnits?: number
  targetDurationSec?: number
  sourceDurationSec?: number
  sourceFps?: number
  imageCount?: number
  resolution?: string
  mode?: string
}

export interface GenerationTimingSample extends GenerationTimingFeatures {
  /** 成功操作的匿名幂等键；按资产、视频原任务或独立执行实例去重，不能直接用工作流 runId。 */
  sampleId: string
  operation: string
  providerKey: string
  modelKey: string
  durationMs: number
  recordedAt: number
}

// ── 模型网关契约 ──

export interface SaveProviderInput {
  /** 有 id 为更新，无 id 为新建 */
  id?: string
  name: string
  specId: ProviderSpecId
  baseURL: string
  /** 新建时必填；更新时留空代表保留主进程已保存的密钥。 */
  apiKey?: string
  models: GatewayModelInfo[]
}

export interface TestProviderResult {
  models: string[]
  message: string
}

/** 供应商协议自检：一条「该协议会这样发请求」的可核对记录。 */
export interface ProviderProbeOutcome {
  /**
   * pass 只在端点可达且回执不含鉴权语义时给出；判定刻意保守，宁可 unknown 也不
   * 能把「我没验证成」说成「你的密钥没问题」。
   */
  status: 'pass' | 'fail' | 'unknown'
  httpStatus?: number
  detail: string
}

export interface ProviderProbeItem {
  id: string
  label: string
  method: 'GET' | 'POST'
  url: string
  /** 将要发送的请求体（密钥已掩码）；只读探测项没有请求体 */
  body?: string
  /** 仍然缺失的必填项；非空时不提供真实调用 */
  missing: string[]
  /** free 由自检自动探测（零计费）；paid 必须用户逐条确认后才真实提交 */
  cost: 'free' | 'paid'
  probe?: ProviderProbeOutcome
}

export interface ProbeProviderInput extends SaveProviderInput {
  /** 要真实调用的条目 id；缺省表示只做免费预览与只读探测 */
  runItemId?: string
  /** 必须显式为 true 才允许计费调用，防止误触 */
  allowCost?: true
}

export interface ProbeProviderResult {
  items: ProviderProbeItem[]
  summary: string
}

/**
 * 即梦本机 CLI 的 OAuth 设备流登录材料（设置面板用）。
 * `already` 表示本机已有有效登录态，CLI 直接复用了它，不需要用户再授权。
 */
export interface DreaminaLoginMaterial {
  status: 'already' | 'pending' | 'failed'
  verificationUri?: string
  userCode?: string
  deviceCode?: string
  expiresAt?: string
  message: string
}

/** 一次 checklogin 的结论：面板据此决定继续轮询、停止还是提示重新发起。 */
export interface DreaminaLoginCheckResult {
  status: 'pending' | 'success' | 'expired' | 'failed'
  message: string
}

/** 千问创作网页会话状态：登录态来自内嵌浏览器窗口的持久 Cookie，积分走网页额度。 */
export interface QianwenSessionStatus {
  loggedIn: boolean
  totalCredit?: number
  windowOpen?: boolean
}

export interface ChatStartInput {
  providerId: string
  modelId: string
  /** Required for user image attachments; main validates ownership before reading. */
  projectId?: string
  system?: string
  messages: ChatMessage[]
  temperature?: number
  maxTokens?: number
  /** Graph JSON executor pins one verified feature/model and bounds the actual SDK body. */
  flowJsonModel?: import('../agent-flow/flow-json-model').FlowJsonModelPin
  reasoningEffort?: import('@free-creation/model-contracts').ReasoningEffort
  nodeAgent?: import('../engine/skill-agent').NodeAgentRequest
  imageSkill?: import('../chat-image-skill').ChatImageSkillTarget
  /** Bounded tool loop; absent preserves the existing three-step image dialogue. */
  toolStepLimit?: number
  /** 诊断关联（L03）；main 侧只取 ID/模型身份，不读正文。 */
  diagnostics?: GatewayDiagnosticsContext
}

/** Business identity; never infer an execution lease from diagnostic labels. */
export interface IterationIdentity {
  loopId: string
  itemId: string
  itemRunId: string
}
export interface GenerationScope {
  /** A resume may retrieve an existing receipt only. Never authorize a new submission. */
  recoveryOnly?: true
  nodeId: string
  iteration?: IterationIdentity
  index?: number
  count?: number
  /** 外部 Run 任务 ID；主进程据此在付费提交前写断点台账。 */
  externalTaskId?: string
}

export interface ImageGenerateInput {
  generation?: GenerationScope
  projectId: string
  providerId: string
  modelId: string
  prompt: string
  /** 传 'auto' 或留空表示用服务端默认 */
  size?: string
  /** 参考图（本地图库 mediaId，主进程转 base64 data URL 作为图生图输入） */
  referenceMediaId?: string
  /** 多参考图（真实 many 端口的稳定顺序）；与旧 referenceMediaId 合并去重后提交。 */
  referenceMediaIds?: string[]
  /** 种子：固定后可复现同一张图，0 或留空表示随机 */
  seed?: number
  /** 宽高比（部分供应商支持） */
  aspectRatio?: string
  /** Vidu Image 2.6 only; GIF presets determine geometry and frame count. */
  outputFormat?: import('../image-capabilities').ImageOutputFormat
  gifPreset?: import('../image-capabilities').ImageGifPreset
  /** 分辨率档位（1k/1.5k/2k/4k）；仅当供应商能力表声明支持时由网关提交 */
  resolution?: string
  /** 透明背景；仅能力表声明 supportsTransparentBackground 的供应商会携带该字段 */
  background?: 'transparent'
  /** 诊断关联（L03）；main 侧只取 ID/模型身份，不读提示词。 */
  diagnostics?: GatewayDiagnosticsContext
}

export interface ImageEditInput {
  generation?: GenerationScope
  projectId: string
  sourceMediaId: string
  providerId: string
  modelId: string
  prompt: string
  size?: string
  config: ImageEditConfig
}

export interface VideoSubmitInput {
  iteration?: IterationIdentity
  /** 外部 Run 任务 ID；主进程据此在付费提交前写断点台账。 */
  externalTaskId?: string
  flowCommand?: import('../agent-flow/commands').CommandLease
  projectId: string
  nodeId: string
  providerId: string
  modelId: string
  prompt: string
  /** 诊断关联（L04）；main 侧只取 ID/模型身份，不读提示词。 */
  diagnostics?: GatewayDiagnosticsContext
  /** 协议模式由节点配置明确选择，不能再根据“第几根线”猜测。 */
  mode?: VideoGenerationMode
  params?: VideoGenParams
  /** 首帧图（本地图库 mediaId，主进程转 base64 data URL 上传） */
  firstFrameMediaId?: string
  /** H3 等首尾帧协议的尾帧图；与首帧一样是明确的正式输入。 */
  lastFrameMediaId?: string
  /**
   * 多模态参考图片。顺序就是提示词中“图片 1 / 图片 2”的稳定顺序；
   * 首尾帧不混入此数组，避免角色和语义被悄悄混淆。
   */
  referenceImageMediaIds?: string[]
  /** 可选的多段运动参考视频；顺序来自 video.in-reference-video 的真实连线。 */
  referenceVideoMediaIds?: string[]
  /**
   * @deprecated 仅保留给已在运行中的旧调用；新代码一律使用 referenceVideoMediaIds。
   * 不作为节点契约的一部分。
   */
  referenceVideoMediaId?: string
  /** 多模态参考音频；不能把它伪装成输出配乐。 */
  referenceAudioMediaIds?: string[]
}

export interface VideoSubmitResult {
  taskId: string
}

// ── 音频生成（TTS）──

export interface AudioGenerateInput {
  projectId: string
  providerId: string
  modelId: string
  /** 要朗读的文本 */
  text: string
  /** 音色（部分供应商支持） */
  voice?: string
  /** 输出格式 */
  format?: string
  /** MiniMax 非流式合成可选的 AIGC 音频水印。 */
  aigcWatermark?: boolean
  /** 诊断关联（L03/L04）。 */
  diagnostics?: GatewayDiagnosticsContext
}

// ── 配音节点：模型驱动的语音合成 ──

/**
 * 配音节点的合成请求。`config.backend` 决定主进程走哪条协议：
 * minimax（异步 t2a_async_v2）/ volc（火山语音合成 1.0 tts/create）。
 */
export interface SpeechGenerateInput {
  generation?: GenerationScope
  projectId: string
  providerId: string
  modelId: string
  /** 已与上游文本合并后的朗读正文。 */
  text: string
  /** MiniMax 音色档案里的 voice_id（上游「音色设计」节点或节点内填写）；火山使用节点内 speaker。 */
  voiceId: string
  /** 火山语音合成 1.0 可选参考音频；引用本地素材库中的 1～3 个音频资产。 */
  referenceAudioIds?: string[]
  config: SpeechConfig
}

/** 火山语音合成 1.0 返回的字幕时间轴。 */
export interface SpeechSubtitleSentence {
  start_time: number
  end_time: number
  text: string
  words?: unknown[]
}

export interface SpeechSubtitle {
  text: string
  sentences: SpeechSubtitleSentence[]
}

export interface SpeechGenerateResult {
  asset: import('../types').MediaAsset
  /** 仅火山语音合成 1.0 在 enableSubtitle 打开时存在。 */
  subtitle?: SpeechSubtitle
  /**
   * 本次真正生效的音色 ID，用于产物溯源。只有网关能确定的才写：MiniMax 空值会兜底成
   * 系统音色；火山留空时服务端可能采用默认音色，因此不写——绝不拿"用户没填"冒充
   * "用了默认音色"。
   */
  voiceId?: string
}

// ── 本地 IndexTTS 2.5（本机推理，不经过模型网关）──

/** 本地 IndexTTS 运行时探测结果；missingRuntime 时 reason 给可操作提示。 */
export interface IndexTtsRuntimeInfo {
  ready: boolean
  pythonPath: string | null
  modelDir: string | null
  reason: string | null
}

export interface IndexTtsSynthesizeInput {
  projectId: string
  nodeId: string
  /** Per execution cancellation scope; absent for legacy callers. */
  executionId?: string
  /** 已与上游文本合并后的朗读正文。 */
  text: string
  /** 参考音频素材 ID（节点内上传或连线输入二选一，执行器已解析）。 */
  referenceAudioId: string
  /** 空串表示自动探测解释器。 */
  pythonPath?: string
  /** 空串表示自动探测模型目录。 */
  modelDir?: string
  device?: 'cuda' | 'cpu'
  fp16?: boolean
  durationFactor?: number
  lang?: string
}

// ── 音色设计节点（MiniMax voice_design）──

export interface VoiceDesignInput {
  projectId: string
  providerId: string
  /** 音色描述（已与上游文本合并）。 */
  prompt: string
  config: VoiceDesignConfig
}

export interface VoiceDesignResult {
  /** 试听音频（MiniMax 服务端 hex / 千问 Base64 解码后落盘的本地资产）。 */
  asset: import('../types').MediaAsset
  /** 设计出的 voice_id，可直接被下游配音节点引用。 */
  voiceId: string
  /** 千问音色绑定的目标合成模型（target_model）。 */
  targetModel?: string
  /** 音色审核/部署状态（如 OK、DEPLOYING）。 */
  voiceStatus?: string
}

/** 主进程 → 渲染进程的网关事件（聊天流式分片 / 视频任务进度） */
export type GatewayEvent =
  | { kind: 'chat-queue'; taskId: string; phase: 'queued' | 'admitted' }
  | { kind: 'chat-next-turn'; taskId: string }
  | { kind: 'chat-tool'; taskId: string; name: string; status: 'running' | 'done' | 'failed' }
  | { kind: 'chat-delta'; taskId: string; text: string }
  | { kind: 'chat-reasoning'; taskId: string; text: string }
  | { kind: 'chat-image'; taskId: string; image: import('../types').ChatImageAttachment }
  | { kind: 'chat-done'; taskId: string }
  | { kind: 'chat-error'; taskId: string; error: string; dispatchEvidence?: 'local-not-sent' }
  | { kind: 'video-status'; taskId: string; status: string; message?: string }
  | {
      kind: 'video-done'
      taskId: string
      mediaId: string
      mediaPath: string
      name: string
      mime: string
    }
  | { kind: 'video-error'; taskId: string; error: string }
