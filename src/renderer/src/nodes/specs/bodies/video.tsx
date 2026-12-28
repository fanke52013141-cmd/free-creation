import {
  NodeFooterActions,
  NodeIdentity,
  NodePrimaryButton
} from '../../../canvas/NodePresentation'
// 视频节点 Body（路线图 R6：bodies.tsx 拆分）
import { useEffect, useId, useMemo, useState } from 'react'
import {
  stopEventPropagation,
  TldrawUiPopover,
  TldrawUiPopoverContent,
  TldrawUiPopoverTrigger,
  useEditor
} from 'tldraw'
import { arkSourceSupported, sourceOperationIssue } from '@shared/ark-video-source'
import { CLI_FLOW_PINNED_MAX_BYTES } from '@shared/cli-media-catalog'
import { useComputedValue } from '../../../canvas/use-computed-value'
import type { VideoGenerationMode } from '@shared/types'
import { parseVideoGen, videoConfigIssue, type VideoGenData } from '@shared/engine/helpers'
import { matchesModelKey, type ModelOption } from '@shared/engine/models'
import { resolveVideoPromptReferences } from '@shared/engine/executors/video'
import {
  isSeedanceGatewayProxy,
  normalizeVideoGenParams,
  videoCapabilitiesFor,
  videoCapabilityIssues,
  resolveVideoNodeMode,
  videoRatioIsDerivedByFrames,
  type VideoCapabilities,
  type VideoNodeMode
} from '@shared/video-capabilities'
import { mediaUrl, type NodeBodyProps } from '../../registry'
import { toast } from '../../../stores/toast'
import { markUndoPoint } from '../../../canvas/history'
import {
  countIncomingConnections,
  gatherUpstreamMediaSources
} from '../../../canvas/graph'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { runNodeManually } from '../../../engine/executor'
import { readNodeRunRecord } from '../../../engine/runRecord'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { useAppStore } from '../../../stores/app'
import { modelsByModality, useGatewayStore } from '../../../stores/gateway'
import { Icon } from '../../../components/Icon'
import { AppSelect } from '../../../components/AppSelect'
import { RangeInput } from '../../../components/RangeInput'
import { ImageMentionPrompt } from './ImageMentionPrompt'
import { useGenerationPrompt } from './generation-prompt'
import { canonicalizeMediaMentions, type PromptMediaReference } from './media-mentions'
import {
  MediaFileActions,
  MediaResultGrid,
  removeMediaResultFromShape,
  clearSelectedMediaHistory,
  ModelSelect,
  NoModelHint,
  pickImportedAsset,
  selectMediaResult,
  useClickGuard
} from './shared'
import { VideoOperationsWorkbench } from './video-transforms'

const MODE_LABELS: Record<VideoNodeMode, string> = {
  reference: '多参考',
  'first-last-frame': '首尾帧'
}

