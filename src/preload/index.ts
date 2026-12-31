import type {
  CanvasHistoryDocument, CanvasRestoreCommitInput, CanvasRestoreIdentity,
  CanvasRestorePlan, CanvasRestorePreviewInput, CanvasRestoreReceipt
} from '../shared/history-restore'
import type { CompositeRunReceiptQuery } from '../shared/engine/composite-run-contract'
import { DiagnosticsProducer, newProducerId, newTraceId, newSpanId } from '../shared/observability'
import type { LibraryCategory, SaveLibraryCategoryInput } from '../shared/library/blueprint'
import type { CompositeValidationResult } from '../shared/composite/validate'
import type {
  CompositeCapabilitySummary,
  CompositeDraftRecord,
  CompositeDraftSaveInput,
  CompositePublishInput,
  CompositeSearchInput,
  CompositeVersionRecord
} from '../shared/composite/types'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  ConfirmProjectCreativeAnchorInput,
  ProjectCreativeState,
  ProjectCreativeWriteResult,
  SaveProjectCreativeBriefInput,
  UpsertProjectCreativeAnchorInput,
  UpsertProjectCreativeAnchorResult
} from '../shared/project-creative'
import { electronAPI } from '@electron-toolkit/preload'
import { COMMERCIAL_OFFLINE_EDITION } from '../shared/edition'
import { IPC } from '../shared/contracts'
import {
  ACCESS_DESKTOP_REQUEST,
  ACCESS_DESKTOP_REPLY,
  ACCESS_DESKTOP_COMMIT,
  ACCESS_TASK_REPORT,
  ACCESS_STEP_REPORT,
  DesktopRequestSchema,
  type DesktopRequest
} from '../shared/agent-access/desktop'
import type { AssetSubmit, FlowAssetVersion, FlowAssetSummary } from '../shared/agent-flow/assets'
import type {
  NodeExecuteCommand,
  CommandLookup,
  CommandLease,
  FlowCommandCancellation,
  FlowCommandPrepareResult,
  FlowCommandReceipt
} from '../shared/agent-flow/commands'
import type { ArtifactRecipe } from '../shared/artifact-recipe'
import type {
  BootstrapInfo,
  ChatStartInput,
  CloneProjectInput,
  CreateProjectInput,
  ExportCanvasStructureInput,
  GatewayEvent,
  IpcEnvelope,
  CreateLibraryFolderInput,
  RenameLibraryFolderInput,
  CaptureProjectNodesInput,
  LibraryArchiveInput,
  LibraryFavoriteInput,
  LibraryDetailInput,
  LibraryExportInput,
  LibraryMaterializeInput,
  LibraryMaterializeResult,
  LibrarySearchInput,
  LibrarySearchResult,
  ImageGenerateInput,
  ImageEditInput,
  ImageCropTransformInput,
  ImageSplitTransformInput,
  TtsGenerateInput,
  VoiceCloneResult,
  SpeechGenerateInput,
  SpeechGenerateResult,
  VoiceDesignInput,
  VoiceDesignResult,
  VideoFrameTransformInput,
  VideoProbeInput,
  VideoProbeResult,
  VideoClipTransformInput,
  VideoAudioTransformInput,
  SoundAdjustTransformInput,
  SilenceTrimTransformInput,
  TimelineComposeInput,
  IndexTtsRuntimeInfo,
  IndexTtsSynthesizeInput,
  MediaMetadataProbeInput,
  MediaMetadataProbeResult,
  VideoThumbnailsInput,
  VideoThumbnailsResult,
  AudioWaveformInput,
  AudioWaveformResult,
  LocalMediaCapabilities,
  VocalSeparateInput,
  VocalSeparationResult,
  ImportMediaBufferInput,
  RenameProjectInput,
  SaveHistorySnapshotInput,
  SaveProjectInput,
  SaveWorkspaceProfileInput,
  CreateLibraryCollectionInput,
  CreateLibraryResourceInput,
  CaptureProjectMediaInput,
  LibraryCollection,
  LibraryFolder,
  LibraryResourceDetail,
  PublishLibraryRevisionInput,
  SetLibraryCollectionsInput,
  SaveProviderInput,
  SaveWorkflowTemplateInput,
  ProbeProviderInput,
  ProbeProviderResult,
  TestProviderResult,
  DreaminaLoginMaterial,
  DreaminaLoginCheckResult,
  QianwenSessionStatus,
  HistorySnapshotRecord,
  ImageGenerationTimingSample,
  GenerationTimingSample,
  PalettePreferences,
  WorkflowTemplateRecord,
  VideoSubmitInput,
  VideoSubmitResult,
  AudioGenerateInput,
  ExportNodeRunDiagnosticsInput,
  NodeRunLogEventInput,
  DiagnosticsQueryInput,
  DiagnosticsQueryResult,
  DiagnosticsHealthSnapshot,
  ReportDiagnosticsEventsInput,
  ExportDiagnosticsBundleInput,
  ExportDiagnosticsBundleResult,
  VideoConversionInput,
  VideoEngineStatus,
  MediaCancelTransformsInput,
  MediaCancelTransformsResult
} from '../shared/contracts'
import type {
  SaveModelConnectionInput,
  DeleteModelDefinitionInput,
  SaveModelDefinitionInput,
  SaveModelFeatureBindingInput,
  ResolveModelFeatureInput,
  ResolvedModelFeature,
  ValidateModelDefinitionInput,
  ModelValidationResult
} from '../shared/contracts'
import type { Connection, ModelDefinition } from '@free-creation/model-contracts'
import type {
  MediaAsset,
  MediaImportResult,
  ProjectFile,
  ProjectMeta,
  ProviderSummary,
  VideoTaskInfo
} from '../shared/types'

