import { NodePrimaryButton } from '../../../canvas/NodePresentation'
// 生图节点 Body（路线图 R6：bodies.tsx 拆分）
// 多供应商级联：选中哪个供应商，就按其能力表呈现参数页（画幅/分辨率），默认 ToAPIS 优先。
import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useEditor } from 'tldraw'
import { CLI_FLOW_PINNED_MAX_BYTES } from '@shared/cli-media-catalog'
import { isRelayImageBase, isRelayImageCropAspectRatio } from '@shared/relay-image'
import { useComputedValue } from '../../../canvas/use-computed-value'
import {
  imageCapabilitiesForProvider,
  imageGenerationIssues,
  imageGenerationAspectSelection,
  IMAGE_GENERATION_ASPECT_RATIOS,
  normalizeImageGenerationConfig,
  normalizeSelectedImageGenerationConfig,
  type ImageAspectRatio,
  type ImageGenerationConfig,
  type ImageResolution
} from '@shared/image-capabilities'
import { defaultImageProviderId, matchesModelKey, modelKeyOf } from '@shared/engine/models'
import { parseJsonObj } from '@shared/engine/helpers'
import { GenerationImageOptions } from './generation-image-options'
import type { NodeBodyProps } from '../../registry'
import { toast } from '../../../stores/toast'
import { countIncomingConnections, gatherUpstreamMediaSources } from '../../../canvas/graph'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { runNodeManually } from '../../../engine/executor'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { useAppStore } from '../../../stores/app'
import { rememberImageGenSelection } from '../../../stores/imageGenPreference'
import { modelsByModality, useGatewayStore } from '../../../stores/gateway'
import { useGenerationPrompt } from './generation-prompt'
import { AppSelect } from '../../../components/AppSelect'
import { ImageMentionPrompt } from './ImageMentionPrompt'
import { canonicalizeMediaMentions, type PromptMediaReference } from './media-mentions'
import { ModelSelect, NoModelHint } from './shared'
import './node-workbench.css'

type ImageGenData = ImageGenerationConfig

const IMAGE_RATIO_PRIORITY: readonly ImageAspectRatio[] = IMAGE_GENERATION_ASPECT_RATIOS

function orderedImageRatios(ratios: readonly ImageAspectRatio[]): ImageAspectRatio[] {
  const priority = new Map(IMAGE_RATIO_PRIORITY.map((ratio, index) => [ratio, index]))
  return [...ratios].sort((left, right) => {
    const leftPriority = priority.get(left) ?? IMAGE_RATIO_PRIORITY.length
    const rightPriority = priority.get(right) ?? IMAGE_RATIO_PRIORITY.length
    return leftPriority - rightPriority || left.localeCompare(right)
  })
}

/** 首先只读取身份字段；不能在确定模型前用通用能力表改写 3:2、2:3 等有效意图。 */
function readImageSelection(raw: Record<string, unknown>): Partial<ImageGenData> {
  return {
    ...raw,
    modelKey: modelKeyOf(raw),
    providerKey:
      typeof raw.providerKey === 'string' && raw.providerKey ? raw.providerKey : undefined
  }
}