function VideoDurationSlider({
  durations,
  ticks,
  value,
  onChange
}: {
  durations: number[]
  ticks?: number[]
  value: number
  onChange: (duration: number) => void
}): React.JSX.Element {
  const popoverId = useId()
  const options = [...durations].sort((a, b) => a - b)
  const continuous = options.every((duration, index) => duration === options[0] + index)
  const min = continuous ? options[0] : 0
  const max = continuous ? options.at(-1)! : options.length - 1
  const position = (duration: number): number => continuous ? duration : options.indexOf(duration)
  const markCount = Math.min(4, options.length)
  const marks = ticks ?? Array.from(
    { length: markCount },
    (_, index) => options[Math.round(index * (options.length - 1) / Math.max(1, markCount - 1))]
  )
  const label = (duration: number): string => duration === -1 ? '自动' : `${duration} 秒`
  return (
    <TldrawUiPopover id={popoverId} className="video-duration-control">
      <TldrawUiPopoverTrigger>
        <button
          type="button"
          className="app-select-trigger gen-select video-duration-trigger"
          aria-label="设置视频时长"
          title="生成时长"
          onPointerDown={stopEventPropagation}
        >
          <span>{label(value)}</span>
          <span className="app-select-chevron" aria-hidden="true"><span /></span>
        </button>
      </TldrawUiPopoverTrigger>
      <TldrawUiPopoverContent side="bottom" align="center" sideOffset={8} autoFocusFirstButton={false}>
        <div className="video-duration-slider" onPointerDown={stopEventPropagation}>
          <div className="video-duration-heading">
            <span>生成时长</span>
            <output>{label(value)}</output>
          </div>
          <RangeInput
            aria-label="视频时长"
            aria-valuetext={label(value)}
            min={min}
            max={max}
            step={1}
            value={position(value)}
            disabled={options.length <= 1}
            onPointerDown={stopEventPropagation}
            onKeyDown={(event) => {
              if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') event.stopPropagation()
            }}
            onChange={(event) => {
              const next = Number(event.target.value)
              onChange(continuous ? next : options[next])
            }}
          />
          <div className="video-duration-ticks" aria-hidden="true">
            {marks.map((tick) => (
              <span key={tick} style={{ left: `${max === min ? 0 : ((position(tick) - min) / (max - min)) * 100}%` }}>
                {tick === -1 ? '自动' : `${tick}s`}
              </span>
            ))}
          </div>
        </div>
      </TldrawUiPopoverContent>
    </TldrawUiPopover>
  )
}

interface VideoChoice {
  option: ModelOption
  capabilities: VideoCapabilities
  groups: VideoNodeMode[]
  gatewayProxy: boolean
}

function videoChoice(option: ModelOption): VideoChoice {
  const { provider, model } = option
  const gatewayProxy = isSeedanceGatewayProxy(provider.specId, provider.baseURL)
  const capabilities = videoCapabilitiesFor(provider.specId, model.id, { gatewayProxy })
  return {
    option,
    capabilities,
    groups: resolveVideoNodeMode(capabilities, {}).availableNodeModes,
    gatewayProxy
  }
}

/** 只在用户主动切换时根据连线选择初始角色。双帧任务断开尾帧后不得降为单帧。 */
function frameMode(choice: VideoChoice | undefined, imageEdges: number): VideoGenerationMode {
  const modes = choice?.capabilities.modes
  return modes?.includes('first-frame') && (imageEdges < 2 || !modes.includes('first-last-frame'))
    ? 'first-frame'
    : 'first-last-frame'
}

function referenceSummary(
  caps: VideoCapabilities,
  imageCount: number,
  videoCount: number,
  audioCount: number
): string {
  if (!caps.modes.includes('reference')) return '仅支持文字输入'
  const limits = [
    caps.maxReferenceImages && `图片 ${imageCount}/${caps.maxReferenceImages}`,
    caps.maxReferenceVideos && `视频 ${videoCount}/${caps.maxReferenceVideos}`,
    caps.maxReferenceAudios && `音频 ${audioCount}/${caps.maxReferenceAudios}`
  ]
  const limit = caps.maxReferenceTotal
  if (limit && limit < caps.maxReferenceImages + caps.maxReferenceVideos + caps.maxReferenceAudios)
    limits.push(`合计 ≤${limit}`)
  return limits.filter(Boolean).join(' · ')
}

