import { ACCESS_TASK_REPORT } from './agent-access/task-report-channel'
import { IPC } from './contracts'

// Closed list used on BOTH sides of contextBridge. New full-edition APIs never
// become available to a portable edition by accident. null means no IPC.
const common = {
  reportLocalAgentTask: ACCESS_TASK_REPORT, // GUI in-flight protection; external reports are disabled
  piCapabilities: IPC.piCapabilities.manage,
  listSkillCatalog: IPC.skillLibrary.catalog,
  listSkills: IPC.skillLibrary.list,
  installSkill: IPC.skillLibrary.install,
  reportNodeRunEvent: IPC.diagnostics.nodeRunEvent,
  reportDiagnosticsEvents: IPC.diagnostics.event,
  queryDiagnostics: IPC.diagnostics.query,
  diagnosticsHealth: IPC.diagnostics.health,
  exportDiagnosticsBundle: IPC.diagnostics.exportBundle,
  exportNodeRunDiagnostics: IPC.diagnostics.exportNodeRun,
  bootstrap: IPC.app.bootstrap,
  setTitleBarOverlay: IPC.app.setTitleBarOverlay,
  listProjects: IPC.project.list,
  getProjectConcurrency: IPC.project.getConcurrency,
  setProjectConcurrency: IPC.project.setConcurrency,
  onProjectConcurrencyChanged: IPC.project.concurrencyChanged,
  createProject: IPC.project.create,
  cloneProject: IPC.project.clone,
  saveWorkspaceProfile: IPC.project.saveWorkspaceProfile,
  listLibraryCategories: IPC.library.listCategories,
  saveLibraryCategory: IPC.library.saveCategory,
  deleteLibraryCategory: IPC.library.deleteCategory,
  discardLibraryMaterialization: IPC.library.discardMaterialization,
  searchLibrary: IPC.library.search,
  getLibraryResource: IPC.library.detail,
  createLibraryResource: IPC.library.create,
  captureLibraryMedia: IPC.library.captureProjectMedia,
  publishLibraryRevision: IPC.library.publishRevision,
  archiveLibraryResource: IPC.library.archive,
  setLibraryResourceFavorite: IPC.library.setFavorite,
  deleteLibraryResource: IPC.library.delete,
  listLibraryCollections: IPC.library.listCollections,
  createLibraryCollection: IPC.library.createCollection,
  setLibraryCollections: IPC.library.setCollections,
  listLibraryFolders: IPC.library.listFolders,
  createLibraryFolder: IPC.library.createFolder,
  renameLibraryFolder: IPC.library.renameFolder,
  deleteLibraryFolder: IPC.library.deleteFolder,
  setLibraryResourceFolder: IPC.library.setResourceFolder,
  materializeLibraryResource: IPC.library.materialize,
  exportLibrary: IPC.library.export,
  importLibrary: IPC.library.import,
  renameProject: IPC.project.rename,
  deleteProject: IPC.project.remove,
  openProject: IPC.project.open,
  saveProject: IPC.project.save,
  saveProjectSync: IPC.project.saveSync,
  saveRecoveryCopySync: IPC.project.saveRecoveryCopySync,
  hasRecoveryCopy: IPC.project.hasRecoveryCopy,
  readRecoveryCopy: IPC.project.readRecoveryCopy,
  discardRecoveryCopy: IPC.project.discardRecoveryCopy,
  restoreRecoveryCopy: IPC.project.restoreRecoveryCopy,
  closeProject: IPC.project.close,
  'windowChrome.setFullscreen': IPC.windowChrome.setFullscreen,
  'windowChrome.onFullscreenChange': IPC.windowChrome.fullscreenState,
  onExternalProjectChange: IPC.project.externalChange,
  exportProject: IPC.project.export,
  importProject: IPC.project.import,
  importMedia: IPC.media.import,
  importMediaBuffer: IPC.media.importBuffer,
  cropImage: IPC.media.imageCrop,
  splitImageGrid: IPC.media.imageSplit,
  cancelMediaTransforms: IPC.media.cancelTransforms,
  pickMedia: IPC.media.pick,
  previewLibraryFiles: IPC.library.previewFiles,
  saveArtifactRecipe: IPC.media.saveRecipe,
  getArtifactRecipe: IPC.media.getRecipe,
  checkProjectMediaFiles: IPC.media.checkProjectFiles,
  listMedia: IPC.media.list,
  deleteMedia: IPC.media.delete,
  revealMedia: IPC.media.reveal,
  copyMediaPath: IPC.media.copyPath,
  copyMediaImage: IPC.media.copyImage,
  readClipboardImage: IPC.media.readClipboardImage,
  openMedia: IPC.media.open,
  batchExportMedia: IPC.media.batchExport,
  'workspace.captureCanvasHistory': IPC.workspace.captureCanvasHistory,
  'workspace.previewCanvasRestore': IPC.workspace.previewCanvasRestore,
  'workspace.commitCanvasRestore': IPC.workspace.commitCanvasRestore,
  'workspace.readCanvasRestore': IPC.workspace.readCanvasRestore,
  'workspace.listSnapshots': IPC.workspace.listSnapshots,
  'workspace.saveSnapshot': IPC.workspace.saveSnapshot,
  'workspace.deleteSnapshot': IPC.workspace.deleteSnapshot,
  'workspace.getPalettePreferences': IPC.workspace.getPalettePreferences,
  'workspace.savePalettePreferences': IPC.workspace.savePalettePreferences,
  'workspace.recordImageGenerationTiming': IPC.workspace.recordImageGenerationTiming,
  'workspace.getImageGenerationTimings': IPC.workspace.getImageGenerationTimings,
  'workspace.recordGenerationTiming': IPC.workspace.recordGenerationTiming,
  'workspace.getGenerationTimings': IPC.workspace.getGenerationTimings,
  getDroppedFilePath: null, // webUtils; does not send IPC
  'gateway.listProviders': IPC.gateway.providers,
  'gateway.listExecutableProviders': IPC.gateway.executableProviders,
  'gateway.saveProvider': IPC.gateway.saveProvider,
  'gateway.exportProviders': IPC.gateway.exportProviders,
  'gateway.importProviders': IPC.gateway.importProviders,
  'gateway.deleteProvider': IPC.gateway.deleteProvider,
  'gateway.testProvider': IPC.gateway.testProvider,
  'gateway.probeProvider': IPC.gateway.probeProvider,
  'gateway.dreaminaLogout': IPC.gateway.dreaminaLogout,
  'gateway.dreaminaLoginStart': IPC.gateway.dreaminaLoginStart,
  'gateway.dreaminaLoginCheck': IPC.gateway.dreaminaLoginCheck,
  'gateway.chatStart': IPC.gateway.chatStart,
  'gateway.chatCancel': IPC.gateway.chatCancel,
  'gateway.cancelPendingGeneration': IPC.gateway.cancelPendingGeneration,
  'gateway.imageGenerate': IPC.gateway.imageGenerate,
  'gateway.imageEdit': IPC.gateway.imageEdit,
  'gateway.onEvent': IPC.gateway.event,
  'models.listConnections': IPC.models.connections,
  'models.listDefinitions': IPC.models.definitions,
  'models.listBindings': IPC.models.bindings,
  'models.saveConnection': IPC.models.saveConnection,
  'models.saveDefinition': IPC.models.saveDefinition,
  'models.deleteDefinition': IPC.models.deleteDefinition,
  'models.deleteDefinitions': IPC.models.deleteDefinitions,
  'models.deleteConnection': IPC.models.deleteConnection,
  'models.discover': IPC.models.discover,
  'models.validate': IPC.models.validate,
  'models.validateAgentToolCalling': IPC.models.validateAgentToolCalling,
  'models.saveBinding': IPC.models.saveBinding,
  'models.resolveBinding': IPC.models.resolveBinding
} as const
const media = {
  'gateway.qianwenStatus': IPC.gateway.qianwenStatus,
  'gateway.qianwenLoginOpen': IPC.gateway.qianwenLoginOpen,
  'gateway.qianwenLoginHide': IPC.gateway.qianwenLoginHide,
  'gateway.qianwenLogout': IPC.gateway.qianwenLogout,
  extractVideoFrame: IPC.media.videoFrame,
  clipVideo: IPC.media.videoClip,
  extractVideoAudio: IPC.media.videoAudio, // retained video-clip node: audio-only and audio+video
  soundAdjust: IPC.media.soundAdjust,
  silenceTrim: IPC.media.silenceTrim,
  composeTimeline: IPC.media.timelineCompose,
  listFonts: IPC.media.listFonts,
  importFont: IPC.media.importFont,
  readFont: IPC.media.readFont,
  asrTranscribe: IPC.media.asrTranscribe,
  probeMediaMetadata: IPC.media.probeMetadata,
  indexttsDetect: IPC.media.indexttsDetect,
  indexttsSynthesize: IPC.media.indexttsSynthesize,
  probeVideo: IPC.media.videoProbe,
  generateVideoThumbnails: IPC.media.videoThumbnails,
  generateAudioWaveform: IPC.media.audioWaveform,
  getLocalMediaCapabilities: IPC.media.localCapabilities,
  'gateway.videoSubmit': IPC.gateway.videoSubmit,
  'gateway.videoCancel': IPC.gateway.videoCancel,
  'gateway.videoTask': IPC.gateway.videoTask,
  'gateway.speechGenerate': IPC.gateway.speechGenerate
} as const

type Source = Record<string, unknown>
export function liteBridgePolicy(withMedia: boolean): {
  allowsChannel: (channel: string) => boolean
  expose: (source: Source) => Source
} {
  const methods = Object.entries(withMedia ? { ...common, ...media } : common)
  const channels = new Set(
    methods
      .map(([, channel]) => channel)
      .filter((channel): channel is NonNullable<typeof channel> => channel !== null)
  )
  return {
    allowsChannel: (channel: string): boolean => (channels as ReadonlySet<string>).has(channel),
    expose(source: Source): Source {
      const root: Source = {}
      for (const [path] of methods) {
        const [group, name] = path.split('.')
        const value = name ? (source[group] as Source | undefined)?.[name] : source[group]
        if (typeof value !== 'function') throw new Error('LITE_BRIDGE_METHOD_MISSING: ' + path)
        if (name) {
          const nested = (root[group] ??= {}) as Source
          nested[name] = value
        } else root[group] = value
      }
      return root
    }
  }
}