export function ImageGenerateBody({ shape }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const project = useAppStore((s) => s.currentProject)
  const providers = useGatewayStore((s) => s.providers)
  const loaded = useGatewayStore((s) => s.loaded)
  const loadProviders = useGatewayStore((s) => s.load)
  const options = modelsByModality(providers, 'image').filter(
    ({ model, provider }) =>
      (!model.operations || model.operations.includes('image.generate')) &&
      imageCapabilitiesForProvider(provider, model.id).ratios.length > 0
  )
  const rawConfig = readNodeConfig(shape)
  const raw = parseJsonObj(rawConfig)
  const data = readImageSelection(raw ?? {})
  // A verified relay catalog projection and its unverified legacy siblings can
  // coexist. Resolve an explicit model within that proven provider family
  // before choosing the provider row, not the first matching alias alone.
  const exactRelaySelection = data.providerKey && data.modelKey
    ? options.find((option) =>
        isRelayImageBase(option.provider.baseURL) &&
        (option.provider.id === data.providerKey || option.provider.legacyProviderId === data.providerKey) &&
        matchesModelKey(option, data.modelKey))
    : undefined
  const selectedProviderId = exactRelaySelection?.provider.id ?? (data.providerKey
    ? (options.find(
        ({ provider }) =>
          provider.id === data.providerKey || provider.legacyProviderId === data.providerKey
      )?.provider.id ?? data.providerKey)
    : (resolveExplicitProviderId(options, data) ?? defaultImageProviderId(options)))
  const providerIds = [...new Set(options.map((option) => option.provider.id))]
  const providerModels = options.filter((option) => option.provider.id === selectedProviderId)
  // 显式选择已失效时不得默默使用同一供应商的第一个模型。
  const selected = data.modelKey
    ? providerModels.find((option) => matchesModelKey(option, data.modelKey))
    : providerModels[0]
  const providerLabels = providerIds.map((providerId) => {
    return options.find((option) => option.provider.id === providerId)?.provider.name ?? providerId
  })
  const modelLabels = providerModels.map((option) => option.label)
  const { draft, setDraft, commitText, combinedPrompt } = useGenerationPrompt(editor, shape)
  const [busy, setBusy] = useState(false)
  const promptRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    const prompt = promptRef.current
    if (!prompt) return
    const previousFlex = prompt.style.flex
    prompt.style.flex = 'none'
    prompt.style.height = '72px'
    prompt.style.height = `${Math.max(72, Math.min(360, prompt.scrollHeight + 2))}px`
    prompt.style.flex = previousFlex
  }, [draft, shape.props.w, options.length])
  const engineBusy = ['queued', 'running', 'pending'].includes(shape.props.exec)

  useEffect(() => {
    if (!loaded) void loadProviders()
  }, [loaded, loadProviders])

  // 数量与编号和公共执行器一致：同一媒体 ID 只上传一次，超限不截断任何引用。
  const connected = useComputedValue(
    'image prompt references',
    () => gatherUpstreamMediaSources(editor, shape.id, 'in-images', 'image'),
    (prev, next) =>
      prev.length === next.length &&
      prev.every(
        ({ source, value }, index) =>
          source.id === next[index].source.id &&
          source.props.title === next[index].source.props.title &&
          value.mediaId === next[index].value.mediaId &&
          value.mediaPath === next[index].value.mediaPath
      ),
    [editor, shape.id]
  )
  const imageEdges = useComputedValue(
    'image prompt connections',
    () => countIncomingConnections(editor, shape.id, 'in-images'),
    Object.is,
    [editor, shape.id]
  )
  if (!options.length) return <NoModelHint />

  const seen = new Set<string>()
  const references: PromptMediaReference[] = connected
    .filter(({ value }) => {
      if (seen.has(value.mediaId)) return false
      seen.add(value.mediaId)
      return true
    })
    .map(({ source, value }, index) => ({
      ...value,
      title: source.props.title,
      token: `@图片 ${index + 1}`
    }))
  const hasReferences = imageEdges > 0
  const capabilities = selected
    ? imageCapabilitiesForProvider(selected.provider, selected.model.id, {
        hasReferences,
        outputFormat: data.outputFormat
      })
    : null
  const config = capabilities ? normalizeImageGenerationConfig(data, capabilities) : null
  const cli = capabilities?.referenceMode === 'local-path'
  const gif = config?.outputFormat === 'gif' && Boolean(capabilities?.gifPresets?.length)
  const availableRatios =
    capabilities?.driver === 'toapis-task'
      ? capabilities.ratios.filter((ratio) => IMAGE_GENERATION_ASPECT_RATIOS.includes(ratio))
      : (capabilities?.ratios.filter((ratio) => ratio !== 'auto' || cli) ?? [])
  const orderedRatios = orderedImageRatios(availableRatios)
  const text = canonicalizeMediaMentions(draft, references)
  const prompt = combinedPrompt(text)
  const invalidJson =
    !raw && rawConfig.trim() ? '图片配置不是有效的 JSON 对象，请重新选择模型' : undefined
  const configIssue =
    invalidJson ??
    (capabilities && imageGenerationIssues(capabilities, data, { referenceImageCount: 0 })[0])
  const issue =
    invalidJson ??
    (!selected || !capabilities
      ? '原图片模型不可用，请重新选择'
      : imageEdges > connected.length
        ? '部分参考图尚未就绪，请先完成上游节点'
        : (imageGenerationIssues(capabilities, data, {
            prompt,
            referenceImageCount: references.length,
            operations: selected.model.operations
          })[0] ??
          (references.length > capabilities.maxReferenceImages
            ? `最多 ${capabilities.maxReferenceImages} 张参考图，已连接 ${references.length} 张`
            : undefined)))
  const blocked = issue || (!prompt.trim() ? '请填写提示词或连接上游文本' : undefined)

  const save = (next: ImageGenData): void => {
    editor.updateShape({ id: shape.id, type: 'node-card', props: { config: JSON.stringify(next) } })
  }
  const update = (next: ImageGenData): void => {
    if (!capabilities || !selected) return
    // The only available model may already be selected visually but not stored.
    // Persist that displayed identity atomically with this explicit parameter edit.
    save(normalizeSelectedImageGenerationConfig(next, capabilities, {
      modelKey: selected.key,
      providerKey: selected.provider.id
    }))
  }

  // 用户主动切换时才重新映射有效参数；加载、连线和切换主题不改变项目。
  const selectModel = (next: (typeof options)[number] | undefined, repair = false): void => {
    if (!next) return
    const { provider, model, key } = next
    const base = imageCapabilitiesForProvider(provider, model.id, { hasReferences })
    const keepGif = gif && base.outputFormats?.includes('gif')
    const target = keepGif
      ? imageCapabilitiesForProvider(provider, model.id, { hasReferences, outputFormat: 'gif' })
      : base
    const source = config ?? data
    const nextConfig = normalizeImageGenerationConfig(
      {
        ...source,
        providerKey: provider.id,
        modelKey: key,
        ...(target.driver === 'relay-text-images' && repair
          ? imageGenerationAspectSelection(target,
              source.aspectRatio === '4:3' ? '4:3' : '1:1')
          : target.driver !== 'relay-text-images' ? { localCropAspectRatio: undefined } : {}),
        outputFormat: keepGif ? 'gif' : undefined,
        background: target.referenceMode === 'local-path' || target.driver === 'relay-text-images' ? undefined : source.background,
        seed: target.referenceMode === 'local-path' || target.driver === 'relay-text-images' ? undefined : source.seed,
        gifPreset:
          keepGif && source.gifPreset && target.gifPresets?.includes(source.gifPreset)
            ? source.gifPreset
            : undefined,
        resolution:
          target.driver === 'relay-text-images' ? undefined :
          target.resolutions.length &&
          (!source.resolution || !target.resolutions.includes(source.resolution))
            ? target.defaultResolution
            : source.resolution
      },
      target
    )
    save(nextConfig)
    rememberImageGenSelection({ providerKey: provider.id, modelKey: key })
  }

  const generate = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    if (!selected || !config) return toast('未选择可用图片模型')
    if (blocked) return toast(blocked)
    // 先提交包含默认供应商/模型解析的完整配置，再由统一运行器读取节点配置和真实上游端口输入。
    update({ ...config, modelKey: selected.key, providerKey: selected.provider.id })
    commitText(text)
    setBusy(true)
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
      setBusy(false)
    }
  }

  return (
    <div className="gen-panel">
      <div className="gen-row gen-image-model-row">
        <div className="gen-select-fit">
          <span className="gen-select-fit-probe" aria-hidden="true">
            {(providerLabels.length ? providerLabels : ['选择供应商…']).map((label, index) => (
              <span key={`${label}-${index}`}>{label}</span>
            ))}
          </span>
          <AppSelect
            className="gen-select gen-provider"
            value={providerIds.includes(selectedProviderId ?? '') ? selectedProviderId : ''}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) =>
              selectModel(options.find(({ provider }) => provider.id === e.target.value))
            }
            aria-label="选择供应商"
          >
            {!providerIds.includes(selectedProviderId ?? '') && (
              <option value="">选择供应商…</option>
            )}
            {providerIds.map((providerId) => {
              const option = options.find((item) => item.provider.id === providerId)
              return (
                <option key={providerId} value={providerId}>
                  {option?.provider.name ?? providerId}
                </option>
              )
            })}
          </AppSelect>
        </div>
        <div className="gen-select-fit">
          <span className="gen-select-fit-probe" aria-hidden="true">
            {(modelLabels.length ? modelLabels : ['选择模型…']).map((label, index) => (
              <span key={`${label}-${index}`}>{label}</span>
            ))}
          </span>
          <ModelSelect
            ariaLabel="图片模型"
            value={selected?.key ?? ''}
            options={providerModels}
            onChange={(key) => selectModel(providerModels.find((option) => option.key === key))}
          />
        </div>
      </div>
      {config && capabilities && (
        <div className="gen-row gen-options-row">
          <AppSelect
            className="gen-select gen-count"
            value={String(config.count)}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => update({ ...config, count: Number(e.target.value) })}
            aria-label="生成图片数量"
            title="每张图分别提交一次，按实际生成请求计费"
            disabled={capabilities.driver === 'relay-text-images' && Boolean(configIssue)}
          >
            {Array.from({ length: 9 }, (_, index) => index + 1).map((count) => (
              <option key={count} value={count}>
                {count} 张
              </option>
            ))}
          </AppSelect>
          {selected && (
            <GenerationImageOptions
              modelKey={selected.key}
              capabilities={capabilities}
              value={config}
              labelPrefix="图片"
              onChange={(patch) => {
                const target = imageCapabilitiesForProvider(selected.provider, selected.model.id, {
                  hasReferences,
                  outputFormat: patch.outputFormat
                })
                save(
                  normalizeImageGenerationConfig(
                    {
                      ...config,
                      ...patch,
                      providerKey: selected.provider.id,
                      modelKey: selected.key
                    },
                    target
                  )
                )
              }}
            />
          )}
          {!gif && orderedRatios.length > 0 && (
            <AppSelect
              className="gen-select gen-aspect"
              aria-label="图片画幅"
              title={capabilities.driver === 'relay-text-images'
                ? '实际画幅匹配时保留原图，否则在本地居中裁剪。不拉伸、不额外生成，像素尺寸以实际结果为准。'
                : undefined}
              value={capabilities.driver === 'relay-text-images' && configIssue ? 'invalid' : config.aspectRatio}
              onPointerDown={(e) => e.stopPropagation()}
              onChange={(e) => {
                const ratio = e.target.value as ImageAspectRatio
                update({
                  ...config,
                  ...(capabilities.driver === 'relay-text-images' ? {
                    resolution: undefined, background: undefined, seed: undefined,
                    outputFormat: undefined, gifPreset: undefined
                  } : {}),
                  ...imageGenerationAspectSelection(capabilities, ratio)
                })
              }}
            >
              {capabilities.driver === 'relay-text-images' && configIssue && (
                <option value="invalid" disabled>原参数不适用，请重选</option>
              )}
              {orderedRatios.map((ratio) => (
                <option key={ratio} value={ratio}
                  data-trigger-label={capabilities.driver === 'relay-text-images'
                    ? (isRelayImageCropAspectRatio(ratio) ? ratio + ' · 裁剪' : ratio)
                    : undefined}>
                  {ratio === 'auto' ? '自动' : capabilities.driver === 'relay-text-images'
                    ? (capabilities.sizeOptions.find((option) => option.ratio === ratio)?.label ?? ratio)
                    : ratio}
                </option>
              ))}
            </AppSelect>
          )}
          {!gif && capabilities.resolutions.length > 0 && (
            <AppSelect
              className="gen-select gen-resolution"
              value={
                config.resolution && capabilities.resolutions.includes(config.resolution)
                  ? config.resolution
                  : (capabilities.defaultResolution ?? capabilities.resolutions[0])
              }
              onPointerDown={(e) => e.stopPropagation()}
              onChange={(e) => update({ ...config, resolution: e.target.value as ImageResolution })}
              aria-label="选择分辨率"
            >
              {capabilities.resolutions.map((resolution) => (
                <option key={resolution} value={resolution}>
                  {capabilities.driver === 'vidu-cli' && resolution === '1k' ? '1080p' : resolution}
                </option>
              ))}
            </AppSelect>
          )}
          {capabilities.supportsTransparentBackground && (
            <label className="gen-check" title="输出透明背景 PNG；关闭时由供应商决定背景">
              <input
                type="checkbox"
                checked={config.background === 'transparent'}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) =>
                  update({ ...config, background: e.target.checked ? 'transparent' : undefined })
                }
              />
              透明底
            </label>
          )}
        </div>
      )}
      {(issue || cli) && (
        <small
          className="generation-input-note"
          role="status"
          title={
            cli
              ? `Agent 节点流固定素材另限每份 ${CLI_FLOW_PINNED_MAX_BYTES / (1024 * 1024)} MiB`
              : undefined
          }
          data-issue={issue ? 'true' : undefined}
        >
          {issue ??
            (capabilities?.supportsReferenceImages
              ? `参考图 ${references.length}/${capabilities.maxReferenceImages}`
              : '仅支持文字输入')}
          {issue && issue === configIssue && selected && (
            <button
              type="button"
              className="btn-ghost small"
              onPointerDown={stopEventPropagation}
              onClick={() => selectModel(selected, true)}
            >
              {capabilities?.driver === 'relay-text-images'
                ? ('恢复画幅 ' + (config?.aspectRatio === '4:3' ? '4:3' : '1:1'))
                : '按当前模型调整'}
            </button>
          )}
          {!issue && capabilities?.maxPromptChars && (
            <span>
              {[...prompt.trim()].length} / {capabilities.maxPromptChars} 字
            </span>
          )}
        </small>
      )}
      <ImageMentionPrompt
        ref={promptRef}
        className="gen-prompt"
        references={references}
        rows={4}
        value={draft}
        spellCheck={false}
        placeholder="描述要生成的画面…"
        onValueChange={setDraft}
        onCommit={commitText}
        onPointerDown={(e) => e.stopPropagation()}
      />
      <NodePrimaryButton
        className="btn-primary small gen-go"
        disabled={busy || engineBusy || Boolean(blocked)}
        title={engineBusy && !busy ? '当前节点已在运行或排队' : blocked}
        onPointerDown={(e) => stopEventPropagation(e)}
        onClick={(e) => {
          e.stopPropagation()
          void generate()
        }}
      >
        {shape.props.exec === 'queued' ? '排队中…' : busy ? '生成中…' : engineBusy ? '节点执行中，稍候…' : '生成图片'}
      </NodePrimaryButton>
    </div>
  )
}

/** 从 modelKey 反推已选供应商（仅显式命中，不做默认回退）。 */
function resolveExplicitProviderId(
  options: ReturnType<typeof modelsByModality>,
  data: Partial<ImageGenData>
): string | undefined {
  if (!data.modelKey) return undefined
  return options.find((option) => matchesModelKey(option, data.modelKey))?.provider.id
}