import type {StageInput,StageResult} from '../shared/agent-flow/workspace-transport'
const api = {
  flowStageList:(input:StageInput<'list'>):Promise<IpcEnvelope<StageResult<'list'>> >=>ipcRenderer.invoke(IPC.flowStage.list,input),
  flowStageGet:(input:StageInput<'get'>):Promise<IpcEnvelope<StageResult<'get'>> >=>ipcRenderer.invoke(IPC.flowStage.get,input),
  flowStageOpen:(input:StageInput<'open'>):Promise<IpcEnvelope<StageResult<'open'>> >=>ipcRenderer.invoke(IPC.flowStage.open,input),
  flowStageSave:(input:StageInput<'save'>):Promise<IpcEnvelope<StageResult<'save'>> >=>ipcRenderer.invoke(IPC.flowStage.save,input),
  flowStageFork:(input:StageInput<'fork'>):Promise<IpcEnvelope<StageResult<'fork'>> >=>ipcRenderer.invoke(IPC.flowStage.fork,input),
  flowStageArchive:(input:StageInput<'archive'>):Promise<IpcEnvelope<StageResult<'archive'>> >=>ipcRenderer.invoke(IPC.flowStage.archive,input),
  flowStageContext:(input:StageInput<'context'>):Promise<IpcEnvelope<StageResult<'context'>> >=>ipcRenderer.invoke(IPC.flowStage.context,input),
  flowStageDiscuss:(input:StageInput<'discuss'>):Promise<IpcEnvelope<StageResult<'discuss'>> >=>ipcRenderer.invoke(IPC.flowStage.discuss,input),
  flowStageDiscussionScope:(input:StageInput<'discussionScope'>):Promise<IpcEnvelope<StageResult<'discussionScope'>> >=>ipcRenderer.invoke(IPC.flowStage.discussionScope,input),
  flowStageAuthorizeDiscussion:(input:StageInput<'authorizeDiscussion'>):Promise<IpcEnvelope<StageResult<'authorizeDiscussion'>> >=>ipcRenderer.invoke(IPC.flowStage.authorizeDiscussion,input),
  flowStageRevokeDiscussion:(input:StageInput<'revokeDiscussion'>):Promise<IpcEnvelope<StageResult<'revokeDiscussion'>> >=>ipcRenderer.invoke(IPC.flowStage.revokeDiscussion,input),
  flowStageRequestAccess:(input:StageInput<'requestAccess'>):Promise<IpcEnvelope<StageResult<'requestAccess'>> >=>ipcRenderer.invoke(IPC.flowStage.requestAccess,input),
  flowStageRevokeAccess:(input:StageInput<'revokeAccess'>):Promise<IpcEnvelope<StageResult<'revokeAccess'>> >=>ipcRenderer.invoke(IPC.flowStage.revokeAccess,input),
  flowStageFeature:(input:StageInput<'feature'>):Promise<IpcEnvelope<StageResult<'feature'>> >=>ipcRenderer.invoke(IPC.flowStage.feature,input),
  flowStageListRevisionHistory:(input:StageInput<'listRevisionHistory'>):Promise<IpcEnvelope<StageResult<'listRevisionHistory'>> >=>ipcRenderer.invoke(IPC.flowStage.listRevisionHistory,input),
  flowStageCloneRevisionHistory:(input:StageInput<'cloneRevisionHistory'>):Promise<IpcEnvelope<StageResult<'cloneRevisionHistory'>> >=>ipcRenderer.invoke(IPC.flowStage.cloneRevisionHistory,input),
  flowStageRefreshPreview:(input:StageInput<'refreshPreview'>):Promise<IpcEnvelope<StageResult<'refreshPreview'>> >=>ipcRenderer.invoke(IPC.flowStage.refreshPreview,input),
  flowStageRefreshApply:(input:StageInput<'refreshApply'>):Promise<IpcEnvelope<StageResult<'refreshApply'>> >=>ipcRenderer.invoke(IPC.flowStage.refreshApply,input),
  flowStageRefreshInspect:(input:StageInput<'refreshInspect'>):Promise<IpcEnvelope<StageResult<'refreshInspect'>> >=>ipcRenderer.invoke(IPC.flowStage.refreshInspect,input),
  flowStageRefreshRecover:(input:StageInput<'refreshRecover'>):Promise<IpcEnvelope<StageResult<'refreshRecover'>> >=>ipcRenderer.invoke(IPC.flowStage.refreshRecover,input),
  flowStageRefreshDiscover:(input:StageInput<'refreshDiscover'>):Promise<IpcEnvelope<StageResult<'refreshDiscover'>> >=>ipcRenderer.invoke(IPC.flowStage.refreshDiscover,input),
  flowStageRefreshResume:(input:StageInput<'refreshResume'>):Promise<IpcEnvelope<StageResult<'refreshResume'>> >=>ipcRenderer.invoke(IPC.flowStage.refreshResume,input),
  flowStagePreviewAdoption:(input:StageInput<'previewAdoption'>):Promise<IpcEnvelope<StageResult<'previewAdoption'>> >=>ipcRenderer.invoke(IPC.flowStage.previewAdoption,input),
  flowStageApplyAdoption:(input:StageInput<'applyAdoption'>):Promise<IpcEnvelope<StageResult<'applyAdoption'>> >=>ipcRenderer.invoke(IPC.flowStage.applyAdoption,input),
  flowStageInspectAdoption:(input:StageInput<'inspectAdoption'>):Promise<IpcEnvelope<StageResult<'inspectAdoption'>> >=>ipcRenderer.invoke(IPC.flowStage.inspectAdoption,input),
  flowStageRecoverAdoption:(input:StageInput<'recoverAdoption'>):Promise<IpcEnvelope<StageResult<'recoverAdoption'>> >=>ipcRenderer.invoke(IPC.flowStage.recoverAdoption,input),
  flowStageCancelAdoption:(input:StageInput<'cancelAdoption'>):Promise<IpcEnvelope<StageResult<'cancelAdoption'>> >=>ipcRenderer.invoke(IPC.flowStage.cancelAdoption,input),

  onLocalAgentDesktopRequest: (cb: (request: DesktopRequest) => void): (() => void) => {
    const listener = (_event: unknown, raw: unknown): void => {
      const parsed = DesktopRequestSchema.safeParse(raw)
      if (parsed.success) cb(parsed.data)
    }
    ipcRenderer.on(ACCESS_DESKTOP_REQUEST, listener)
    return () => {
      ipcRenderer.off(ACCESS_DESKTOP_REQUEST, listener)
    }
  },
  replyLocalAgentDesktop: (input: {
    requestId: string
    projectId: string
    ok: boolean
    graphVersion?: number
    validated?: boolean
    errorCode?: string
    errorDetail?: string
    result?: unknown
  }): void => ipcRenderer.send(ACCESS_DESKTOP_REPLY, input),
  commitLocalAgentDesktop: (input: {
    requestId: string
    projectId: string
    graphVersion: number
  }): Promise<{ ok: boolean; meta?: ProjectMeta }> =>
    ipcRenderer.invoke(ACCESS_DESKTOP_COMMIT, input),
  reportLocalAgentTask: (input: {
    witnesses?: import('../shared/agent-access/verify').RunWitness[]
    taskId: string
    projectId: string
    status: 'running' | 'completed' | 'failed' | 'cancelled' | 'handed-off'
    handoffNodeId?: string
    error?: string
  }): void => ipcRenderer.send(ACCESS_TASK_REPORT, input),
  reportLocalAgentStep: (input: {
    taskId: string
    projectId: string
    nodeId: string
    status: 'succeeded' | 'failed' | 'skipped' | 'aborted-before-dispatch'
    errorCode?: string
  }): void => ipcRenderer.send(ACCESS_STEP_REPORT, input),
  piCapabilities: (
    input: import('../shared/pi-capabilities').PiCapabilityRequest
  ): Promise<IpcEnvelope<import('../shared/pi-capabilities').PiCapabilityCatalog>> =>
    ipcRenderer.invoke(IPC.piCapabilities.manage, input),
  listSkillCatalog: (
    input: import('../shared/skill-catalog').SkillCatalogRequest
  ): Promise<IpcEnvelope<import('../shared/skill-catalog').SkillCatalog>> =>
    ipcRenderer.invoke(IPC.skillLibrary.catalog, input),
  manageFlowPiSkillGrant: (
    input: import('../shared/agent-flow/flow-pi-skill').FlowPiSkillRequest
  ): Promise<IpcEnvelope<import('../shared/agent-flow/flow-pi-skill').FlowPiSkillGrantView>> =>
    ipcRenderer.invoke(IPC.skillLibrary.flowPiGrant, input),
  listSkills: (): Promise<
    IpcEnvelope<import('../shared/agent-flow/runtime-contracts').FixedSkill[]>
  > => ipcRenderer.invoke(IPC.skillLibrary.list),
  installSkill: (
    input: import('../shared/agent-flow/runtime-contracts').SkillPackage
  ): Promise<IpcEnvelope<import('../shared/agent-flow/runtime-contracts').FixedSkill>> =>
    ipcRenderer.invoke(IPC.skillLibrary.install, input),
  reviewFlowAssets: (
    input: import('../shared/agent-flow/review').ReviewRequest
  ): Promise<IpcEnvelope<import('../shared/agent-flow/node-contracts').ReviewDecision>> =>
    ipcRenderer.invoke(IPC.flowAgents.review, input),
  buildFlowAgent: (
    input: import('../shared/agent-flow/builder').BuildRequest
  ): Promise<IpcEnvelope<import('../shared/agent-flow/builder').BuildPreview | null>> =>
    ipcRenderer.invoke(IPC.flowAgents.build, input),
  suggestFlowPlan:(plan:import('../shared/agent-flow/flow-plan').FlowPlanRequest):
    Promise<IpcEnvelope<import('../shared/agent-flow/flow-plan').FlowPlanReply>> =>
    ipcRenderer.invoke(IPC.flowAgents.graph,{action:'suggest-plan',projectId:plan.projectId,plan}),
  exportFlowMethod: (input:import('../shared/agent-flow/method-contracts').MethodExportInput):Promise<IpcEnvelope<import('../shared/agent-flow/method-contracts').MethodPackage>> =>
    ipcRenderer.invoke(IPC.flowAgents.methodExport,input),
  inspectFlowMethod: (input:import('../shared/agent-flow/method-contracts').MethodInspectInput):Promise<IpcEnvelope<import('../shared/agent-flow/method-contracts').MethodInspectReply>> =>
    ipcRenderer.invoke(IPC.flowAgents.methodInspect,input),
  importFlowMethodPreview: (input:import('../shared/agent-flow/method-contracts').MethodImportInput):Promise<IpcEnvelope<{projectId:string;buildId:string}>> =>
    ipcRenderer.invoke(IPC.flowAgents.methodImportPreview,input),
  graphFlowAgent: (
    input: {
      action:
        | 'list'
        | 'preview'
        | 'authorize'
        | 'confirm'
        | 'discard'
        | 'plan-claim'
        | 'plan-release'
        | 'restore-preview'
        | 'restore-verify'
        | 'export-preview'
        | 'export-publish'
        | 'prepare-patch'
        | 'mark-patch-committed'
      projectId: string
      buildId?: string
      lease?: string
      expectedRevision?: string
    }
  ): Promise<
    IpcEnvelope<
      | import('../shared/agent-flow/flow-graph-compiler').FlowGraphPreview
      | import('../shared/agent-flow/flow-graph-compiler').FlowGraphPreview[]
      | null
    >
  > => ipcRenderer.invoke(IPC.flowAgents.graph, input),
  runFlowAgent: (
    input: import('../shared/agent-flow/method-contracts').FlowMethodGuiRun
  ): Promise<IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentReply>> =>
    ipcRenderer.invoke(IPC.flowAgents.run, input),
  previewFlowAdoption:(input:import('../shared/agent-flow/coordination').AdoptionQuery):Promise<IpcEnvelope<import('../shared/agent-flow/coordination').AdoptionPreview>> =>ipcRenderer.invoke(IPC.flowAgents.adoptionPreview,input),
  readFlowAdoptionReceipt:(input:import('../shared/agent-flow/coordination').AdoptionQuery&{eventId:string}):Promise<IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentReply|null>> =>ipcRenderer.invoke(IPC.flowAgents.adoptionReceipt,input),
  inspectFlowAgent: (input: {
    projectId: string
    nodeId: string
  }): Promise<IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentView | null>> =>
    ipcRenderer.invoke(IPC.flowAgents.inspect, input),
  flowRunOverview: (input: {
    projectId: string
    nodeId: string
  }): Promise<
    IpcEnvelope<{
      projectId: string
      overview: import('../shared/agent-flow/run-overview').FlowRunOverview | null
      canvasVersion?: import('../shared/agent-flow/run-overview').FlowRunOverview['canvasVersion']
    }>
  > => ipcRenderer.invoke(IPC.flowAgents.overview, input),
  stopFlowAgent: (input: import('../shared/agent-flow/desktop-tasks').FlowAgentStop): Promise<IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentView | null>> =>
    ipcRenderer.invoke(IPC.flowAgents.stop, input),
  controlFlowDispatch: (
    input: import('../shared/agent-flow/desktop-tasks').FlowDispatchControl
  ): Promise<IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentView>> =>
    ipcRenderer.invoke(IPC.flowAgents.pause, input),
  onFlowAgentPublication: (
    listener: (grant: import('../shared/agent-flow/coordination').AgentPublication | import('../shared/agent-flow/external-root-projection').ExternalRootProjection) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      grant: import('../shared/agent-flow/coordination').AgentPublication | import('../shared/agent-flow/external-root-projection').ExternalRootProjection
    ): void => listener(grant)
    ipcRenderer.on(IPC.flowAgents.publication, handler)
    return () => {
      ipcRenderer.removeListener(IPC.flowAgents.publication, handler)
    }
  },
  onFlowAgentStateProjection: (
    listener: (projection: {
      projectId: string
      stateNodeId: string
      event: string
      expectedRevision: number
      eventId: string
      phaseProjection?: import('../shared/agent-flow/desktop-tasks').FlowPhaseProjection
    }) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      projection: {
        projectId: string
        stateNodeId: string
        event: string
        expectedRevision: number
        eventId: string
        phaseProjection?: import('../shared/agent-flow/desktop-tasks').FlowPhaseProjection
      }
    ): void => listener(projection)
    ipcRenderer.on(IPC.flowAgents.stateProjection, handler)
    return () => {
      ipcRenderer.removeListener(IPC.flowAgents.stateProjection, handler)
    }
  },
  flowAgentCatalog: (input: {
    projectId: string
    nodeId: string
  }): Promise<IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentCatalog>> =>
    ipcRenderer.invoke(IPC.flowAgents.catalog, input),
  flowAgentCollaboration: (input: {
    projectId: string
    nodeId: string
  }): Promise<
    IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentCollaborationView | null>
  > => ipcRenderer.invoke(IPC.flowAgents.collaboration, input),
  flowAgentStageContextPreview: (input: {
    projectId: string
    nodeId: string
    stageKey: string
    includeBody?: boolean
  }): Promise<
    IpcEnvelope<import('../shared/agent-flow/coordination').StageContextPreview | null>
  > => ipcRenderer.invoke(IPC.flowAgents.stageContextPreview, input),
  flowAgentStageRework: (input: {
    projectId: string
    nodeId: string
    stageKey: string
  }): Promise<
    IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentView | null>
  > => ipcRenderer.invoke(IPC.flowAgents.stageRework, input),
  flowAgentStageReworkPreview: (input: {
    projectId: string
    nodeId: string
    stageKey: string
  }): Promise<
    IpcEnvelope<import('../shared/agent-flow/coordination').FlowStageReworkImpact | null>
  > => ipcRenderer.invoke(IPC.flowAgents.stageReworkPreview, input),
  flowDefinitionPublish: (input: {
    projectId: string
    definitionId: string
    name: string
    coordinatorNodeId: string
    expectedContentHash?: string
  }): Promise<
    IpcEnvelope<{ projectId: string; definition: import('../shared/agent-flow/flow-definition').FlowDefinition }>
  > => ipcRenderer.invoke(IPC.flowAgents.definitionPublish, input),
  flowDefinitionList: (input: {
    projectId: string
  }): Promise<
    IpcEnvelope<{ projectId: string; definitions: import('../shared/agent-flow/flow-definition').FlowDefinition[] }>
  > => ipcRenderer.invoke(IPC.flowAgents.definitionList, input),
  flowDefinitionGet: (input: {
    projectId: string
    definitionId: string
    version?: number
  }): Promise<
    IpcEnvelope<{ projectId: string; definition: import('../shared/agent-flow/flow-definition').FlowDefinition | null }>
  > => ipcRenderer.invoke(IPC.flowAgents.definitionGet, input),
  flowDefinitionDiff: (input: {
    projectId: string
    definitionId: string
    versionA: number
    versionB: number
  }): Promise<
    IpcEnvelope<{ projectId: string; definitionId: string; diff: import('../shared/agent-flow/flow-definition').DefinitionDiff }>
  > => ipcRenderer.invoke(IPC.flowAgents.definitionDiff, input),
  cooperateFlowAgent: (
    input: import('../shared/agent-flow/desktop-tasks').FlowAgentCollaboration
  ): Promise<
    IpcEnvelope<import('../shared/agent-flow/desktop-tasks').FlowAgentCollaborationView>
  > => ipcRenderer.invoke(IPC.flowAgents.cooperate, input),
  activateFlowCanvas: (input: { projectId: string }): Promise<IpcEnvelope<null>> =>
    ipcRenderer.invoke(IPC.flowCommands.attach, input),
  deactivateFlowCanvas: (input: { projectId: string }): Promise<IpcEnvelope<null>> =>
    ipcRenderer.invoke(IPC.flowCommands.detach, input),
  checkFlowNodeAvailability: (input: {
    projectId: string
    nodeId: string
    controlledRequestId?: string
    queuedRun?: { runId: string; phase: 'reserve' | 'admit' | 'release' }
  }): Promise<IpcEnvelope<null>> => ipcRenderer.invoke(IPC.flowCommands.availability, input),
  dispatchFlowCommand: (
    input: NodeExecuteCommand
  ): Promise<IpcEnvelope<FlowCommandPrepareResult>> =>
    ipcRenderer.invoke(IPC.flowCommands.dispatch, input),
  onFlowCommandGrant: (
    callback: (grant: import('../shared/agent-flow/commands').FlowCommandGrant) => void
  ): (() => void) => {
    const listener = (
      _event: unknown,
      grant: import('../shared/agent-flow/commands').FlowCommandGrant
    ): void => callback(grant)
    ipcRenderer.on(IPC.flowCommands.grant, listener)
    return () => ipcRenderer.removeListener(IPC.flowCommands.grant, listener)
  },
  onFlowCommandCancel: (
    callback: (input: FlowCommandCancellation) => void
  ): (() => void) => {
    const listener = (_event: unknown, input: FlowCommandCancellation): void => callback(input)
    ipcRenderer.on(IPC.flowCommands.cancel, listener)
    return () => ipcRenderer.removeListener(IPC.flowCommands.cancel, listener)
  },
  abortUnstartedFlowCommand: (input: CommandLease): Promise<IpcEnvelope<FlowCommandReceipt>> =>
    ipcRenderer.invoke(IPC.flowCommands.abort, input),
  prepareFlowCommand: (input: NodeExecuteCommand): Promise<IpcEnvelope<FlowCommandPrepareResult>> =>
    ipcRenderer.invoke(IPC.flowCommands.prepare, input),
  checkFlowCommand: (input: CommandLease): Promise<IpcEnvelope<null>> =>
    ipcRenderer.invoke(IPC.flowCommands.check, input),
  commitFlowCommand: (input: CommandLookup): Promise<IpcEnvelope<FlowCommandReceipt>> =>
    ipcRenderer.invoke(IPC.flowCommands.commit, input),
  lookupFlowCommand: (input: CommandLookup): Promise<IpcEnvelope<FlowCommandReceipt>> =>
    ipcRenderer.invoke(IPC.flowCommands.lookup, input),
  markFlowCommandUnknown: (input: CommandLease): Promise<IpcEnvelope<FlowCommandReceipt>> =>
    ipcRenderer.invoke(IPC.flowCommands.unknown, input),
  submitFlowAsset: (input: AssetSubmit): Promise<IpcEnvelope<FlowAssetVersion>> =>
    ipcRenderer.invoke(IPC.flowAssets.submit, input),
  listFlowAssets: (input: {
    projectId: string
    nodeId: string
    portId: string
  }): Promise<IpcEnvelope<FlowAssetSummary[]>> => ipcRenderer.invoke(IPC.flowAssets.list, input),
  readFlowAsset: (input: {
    projectId: string
    versionId: string
  }): Promise<IpcEnvelope<FlowAssetVersion>> => ipcRenderer.invoke(IPC.flowAssets.read, input),
  reportNodeRunEvent: (input: NodeRunLogEventInput): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.diagnostics.nodeRunEvent, input),
  // L01/L02：统一结构化诊断事件（批量、fire-and-forget 语义；回执=已接收）。
  reportDiagnosticsEvents: (
    input: ReportDiagnosticsEventsInput
  ): Promise<IpcEnvelope<{ accepted: number }>> => ipcRenderer.invoke(IPC.diagnostics.event, input),
  queryDiagnostics: (input: DiagnosticsQueryInput): Promise<IpcEnvelope<DiagnosticsQueryResult>> =>
    ipcRenderer.invoke(IPC.diagnostics.query, input),
  diagnosticsHealth: (): Promise<IpcEnvelope<DiagnosticsHealthSnapshot>> =>
    ipcRenderer.invoke(IPC.diagnostics.health),
  exportDiagnosticsBundle: (
    input: ExportDiagnosticsBundleInput
  ): Promise<IpcEnvelope<ExportDiagnosticsBundleResult>> =>
    ipcRenderer.invoke(IPC.diagnostics.exportBundle, input),
  exportNodeRunDiagnostics: (
    input: ExportNodeRunDiagnosticsInput
  ): Promise<IpcEnvelope<{ path: string }>> =>
    ipcRenderer.invoke(IPC.diagnostics.exportNodeRun, input),
  bootstrap: (): Promise<IpcEnvelope<BootstrapInfo>> => ipcRenderer.invoke(IPC.app.bootstrap),
  setTitleBarOverlay: (visible: boolean): Promise<IpcEnvelope<{ visible: boolean }>> =>
    ipcRenderer.invoke(IPC.app.setTitleBarOverlay, visible),
  listProjects: (): Promise<IpcEnvelope<ProjectMeta[]>> => ipcRenderer.invoke(IPC.project.list),
  getProjectConcurrency: (projectId: string): Promise<IpcEnvelope<number>> =>
    ipcRenderer.invoke(IPC.project.getConcurrency, projectId),
  setProjectConcurrency: (input: { projectId: string; limit: number }): Promise<IpcEnvelope<number>> =>
    ipcRenderer.invoke(IPC.project.setConcurrency, input),
  onProjectConcurrencyChanged: (callback: (projectId: string, limit: number) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, update: { projectId: string; limit: number }): void =>
      callback(update.projectId, update.limit)
    ipcRenderer.on(IPC.project.concurrencyChanged, listener)
    return () => ipcRenderer.removeListener(IPC.project.concurrencyChanged, listener)
  },
  createProject: (input: CreateProjectInput): Promise<IpcEnvelope<ProjectMeta>> =>
    ipcRenderer.invoke(IPC.project.create, input),
  cloneProject: (input: CloneProjectInput): Promise<IpcEnvelope<ProjectMeta>> =>
    ipcRenderer.invoke(IPC.project.clone, input),
  saveWorkspaceProfile: (
    input: SaveWorkspaceProfileInput
  ): Promise<IpcEnvelope<ProjectMeta | null>> =>
    ipcRenderer.invoke(IPC.project.saveWorkspaceProfile, input),
  creativeGet: (projectId: string): Promise<IpcEnvelope<ProjectCreativeState>> =>
    ipcRenderer.invoke(IPC.project.creativeGet, { projectId }),
  creativeUpdate: (
    input: SaveProjectCreativeBriefInput
  ): Promise<IpcEnvelope<ProjectCreativeWriteResult>> =>
    ipcRenderer.invoke(IPC.project.creativeUpdate, input),
  creativeAnchorUpsert: (
    input: UpsertProjectCreativeAnchorInput
  ): Promise<IpcEnvelope<UpsertProjectCreativeAnchorResult>> =>
    ipcRenderer.invoke(IPC.project.creativeAnchorUpsert, input),
  creativeAnchorConfirm: (
    input: ConfirmProjectCreativeAnchorInput
  ): Promise<IpcEnvelope<ProjectCreativeWriteResult>> =>
    ipcRenderer.invoke(IPC.project.creativeAnchorConfirm, input),
  creativeAnchorDisable: (
    input: ConfirmProjectCreativeAnchorInput
  ): Promise<IpcEnvelope<ProjectCreativeWriteResult>> =>
    ipcRenderer.invoke(IPC.project.creativeAnchorDisable, input),
  listLibraryCategories: (): Promise<IpcEnvelope<LibraryCategory[]>> =>
    ipcRenderer.invoke(IPC.library.listCategories),
  saveLibraryCategory: (input: SaveLibraryCategoryInput): Promise<IpcEnvelope<LibraryCategory>> =>
    ipcRenderer.invoke(IPC.library.saveCategory, input),
  deleteLibraryCategory: (input: { categoryId: string; expectedVersion: number }): Promise<IpcEnvelope<{ deletedCount: number; cleanupFailed: number }>> =>
    ipcRenderer.invoke(IPC.library.deleteCategory, input),
  discardLibraryMaterialization: (input: {
    usageId: string
    projectId: string
  }): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.library.discardMaterialization, input),
  searchLibrary: (input: LibrarySearchInput): Promise<IpcEnvelope<LibrarySearchResult>> =>
    ipcRenderer.invoke(IPC.library.search, input),
  getLibraryResource: (
    input: LibraryDetailInput
  ): Promise<IpcEnvelope<LibraryResourceDetail | null>> =>
    ipcRenderer.invoke(IPC.library.detail, input),
  createLibraryResource: (
    input: CreateLibraryResourceInput
  ): Promise<IpcEnvelope<LibraryResourceDetail>> => ipcRenderer.invoke(IPC.library.create, input),
  captureLibraryMedia: (
    input: CaptureProjectMediaInput
  ): Promise<IpcEnvelope<LibraryResourceDetail>> =>
    ipcRenderer.invoke(IPC.library.captureProjectMedia, input),
  captureLibraryNodes: (
    input: CaptureProjectNodesInput
  ): Promise<IpcEnvelope<LibraryResourceDetail>> =>
    ipcRenderer.invoke(IPC.library.captureProjectNodes, input),
  publishLibraryRevision: (
    input: PublishLibraryRevisionInput
  ): Promise<IpcEnvelope<LibraryResourceDetail>> =>
    ipcRenderer.invoke(IPC.library.publishRevision, input),
  archiveLibraryResource: (input: LibraryArchiveInput): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.library.archive, input),
  setLibraryResourceFavorite: (input: LibraryFavoriteInput): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.library.setFavorite, input),
  deleteLibraryResource: (input: { resourceId: string }): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.library.delete, input),
  listLibraryCollections: (): Promise<IpcEnvelope<LibraryCollection[]>> =>
    ipcRenderer.invoke(IPC.library.listCollections),
  createLibraryCollection: (
    input: CreateLibraryCollectionInput
  ): Promise<IpcEnvelope<LibraryCollection>> =>
    ipcRenderer.invoke(IPC.library.createCollection, input),
  setLibraryCollections: (input: SetLibraryCollectionsInput): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.library.setCollections, input),
  listLibraryFolders: (): Promise<IpcEnvelope<LibraryFolder[]>> =>
    ipcRenderer.invoke(IPC.library.listFolders),
  createLibraryFolder: (input: CreateLibraryFolderInput): Promise<IpcEnvelope<LibraryFolder>> =>
    ipcRenderer.invoke(IPC.library.createFolder, input),
  renameLibraryFolder: (input: RenameLibraryFolderInput): Promise<IpcEnvelope<LibraryFolder>> =>
    ipcRenderer.invoke(IPC.library.renameFolder, input),
  deleteLibraryFolder: (folderId: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.library.deleteFolder, folderId),
  setLibraryResourceFolder: (input: {
    resourceId: string
    folderId?: string | null
  }): Promise<IpcEnvelope<boolean>> => ipcRenderer.invoke(IPC.library.setResourceFolder, input),
  materializeLibraryResource: (
    input: LibraryMaterializeInput
  ): Promise<IpcEnvelope<LibraryMaterializeResult>> =>
    ipcRenderer.invoke(IPC.library.materialize, input),
  exportLibrary: (input: LibraryExportInput = {}): Promise<IpcEnvelope<{ path: string }>> =>
    ipcRenderer.invoke(IPC.library.export, input),
  importLibrary: (): Promise<IpcEnvelope<{ imported: number }>> =>
    ipcRenderer.invoke(IPC.library.import),
  renameProject: (input: RenameProjectInput): Promise<IpcEnvelope<ProjectMeta | null>> =>
    ipcRenderer.invoke(IPC.project.rename, input),
  deleteProject: (id: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.project.remove, id),
  openProject: (id: string): Promise<IpcEnvelope<ProjectFile | null>> =>
    ipcRenderer.invoke(IPC.project.open, id),
  saveProject: (input: SaveProjectInput): Promise<IpcEnvelope<{ graphVersion: number } | null>> =>
    ipcRenderer.invoke(IPC.project.save, input),
  // F03 修复：sendSync 会阻塞渲染进程直到主进程应答，必须把真实结果信封带回给
  // 调用方，否则关窗保存的失败（冲突/写锁/磁盘错误）会被静默吞掉。
  saveProjectSync: (input: SaveProjectInput): IpcEnvelope<{ graphVersion: number } | null> =>
    ipcRenderer.sendSync(IPC.project.saveSync, input),
  // T04（F01）：关窗冲突恢复副本。写入为同步（beforeunload 阶段），其余为异步。
  saveRecoveryCopySync: (input: SaveProjectInput): IpcEnvelope<boolean> =>
    ipcRenderer.sendSync(IPC.project.saveRecoveryCopySync, input),
  hasRecoveryCopy: (input: { id: string }): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.project.hasRecoveryCopy, input),
  readRecoveryCopy: (input: { id: string }): Promise<IpcEnvelope<ProjectFile | null>> =>
    ipcRenderer.invoke(IPC.project.readRecoveryCopy, input),
  discardRecoveryCopy: (input: { id: string }): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.project.discardRecoveryCopy, input),
  restoreRecoveryCopy: (input: { id: string }): Promise<IpcEnvelope<ProjectFile | null>> =>
    ipcRenderer.invoke(IPC.project.restoreRecoveryCopy, input),
  closeProject: (): Promise<IpcEnvelope<true>> => ipcRenderer.invoke(IPC.project.close),
  windowChrome: {
    /** 切换系统全屏；返回切换后的实际全屏状态。仅视图层，不涉及业务数据。 */
    setFullscreen: (full: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC.windowChrome.setFullscreen, full),
    /** 订阅系统全屏状态变化（含 F11 等非本应用发起的路径）。返回取消订阅函数。 */
    onFullscreenChange: (cb: (full: boolean) => void): (() => void) => {
      const listener = (_e: unknown, full: unknown): void => cb(full === true)
      ipcRenderer.on(IPC.windowChrome.fullscreenState, listener)
      return () => {
        ipcRenderer.off(IPC.windowChrome.fullscreenState, listener)
      }
    }
  },
  onExternalProjectChange: (
    cb: (payload: { projectId: string; graphVersion: number }) => void
  ): (() => void) => {
    const listener = (_e: unknown, payload: { projectId: string; graphVersion: number }): void =>
      cb(payload)
    ipcRenderer.on(IPC.project.externalChange, listener)
    return () => {
      ipcRenderer.off(IPC.project.externalChange, listener)
    }
  },
  exportProject: (input: {
    id: string
    name?: string
  }): Promise<IpcEnvelope<{ path: string; missingMediaCount: number }>> =>
    ipcRenderer.invoke(IPC.project.export, input),
  importProject: (): Promise<IpcEnvelope<ProjectMeta>> => ipcRenderer.invoke(IPC.project.import),
  exportCanvasStructure: (
    input: ExportCanvasStructureInput
  ): Promise<IpcEnvelope<{ path: string; nodeCount: number }>> =>
    ipcRenderer.invoke(IPC.project.exportStructure, input),
  importCanvasStructure: (): Promise<IpcEnvelope<ProjectMeta>> =>
    ipcRenderer.invoke(IPC.project.importStructure),
  importMedia: (input: {
    projectId: string
    paths: string[]
  }): Promise<IpcEnvelope<MediaImportResult>> => ipcRenderer.invoke(IPC.media.import, input),
  importMediaBuffer: (input: ImportMediaBufferInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.importBuffer, input),
  cropImage: (input: ImageCropTransformInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.imageCrop, input),
  splitImageGrid: (input: ImageSplitTransformInput): Promise<IpcEnvelope<MediaAsset[]>> =>
    ipcRenderer.invoke(IPC.media.imageSplit, input),
  extractVideoFrame: (input: VideoFrameTransformInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.videoFrame, input),
  clipVideo: (input: VideoClipTransformInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.videoClip, input),
  extractVideoAudio: (input: VideoAudioTransformInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.videoAudio, input),
  soundAdjust: (input: SoundAdjustTransformInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.soundAdjust, input),
  silenceTrim: (input: SilenceTrimTransformInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.silenceTrim, input),
  composeTimeline: (input: TimelineComposeInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.timelineCompose, input),
  listFonts: (): Promise<IpcEnvelope<import('../shared/contracts').FontListItem[]>> =>
    ipcRenderer.invoke(IPC.media.listFonts),
  importFont: (): Promise<IpcEnvelope<import('../shared/contracts').FontListItem | null>> =>
    ipcRenderer.invoke(IPC.media.importFont),
  readFont: (fileKey: string): Promise<IpcEnvelope<{ base64: string } | null>> =>
    ipcRenderer.invoke(IPC.media.readFont, { fileKey }),
  asrTranscribe: (
    input: import('../shared/contracts').AsrTranscribeInput
  ): Promise<IpcEnvelope<import('../shared/contracts').AsrTranscribeResult>> =>
    ipcRenderer.invoke(IPC.media.asrTranscribe, input),
  asrStatus: (): Promise<IpcEnvelope<import('../shared/contracts').AsrLocalStatus>> =>
    ipcRenderer.invoke(IPC.media.asrStatus),
  asrDownloadModel: (): Promise<IpcEnvelope<import('../shared/contracts').AsrLocalStatus>> =>
    ipcRenderer.invoke(IPC.media.asrDownloadModel),
  probeMediaMetadata: (
    input: MediaMetadataProbeInput
  ): Promise<IpcEnvelope<MediaMetadataProbeResult>> =>
    ipcRenderer.invoke(IPC.media.probeMetadata, input),
  indexttsDetect: (): Promise<IpcEnvelope<IndexTtsRuntimeInfo>> =>
    ipcRenderer.invoke(IPC.media.indexttsDetect),
  indexttsSynthesize: (input: IndexTtsSynthesizeInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.indexttsSynthesize, input),
  probeVideo: (input: VideoProbeInput): Promise<IpcEnvelope<VideoProbeResult>> =>
    ipcRenderer.invoke(IPC.media.videoProbe, input),
  generateVideoThumbnails: (
    input: VideoThumbnailsInput
  ): Promise<IpcEnvelope<VideoThumbnailsResult>> =>
    ipcRenderer.invoke(IPC.media.videoThumbnails, input),
  generateAudioWaveform: (input: AudioWaveformInput): Promise<IpcEnvelope<AudioWaveformResult>> =>
    ipcRenderer.invoke(IPC.media.audioWaveform, input),
  separateVocals: (input: VocalSeparateInput): Promise<IpcEnvelope<VocalSeparationResult>> =>
    ipcRenderer.invoke(IPC.media.vocalSeparate, input),
  getLocalMediaCapabilities: (): Promise<IpcEnvelope<LocalMediaCapabilities>> =>
    ipcRenderer.invoke(IPC.media.localCapabilities),
  getVideoEngineStatus: (): Promise<IpcEnvelope<VideoEngineStatus>> =>
    ipcRenderer.invoke(IPC.media.videoEngineStatus),
  installVideoEngine: (): Promise<IpcEnvelope<{ started: boolean }>> =>
    ipcRenderer.invoke(IPC.media.videoEngineInstall),
  convertVideoDepth: (input: VideoConversionInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.videoConvertDepth, input),
  convertVideoClay: (input: VideoConversionInput): Promise<IpcEnvelope<MediaAsset>> =>
    ipcRenderer.invoke(IPC.media.videoConvertClay, input),
  cancelVideoConversion: (jobId: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.media.videoConvertCancel, { jobId }),
  cancelMediaTransforms: (
    input: MediaCancelTransformsInput
  ): Promise<IpcEnvelope<MediaCancelTransformsResult>> =>
    ipcRenderer.invoke(IPC.media.cancelTransforms, input),
  ttsGenerate: (input: TtsGenerateInput, requestId?: string): Promise<IpcEnvelope<VoiceCloneResult>> =>
    ipcRenderer.invoke(IPC.media.ttsGenerate, input, requestId),
  pickMedia: (projectId: string): Promise<IpcEnvelope<MediaImportResult>> =>
    ipcRenderer.invoke(IPC.media.pick, projectId),
  previewLibraryFiles: (input: {
    resourceId: string
    revisionId: string
    componentIds: string[]
  }): Promise<IpcEnvelope<{ missingComponentIds: string[] }>> =>
    ipcRenderer.invoke(IPC.library.previewFiles, input),
  saveArtifactRecipe: (input: ArtifactRecipe): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.media.saveRecipe, input),
  getArtifactRecipe: (input: {
    projectId: string
    mediaId: string
  }): Promise<IpcEnvelope<ArtifactRecipe | null>> => ipcRenderer.invoke(IPC.media.getRecipe, input),
  checkProjectMediaFiles: (
    projectId: string, imageIds?: string[]
  ): Promise<IpcEnvelope<{ missingMediaIds: string[] }>> =>
    ipcRenderer.invoke(IPC.media.checkProjectFiles, projectId, imageIds),
  listMedia: (projectId: string): Promise<IpcEnvelope<MediaAsset[]>> =>
    ipcRenderer.invoke(IPC.media.list, projectId),
  deleteMedia: (mediaId: string, projectId: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.media.delete, mediaId, projectId),
  // 媒体文件操作：资源管理器定位 / 复制绝对路径 / 系统默认程序打开
  revealMedia: (mediaId: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.media.reveal, mediaId),
  copyMediaPath: (mediaId: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.media.copyPath, mediaId),
  // 图片剪贴板：把项目里的图片写入系统剪贴板；读回剪贴板里的位图（PNG 字节），没有则 data 为 null
  copyMediaImage: (mediaId: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.media.copyImage, mediaId),
  readClipboardImage: (): Promise<
    IpcEnvelope<{ mime: 'image/png'; name: string; data: number[] } | null>
  > => ipcRenderer.invoke(IPC.media.readClipboardImage),
  openMedia: (mediaId: string): Promise<IpcEnvelope<boolean>> =>
    ipcRenderer.invoke(IPC.media.open, mediaId),
  // 批量导出：默认选择目录，画布选区可以直接复制指定媒体到桌面。
  batchExportMedia: (
    projectId: string,
    mediaIds?: string[],
    destination?: 'desktop'
  ): Promise<IpcEnvelope<{ exported: number; failed: number; targetDir: string }>> =>
    ipcRenderer.invoke(IPC.media.batchExport, { projectId, mediaIds, destination }),
  composite: {
    search: (
      input: CompositeSearchInput = {}
    ): Promise<IpcEnvelope<CompositeCapabilitySummary[]>> =>
      ipcRenderer.invoke(IPC.composite.search, input),
    draftGet: (capabilityId: string): Promise<IpcEnvelope<CompositeDraftRecord | null>> =>
      ipcRenderer.invoke(IPC.composite.draftGet, capabilityId),
    draftSave: (input: CompositeDraftSaveInput): Promise<IpcEnvelope<CompositeDraftRecord>> =>
      ipcRenderer.invoke(IPC.composite.draftSave, input),
    validate: (input: { manifest: unknown }): Promise<IpcEnvelope<CompositeValidationResult>> =>
      ipcRenderer.invoke(IPC.composite.validate, input),
    publish: (
      input: CompositePublishInput
    ): Promise<IpcEnvelope<{ record: CompositeVersionRecord; created: boolean }>> =>
      ipcRenderer.invoke(IPC.composite.publish, input),
    versionGet: (input: {
      capabilityId: string
      version: string
    }): Promise<IpcEnvelope<CompositeVersionRecord | null>> =>
      ipcRenderer.invoke(IPC.composite.versionGet, input),
    versionList: (capabilityId: string): Promise<IpcEnvelope<CompositeVersionRecord[]>> =>
      ipcRenderer.invoke(IPC.composite.versionList, capabilityId),
    archive: (input: { capabilityId: string; archived?: boolean }): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.composite.archive, input),
    references: (input: {
      capabilityId: string
    }): Promise<IpcEnvelope<import('@shared/composite/types').CompositeReferenceReport>> =>
      ipcRenderer.invoke(IPC.composite.references, input),
    delete: (input: {
      capabilityId: string
      unpack?: boolean
      expectedGraphVersion?: number
    }): Promise<IpcEnvelope<{ capabilityId: string; deleted: boolean }>> =>
      ipcRenderer.invoke(IPC.composite.delete, input),
    verify: (input: {
      capabilityId: string
      version: string
    }): Promise<IpcEnvelope<{ ok: boolean; reason?: string }>> =>
      ipcRenderer.invoke(IPC.composite.verify, input),
    upgradePreview: (input: {
      projectId: string
      nodeId: string
      nextManifest: unknown
    }): Promise<IpcEnvelope<import('@shared/composite/upgrade').CompositeUpgradePreviewResult>> =>
      ipcRenderer.invoke(IPC.composite.upgradePreview, input),
    runStart: (input: {
      attemptId?: string
      resumeWaitRevision?: number
      resume?: boolean
      supportsFailedStepReplay?: boolean
      id: string
      projectId: string
      capabilityId: string
      capabilityVersion: string
      contentHash: string
      instanceNodeId?: string
      /** 外层运行 ID；节点流自身每次调用使用独立 id。 */
      parentRunId?: string
      /** W4 受控重试：重试链根运行 ID。 */
      retryOf?: string
      /** W4 受控重试：headless 公开输入值（创建时原子落盘）。 */
      inputValues?: Record<string, unknown>
    }): Promise<IpcEnvelope<unknown>> => ipcRenderer.invoke(IPC.composite.runStart, input),
    runStep: (input: {
      attemptId?: string
      runId: string
      stepKey: string
      nodeType: string
      status: 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'
      confirmedFailure?: boolean
      reason?: string
    }): Promise<IpcEnvelope<boolean>> => ipcRenderer.invoke(IPC.composite.runStep, input),
    runFinish: (input: {
      attemptId?: string
      runId: string
      status: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
      errorCode?: string
      errorMessage?: string
      failurePhase?: string
      /** W4 失败定位：失败内部节点/端口 ID（只存 ID，不存正文）。 */
      failureNodeId?: string
      failurePortId?: string
      failurePublicPortId?: string
      /** 已产生的公开输出端口（只记 portId/kind，不记正文）。 */
      outputPorts?: Array<{ portId: string; kind: string }>
      /** headless 执行的完整公开输出（按公开端口 ID 的 NodeValue）。 */
      outputValues?: Record<string, unknown>
    }): Promise<IpcEnvelope<boolean>> => ipcRenderer.invoke(IPC.composite.runFinish, input),
    runWait: (input: {
      attemptId?: string
      runId: string
      stepKey: string
      nodeType: string
      confirmedFailedKeys?: string[]
      inlineOutputType?: 'text' | 'json' | 'image' | 'video'
    }): Promise<IpcEnvelope<boolean>> => ipcRenderer.invoke(IPC.composite.runWait, input),
    runStepOutput: (input: {
      attemptId?: string
      runId: string
      nodeId: string
      nodeResult: string | null
      nodeExtra?: string
      humanTask?: string
      nodeRun: unknown
    }): Promise<IpcEnvelope<boolean>> => ipcRenderer.invoke(IPC.composite.runStepOutput, input),
    runGet: (input: string | CompositeRunReceiptQuery): Promise<IpcEnvelope<unknown>> =>
      ipcRenderer.invoke(IPC.composite.runGet, input),
    runList: (input: { projectId: string; limit?: number }): Promise<IpcEnvelope<unknown>> =>
      ipcRenderer.invoke(IPC.composite.runList, input)
  },
  workspace: {
    listTemplates: (): Promise<IpcEnvelope<WorkflowTemplateRecord[]>> =>
      ipcRenderer.invoke(IPC.workspace.listTemplates),
    saveTemplate: (
      input: SaveWorkflowTemplateInput
    ): Promise<IpcEnvelope<WorkflowTemplateRecord>> =>
      ipcRenderer.invoke(IPC.workspace.saveTemplate, input),
    renameTemplate: (id: string, name: string): Promise<IpcEnvelope<WorkflowTemplateRecord | null>> =>
      ipcRenderer.invoke(IPC.workspace.renameTemplate, { id, name }),
    updateTemplate: (
      id: string,
      input: { nodes: unknown[]; edges: unknown[]; nodeCount: number }
    ): Promise<IpcEnvelope<WorkflowTemplateRecord | null>> =>
      ipcRenderer.invoke(IPC.workspace.updateTemplate, { id, ...input }),
    deleteTemplate: (id: string): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.workspace.deleteTemplate, id),
    captureCanvasHistory: (input: { projectId: string; label: string; current: CanvasHistoryDocument }): Promise<IpcEnvelope<HistorySnapshotRecord>> =>
      ipcRenderer.invoke(IPC.workspace.captureCanvasHistory, input),
    previewCanvasRestore: (input: CanvasRestorePreviewInput): Promise<IpcEnvelope<CanvasRestorePlan>> =>
      ipcRenderer.invoke(IPC.workspace.previewCanvasRestore, input),
    commitCanvasRestore: (input: CanvasRestoreCommitInput): Promise<IpcEnvelope<CanvasRestoreReceipt>> =>
      ipcRenderer.invoke(IPC.workspace.commitCanvasRestore, input),
    readCanvasRestore: (input: CanvasRestoreIdentity): Promise<IpcEnvelope<CanvasRestoreReceipt | null>> =>
      ipcRenderer.invoke(IPC.workspace.readCanvasRestore, input),
    listSnapshots: (projectId: string): Promise<IpcEnvelope<HistorySnapshotRecord[]>> =>
      ipcRenderer.invoke(IPC.workspace.listSnapshots, projectId),
    saveSnapshot: (input: SaveHistorySnapshotInput): Promise<IpcEnvelope<HistorySnapshotRecord>> =>
      ipcRenderer.invoke(IPC.workspace.saveSnapshot, input),
    deleteSnapshot: (input: { projectId: string; id: string }): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.workspace.deleteSnapshot, input),
    getPalettePreferences: (): Promise<IpcEnvelope<PalettePreferences>> =>
      ipcRenderer.invoke(IPC.workspace.getPalettePreferences),
    savePalettePreferences: (input: PalettePreferences): Promise<IpcEnvelope<PalettePreferences>> =>
      ipcRenderer.invoke(IPC.workspace.savePalettePreferences, input),
    recordImageGenerationTiming: (
      input: ImageGenerationTimingSample
    ): Promise<IpcEnvelope<ImageGenerationTimingSample[]>> =>
      ipcRenderer.invoke(IPC.workspace.recordImageGenerationTiming, input),
    getImageGenerationTimings: (): Promise<IpcEnvelope<ImageGenerationTimingSample[]>> =>
      ipcRenderer.invoke(IPC.workspace.getImageGenerationTimings),
    recordGenerationTiming: (
      input: GenerationTimingSample
    ): Promise<IpcEnvelope<GenerationTimingSample[]>> =>
      ipcRenderer.invoke(IPC.workspace.recordGenerationTiming, input),
    getGenerationTimings: (): Promise<IpcEnvelope<GenerationTimingSample[]>> =>
      ipcRenderer.invoke(IPC.workspace.getGenerationTimings)
  },
  // 拖拽落盘的 File 对象拿真实路径（Electron 32+ 移除了 File.path）
  getDroppedFilePath: (file: File): string => webUtils.getPathForFile(file),
  gateway: {
    listProviders: (): Promise<IpcEnvelope<ProviderSummary[]>> =>
      ipcRenderer.invoke(IPC.gateway.providers),
    // ── P2 密钥包（.cskeys v2）──────────────────────────────────────
    exportReceiveCredential: (): Promise<
      IpcEnvelope<{ path: string; deviceSummary: string; expiresAt: number | null }>
    > => ipcRenderer.invoke(IPC.gateway.keys.exportCredential),
    listKeyConnections: (): Promise<
      IpcEnvelope<
        Array<{
          id: string
          name: string
          protocol: string
          baseUrl: string
          modelCount: number
          hasKey: boolean
        }>
      >
    > => ipcRenderer.invoke(IPC.gateway.keys.listConnections),
    sealKeyPackage: (input: {
      password: string
      connectionIds: string[]
    }): Promise<
      IpcEnvelope<{ path: string; packageId: string; connectionCount: number; expiresAt: number }>
    > => ipcRenderer.invoke(IPC.gateway.keys.sealPackage, input),
    previewKeyPackage: (input: {
      password: string
    }): Promise<
      IpcEnvelope<{
        packageId: string
        expiresAt: number
        issuerDeviceSummary: string
        connections: Array<{
          id: string
          name: string
          protocol: string
          baseUrl: string
          modelCount: number
          hasKey: boolean
        }>
        alreadyImported: boolean
        existingConnections: string[]
      }>
    > => ipcRenderer.invoke(IPC.gateway.keys.previewPackage, input),
    importKeyPackage: (input: {
      password: string
      overwriteConfirmed: boolean
    }): Promise<
      IpcEnvelope<{ packageId: string; added: number; updated: number; modelCount: number }>
    > => ipcRenderer.invoke(IPC.gateway.keys.importPackage, input),
    listExecutableProviders: (): Promise<IpcEnvelope<ProviderSummary[]>> =>
      ipcRenderer.invoke(IPC.gateway.executableProviders),
    saveProvider: (input: SaveProviderInput): Promise<IpcEnvelope<ProviderSummary>> =>
      ipcRenderer.invoke(IPC.gateway.saveProvider, input),
    exportProviders: (input: {
      password: string
      providerIds: string[]
    }): Promise<IpcEnvelope<{ path: string; count: number }>> =>
      ipcRenderer.invoke(IPC.gateway.exportProviders, input),
    importProviders: (input: {
      password: string
    }): Promise<IpcEnvelope<{ added: number; updated: number; count: number }>> =>
      ipcRenderer.invoke(IPC.gateway.importProviders, input),
    deleteProvider: (id: string): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.gateway.deleteProvider, id),
    testProvider: (input: SaveProviderInput): Promise<IpcEnvelope<TestProviderResult>> =>
      ipcRenderer.invoke(IPC.gateway.testProvider, input),
    probeProvider: (input: ProbeProviderInput): Promise<IpcEnvelope<ProbeProviderResult>> =>
      ipcRenderer.invoke(IPC.gateway.probeProvider, input),
    dreaminaLogout: (): Promise<IpcEnvelope<{ loggedOut: true }>> =>
      ipcRenderer.invoke(IPC.gateway.dreaminaLogout),
    dreaminaLoginStart: (): Promise<IpcEnvelope<DreaminaLoginMaterial>> =>
      ipcRenderer.invoke(IPC.gateway.dreaminaLoginStart),
    dreaminaLoginCheck: (deviceCode: string): Promise<IpcEnvelope<DreaminaLoginCheckResult>> =>
      ipcRenderer.invoke(IPC.gateway.dreaminaLoginCheck, deviceCode),
    qianwenStatus: (): Promise<IpcEnvelope<QianwenSessionStatus>> =>
      ipcRenderer.invoke(IPC.gateway.qianwenStatus),
    qianwenLoginOpen: (): Promise<IpcEnvelope<QianwenSessionStatus>> =>
      ipcRenderer.invoke(IPC.gateway.qianwenLoginOpen),
    qianwenLoginHide: (): Promise<IpcEnvelope<{ hidden: true }>> =>
      ipcRenderer.invoke(IPC.gateway.qianwenLoginHide),
    qianwenLogout: (): Promise<IpcEnvelope<{ loggedOut: true }>> =>
      ipcRenderer.invoke(IPC.gateway.qianwenLogout),
    chatStart: (input: ChatStartInput): Promise<IpcEnvelope<{ taskId: string }>> =>
      ipcRenderer.invoke(IPC.gateway.chatStart, input),
    chatCancel: (taskId: string): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.gateway.chatCancel, { taskId }),
    cancelPendingGeneration: (requestId: string): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.gateway.cancelPendingGeneration, requestId),
    imageGenerate: (input: ImageGenerateInput, requestId?: string): Promise<IpcEnvelope<MediaAsset>> =>
      ipcRenderer.invoke(IPC.gateway.imageGenerate, input, requestId),
    imageEdit: (input: ImageEditInput, requestId?: string): Promise<IpcEnvelope<MediaAsset>> =>
      ipcRenderer.invoke(IPC.gateway.imageEdit, input, requestId),
    videoSubmit: (input: VideoSubmitInput): Promise<IpcEnvelope<VideoSubmitResult>> =>
      ipcRenderer.invoke(IPC.gateway.videoSubmit, input),
    videoCancel: (taskId: string, traceId?: string): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.gateway.videoCancel, { taskId, traceId }),
    videoTask: (taskId: string, traceId?: string): Promise<IpcEnvelope<VideoTaskInfo | null>> =>
      ipcRenderer.invoke(IPC.gateway.videoTask, { taskId, traceId }),
    audioGenerate: (input: AudioGenerateInput, requestId?: string): Promise<IpcEnvelope<MediaAsset>> =>
      ipcRenderer.invoke(IPC.gateway.audioGenerate, input, requestId),
    speechGenerate: (input: SpeechGenerateInput, requestId?: string): Promise<IpcEnvelope<SpeechGenerateResult>> =>
      ipcRenderer.invoke(IPC.gateway.speechGenerate, input, requestId),
    voiceDesign: (input: VoiceDesignInput, requestId?: string): Promise<IpcEnvelope<VoiceDesignResult>> =>
      ipcRenderer.invoke(IPC.gateway.voiceDesign, input, requestId),
    // 网关事件订阅（聊天流式分片 / 视频任务进度），返回取消订阅函数
    onEvent: (cb: (e: GatewayEvent) => void): (() => void) => {
      const listener = (_e: unknown, payload: GatewayEvent): void => cb(payload)
      ipcRenderer.on(IPC.gateway.event, listener)
      return () => {
        ipcRenderer.off(IPC.gateway.event, listener)
      }
    }
  },
  models: {
    listConnections: (): Promise<IpcEnvelope<Connection[]>> =>
      ipcRenderer.invoke(IPC.models.connections),
    listDefinitions: (connectionId?: string): Promise<IpcEnvelope<ModelDefinition[]>> =>
      ipcRenderer.invoke(IPC.models.definitions, connectionId),
    listBindings: (): Promise<
      IpcEnvelope<import('@free-creation/model-contracts').FeatureBinding[]>
    > => ipcRenderer.invoke(IPC.models.bindings),
    saveConnection: (input: SaveModelConnectionInput): Promise<IpcEnvelope<Connection>> =>
      ipcRenderer.invoke(IPC.models.saveConnection, input),
    saveDefinition: (input: SaveModelDefinitionInput): Promise<IpcEnvelope<ModelDefinition>> =>
      ipcRenderer.invoke(IPC.models.saveDefinition, input),
    deleteDefinition: (input: DeleteModelDefinitionInput): Promise<IpcEnvelope<boolean>> =>
      ipcRenderer.invoke(IPC.models.deleteDefinition, input),
    deleteDefinitions: (
      input: import('../shared/contracts').DeleteModelDefinitionsInput
    ): Promise<IpcEnvelope<number>> => ipcRenderer.invoke(IPC.models.deleteDefinitions, input),
    deleteConnection: (
      input: import('../shared/contracts').DeleteModelConnectionInput
    ): Promise<IpcEnvelope<boolean>> => ipcRenderer.invoke(IPC.models.deleteConnection, input),
    discover: (
      input: import('../shared/contracts').DiscoverModelDefinitionsInput
    ): Promise<IpcEnvelope<import('../shared/contracts').DiscoveredModel[]>> =>
      ipcRenderer.invoke(IPC.models.discover, input),
    validate: (input: ValidateModelDefinitionInput): Promise<IpcEnvelope<ModelValidationResult>> =>
      ipcRenderer.invoke(IPC.models.validate, input),
    validateAgentToolCalling: (
      input: import('../shared/contracts').ValidateAgentToolCallingInput
    ): Promise<IpcEnvelope<ModelValidationResult>> =>
      ipcRenderer.invoke(IPC.models.validateAgentToolCalling, input),
    saveBinding: (
      input: SaveModelFeatureBindingInput
    ): Promise<IpcEnvelope<import('@free-creation/model-contracts').FeatureBinding>> =>
      ipcRenderer.invoke(IPC.models.saveBinding, input),
    resolveBinding: (input: ResolveModelFeatureInput): Promise<IpcEnvelope<ResolvedModelFeature>> =>
      ipcRenderer.invoke(IPC.models.resolveBinding, input)
  }
}

export type Api = typeof api

// 仅在开发构建暴露 electronAPI（方便调试）。生产构建不暴露，避免一旦渲染层被
// 攻陷（如 Markdown/远程图片触发的漏洞），攻击者通过 electronAPI 拿到比最小
// 必要集更宽的能力。已确认渲染层代码零处使用 window.electron。
const isDev = !COMMERCIAL_OFFLINE_EDITION && process.env.NODE_ENV !== 'production'

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
    if (isDev) contextBridge.exposeInMainWorld('electron', electronAPI)
  } catch {
    const producer = new DiagnosticsProducer({
      process: 'renderer',
      producerId: newProducerId('renderer')
    })
    const event = producer.build(
      'application.preload_failed',
      undefined,
      'preload API 初始化失败',
      { traceId: newTraceId(), spanId: newSpanId() },
      { status: 'failed' }
    )
    if (event) void ipcRenderer.invoke(IPC.diagnostics.event, event).catch(() => undefined)
  }
} else if (!COMMERCIAL_OFFLINE_EDITION) {
  // @ts-ignore (define in dts)
  window.api = api
  if (isDev) {
    // @ts-ignore (define in dts)
    window.electron = electronAPI
  }
}
