import { LITE_IMAGE_EDITION } from '@shared/edition'
// 模型供应商设置面板：配置 BaseURL / API Key / 模型列表（M4 网关）
// 配置存主进程 SQLite（providers 表），渲染端只经 IPC 读写，密钥不落渲染层存储
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChatModelSettingsSchema, chatControls, type ChatModelSettings, type ModelDefinition, type ChatCheck } from '@free-creation/model-contracts'
import { ChatModelAdvanced } from './ChatModelAdvanced'
import { ModelCatalogEditor } from './ModelCatalogEditor'
import {
  PROVIDER_SPECS,
  type GatewayModelInfo,
  type ProviderSummary,
  type ProviderSpecId
} from '@shared/types'
import type {
  ProbeProviderInput,
  ProbeProviderResult,
  ProviderProbeItem,
  SaveProviderInput
} from '@shared/contracts'
import { isToapisImageBase, isToapisImageModel, isToapisImageRoute } from '@shared/toapis-image'
import { driverForSpec, guessModelModality } from '@shared/provider-driver'
import { RELAY_IMAGE_MODELS, isRelayImageBase, isRelayImageModel } from '@shared/relay-image'
import { cliMediaCatalog, cliMediaEntry, cliProtocolForSpec } from '@shared/cli-media-catalog'
import { DreaminaSessionControls } from './DreaminaSessionControls'
import { QianwenSessionControls } from './QianwenSessionControls'
import { readProviderSettings, useGatewayStore } from '../stores/gateway'
import { useConfirmStore } from '../stores/confirm'
import { toast } from '../stores/toast'
import { Icon } from '../components/Icon'
import './ProviderSettingsPanel.css'
import { AppSelect } from '../components/AppSelect'
import { KeyPackageDialogs, type KeyPackageDialogMode } from './KeyPackageDialogs'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'

interface Draft extends Omit<SaveProviderInput, 'apiKey'> {
  apiKey: string
  createdAt?: number
  catalogManaged?: boolean
  hasApiKey?: boolean
  /** 脱敏预览（首尾各 5 位）；由主进程返回，只用于展示，不回填输入框。 */
  apiKeyPreview?: string
}

// Keep the paid protocol probe hidden until the complete provider support matrix is verified.
const isProviderProtocolProbeEnabled = (): boolean => false

const newDraft = (specId: ProviderSpecId): Draft => {
  const spec = PROVIDER_SPECS.find((s) => s.id === specId)
  return {
    name: spec?.label ?? '未命名供应商',
    specId,
    baseURL: spec?.baseURL ?? '',
    apiKey: '',
    models: normalizeModelsForSpec(
      (spec?.suggestions ?? []).map((id) => ({
        id,
        modality: guessModelModality(id, specId)
      })),
      specId
    )
  }
}

const specLabel = (id: string): string =>
  id === 'image-relay-999' ? '文生图中转站' : PROVIDER_SPECS.find((s) => s.id === id)?.label ?? id

/** Product-level compatibility boundary. A model row cannot be classified into a node family
 * that its selected provider adapter cannot execute. */
const allModalitiesForSpec = (specId: ProviderSpecId): GatewayModelInfo['modality'][] => {
  if (specId === 'toapis' || specId === 'image-relay-999') return ['image']
  // These templates share OpenAI-compatible image and text transports. Do not
  // grant image access to the other vendor-specific text-only templates.
  if (specId === 'relay' || specId === 'openai') return ['text', 'image']
  // OpenRouter 的 chat/completions 适配器可执行文本，也可保留图片模型；旧版错误地
  // 限制为图片，导致用户已添加的文本模型被改类，聊天和 AI 处理节点始终提示未配置。
  if (specId === 'openrouter') return ['text', 'image']
  if (specId === 'seedance') return ['video']
  // 千问创作网页额度当前只接入了视频模型目录。
  if (specId === 'qianwen-web') return ['video']
  if (specId === 'minimax') return ['video', 'audio']
  // 即梦一个实例同时提供图片模型（5.0 / 5.0Pro / 4.x）与视频模型（seedance*）。
  if (cliProtocolForSpec(specId)) return ['image', 'video']
  if (specId === 'volc-speech') return ['audio']
  return ['text']
}

const exactRelayImage = (specId: ProviderSpecId, url?: string): boolean =>
  ['relay', 'openai', 'image-relay-999'].includes(specId) && isRelayImageBase(url)

const modalitiesForSpec = (specId: ProviderSpecId, url?: string): GatewayModelInfo['modality'][] =>
  (exactRelayImage(specId, url) ? ['image' as const] : allModalitiesForSpec(specId)).filter((kind) => !LITE_IMAGE_EDITION || kind === 'text' || kind === 'image')

const editionProviderAllowed = (specId: ProviderSpecId): boolean =>
  !LITE_IMAGE_EDITION || modalitiesForSpec(specId).length > 0

/** Keep one editable settings row. Both IDs remain available to the canvas;
 * only a connection whose account and whole visible model set were proven can
 * be folded into its existing original settings row. */
function visibleSettingsRows(rows: ProviderSummary[]): ProviderSummary[] {
  return rows.filter(item => editionProviderAllowed(item.specId) && !(item.legacyProviderId &&
    rows.some(source => source.id === item.legacyProviderId) && !cliProtocolForSpec(item.specId) &&
    !isRelayImageBase(item.baseURL) && !isToapisImageBase(item.baseURL)))
}

const normalizeModelsForSpec = (
  models: GatewayModelInfo[],
  specId: ProviderSpecId
): GatewayModelInfo[] => {
  const allowed = modalitiesForSpec(specId)
  const protocol = cliProtocolForSpec(specId)
  if (protocol) return models.flatMap((model) => {
    const entry = cliMediaEntry(protocol, model.id)
    return entry && (!LITE_IMAGE_EDITION || allowed.includes(entry.modality)) ? [{ ...model, id: entry.id, name: model.name ?? entry.name, modality: entry.modality }] : []
  })
  if (LITE_IMAGE_EDITION || ['relay', 'openai', 'image-relay-999'].includes(specId))
    return models.filter((model) => allowed.includes(model.modality))
  return models.map((model) =>
    allowed.includes(model.modality) ? model : { ...model, modality: allowed[0] }
  )
}

const providerExportable = (provider: ProviderSummary): boolean =>
  provider.hasApiKey && provider.specId !== 'image-relay-999' && !isRelayImageBase(provider.baseURL)

const categoryLabel = (modality: GatewayModelInfo['modality'], specId: ProviderSpecId): string => {
  if (modality !== 'audio')
    return modality === 'text' ? '文本' : modality === 'image' ? '图片' : '视频'
  return specId === 'volc-speech' ? '语音合成' : '音频（合成/设计/克隆）'
}

function draftFromConfig(p: ProviderSummary): Draft {
  return {
    id: p.id,
    name: p.name,
    specId: p.specId,
    baseURL: p.baseURL,
    apiKey: '',
    models: cliProtocolForSpec(p.specId) ? normalizeModelsForSpec(p.models, p.specId) : p.models.map((model) => ({ ...model })),
    createdAt: p.createdAt,
    catalogManaged: p.catalogManaged,
    hasApiKey: p.hasApiKey,
    apiKeyPreview: p.apiKeyPreview
  }
}