export function VideoBody({ shape, openPreview }: NodeBodyProps): React.JSX.Element {
  const guard = useClickGuard()
  const editor = useEditor()
  const project = useAppStore((s) => s.currentProject)
  const providers = useGatewayStore((s) => s.providers)
  const loaded = useGatewayStore((s) => s.loaded)
  const loadProviders = useGatewayStore((s) => s.load)
  const isAssetNode = shape.props.nodeType === 'video-asset'
  const runRecord = readNodeRunRecord(shape.meta?.nodeRun)
  const runFailure = !isAssetNode && runRecord?.status === 'failed' && runRecord.error?.reason
  const failureResult = runFailure ? (
    <div className="video-run-failure" role="status">
      {runFailure.replace(/^(?:视频生成异常：)?千问创作网页返回失败：/, '')}
    </div>
  ) : null
  const [failedPath, setFailedPath] = useState<string | null>(null)
  const [videoOperationsMode, setVideoOperationsMode] = useState<'clip' | 'frame'>('clip')
  const [videoOperationsOpen, setVideoOperationsOpen] = useState(false)
  const chooseAsset = async (): Promise<void> => {
    if (!project) return
    try {
      const res = await window.api.pickMedia(project.id)
      if (!res.ok) return toast(`导入失败：${res.error.message}`)
      const asset = pickImportedAsset({
        result: res.data,
        kind: 'video',
        noun: '一个视频',
        mismatch: '请选择一个视频文件',
        projectId: project.id
      })
      if (!asset) return
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        props: {
          title: asset.name || '视频',
          mediaId: asset.id,
          mediaPath: asset.path,
          mediaMime: asset.mime
        }
      })
      markUndoPoint(editor, 'video-asset-import')
    } catch (error) {
      toast(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const choices = useMemo(
    () =>
      modelsByModality(providers, 'video')
        .filter(({ model }) => !model.operations || model.operations.includes('video.generate'))
        .map(videoChoice)
        .filter((choice) => choice.groups.length > 0),
    [providers]
  )
  const rawConfig = readNodeConfig(shape)
  const data = parseVideoGen(rawConfig)
  const { draft, setDraft, commitText, combinedPrompt } = useGenerationPrompt(editor, shape)
  const [submitting, setSubmitting] = useState(false)
  // 视频的所有图片只占一个绿色端口；模式决定连接顺序的协议角色。
  const sameMediaSources = <
    T extends {
      source: { id: string; props: { title: string } }
      value: { mediaId: string; mediaPath: string }
    }
  >(
    prev: T[],
    next: T[]
  ): boolean =>
    prev.length === next.length &&
    prev.every(
      (item, i) =>
        item.source.id === next[i].source.id &&
        item.source.props.title === next[i].source.props.title &&
        item.value.mediaId === next[i].value.mediaId &&
        item.value.mediaPath === next[i].value.mediaPath
    )
  const images = useComputedValue(
    'video prompt references',
    () => gatherUpstreamMediaSources(editor, shape.id, 'in-images', 'image'),
    sameMediaSources,
    [editor, shape.id]
  )

  const motionReferences = useComputedValue(
    'video prompt motion references',
    () => gatherUpstreamMediaSources(editor, shape.id, 'in-reference-video', 'video'),
    sameMediaSources,
    [editor, shape.id]
  )
  const audioSources = useComputedValue(
    'video prompt audio references',
    () => gatherUpstreamMediaSources(editor, shape.id, 'in-reference-audio', 'audio'),
    sameMediaSources,
    [editor, shape.id]
  )
  const edges = useComputedValue(
    'video input connections',
    () => ({
      image: countIncomingConnections(editor, shape.id, 'in-images'),
      video: countIncomingConnections(editor, shape.id, 'in-reference-video'),
      audio: countIncomingConnections(editor, shape.id, 'in-reference-audio')
    }),
    (a, b) => a.image === b.image && a.video === b.video && a.audio === b.audio,
    [editor, shape.id]
  )
  const waitingForMedia =
    edges.image > images.length ||
    edges.video > motionReferences.length ||
    edges.audio > audioSources.length
  const counts = {
    imageCount: images.length,
    referenceVideoCount: motionReferences.length,
    referenceAudioCount: audioSources.length
  }
  const current = choices.find(({ option }) => matchesModelKey(option, data.modelKey))
  const resolution = current
    ? resolveVideoNodeMode(current.capabilities, { ...counts, mode: data.mode })
    : undefined
  const availableModes = (Object.keys(MODE_LABELS) as VideoNodeMode[]).filter((candidate) =>
    choices.some((choice) => choice.groups.includes(candidate))
  )
  const nodeMode =
    resolution?.nodeMode ??
    (data.mode === 'first-frame' || data.mode === 'first-last-frame'
      ? 'first-last-frame'
      : (availableModes[0] ?? 'reference'))
  const frameGroup = nodeMode === 'first-last-frame'
  const options = choices
    .filter(({ groups }) => groups.includes(nodeMode))
    .map(({ option }) => option)
  const selection = current?.groups.includes(nodeMode) ? current : undefined
  const opt = selection?.option
  const mode = resolution?.mode
  const capabilities = opt
    ? videoCapabilitiesFor(opt.provider.specId, opt.model.id, {
        gatewayProxy: selection?.gatewayProxy,
        mode: mode ?? nodeMode
      })
    : undefined
  const sourceOperation = data.params.sourceOperation
  const sourceChoices = Boolean(opt && !frameGroup && arkSourceSupported(opt.provider.specId, opt.provider.baseURL, opt.model.id))
  const sourceIssue = opt && sourceOperationIssue(opt.provider.specId, opt.provider.baseURL, opt.model.id, sourceOperation, mode, counts.referenceVideoCount, data.params)
  const single = Boolean(capabilities?.modes.includes('first-frame'))
  const dual = Boolean(capabilities?.modes.includes('first-last-frame'))
  const withTail = (mode ?? data.mode) === 'first-last-frame'
  const framesDetermineRatio = Boolean(
    opt && videoRatioIsDerivedByFrames(opt.provider.specId, opt.model.id, frameGroup)
  )
  const params = capabilities
    ? normalizeVideoGenParams(capabilities, data.params, { framesDetermineRatio })
    : data.params

  // 保留全部编号，超限、混接、已连未产出都显式阻断，不截断或私自重排素材。
  const references: PromptMediaReference[] = [
    ...images.map(({ source, value }, index) => ({
      ...value,
      title: source.props.title,
      token: `@图${index + 1}`
    })),
    ...motionReferences.map(({ source, value }, index) => ({
      ...value,
      title: source.props.title,
      token: `@视频${index + 1}`
    })),
    // 音频参考也支持 @ 引用（千问创作网页等接受 @音频N 的模型会把它转成对应素材占位符）。
    ...audioSources.map(({ source, value }, index) => ({
      ...value,
      title: source.props.title,
      token: `@音频${index + 1}`
    }))
  ]
  const text = canonicalizeMediaMentions(draft, references)
  const prompt = resolveVideoPromptReferences(
    combinedPrompt(text),
    images.length,
    motionReferences.length
  )
  const cli =
    opt?.provider.specId === 'vidu' ||
    opt?.provider.specId === 'dreamina' ||
    opt?.provider.specId === 'qianwen-web'
  const configIssue =
    data.params.sourceOperation !== 'edit' && data.params.duration === -1 && capabilities && !capabilities.durations.includes(-1)
      ? '当前模型不支持自动时长'
      : cli || data.params.sourceOperation !== undefined
        ? videoConfigIssue(rawConfig, data)
        : undefined
  const capabilityIssues =
    !opt || !capabilities
      ? [data.modelKey ? `请重新选择支持${MODE_LABELS[nodeMode]}的模型` : '请选择视频模型']
      : waitingForMedia
        ? ['部分参考素材尚未就绪，请先完成上游节点']
        : resolution?.issue || !mode
          ? [resolution?.issue ?? '当前模型不支持已连接的参考素材组合']
          : videoCapabilityIssues(capabilities, {
              ...counts,
              prompt,
              params: cli ? data.params : params,
              mode,
              hasFirstFrame: frameGroup && images.length > 0,
              hasLastFrame: withTail && images.length > 1,
              referenceImageCount: mode === 'reference' ? images.length : 0
            })
  const issue = sourceIssue ?? configIssue ?? capabilityIssues[0]
  const hasInvalidParams =
    cli &&
    issue &&
    Object.entries(data.params).some(([key, value]) => params[key as keyof typeof params] !== value)
  const blocked = issue || (!prompt.trim() ? '请填写视频描述或连接上游文本' : undefined)
  const engineBusy = ['queued', 'running', 'pending'].includes(shape.props.exec)

  useEffect(() => {
    if (!loaded) void loadProviders()
  }, [loaded, loadProviders])

  const update = (next: VideoGenData): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: JSON.stringify({ ...next, taskId: next.taskId || undefined }) }
    })
  }

  const select = (choice: VideoChoice | undefined, nextMode: VideoGenerationMode): void => {
    if (!choice) {
      // 保留原有模型绑定，不自动换账号或触发默认收费模型。
      update({ ...data, mode: nextMode })
      return
    }
    const { provider, model, key } = choice.option
    const wire = resolveVideoNodeMode(choice.capabilities, { ...counts, mode: nextMode })
    const caps = videoCapabilitiesFor(provider.specId, model.id, {
      gatewayProxy: choice.gatewayProxy,
      mode: wire.mode ?? nextMode
    })
    const retain = nextMode === 'reference' && arkSourceSupported(provider.specId, provider.baseURL, model.id)
    const nextParams = retain ? data.params : { ...data.params, sourceOperation: undefined }
    update({
      ...data,
      modelKey: key,
      mode: nextMode,
      params: normalizeVideoGenParams(caps, nextParams, {
        framesDetermineRatio: videoRatioIsDerivedByFrames(
          provider.specId,
          model.id,
          wire.nodeMode === 'first-last-frame'
        )
      })
    })
  }
  const updateModel = (modelKey: string): void => {
    const next = choices.find(({ option }) => option.key === modelKey)
    if (!next || !next.groups.includes(nodeMode)) return
    const nextMode = frameGroup
      ? selection &&
        (data.mode === 'first-frame' || data.mode === 'first-last-frame') &&
        next.capabilities.modes.includes(data.mode)
        ? data.mode
        : frameMode(next, edges.image)
      : 'reference'
    select(next, nextMode)
  }
  const updateMode = (group: VideoNodeMode): void => {
    const choice = current?.groups.includes(group) ? current : undefined
    select(choice, group === 'reference' ? 'reference' : frameMode(choice, edges.image))
  }

  const submit = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    if (blocked) return toast(blocked)
    if (!mode || !capabilities) return toast('请选择支持当前素材的模型')
    // 多参考无素材的协议可能是 text，不能把这一瞬时传输方式覆盖为用户模式。
    update({ ...data, mode: data.mode ?? (mode === 'first-frame' ? mode : nodeMode), params })
    commitText(text)
    setSubmitting(true)
    try {
      await runNodeManually(
        editor,
        project.id,
        providers,
        shape.id,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
    } finally {
      setSubmitting(false)
    }
  }

  if (isAssetNode && !shape.props.mediaPath) {
    // 视频资产空态：所有 Hook 已在上方无条件调用，这里早退是安全的。
    return (
      <NodeIdentity>
        <NodePrimaryButton
          className="btn-ghost video-import-button"
          onPointerDown={(e) => stopEventPropagation(e)}
          onClick={(e) => {
            e.stopPropagation()
            void chooseAsset()
          }}
        >
          导入视频
        </NodePrimaryButton>
      </NodeIdentity>
    )
  }

  if (shape.props.mediaPath) {
    const chooseResult = (item: Parameters<typeof selectMediaResult>[1]): void => {
      const selected = selectMediaResult(shape, item)
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        props: selected.props,
        meta: { ...(shape.meta ?? {}), nodeResult: selected.nodeResult }
      })
      markUndoPoint(editor, 'video-select-result')
    }
    return (
      <div className="node-media-wrap video-thumbnail-wrap">
        {failureResult}
        <div className="video-thumbnail-stage">
          <div
            className="node-media"
            data-node-interactive="media-preview"
            onPointerDown={guard.onPointerDown}
            onDoubleClick={(e) =>
              guard.onDoubleClick(e, () =>
                openPreview({
                  kind: 'video',
                  url: mediaUrl(shape.props.mediaPath),
                  title: shape.props.title
                })
              )
            }
          >
            <video
              src={mediaUrl(shape.props.mediaPath)}
              preload="metadata"
              muted
              playsInline
              onError={(event) => {
                if (event.currentTarget.error && event.currentTarget.error.code !== 1) {
                  setFailedPath(shape.props.mediaPath)
                }
              }}
              onLoadedMetadata={() => setFailedPath(null)}
            />
            {failedPath === shape.props.mediaPath ? (
              <span className="node-media-unavailable" role="status">
                视频预览不可用，请检查或替换文件
              </span>
            ) : (
              <span className="play-badge">
                <Icon name="play" size={24} />
              </span>
            )}
          </div>
        </div>
        <MediaResultGrid
          shape={shape}
          kind="video"
          onSelect={chooseResult}
          onDelete={(item) => {
            const nodeResult = removeMediaResultFromShape(shape, item)
            if (!nodeResult) return
            editor.updateShape({
              id: shape.id,
              type: 'node-card',
              meta: { ...(shape.meta ?? {}), nodeResult }
            })
            markUndoPoint(editor, 'video-delete-result')
          }}
          onClear={() => {
            const nodeResult = clearSelectedMediaHistory(shape)
            if (!nodeResult) return
            editor.updateShape({
              id: shape.id,
              type: 'node-card',
              meta: { ...(shape.meta ?? {}), nodeResult }
            })
            markUndoPoint(editor, 'video-clear-result-history')
          }}
          openPreview={(item) =>
            openPreview({ kind: 'video', url: mediaUrl(item.mediaPath), title: shape.props.title })
          }
        />
        {/* 操作条与图片节点共用同一套公共样式（NODE_UI_STANDARD §19：按钮 32px、按可用宽度分配）：
            不再使用节点私有的浮层底、描边与背景模糊。 */}
        <NodeFooterActions>
          <div
            className="node-media-next-actions media-action-toolbar"
            role="group"
            aria-label="视频操作"
          >
            <div className="media-action-primary">
              <button
                className="btn-ghost small media-action-button"
                title="替换视频"
                onPointerDown={(e) => stopEventPropagation(e)}
                onClick={(e) => {
                  e.stopPropagation()
                  void chooseAsset()
                }}
              >
                替换
              </button>
              <button
                className="btn-ghost small media-action-button"
                title="打开视频截取"
                onPointerDown={(e) => stopEventPropagation(e)}
                onClick={(e) => {
                  e.stopPropagation()
                  setVideoOperationsMode('clip')
                  setVideoOperationsOpen(true)
                }}
              >
                视频截取
              </button>
              <button
                className="btn-ghost small media-action-button"
                title="打开抽帧"
                onPointerDown={(e) => stopEventPropagation(e)}
                onClick={(e) => {
                  e.stopPropagation()
                  setVideoOperationsMode('frame')
                  setVideoOperationsOpen(true)
                }}
              >
                抽帧
              </button>
            </div>
          </div>
        </NodeFooterActions>
        <MediaFileActions shape={shape} />
        {videoOperationsOpen && (
          <VideoOperationsWorkbench
            key={videoOperationsMode}
            source={shape}
            editor={editor}
            initialMode={videoOperationsMode}
            onClose={() => setVideoOperationsOpen(false)}
          />
        )}
      </div>
    )
  }

  if (!choices.length) return <NoModelHint />

  const canToggleTail = single && dual
  const frameHint = canToggleTail
    ? '第 1 张为首帧，第 2 张为可选尾帧'
    : single
      ? '只支持首帧，尾帧不可用'
      : '第 1 张为首帧，第 2 张为必填尾帧'
  const mediaHint =
    capabilities && !frameGroup
      ? referenceSummary(
          capabilities,
          images.length,
          motionReferences.length,
          audioSources.length
        )
      : undefined
  const timingHint =
    capabilities?.referenceBudgetNote ??
    (capabilities?.maxReferenceDuration
      ? `音视频每段 ${capabilities.minReferenceDuration ?? 0}–${capabilities.maxReferenceDuration} 秒，每类总时长不超过 ${capabilities.maxReferenceDuration} 秒`
      : undefined)
  const sizeHint = (name: string, bytes: number | undefined): string | undefined => {
    if (!bytes) return undefined
    const mib = 1024 * 1024
    return (bytes + 1) % mib === 0
      ? `${name}小于 ${(bytes + 1) / mib} MiB`
      : `${name}上限 ${bytes / mib} MiB`
  }
  const limitHint = capabilities
    ? [
        cli && `Agent 节点流固定素材另限每份 ${CLI_FLOW_PINNED_MAX_BYTES / (1024 * 1024)} MiB`,
        !frameGroup && timingHint,
        sizeHint('图片', capabilities.maxReferenceImageBytes),
        !frameGroup && sizeHint('视频', capabilities.maxReferenceVideoBytes),
        !frameGroup && sizeHint('音频', capabilities.maxReferenceAudioBytes)
      ]
        .filter(Boolean)
        .join('；')
    : undefined
  const noReferences = images.length + motionReferences.length + audioSources.length === 0

  return (
    <div className="gen-panel video-gen-panel">
      <section className="video-gen-section video-gen-source" aria-label="生成配置">
        <div className="video-model-mode-row">
          <label>
            <span>生成模式</span>
            <AppSelect
              className="gen-select"
              aria-label="生成模式"
              value={nodeMode}
              onPointerDown={stopEventPropagation}
              onChange={(event) => updateMode(event.target.value as VideoNodeMode)}
            >
              {(Object.keys(MODE_LABELS) as VideoNodeMode[]).map((candidate) => (
                <option
                  key={candidate}
                  value={candidate}
                  disabled={!availableModes.includes(candidate)}
                >
                  {MODE_LABELS[candidate]}
                </option>
              ))}
            </AppSelect>
          </label>
          <label>
            <span>模型</span>
            <ModelSelect
              ariaLabel="视频模型"
              value={opt?.key ?? ''}
              options={options}
              onChange={updateModel}
            />
          </label>
        </div>
        {(sourceChoices || sourceOperation) && (
          <label>
            原片处理
            <AppSelect className="gen-select" aria-label="原片处理" value={sourceOperation ?? ''}
              onPointerDown={stopEventPropagation} onChange={(e) => {
                const op = e.target.value === 'edit' ? 'edit' : e.target.value === 'extend' ? 'extend' : undefined
                update({ ...data, params: { ...data.params, sourceOperation: op, ratio: undefined, duration: undefined } })
              }}>
              <option value="">作为参考生成新视频</option>
              <option value="edit" disabled={!sourceChoices}>编辑原片</option>
              <option value="extend" disabled={!sourceChoices}>延长原片</option>
            </AppSelect>
          </label>
        )}
        {sourceOperation && <small className="generation-input-note">连接本项目 24 小时内由同一方舟账号生成的原片。处理结果另存，不覆盖原片。</small>}
        {capabilities && (
          <small className="generation-input-note" title={limitHint || undefined}>
            <span>{frameGroup ? frameHint : mediaHint}</span>
            {frameGroup && canToggleTail && (
              <label className="video-checkbox" onPointerDown={stopEventPropagation}>
                <input
                  type="checkbox"
                  aria-label="使用尾帧"
                  checked={withTail}
                  onPointerDown={stopEventPropagation}
                  onChange={(event) =>
                    select(selection, event.target.checked ? 'first-last-frame' : 'first-frame')
                  }
                />
                使用尾帧
              </label>
            )}
            {capabilities.fixedGeneratedAudio && <span>默认有声</span>}
            {capabilities.maxPromptChars && (
              <span>
                {[...prompt.trim()].length} / {capabilities.maxPromptChars} 字
              </span>
            )}
            {mode === 'text' && noReferences && capabilities.modes.includes('reference') && (
              <span>无参考时按描述生成</span>
            )}
          </small>
        )}
        {issue && data.modelKey && (
          <small className="generation-input-note" data-issue="true" role="status">
            {issue}
            {(configIssue || hasInvalidParams) && selection && (
              <button
                type="button"
                className="btn-ghost small"
                onPointerDown={stopEventPropagation}
                onClick={() =>
                  select(
                    selection,
                    data.mode ?? (frameGroup ? frameMode(selection, edges.image) : 'reference')
                  )
                }
              >
                按当前模型调整
              </button>
            )}
            {data.mode === 'text' &&
              capabilities?.modes.includes('reference') &&
              images.length + motionReferences.length + audioSources.length > 0 && (
                <button
                  type="button"
                  className="btn-ghost small"
                  onPointerDown={stopEventPropagation}
                  onClick={() => updateMode('reference')}
                >
                  改用多参考
                </button>
              )}
            {frameGroup && single && !dual && withTail && (
              <button
                type="button"
                className="btn-ghost small"
                onPointerDown={stopEventPropagation}
                onClick={() => select(selection, 'first-frame')}
              >
                只用首帧
              </button>
            )}
          </small>
        )}
      </section>
      <section className="video-gen-section video-prompt-section" aria-label="视频描述">
        <ImageMentionPrompt
          className="gen-prompt video-gen-prompt"
          references={references}
          value={draft}
          rows={5}
          spellCheck={false}
          placeholder="描述视频内容、镜头与氛围…"
          onValueChange={setDraft}
          onCommit={commitText}
          onPointerDown={(e) => e.stopPropagation()}
        />
      </section>
      {capabilities && (
        <section className="video-gen-section video-output-settings" aria-label="视频输出参数">
          <div className="video-param-grid">
            {framesDetermineRatio || sourceOperation ? (
              <span className="gen-capability-note">{sourceOperation ? '画幅跟随原片' : '画幅跟随首帧'}</span>
            ) : (
              <label>
                <span>画幅</span>
                <AppSelect
                  className="gen-select"
                  aria-label="视频画幅"
                  value={params.ratio ?? capabilities.defaultRatio}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) =>
                    update({ ...data, params: { ...params, ratio: e.target.value } })
                  }
                >
                  {capabilities.ratios.map((ratio) => (
                    <option key={ratio} value={ratio}>
                      {ratio === 'adaptive' ? '自适应' : ratio}
                    </option>
                  ))}
                </AppSelect>
              </label>
            )}
            {sourceOperation === 'edit' && <span className="gen-capability-note">时长跟随原片</span>}
            {sourceOperation !== 'edit' && capabilities.durations.length > 0 && (
              <VideoDurationSlider
                durations={capabilities.durations}
                ticks={capabilities.durationTicks}
                value={params.duration ?? capabilities.defaultDuration}
                onChange={(duration) => update({ ...data, params: { ...params, duration } })}
              />
            )}
            <label>
              <span>分辨率</span>
              <AppSelect
                className="gen-select"
                title="输出分辨率"
                aria-label="视频分辨率"
                value={params.resolution ?? capabilities.defaultResolution}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) =>
                  update({ ...data, params: { ...params, resolution: e.target.value } })
                }
              >
                {capabilities.resolutions.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </AppSelect>
            </label>
          </div>
          {capabilities.supportsGeneratedAudio && (
            <div className="gen-row video-advanced-row">
              <label className="video-checkbox">
                <input
                  type="checkbox"
                  checked={params.generateAudio ?? true}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) =>
                    update({ ...data, params: { ...params, generateAudio: e.target.checked } })
                  }
                />
                生成同步音频
              </label>
            </div>
          )}
          {capabilities.parameterTransport === 'gateway-compatibility' && (
            <small className="gen-capability-note">
              当前兼容网关仅提交已验证的画幅、时长与清晰度参数；不展示未经验证的音频/种子开关。
            </small>
          )}
        </section>
      )}
      <NodePrimaryButton
        className="btn-primary small gen-go video-gen-submit"
        disabled={submitting || engineBusy || Boolean(blocked)}
        title={engineBusy ? '当前节点已在运行或排队' : blocked}
        onPointerDown={(e) => stopEventPropagation(e)}
        onClick={(e) => {
          e.stopPropagation()
          void submit()
        }}
      >
        {submitting ? '提交中…' : engineBusy ? '节点执行中，稍候…' : '生成视频'}
      </NodePrimaryButton>
      {failureResult}
    </div>
  )
}