export function ProviderSettingsPanel(): React.JSX.Element | null {
  const open = useGatewayStore((s) => s.settingsOpen)
  const close = useGatewayStore((s) => s.closeSettings)
  const [definitions, setDefinitions] = useState<ModelDefinition[]>([])
  const [providers, setProviders] = useState<ProviderSummary[]>([])
  const [providerPhase, setProviderPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [previousOpen, setPreviousOpen] = useState(open)
  if (previousOpen !== open) {
    setPreviousOpen(open)
    setProviderPhase('loading')
  }
  const [providerError, setProviderError] = useState('')
  const [credentialIssue, setCredentialError] = useState<{
    scope: string
    field: 'url' | 'key'
    message: string
  } | null>(null)
  const urlRef = useRef<HTMLInputElement>(null)
  const keyRef = useRef<HTMLInputElement>(null)
  const pickerSearchRef = useRef<HTMLInputElement>(null)
  const pickerTrigger = useRef<HTMLButtonElement>(null)
  const draftId = useRef<string | undefined>(undefined)
  const deleting = useRef(false)

  const [validationView,setValidationView] = useState<{ source: string; connection: string } | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const credentialScope = JSON.stringify([draft?.id, draft?.specId])
  const credentialError = credentialIssue?.scope === credentialScope ? credentialIssue : null
  const [picking, setPicking] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selectedProviderIds, setSelectedProviderIds] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<'test' | 'save' | 'delete' | null>(null)
  const [testMsg, setTestMsg] = useState('')
  const [probe, setProbe] = useState<ProbeProviderResult | null>(null)
  const [fetchedModels, setFetchedModels] = useState<string[]>([])
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [modelSearch, setModelSearch] = useState('')
  const [pickedModelIds, setPickedModelIds] = useState<Set<string>>(new Set())
  /** 'free' 表示整表自检，其余为某个计费项正在真实调用。 */
  const [probing, setProbing] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  // 密钥包三步流（.cskeys v2，仅授权版发码模式使用；发行版隐藏）。
  const [keysDialog, setKeysDialog] = useState<KeyPackageDialogMode>(null)
  // 供应商配置传输（密码加密文件）：发行版 + 发放员可用——把带 Key 的配置发给客户导入。
  const [transferMode, setTransferMode] = useState<'import' | 'export' | null>(null)
  const transferPasswordRef = useRef<HTMLInputElement>(null)
  const [transferPassword, setTransferPassword] = useState('')
  const [transferPasswordConfirm, setTransferPasswordConfirm] = useState('')
  const [transferProviderIds, setTransferProviderIds] = useState<Set<string>>(new Set())
  const transferConfirmRef = useRef<HTMLInputElement>(null)
  const transferSelectionRef = useRef<HTMLFieldSetElement>(null)
  const [transferError, setTransferError] = useState<{
    field: 'password' | 'confirm' | 'selection' | 'operation'
    message: string
  } | null>(null)
  const [transferBusy, setTransferBusy] = useState(false)
  useEffect(() => {
    if (!transferError || transferBusy || !transferMode) return
    if (transferError.field === 'selection') {
      const group = transferSelectionRef.current
      ;(group?.querySelector('input') ?? group)?.focus()
    } else if (transferError.field === 'confirm') {
      transferConfirmRef.current?.focus()
    } else if (transferError.field === 'password') {
      transferPasswordRef.current?.focus()
    } else {
      document.getElementById('provider-transfer-error')?.focus()
    }
  }, [transferError, transferBusy, transferMode])

  const transferMessage = (field: NonNullable<typeof transferError>['field']): React.JSX.Element | null =>
    transferError?.field === field ? (
      <div className="gw-transfer-error" id="provider-transfer-error" tabIndex={-1} role="alert">
        {transferError.message}
      </div>
    ) : null

  const settingsGeneration = useRef(0)
  const providerReady = useRef(false)
  const firstOpen = useRef(true)
  const warmRead = useRef<{
    startedAt: number
    result: ReturnType<typeof window.api.gateway.listProviders>
  } | null>(null)

  useEffect(() => {
    // Warm the first open after the renderer can yield. Keep only the redacted
    // list and never overwrite a newer request or an open panel's state.
    // Prewarming is optional: hosts without the idle API still load on open.
    if (typeof window.requestIdleCallback !== 'function' || typeof window.cancelIdleCallback !== 'function') return
    const idle = window.requestIdleCallback(() => {
      if (!firstOpen.current || useGatewayStore.getState().settingsOpen) return
      const result = readProviderSettings().catch(() => ({
        ok: false as const,
        error: { code: 'PROVIDER_LOAD_FAILED', message: '未能读取供应商' }
      }))
      warmRead.current = { startedAt: performance.now(), result }
      void result.then((snapshot) => {
        if (snapshot.ok && firstOpen.current) setProviders(visibleSettingsRows(snapshot.data))
      })
    }, { timeout: 300 })
    return () => window.cancelIdleCallback(idle)
  }, [])

  const loadSettingsProviders = useCallback((useWarmRead = false): Promise<void> => {
    const generation = ++settingsGeneration.current
    providerReady.current = false
    const warm = useWarmRead ? warmRead.current : null
    if (useWarmRead) warmRead.current = null
    const current = (): boolean =>
      generation === settingsGeneration.current && useGatewayStore.getState().settingsOpen
    return Promise.resolve().then(async () => {
      if (!current()) return
      if (warm && performance.now() - warm.startedAt < 2000) {
        const prepared = await warm.result
        if (prepared.ok) return prepared
      }
      if (current()) return readProviderSettings(!useWarmRead)
      return undefined
    }).then((result) => {
      if (!result || !current()) return
      if (!result.ok) {
        setProviderPhase('error')
        return
      }
      setProviders(visibleSettingsRows(result.data))
      setSelectedProviderIds((ids) => new Set([...ids].filter((id) =>
        result.data.some((item) => item.id === id &&
          !(cliProtocolForSpec(item.specId) && item.models.some((model) => !!model.operations?.length)))
      )))
      providerReady.current = true
      setProviderPhase('ready')
    }).catch(() => {
      if (current()) setProviderPhase('error')
    })
  }, [])

  const refreshSettingsProviders = async (): Promise<void> => {
    setProviderPhase('loading')
    await loadSettingsProviders()
  }

  const beginProviderTransfer = (mode: 'import' | 'export'): void => {
    setTransferMode(mode)
    setTransferPassword('')
    setTransferPasswordConfirm('')
    setTransferProviderIds(new Set())
    setTransferError(null)
  }

  const finishProviderTransfer = (): void => {
    setTransferMode(null)
    setTransferPassword('')
    setTransferPasswordConfirm('')
    setTransferProviderIds(new Set())
    setTransferError(null)
  }

  const submitProviderTransfer = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!transferMode || transferBusy) return
    if (transferPassword.length < 8) {
      setTransferError({ field: 'password', message: '密码至少需要 8 个字符' })
      return
    }
    if (transferMode === 'export' && transferPassword !== transferPasswordConfirm) {
      setTransferError({ field: 'confirm', message: '两次输入的密码不一致' })
      return
    }
    if (transferMode === 'export' && (transferProviderIds.size === 0 ||
      [...transferProviderIds].some(id => !providers.some(provider => provider.id === id && providerExportable(provider))))) {
      setTransferError({ field: 'selection', message: '请选择需要导出的供应商' })
      return
    }
    setTransferBusy(true)
    setTransferError(null)
    try {
      if (transferMode === 'export') {
        const result = await window.api.gateway.exportProviders({
          password: transferPassword,
          providerIds: [...transferProviderIds]
        })
        if (!result.ok) {
          if (result.error.code === 'CANCELLED') return finishProviderTransfer()
          setTransferError({ field: 'operation', message: result.error.message })
          return
        }
        finishProviderTransfer()
        toast(`已加密导出 ${result.data.count} 个供应商`)
      } else {
        const result = await window.api.gateway.importProviders({ password: transferPassword })
        if (!result.ok) {
          if (result.error.code === 'CANCELLED') return finishProviderTransfer()
          setTransferError({ field: 'operation', message: result.error.message })
          return
        }
        finishProviderTransfer()
        await refreshSettingsProviders()
        void useGatewayStore.getState().load(true)
        toast(`已导入 ${result.data.count} 个供应商（新增 ${result.data.added}，更新 ${result.data.updated}）`)
      }
    } catch (error) {
      setTransferError({ field: 'operation', message: String((error as Error).message ?? error) })
    } finally {
      setTransferBusy(false)
    }
  }

  useLayoutEffect(() => {
    if (!open) return
    const useWarmRead = firstOpen.current
    firstOpen.current = false
    void loadSettingsProviders(useWarmRead)
    return () => {
      ++settingsGeneration.current
      providerReady.current = false
    }
  }, [open, loadSettingsProviders])
  useLayoutEffect(() => {
    draftId.current = draft?.id
    setValidationView(view => view?.source === draft?.id ? view : null)
  }, [draft?.id])


  // The shell owns Esc. Clear nested state on any external panel close too;
  // otherwise React can mount a dormant password dialog under its own parent.
  useEffect(() => {
    return useGatewayStore.subscribe((next, previous) => {
      if (!previous.settingsOpen || next.settingsOpen) return
      finishProviderTransfer()
      setValidationView(null)
      setModelPickerOpen(false)
      setKeysDialog(null)
    })
  }, [])

  const readDefinitions = useCallback(async (providerId: string): Promise<void> => {
    try {
      const result = await window.api.models?.listDefinitions?.(`legacy-${providerId}`)
      if (result?.ok && draftId.current === providerId && useGatewayStore.getState().settingsOpen) setDefinitions(result.data)
    } catch {
      // The provider form remains editable if the verification list cannot be read.
    }
  }, [])

  useEffect(() => {
    const id = draft?.id
    if (!open || !id) return
    let active = true
    void Promise.resolve().then(async () => {
      if (active) await readDefinitions(id)
    })
    return () => { active = false }
  }, [open, draft?.id, readDefinitions])

  if (!open) return null

  const cliProtocol = draft && cliProtocolForSpec(draft.specId)
  const relayImageDraft = !!draft && exactRelayImage(draft.specId, draft.baseURL)
  const controlsLocked = providerPhase !== 'ready' || busy !== null
  const filteredFetched = fetchedModels.filter((id) =>
    id.toLowerCase().includes(modelSearch.trim().toLowerCase())
  )
  const canAddModel = relayImageDraft
    ? !!draft && !draft.models.some(model => !model.id) && RELAY_IMAGE_MODELS.some(id => !draft.models.some(model => model.id === id))
    : !cliProtocol || (
    !draft.models.some((model) => !model.id) &&
    cliMediaCatalog(cliProtocol).filter((entry) => !LITE_IMAGE_EDITION || entry.modality === 'image').some((entry) => !draft.models.some((model) => model.id === entry.id))
  )
  const managedDraft = !!draft && (draft.catalogManaged || draft.models.some(model => !!model.operations?.length))
  const currentCatalog = draft?.id && (managedDraft ? draft.id : validationView?.source === draft.id ? validationView.connection : undefined)
  const savedDraft = providers.find(item => item.id === draft?.id)
  const unsavedSettings = !draft || !savedDraft || !!draft.apiKey.trim() || draft.name !== savedDraft.name ||
    draft.baseURL !== savedDraft.baseURL || draft.specId !== savedDraft.specId || JSON.stringify(draft.models) !== JSON.stringify(draftFromConfig(savedDraft).models)
  const openValidation = async (): Promise<void> => {
    const source = draft?.id, modelId = draft?.models[0]?.id
    if (!source || !modelId || controlsLocked || unsavedSettings) return
    const generation = settingsGeneration.current
    const result = await window.api.models.listConnections({legacyProviderId:source, modelId}).catch(() => null)
    if (generation !== settingsGeneration.current || draftId.current !== source || !useGatewayStore.getState().settingsOpen) return
    if (!result?.ok || result.data.length !== 1 || result.data[0].id !== 'legacy-'+source)
      return toast('无法核对该供应商的原模型连接，请检查并保存配置。')
    setValidationView({source,connection:result.data[0].id})
  }
  const closeModelPicker = (): void => {
    setModelPickerOpen(false)
    window.requestAnimationFrame(() => {
      const trigger = pickerTrigger.current
      if (useGatewayStore.getState().settingsOpen && trigger?.isConnected)
        trigger.focus({ preventScroll: true })
    })
  }
  const checkCredentials = (config: Draft): boolean => {
    setCredentialError(null)
    if (driverForSpec(config.specId) === 'local-cli') return true
    if (!config.baseURL.trim()) {
      setCredentialError({ scope: credentialScope, field: 'url', message: '请先填写 Base URL。' })
      urlRef.current?.focus()
      return false
    }
    if (!config.apiKey.trim() && !config.hasApiKey) {
      setCredentialError({
        scope: credentialScope,
        field: 'key',
        message: config.specId === 'vidu' ? '请先填写 Vidu Token。' : '请先填写 API Key。'
      })
      keyRef.current?.focus()
      return false
    }
    return true
  }
  const verifyInline = async (model: ModelDefinition, check: ChatCheck | 'tools'): Promise<void> => {
    const providerId = draft?.id
    if (!providerId || controlsLocked) return
    const generation = settingsGeneration.current
    if (!await useConfirmStore.getState().confirm({
      title: '验证模型能力',
      message: check === 'tools'
        ? '将发送两次合成请求验证工具调用，供应商可能收费。'
        : '将向已保存的供应商发送一次合成验证请求，可能产生费用。',
      confirmText: '开始验证'
    })) return
    if (settingsGeneration.current !== generation || draftId.current !== providerId || !providerReady.current) return
    setBusy('test')
    try {
      const exact = await window.api.models.listConnections({legacyProviderId:providerId,modelId:model.modelId})
      if (settingsGeneration.current !== generation || draftId.current !== providerId ||
          !exact.ok || exact.data.length !== 1 || exact.data[0].id !== model.connectionId) {
        toast('未发起验证：当前模型与已保存的供应商连接不一致，请重新读取。')
        return
      }
      const target = { connectionId: model.connectionId, modelDefinitionId: model.id, allowCost: true as const }
      const result = check === 'tools'
        ? await window.api.models.validateAgentToolCalling(target)
        : await window.api.models.validate({ ...target, operation: 'text.generate', chatCheck: check })
      if (check === 'image' && result.ok && result.data.message === '该连接没有可用 API Key') {
        toast('图片验证未发送：此连接没有可用 API Key。请先保存当前供应商设置，再验证图片输入。')
      } else {
        toast(result.ok ? result.data.message : result.error.message)
      }
      await Promise.all([readDefinitions(providerId), useGatewayStore.getState().load(true)])
    } catch {
      toast('未能确认验证结果，请重新读取后核对。')
    } finally {
      setBusy(null)
    }
  }

  const patch = (p: Partial<Draft>): void => setDraft((d) => (d ? { ...d, ...p } : d))

  const changeBaseUrl = (baseURL: string): void => {
    setCredentialError(null)
    setDraft((d) => {
      if (!d) return d
      if (!exactRelayImage(d.specId, baseURL) || exactRelayImage(d.specId, d.baseURL))
        return { ...d, baseURL }
      // Exact-origin adapter exposes only documented text-to-image IDs. Never
      // relabel a text model as image or claim reference-image support.
      const permitted = d.models.filter(model => model.modality === 'image' && isRelayImageModel(model.id))
      const defaultSelection = [{ id: RELAY_IMAGE_MODELS[0], modality: 'image' as const }]
      const suggestions = newDraft(d.specId).models
      const untouched = !d.id && d.models.length === suggestions.length &&
        d.models.every((model, index) => model.id === suggestions[index]?.id && !model.name)
      return { ...d, baseURL, models: untouched || !permitted.length ? defaultSelection : permitted }
    })
  }

  const changeSpec = (specId: ProviderSpecId): void => {
    setCredentialError(null)
    const spec = PROVIDER_SPECS.find((s) => s.id === specId)
    setDraft((d) =>
      d
        ? {
            ...d,
            specId,
            baseURL: spec?.baseURL ?? '',
            apiKey: '',
            hasApiKey: false,
            apiKeyPreview: undefined,
            models: cliProtocolForSpec(specId) || cliProtocolForSpec(d.specId) || !d.models.length
              ? newDraft(specId).models
              : normalizeModelsForSpec(d.models, specId)
          }
        : d
    )
  }

  const save = async (): Promise<void> => {
    if (!draft || controlsLocked || !providerReady.current) return
    setProviderError('')
    if (!draft.name.trim()) return toast('供应商名称不能为空')
    if (!checkCredentials(draft)) return
    if (!draft.models.length) return toast('至少添加一个模型')
    if (draft.models.some(model => !model.id.trim())) return toast('请填写新增模型的 ID')
    const modelsForSave = cliProtocol ? normalizeModelsForSpec(draft.models, draft.specId) : draft.models
    if (relayImageDraft && (modelsForSave.some(model => model.modality !== 'image' || !isRelayImageModel(model.id)) ||
      new Set(modelsForSave.map(model => model.id)).size !== modelsForSave.length)) {
      return toast('请选择不同的受支持文生图模型')
    }
    if (cliProtocol && modelsForSave.length !== draft.models.length) return toast('请先选择有效的 CLI 模型')
    if (cliProtocol && new Set(modelsForSave.map((model) => model.id)).size !== modelsForSave.length)
      return toast('同一模型只能添加一次')
    const invalid = modelsForSave.find(model => model.chatSettings && !ChatModelSettingsSchema.safeParse(model.chatSettings).success)
    if (invalid) return toast(`模型「${invalid.name || invalid.id || '未命名'}」的高级配置无效，请检查思考档位和 Token 上限。`)
    setBusy('save')
    const res = await window.api.gateway.saveProvider({
      id: draft.id,
      name: draft.name.trim(),
      specId: draft.specId,
      baseURL: draft.baseURL.trim(),
      apiKey: draft.apiKey.trim() || undefined,
      models: modelsForSave
    })
    setBusy(null)
    if (!res.ok) return toast(`保存失败：${res.error.message}`)
    setDraft(draftFromConfig(res.data))
    void readDefinitions(res.data.id)
    setProviders((current) => {
      const next = current.filter((provider) => provider.id !== res.data.id)
      return [...next, res.data]
    })
    void refreshSettingsProviders()
    void useGatewayStore.getState().load(true)
    toast(cliProtocol ? '连接已保存，可以在当前面板验证模型。' : '供应商已保存')
  }

  const test = async (): Promise<void> => {
    if (!draft || controlsLocked || !providerReady.current || relayImageDraft) return
    setProviderError('')
    if (!checkCredentials(draft)) return
    const generation = settingsGeneration.current
    setBusy('test')
    try {
    setTestMsg('')
    const res = await window.api.gateway.testProvider({
      id: draft.id,
      name: draft.name,
      specId: draft.specId,
      baseURL: draft.baseURL.trim(),
      apiKey: draft.apiKey.trim() || undefined,
      models: draft.models
    })
    if (generation !== settingsGeneration.current || !useGatewayStore.getState().settingsOpen) return
    if (!res.ok) {
      setTestMsg(`测试失败：${res.error.message}`)
      return
    }
    // Never add a remote list implicitly: users choose a searchable subset first.
    const known = new Set(draft.models.map((m) => m.id))
    const fresh = res.data.models.filter((id) => !known.has(id))
    setTestMsg(res.data.message)
    if (!fresh.length) return
    setFetchedModels(fresh)
    setPickedModelIds(new Set())
    setModelSearch('')
    setModelPickerOpen(true)
    } catch {
      if (generation === settingsGeneration.current) setTestMsg('读取模型列表失败，请重试。')
    } finally {
      setBusy(null)
    }
  }

  const addPickedModels = (): void => {
    if (!draft || !pickedModelIds.size) return
    patch({
      models: [
        ...draft.models,
        ...[...pickedModelIds].map((id) => {
          const allowed = modalitiesForSpec(draft.specId, draft.baseURL)
          const inferred = guessModelModality(id, draft.specId)
          return { id, modality: allowed.includes(inferred) ? inferred : allowed[0] }
        })
      ]
    })
    closeModelPicker()
    setPickedModelIds(new Set())
  }

  const probeInput = (runItemId?: string, allowCost?: true): ProbeProviderInput => {
    if (!draft) throw new Error('没有选中的供应商')
    return {
      id: draft.id,
      name: draft.name,
      specId: draft.specId,
      baseURL: draft.baseURL.trim(),
      apiKey: draft.apiKey.trim() || undefined,
      models: draft.models,
      runItemId,
      allowCost
    }
  }

  const readyToProbe = (): boolean => {
    if (!draft) return false
    if (!draft.baseURL.trim()) {
      toast('请先填写 Base URL')
      return false
    }
    if (!draft.apiKey.trim() && !draft.hasApiKey) {
      toast('请先填写 API Key')
      return false
    }
    return true
  }

  // 免费自检：构造真实请求体 + 只读探测，不向任何生成端点提交。
  const runProbe = async (): Promise<void> => {
    if (!readyToProbe()) return
    setProbing('free')
    const res = await window.api.gateway.probeProvider(probeInput())
    setProbing(null)
    if (!res.ok) {
      setProbe(null)
      toast(`自检失败：${res.error.message}`)
      return
    }
    setProbe(res.data)
  }

  // 计费自检：必须逐条二次确认，且明确说明取的是该模型的最低消费参数。
  const runPaidProbe = async (item: ProviderProbeItem): Promise<void> => {
    if (!readyToProbe()) return
    if (
      !(await useConfirmStore.getState().confirm({
        title: `真实调用一次：${item.label}`,
        message:
          `这会向服务商真实提交一次请求并产生费用。参数已按最低成本取值：` +
          '视频用该模型允许的最短时长，文本只有一句自检用语；产物不会落盘到本项目。',
        confirmText: '确认计费调用',
        danger: true
      }))
    )
      return
    setProbing(item.id)
    const res = await window.api.gateway.probeProvider(probeInput(item.id, true))
    setProbing(null)
    if (!res.ok) {
      toast(`计费调用失败：${res.error.message}`)
      return
    }
    setProbe(res.data)
  }

  const remove = async (): Promise<void> => {
    if (!draft?.id || controlsLocked || deleting.current || !providerReady.current) return
    const targetId = draft.id
    const generation = settingsGeneration.current
    if (!(await useConfirmStore.getState().confirm({
      title: '删除供应商「' + draft.name + '」',
      message: '删除后需重新配置才能使用该供应商。',
      confirmText: '删除',
      danger: true
    }))) return
    if (!providerReady.current || generation !== settingsGeneration.current ||
      draftId.current !== targetId || deleting.current) return
    deleting.current = true
    setBusy('delete')
    setProviderError('')
    try {
      const res = await window.api.gateway.deleteProvider(targetId)
      if (!res.ok || !res.data) {
        const message = res.ok ? '未删除所选供应商，请重试。' : '删除供应商失败：' + res.error.message
        setProviderError(message)
        toast(message)
        return
      }
      if (draftId.current === targetId) setDraft(null)
      setProviders((current) => current.filter((provider) => provider.id !== targetId))
      void refreshSettingsProviders()
      void useGatewayStore.getState().load(true)
      toast('供应商已删除')
    } catch {
      const message = '删除结果未确认，请重新读取供应商列表后核对。'
      setProviderError(message)
      toast(message)
    } finally {
      deleting.current = false
      setBusy(null)
    }
  }

  const toggleProviderSelection = (providerId: string): void => {
    setSelectedProviderIds((current) => {
      const next = new Set(current)
      if (next.has(providerId)) next.delete(providerId)
      else next.add(providerId)
      return next
    })
  }

  const cancelSelection = (): void => {
    setSelecting(false)
    setSelectedProviderIds(new Set())
  }

  const deleteSelectedProviders = async (): Promise<void> => {
    if (!selectedProviderIds.size || controlsLocked || deleting.current || !providerReady.current) return
    const generation = settingsGeneration.current
    if (
      !(await useConfirmStore.getState().confirm({
        title: `删除 ${selectedProviderIds.size} 个供应商`,
        message: '会同时删除这些供应商的 API Key 与模型配置；删除后需重新配置才能使用。',
        confirmText: '删除所选供应商',
        danger: true
      }))
    )
      return
    if (generation !== settingsGeneration.current || !providerReady.current || deleting.current) return
    deleting.current = true
    setBusy('delete')
    const results = await Promise.allSettled(
      [...selectedProviderIds].map((providerId) => window.api.gateway.deleteProvider(providerId))
    )
    deleting.current = false
    setBusy(null)
    void useGatewayStore.getState().load(true)
    if (results.some((result) => result.status === 'rejected' || !result.value.ok || !result.value.data)) {
      toast('部分供应商删除失败，请重试')
      void refreshSettingsProviders()
      return
    }
    ++settingsGeneration.current
    setProviders((current) => current.filter((provider) => !selectedProviderIds.has(provider.id)))
    setDraft(null)
    cancelSelection()
    toast(`已删除 ${results.length} 个供应商`)
  }


  return (
    <ModalShell
      size="l"
      title="模型供应商"
      ariaLabel="模型供应商"
      className="gw-provider-shell"
      bodyClassName="modal-shell-body--flush"
      onClose={close}
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell（面板型正文 flush），侧栏/主区结构原样保留。 */}
      <div className="gw-body">
          <div className="gw-side">
            {picking ? (
              <div className="gw-spec-picker gw-side-actions">
                <div className="gw-spec-options">
                  {PROVIDER_SPECS.filter((s) => editionProviderAllowed(s.id)).map((s) => (
                    <button
                      key={s.id}
                      className="gw-spec-btn"
                      aria-label={s.desc}
                      onClick={() => {
                        setCredentialError(null)
                        setDraft(newDraft(s.id))
                        setPicking(false)
                        setTestMsg('')
                      }}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
                <div className="gw-spec-back-row">
                  <button
                    className="gw-spec-back"
                    onClick={() => {
                      setPicking(false)
                      setDraft(null)
                      setTestMsg('')
                    }}
                  >
                    返回
                  </button>
                </div>
              </div>
            ) : !selecting ? (
              <div className="gw-side-toolbar gw-side-actions">
                <button className="gw-add" disabled={controlsLocked} onClick={() => { setPicking(true); setProviderError('') }}>
                  <Icon name="add" size={14} />
                  新建
                </button>
                <button
                  className="gw-select-toggle"
                  disabled={controlsLocked}
                  onClick={() => {
                    setSelecting(true)
                    setSelectedProviderIds(new Set())
                    setDraft(null)
                    setTestMsg('')
                  }}
                >
                  多选
                </button>
              </div>
            ) : null}
            {!picking && (
              <div className="gw-provider-list" aria-label="模型供应商列表">
                {providers.map((p) =>
                  selecting ? (
                    <label className="gw-item gw-item-selectable" key={p.id}>
                      <input
                        type="checkbox"
                        disabled={controlsLocked || p.catalogManaged || p.models.some((model) => !!model.operations?.length)}
                        checked={selectedProviderIds.has(p.id)}
                        onChange={() => toggleProviderSelection(p.id)}
                      />
                      <span>
                        <span className="gw-item-name" title={p.name}>{p.name}</span>
                        <span className="gw-item-sub">
                          {specLabel(p.specId)} · {p.models.length} 模型
                          {p.models.some((model) => !!model.operations?.length) &&
                            ' · 已验证'}
                        </span>
                      </span>
                    </label>
                  ) : (
                    <button
                      key={p.id}
                      className={`gw-item ${draft?.id === p.id ? 'active' : ''}`}
                      disabled={controlsLocked}
                      onClick={() => {
                        setValidationView(null)
                        setDraft(draftFromConfig(p))
                        setProviderError('')
                        setPicking(false)
                        setTestMsg('')
                        setProbe(null)
                        setExpanded(null)
                      }}
                    >
                      <span className="gw-item-name" title={p.name}>{p.name}</span>
                      <span className="gw-item-sub">
                        {specLabel(p.specId)} · {p.models.length} 模型
                      </span>
                    </button>
                  )
                )}
              </div>
            )}
            {!picking && !selecting && (
              <div className="gw-provider-transfer-actions">
                <button
                  className="btn-ghost small"
                  title="选择模型配置，设置密码后导出"
                  onClick={() => beginProviderTransfer('export')}
                >
                  导出配置
                </button>
                <button
                  className="btn-ghost small"
                  title="选择配置文件并输入密码导入"
                  onClick={() => beginProviderTransfer('import')}
                >
                  导入配置
                </button>
              </div>
            )}
            {selecting && (
              <div className="gw-selection-actions">
                <button
                  className="btn-ghost small"
                  disabled={busy !== null}
                  onClick={cancelSelection}
                >
                  取消
                </button>
                <button
                  className="btn-ghost small danger-text"
                  disabled={busy !== null || !selectedProviderIds.size}
                  onClick={() => void deleteSelectedProviders()}
                >
                  {busy === 'delete' ? '删除中…' : '删除'}
                </button>
              </div>
            )}
          </div>
          {providerPhase === 'ready' && !selecting && !picking && currentCatalog ? (
            <ModelCatalogEditor
              key={currentCatalog}
              requestedConnection={currentCatalog}
              onReturn={validationView && !managedDraft ? () => setValidationView(null) : undefined}
              onConnectionDeleted={() => {
                setDraft(null)
                void refreshSettingsProviders()
              }}
            />
          ) : <div className="gw-main">
            {providerPhase === 'loading' && <p role="status" className="gw-load-state">正在读取供应商配置…</p>}
            {providerPhase === 'error' && <div role="alert" className="gw-load-state">
              未能读取供应商。{providers.length > 0 && '上次的列表只供查看，暂不能操作。'}
              <button type="button" className="btn-ghost small" onClick={() => void refreshSettingsProviders()}>重新读取</button>
            </div>}
            {providerPhase !== 'ready' ? null : selecting ? (
              <div className="gw-empty big">
                <p>勾选要管理的供应商</p>
                <p className="dim">删除会同时清除 API Key 与模型配置。</p>
              </div>
            ) : draft ? (
              <>
                <div className="gw-form">
                  <label className="gw-row">
                    <span className="gw-label">名称</span>
                    <input
                      className="gw-input"
                      value={draft.name}
                      spellCheck={false}
                      onChange={(e) => patch({ name: e.target.value })}
                    />
                  </label>
                  <label className="gw-row">
                    <span className="gw-label">厂商模板</span>
                    <AppSelect
                      className="gw-input"
                      value={draft.specId}
                      onChange={(e) => changeSpec(e.target.value as ProviderSpecId)}
                    >
                      {/* Keep a catalog-projected, already-saved exact connection editable
                          without offering a second public template for the fixed endpoint. */}
                      {draft.specId === 'image-relay-999' && (
                        <option value="image-relay-999">文生图中转站（固定接口）</option>
                      )}
                      {PROVIDER_SPECS.filter((s) => editionProviderAllowed(s.id)).map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.label}
                        </option>
                      ))}
                    </AppSelect>
                  </label>
                  {draft.specId === 'dreamina' ? (
                    <DreaminaSessionControls onSessionChange={() => setTestMsg('')} />
                  ) : !LITE_IMAGE_EDITION && draft.specId === 'qianwen-web' ? (
                    <QianwenSessionControls onSessionChange={() => setTestMsg('')} />
                  ) : (
                    <>
                      <label className="gw-row">
                        <span className="gw-label">Base URL</span>
                        <input
                          ref={urlRef}
                          className="gw-input"
                          value={draft.baseURL}
                          spellCheck={false}
                          placeholder="https://…（以 /v1 结尾）"
                          aria-invalid={credentialError?.field === 'url' || undefined}
                          aria-describedby={credentialError?.field === 'url' ? 'gw-credential-error' : undefined}
                          onChange={(e) => changeBaseUrl(e.target.value)}
                        />
                      </label>
                      <label className="gw-row">
                        <span className="gw-label">{draft.specId === 'vidu' ? 'Vidu Token' : 'API Key'}</span>
                        <input
                          ref={keyRef}
                          className="gw-input"
                          type="password"
                          value={draft.apiKey}
                          spellCheck={false}
                          placeholder={draft.hasApiKey ? '留空则保持不变' : draft.specId === 'vidu' ? '粘贴本机 Vidu Token' : 'sk-…'}
                          aria-invalid={credentialError?.field === 'key' || undefined}
                          aria-describedby={credentialError?.field === 'key' ? 'gw-credential-error' : undefined}
                          onChange={(e) => { setCredentialError(null); patch({ apiKey: e.target.value }) }}
                        />
                      </label>
                      {credentialError && <p id="gw-credential-error" className="gw-provider-error gw-credential-error" role="alert">
                        {credentialError.message}
                      </p>}
                      {draft.hasApiKey && (
                        <p className="gw-key-preview">
                          已保存：<b>{draft.apiKeyPreview ?? '•••••…•••••'}</b>
                          <span>（首尾各 5 位，中间已隐藏；留空保持不变）</span>
                        </p>
                      )}
                    </>
                  )}
                </div>

                <div className="gw-models-head">
                  <span className="gw-label gw-model-count">模型列表 · {draft.models.length}</span>
                  <button
                    className="btn-ghost small"
                    disabled={controlsLocked || !canAddModel}
                    title={!canAddModel ? '模型已全部添加，或有一行尚未选择。' : undefined}
                    onClick={() =>
                      patch({
                        models: [
                          ...draft.models,
                          { id: '', modality: modalitiesForSpec(draft.specId, draft.baseURL)[0] }
                        ]
                      })
                    }
                  >
                    <>
                      <Icon name="add" size={14} />
                      添加
                    </>
                  </button>
                </div>
                {!canAddModel && <p className="gw-capability">
                  {draft.models.some((model) => !model.id) ? '请先选完当前空行。' : '该 CLI 的可选模型已全部添加。'}
                </p>}
                <div className="gw-model-column-head">
                  <span>模型名称</span>
                  <span>显示名称</span>
                  <span>类别</span>
                </div>
                <div className="gw-models">
                  {draft.models.map((m, i) => {
                    const definition = definitions.find(model => model.connectionId === `legacy-${draft.id}` && model.modelId === m.id)
                    const text = definition?.capabilities.find(item => item.operation === 'text.generate')
                    const configured: ChatModelSettings = m.chatSettings ?? {
                      imageInput: text?.acceptedAssetKinds.includes('image') ?? false,
                      audioInput: text?.acceptedAssetKinds.includes('audio') ?? false,
                      streaming: text?.streaming ?? true,
                      controls: chatControls(text) ?? { reasoningEfforts: [] }
                    }
                    const saved = providers.find(provider => provider.id === draft.id)
                    const savedModel = saved?.models.find(model => model.id === m.id && model.modality === m.modality)
                    const checks: Array<{ key: ChatCheck; label: string }> = [{ key: 'text', label: '文本' }]
                    if (configured.imageInput) checks.push({ key: 'image', label: '图片输入' })
                    if (configured.audioInput) checks.push({ key: 'audio', label: '音频输入' })
                    if (configured.streaming) checks.push({ key: 'streaming', label: '流式输出' })
                    if (configured.controls.structuredOutput) checks.push({ key: 'structured', label: '结构化输出' })
                    checks.push(...configured.controls.reasoningEfforts.map(key => ({
                      key, label: `思考 · ${{ off: '关闭', low: '低', medium: '中', high: '高', xhigh: '极高' }[key]}`
                    })))
                    const changed = JSON.stringify(savedModel?.chatSettings) !== JSON.stringify(m.chatSettings) ||
                      !saved || saved.baseURL !== draft.baseURL || saved.specId !== draft.specId || !!draft.apiKey.trim()
                    return <div className="gw-provider-model-item" key={i}>
                      <div className="gw-model-row">
                      {relayImageDraft ? (
                        <AppSelect
                          className="gw-input grow"
                          value={m.id}
                          aria-label={`模型 ID（第 ${i + 1} 行）`}
                          onChange={(e) => patch({ models: draft.models.map((x, j) => j === i
                            ? { ...x, id: e.target.value, modality: 'image' } : x) })}
                        >
                          <option value="" disabled>选择文生图模型</option>
                          {RELAY_IMAGE_MODELS.map((id) => (
                            <option key={id} value={id}
                              disabled={draft.models.some((x, j) => j !== i && x.id === id)}>{id}</option>
                          ))}
                        </AppSelect>
                      ) : cliProtocol ? (
                        <AppSelect
                          className="gw-input grow"
                          value={m.id}
                          aria-label={`模型 ID（第 ${i + 1} 行）`}
                          onChange={(e) => {
                            const entry = cliMediaEntry(cliProtocol, e.target.value)
                            if (entry) patch({ models: draft.models.map((x, j) => j === i
                              ? { ...x, id: entry.id, name: entry.name, modality: entry.modality } : x) })
                          }}
                        >
                          <option value="" disabled>选择模型</option>
                          {cliMediaCatalog(cliProtocol).filter((entry) => !LITE_IMAGE_EDITION || entry.modality === 'image').map((entry) => (
                            <option key={entry.id} value={entry.id}
                              disabled={draft.models.some((x, j) => j !== i && x.id === entry.id)}>
                              {entry.name}
                            </option>
                          ))}
                        </AppSelect>
                      ) : (
                      <input
                        className="gw-input grow"
                        value={m.id}
                        spellCheck={false}
                        aria-label={`模型 ID（第 ${i + 1} 行）`}
                        placeholder="模型 ID（发给 API 的名字）"
                        onChange={(e) =>
                          patch({
                            models: draft.models.map((x, j) =>
                              j === i ? { ...x, id: e.target.value,
                                ...(isToapisImageBase(draft.baseURL) && isToapisImageModel(e.target.value) &&
                                  isToapisImageRoute(draft.specId, draft.baseURL, e.target.value)
                                  ? { modality: 'image' as const } : {}) } : x
                            )
                          })
                        }
                      />
                      )}
                      <input
                        className="gw-input w110"
                        value={m.name ?? ''}
                        spellCheck={false}
                        aria-label={`模型显示名（第 ${i + 1} 行）`}
                        placeholder="显示名"
                        onChange={(e) =>
                          patch({
                            models: draft.models.map((x, j) =>
                              j === i ? { ...x, name: e.target.value } : x
                            )
                          })
                        }
                      />
                      <AppSelect
                        className="gw-input w86"
                        value={m.modality}
                        disabled={!!cliProtocol || relayImageDraft}
                        aria-label={`模型类别（第 ${i + 1} 行）`}
                        onChange={(e) =>
                          patch({
                            models: draft.models.map((x, j) =>
                              j === i
                                ? { ...x, modality: e.target.value as GatewayModelInfo['modality'] }
                                : x
                            )
                          })
                        }
                      >
                        {modalitiesForSpec(draft.specId, draft.baseURL).map((modality) => (
                          <option key={modality} value={modality}>
                            {categoryLabel(modality, draft.specId)}
                          </option>
                        ))}
                      </AppSelect>
                      <button
                        className="shot-op danger"
                        aria-label={`删除模型 ${m.id || `第 ${i + 1} 行`}`}
                        onClick={() => patch({ models: draft.models.filter((_, j) => j !== i) })}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                      {m.modality === 'text' && !cliProtocol && <ChatModelAdvanced key={draft.id ?? 'new'}
                        value={configured} disabled={controlsLocked}
                        onChange={chatSettings => patch({
                          models: draft.models.map((model, index) => index === i ? { ...model, chatSettings } : model)
                        })}
                      >
                        {configured.imageInput && (changed || !definition) && (
                          <small>保存后即可在对话中尝试发送图片。也可单独检测，检测可能产生费用。</small>
                        )}
                        {definition && !changed && <div className="gw-model-advanced-checks gw-provider-model-checks">
                          {checks.map(({ key, label }) => {
                            const status = definition.chatValidation?.[key]?.status ??
                              (key === 'text' ? definition.validation['text.generate']?.status : undefined)
                            return <button key={key} type="button" className="gw-verify-tool-button" disabled={controlsLocked}
                              onClick={() => void verifyInline(definition, key)}>
                              {label} · {status === 'verified' ? '已验证' : status === 'failed' ? '未通过' : status === 'unsupported' ? '不支持' : status === 'validating' ? '检测中' : '待检测'}
                            </button>
                          })}
                          {configured.controls.toolCalling !== false && <button type="button"
                            className="gw-verify-tool-button" disabled={controlsLocked}
                            onClick={() => void verifyInline(definition, 'tools')}>
                            工具调用 · {definition.agentToolCallingValidation?.status === 'verified' ? '已验证' :
                              definition.agentToolCallingValidation?.status === 'failed' ? '未通过' : '待检测'}
                          </button>}
                        </div>}
                      </ChatModelAdvanced>}
                    </div>
                  })}
                  {!draft.models.length && (
                    <div className="gw-empty">还没有模型，点击“添加”或使用下方“测试并拉取”</div>
                  )}
                </div>

                {relayImageDraft && <p className="gw-capability">此接口仅提供文生图，不需要文本模型。保存连接后可按需验证图片生成（会生成测试图片，可能收费）。</p>}
                {testMsg && <div className="gw-test-msg">{testMsg}</div>}

                {isProviderProtocolProbeEnabled() &&
                  driverForSpec(draft!.specId) !== 'openai-compatible' && (
                    <div className="gw-probe">
                      <div className="gw-probe-head">
                        <span className="gw-label">协议自检</span>
                        <button
                          className="btn-ghost small"
                          disabled={probing !== null}
                          onClick={() => void runProbe()}
                        >
                          {probing === 'free' ? '自检中…' : '免费自检（不提交生成）'}
                        </button>
                      </div>
                      <p className="gw-probe-hint">
                        该协议没有模型列表可拉取。自检会用与真实生成完全相同的请求构造器拼出将要发送的
                        地址与字段，并对只读查询端点做一次零计费探测，用来区分「密钥被拒绝」与「端点可达」。
                      </p>
                      {probe && (
                        <>
                          <div
                            className={`gw-probe-summary ${
                              probe!.items.some((item) => item.probe?.status === 'fail')
                                ? 'danger'
                                : ''
                            }`}
                          >
                            {probe!.summary}
                          </div>
                          {probe!.items.map((item) => (
                            <div className="gw-probe-item" key={item.id}>
                              <button
                                className="gw-probe-title"
                                onClick={() => setExpanded(expanded === item.id ? null : item.id)}
                              >
                                <span className={`gw-probe-dot ${item.probe?.status ?? 'idle'}`} />
                                <span className="gw-probe-name">{item.label}</span>
                                <span className="gw-probe-method">{item.method}</span>
                                <span className="gw-probe-tag">
                                  {item.cost === 'free' ? '只读' : '计费'}
                                </span>
                              </button>
                              {item.probe && (
                                <div className={`gw-probe-outcome ${item.probe.status}`}>
                                  {item.probe.detail}
                                </div>
                              )}
                              {item.missing.map((reason) => (
                                <div className="gw-probe-missing" key={reason}>
                                  还缺：{reason}
                                </div>
                              ))}
                              {expanded === item.id && (
                                <>
                                  <div className="gw-probe-url">{item.url}</div>
                                  {item.body && <pre className="gw-probe-body">{item.body}</pre>}
                                </>
                              )}
                              {item.cost === 'paid' && !item.missing.length && (
                                <button
                                  className="btn-ghost small danger-text"
                                  disabled={probing !== null}
                                  onClick={() => void runPaidProbe(item)}
                                >
                                  {probing === item.id ? '调用中…' : '真实调用一次（会计费）'}
                                </button>
                              )}
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  )}

                {providerError && <p className="gw-provider-error" role="alert">{providerError}</p>}
                <div className="gw-foot">
                  {!relayImageDraft && <button
                    ref={pickerTrigger}
                    className="btn-ghost"
                    disabled={controlsLocked}
                    onClick={() => void test()}
                  >
                    {busy === 'test'
                      ? '测试中…'
                      : cliProtocol
                        ? '检测本机 CLI'
                        : '测试并拉取模型'}
                  </button>}
                  <div className="gw-foot-right">
                    {draft.id && draft.models.length > 0 && <button type="button" className="btn-ghost"
                      disabled={controlsLocked || unsavedSettings} title={unsavedSettings ? '请先保存修改，再验证当前连接' : undefined}
                      onClick={() => void openValidation()}>模型能力与验证</button>}
                    {!draft.id && (
                      <button
                        className="btn-ghost"
                        disabled={busy !== null}
                        onClick={() => {
                          setDraft(null)
                          setPicking(false)
                          setTestMsg('')
                        }}
                      >
                        取消新增
                      </button>
                    )}
                    {draft.id && (
                      <button
                        className="btn-ghost danger-text gw-delete-provider"
                        disabled={controlsLocked}
                        onClick={() => void remove()}
                      >
                        删除供应商
                      </button>
                    )}
                    <button
                      className="btn-primary"
                      disabled={controlsLocked}
                      onClick={() => void save()}
                    >
                      {busy === 'save' ? '保存中…' : '保存'}
                    </button>
                  </div>
                </div>
                {modelPickerOpen && (
                  <ModalShell
                    size="m"
                    title="选择要添加的模型"
                    ariaLabel="选择要添加的模型"
                    className="gw-model-picker-dialog"
                    initialFocusRef={pickerSearchRef}
                    onClose={closeModelPicker}
                    footer={
                      <>
                        <button type="button" className={modalBtn('secondary')} onClick={closeModelPicker}>取消</button>
                        <button type="button" className={modalBtn('primary')} disabled={!pickedModelIds.size} onClick={addPickedModels}>
                          添加所选（{pickedModelIds.size}）
                        </button>
                      </>
                    }
                  >
                    <input
                      ref={pickerSearchRef}
                      className="gw-input"
                      aria-label="搜索模型 ID"
                      value={modelSearch}
                      placeholder="搜索模型 ID"
                      onChange={(e) => setModelSearch(e.target.value)}
                    />
                    <div className="gw-model-picker-list">
                      {!filteredFetched.length && <p className="gw-empty" role="status">没有匹配的模型，请换个关键词或清空搜索。</p>}
                      {filteredFetched.map((id) => (
                        <label key={id} className="gw-model-picker-item">
                          <input
                            type="checkbox"
                            checked={pickedModelIds.has(id)}
                            onChange={() => setPickedModelIds((current) => {
                              const next = new Set(current)
                              next.has(id) ? next.delete(id) : next.add(id)
                              return next
                            })}
                          />
                          <span>{id}</span>
                        </label>
                      ))}
                    </div>
                  </ModalShell>
                )}
              </>
            ) : (
              <div className="gw-empty big">
                <p>从左侧选择或新增一个供应商</p>
                <p className="dim">
                  文本和图片：使用 OpenAI 兼容接口，中转站填写 Base URL。
                  <br />
                  本机 CLI：Vidu 用 Vidu Token，即梦使用本机登录态。新增后，在此面板验证所需模型能力。
                </p>
              </div>
            )}
          </div>}
        </div>
        {transferMode && (
          <ModalShell
            size="m"
            title={transferMode === 'export' ? '导出模型配置' : '导入模型配置'}
            ariaLabel={transferMode === 'export' ? '导出模型配置' : '导入模型配置'}
            initialFocusRef={transferPasswordRef}
            closeOnOverlay={!transferBusy}
            closeOnEscape={!transferBusy}
            onClose={() => {
              if (!transferBusy) finishProviderTransfer()
            }}
            footer={
              <>
                <button
                  type="button"
                  className={modalBtn('secondary')}
                  disabled={transferBusy}
                  onClick={finishProviderTransfer}
                >
                  取消
                </button>
                <button
                  type="submit"
                  form="provider-transfer-form"
                  className={modalBtn('primary')}
                  disabled={transferBusy}
                >
                  {transferBusy
                    ? transferMode === 'export'
                      ? '加密中…'
                      : '导入中…'
                    : transferMode === 'export'
                      ? '加密导出'
                      : '选择文件并导入'}
                </button>
              </>
            }
          >
            {/* 2026-11-21 弹窗统一：gw-transfer 内联壳退役（盘点补充面）。 */}
            <form
              id="provider-transfer-form"
              noValidate
              onSubmit={(event) => void submitProviderTransfer(event)}
            >
              {transferMode === 'import' && (
                <p className="modal-shell-hint">
                  选择加密配置文件并输入导出时设置的密码。已有同 ID 的供应商将更新，其余配置保留。
                </p>
              )}
                {transferMode === 'export' && (
                  <fieldset
                    className="gw-transfer-selection"
                    ref={transferSelectionRef}
                    tabIndex={-1}
                    disabled={transferBusy}
                    aria-invalid={transferError?.field === 'selection'}
                    aria-describedby={transferError?.field === 'selection' ? 'provider-transfer-error' : undefined}
                  >
                    <legend>选择要导出的模型配置（含 API 密钥）</legend>
                    {providers
                      .filter(providerExportable)
                      .map((provider) => (
                        <label key={provider.id} className="gw-transfer-option">
                          <input
                            type="checkbox"
                            checked={transferProviderIds.has(provider.id)}
                            onChange={(event) => {
                              setTransferProviderIds((current) => {
                                const next = new Set(current)
                                if (event.target.checked) next.add(provider.id)
                                else next.delete(provider.id)
                                return next
                              })
                              setTransferError(null)
                            }}
                          />
                          <span>{provider.name}</span>
                        </label>
                      ))}
                    {!providers.some(providerExportable) && (
                      <span>暂无可导出的供应商</span>
                    )}
                  </fieldset>
                )}
                {transferMessage('selection')}
                <label className="gw-transfer-field">
                  <span>{transferMode === 'export' ? '设置加密密码' : '文件密码'}</span>
                  <input
                    ref={transferPasswordRef}
                    className="gw-input"
                    type="password"
                    autoComplete="new-password"
                    minLength={8}
                    value={transferPassword}
                    disabled={transferBusy}
                    aria-invalid={transferError?.field === 'password'}
                    aria-describedby={transferError?.field === 'password' ? 'provider-transfer-error' : undefined}
                    onChange={(event) => {
                      setTransferPassword(event.target.value)
                      setTransferError(null)
                    }}
                    placeholder="至少 8 个字符"
                  />
                </label>
                {transferMessage('password')}
                {transferMode === 'export' && (
                  <label className="gw-transfer-field">
                    <span>再次输入密码</span>
                    <input
                      className="gw-input"
                      type="password"
                      autoComplete="new-password"
                      minLength={8}
                      ref={transferConfirmRef}
                      value={transferPasswordConfirm}
                      disabled={transferBusy}
                      aria-invalid={transferError?.field === 'confirm'}
                      aria-describedby={transferError?.field === 'confirm' ? 'provider-transfer-error' : undefined}
                      onChange={(event) => {
                        setTransferPasswordConfirm(event.target.value)
                        setTransferError(null)
                      }}
                      placeholder="确认加密密码"
                    />
                  </label>
                )}
                {transferMessage('confirm')}
                {transferMessage('operation')}
            </form>
          </ModalShell>
        )}
        {keysDialog && (
          <KeyPackageDialogs
            mode={keysDialog}
            onClose={() => {
              setKeysDialog(null)
              void refreshSettingsProviders()
              void useGatewayStore.getState().load(true)
            }}
          />
        )}
    </ModalShell>
  )
}
