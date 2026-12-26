import { TOAPIS_IMAGE_BASE, isToapisImageRoute } from '@shared/toapis-image'
import { LITE_EDITION, LITE_IMAGE_EDITION } from '@shared/edition'
import { RELAY_IMAGE_MODELS, isRelayImageBase, isRelayImageModel, relayImageCapability } from '@shared/relay-image'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Capability, Connection, ModelDefinition, ModelOperation } from '@free-creation/model-contracts'
import {
  cliMediaCapabilities,
  cliMediaCatalog,
  cliMediaEntry,
  DREAMINA_CATALOG_ORIGIN,
  isCliMediaProtocol
} from '@shared/cli-media-catalog'
import { guessModelModality } from '@shared/provider-driver'
import { VIDU_BASE_URL } from '@shared/vidu-cli'
import { DreaminaSessionControls } from './DreaminaSessionControls'
import { useGatewayStore } from '../stores/gateway'
import { toast } from '../stores/toast'
import { useConfirmStore } from '../stores/confirm'
import { AppSelect } from '../components/AppSelect'
import { Icon } from '../components/Icon'
import { ModalShell } from '../components/ModalShell'
import './ModelCatalogPanel.css'

type Category = 'text' | 'image' | 'video' | 'speech' | 'clone' | 'design'
const categories: Array<{ value: Category; label: string; operations: ModelOperation[] }> = [
  { value: 'text', label: '文本模型', operations: ['text.generate'] },
  { value: 'image', label: '图片模型', operations: ['image.generate', 'image.edit'] },
  { value: 'video', label: '视频模型', operations: ['video.generate'] },
  { value: 'speech', label: '语音合成', operations: ['speech.synthesize'] },
  { value: 'clone', label: '语音克隆', operations: ['voice.clone'] },
  { value: 'design', label: '音色设计', operations: ['voice.design'] }
]
const supportedCategory = (category: Category): boolean =>
  !LITE_EDITION || category === 'text' || category === 'image' ||
  (!LITE_IMAGE_EDITION && (category === 'video' || category === 'speech'))
const operationLabels: Partial<Record<ModelOperation, string>> = {
  'text.generate': '文本生成',
  'image.generate': '图片生成',
  'image.edit': '图片编辑',
  'video.generate': '视频生成',
  'speech.synthesize': '语音合成',
  'voice.clone': '语音克隆',
  'voice.design': '音色设计'
}
const protocolOptions: Array<{ value: Connection['protocol']; label: string }> = [
  { value: 'vidu-cli', label: 'Vidu（本机 CLI）' },
  { value: 'dreamina-cli', label: '即梦（本机 CLI）' },
  { value: 'openai-compatible', label: 'OpenAI 兼容（中转站 / 自定义）' }, { value: 'openai', label: 'OpenAI 官方' }, { value: 'openrouter', label: 'OpenRouter' }, { value: 'google', label: 'Google Gemini' }, { value: 'anthropic', label: 'Anthropic Claude' }, { value: 'minimax', label: 'MiniMax' }, { value: 'seedance', label: 'Seedance（火山方舟）' }, { value: 'volcengine', label: '火山引擎 / 豆包' }, { value: 'toapis', label: 'ToAPIs' }, { value: 'custom', label: '其他自定义协议' }
]
const uuid = (): string => crypto.randomUUID()
const categoryOf = (model: ModelDefinition): Category => {
  const ops = model.capabilities.map((x) => x.operation)
  if (ops.some((x) => x.startsWith('image.'))) return 'image'
  if (ops.some((x) => x.startsWith('video.'))) return 'video'
  if (ops.includes('speech.synthesize')) return 'speech'
  if (ops.includes('voice.clone')) return 'clone'
  if (ops.includes('voice.design')) return 'design'
  return 'text'
}
const makeCapabilities = (category: Category, imageEdit: boolean, imageInput: boolean, audioInput: boolean): Capability[] => {
  const all = categories.find((x) => x.value === category)!.operations
  const ops: ModelOperation[] = category === 'image' && !imageEdit ? ['image.generate'] : all
  return ops.map((operation) => ({ operation, asynchronous: ['video.generate', 'voice.clone', 'voice.design'].includes(operation), streaming: operation === 'text.generate', acceptedAssetKinds: operation === 'text.generate' ? [...(imageInput ? ['image' as const] : []), ...(audioInput ? ['audio' as const] : [])] : [], producedAssetKinds: [], controls: {} }))
}

type ListedConnection = Pick<Connection, 'id' | 'name' | 'protocol' | 'baseUrl'>
interface CatalogListing {
  scope?: string | null
  connections: ListedConnection[]
  models: ModelDefinition[]
}

export function ModelCatalogPanel(): React.JSX.Element | null {
  const open = useGatewayStore((s) => s.catalogOpen)
  const requestedConnection = useGatewayStore((s) => s.catalogConnectionId)
  const close = useGatewayStore((s) => s.closeCatalog)
  // Keep the last successful *listing* in this window only. Closing the
  // editor still destroys every draft, password, selection and write token.
  const [listing, setListing] = useState<CatalogListing>()
  if (!open) return null
  return <ModelCatalogEditor key={requestedConnection ?? ''} requestedConnection={requestedConnection} close={close}
    initialListing={listing?.scope === requestedConnection ? listing : undefined} onListing={setListing} />
}

export function ModelCatalogEditor({
  requestedConnection,
  close,
  onConnectionDeleted,
  initialListing,
  onListing
}: {
  requestedConnection?: string | null
  close?: () => void
  onConnectionDeleted?: () => void
  initialListing?: CatalogListing
  onListing?: (listing: CatalogListing) => void
}): React.JSX.Element {
  const preview = requestedConnection
    ? initialListing?.connections.find((item) => item.id === requestedConnection)
    : initialListing?.connections[0]
  const [connections, setConnections] = useState<ListedConnection[]>(initialListing?.connections ?? [])
  const [models, setModels] = useState<ModelDefinition[]>(initialListing?.models ?? [])
  const [connectionId, setConnectionId] = useState(preview?.id ?? '')
  const [connectionName, setConnectionName] = useState(preview?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(preview?.baseUrl ?? 'https://api.openai.com/v1')
  const [apiKey, setApiKey] = useState('')
  const [protocol, setProtocol] = useState<Connection['protocol']>(preview?.protocol ?? 'openai-compatible')
  const [editingModelId, setEditingModelId] = useState('')
  const [modelFormOpen, setModelFormOpen] = useState(false)
  const [modelId, setModelId] = useState('')
  const [modelName, setModelName] = useState('')
  const [category, setCategory] = useState<Category>('text')
  // Suggestions are not capability proofs. Explicit manual type selection wins.
  const categoryChosen = useRef(false)
  const [imageEdit, setImageEdit] = useState(false)
  const [imageInput, setImageInput] = useState(false)
  const [audioInput, setAudioInput] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [discovered, setDiscovered] = useState<Array<{ id: string; name: string }>>([])
  const [cliStatus, setCliStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [phase, setPhase] = useState<'loading' | 'error' | 'ready'>('loading')
  const readScope = requestedConnection
  const [observedReadScope, setObservedReadScope] = useState(readScope)
  if (readScope !== observedReadScope) {
    setObservedReadScope(readScope)
    setPhase('loading')
  }
  const dataEpoch = useRef({ ready: false })
  const queryEpoch = useRef(0)
  const writeLock = useRef(false)
  const mainRef = useRef<HTMLElement>(null)
  const formRef = useRef<HTMLElement>(null)
  const lastConnectionId = useRef('')
  const connectionRevision = useRef(0)
  const resetModel = useCallback((): void => {
    setModelFormOpen(false)
    setEditingModelId('')
    setModelId('')
    setModelName('')
    setCategory('text')
    categoryChosen.current = false
    setImageEdit(false)
    setImageInput(false)
    setAudioInput(false)
  }, [])
  // Selection and editable fields must refer to the same connection. Never
  // carry a model draft or a key from the previous connection into this one.
  const chooseConnection = useCallback((connection?: ListedConnection): void => {
    connectionRevision.current += 1
    if (mainRef.current) mainRef.current.scrollTop = 0
    lastConnectionId.current = connection?.id ?? ''
    setConnectionId(lastConnectionId.current)
    setConnectionName(connection?.name ?? '')
    setBaseUrl(connection?.baseUrl ?? 'https://api.openai.com/v1')
    setProtocol(connection?.protocol ?? 'openai-compatible')
    setApiKey('')
    setCliStatus('')
    setDiscovered([])
    setSelected(new Set())
    setQuery('')
    resetModel()
  }, [resetModel])
  const resetConnection = (): void => chooseConnection()
  const load = useCallback((select: 'keep' | 'first' | 'restore' = 'keep'): Promise<void> => {
    const epoch = { ready: false }
    dataEpoch.current = epoch
    const revision = connectionRevision.current
    const current = (): boolean => dataEpoch.current === epoch
    return Promise.resolve().then(() => current()
      ? Promise.all([
          window.api.models.listConnections(),
          window.api.models.listDefinitions(close ? undefined : requestedConnection ?? undefined)
        ])
      : undefined
    ).then((reply) => {
      if (!reply || !current()) return
      const [connections, definitions] = reply
      if (!connections.ok || !definitions.ok) {
        setPhase('error')
        return
      }
      const listed = connections.data.map(({ id, name, protocol, baseUrl }) => ({ id, name, protocol, baseUrl }))
      onListing?.({ scope: requestedConnection, connections: listed, models: definitions.data })
      setConnections(listed)
      setModels(definitions.data)
      if (revision === connectionRevision.current) {
        const selected = connections.data.find((item) => item.id === (
          select === 'restore' ? requestedConnection ?? lastConnectionId.current : lastConnectionId.current
        ))
        if (select === 'restore') chooseConnection(selected ?? (close ? connections.data[0] : undefined))
        else if (select === 'first' || (lastConnectionId.current && !selected))
          chooseConnection(connections.data[0])
      }
      const known = new Set(definitions.data.map((model) => model.id))
      setSelected((previous) => new Set([...previous].filter((id) => known.has(id))))
      epoch.ready = true
      setPhase('ready')
    }).catch(() => {
      if (current()) setPhase('error')
    })
  }, [chooseConnection, close, onListing, requestedConnection])
  useLayoutEffect(() => {
    void load('restore')
    return () => { dataEpoch.current = { ready: false } }
  }, [load])
  useLayoutEffect(() => {
    if (!editingModelId && (close || !modelFormOpen)) return
    formRef.current?.scrollIntoView({ block: 'start' })
    formRef.current?.querySelector<HTMLElement>('input:not([disabled]), button[role="combobox"]:not([disabled])')?.focus({ preventScroll: true })
  }, [close, editingModelId, modelFormOpen])
  const refresh = async (select: 'keep' | 'first' | 'restore' = 'keep'): Promise<void> => {
    setPhase('loading')
    await load(select)
  }
  const canEdit = phase === 'ready' && !busy
  const capture = (): { epoch: { ready: boolean }; revision: number; query: number } => ({
    epoch: dataEpoch.current,
    revision: connectionRevision.current,
    query: queryEpoch.current
  })
  const start = (captured = capture()): boolean => {
    if (!captured.epoch.ready || captured.epoch !== dataEpoch.current ||
      captured.revision !== connectionRevision.current ||
      writeLock.current) return false
    writeLock.current = true
    setBusy(true)
    return true
  }
  const finish = (): void => {
    writeLock.current = false
    setBusy(false)
  }
  const currentConnection = connections.find((x) => x.id === connectionId)
  const selectedCategory: Category = currentConnection?.protocol === 'seedance' ? 'video' : category
  const cli = isCliMediaProtocol(currentConnection?.protocol) ? currentConnection.protocol : undefined
  const relayImage = isRelayImageBase(currentConnection?.baseUrl)
  const selectedCliModel = cliMediaEntry(cli, modelId)
  const connectionModels = useMemo(() => models.filter((x) => x.connectionId === connectionId && supportedCategory(categoryOf(x))), [models, connectionId])
  const matches = (item: ModelDefinition, value: string): boolean =>
    (item.name + ' ' + item.modelId).toLowerCase().includes(value.trim().toLowerCase())
  const visibleModels = connectionModels.filter((model) => matches(model, query))
  const updateQuery = (value: string): void => {
    queryEpoch.current++
    setQuery(value)
    const visible = new Set(connectionModels.filter((model) => matches(model, value)).map((model) => model.id))
    setSelected((prev) => new Set([...prev].filter((id) => visible.has(id))))
  }
  // Hooks must run in the same order while the catalog opens/closes. Keep this return after
  // all hooks; otherwise the first open adds useMemo and React raises production error #310.
  const selectProtocol = (next: Connection['protocol']): void => {
    if (next === protocol) return
    if (connectionId && (isCliMediaProtocol(next) || isCliMediaProtocol(protocol))) {
      toast('请添加独立的 CLI 连接，避免覆盖已有账号或模型')
      return
    }
    setApiKey('')
    setDiscovered([])
    setCliStatus('')
    resetModel()
    setProtocol(next)
    if (next === 'toapis' && !connectionId && (!baseUrl || isCliMediaProtocol(protocol) || baseUrl === 'https://api.openai.com/v1')) {
      setBaseUrl(TOAPIS_IMAGE_BASE)
      if (!connectionName || isCliMediaProtocol(protocol)) setConnectionName('ToAPIS')
    } else if (next === 'vidu-cli') {
      setBaseUrl(VIDU_BASE_URL)
      setConnectionName('Vidu')
    } else if (next === 'dreamina-cli') {
      setBaseUrl(DREAMINA_CATALOG_ORIGIN)
      setConnectionName('即梦')
    } else if (isCliMediaProtocol(protocol)) {
      setBaseUrl('')
      setConnectionName('')
    }
  }
  const inferredImageCategory = (id: string): Category =>
    protocol === 'seedance' ? 'video' : isToapisImageRoute(protocol, baseUrl, id) ? 'image' : ['openai-compatible', 'openai', 'openrouter'].includes(protocol) &&
    guessModelModality(id, 'relay') === 'image'
      ? 'image'
      : 'text'

  const changeModelId = (id: string): void => {
    setModelId(id)
    if (!categoryChosen.current && !editingModelId) setCategory(inferredImageCategory(id))
  }

  const selectDiscovered = (id: string, name?: string): void => {
    const entry = cliMediaEntry(cli, id)
    resetModel()
    setModelFormOpen(true)
    setModelId(id)
    setModelName(name ?? entry?.name ?? id)
    if (relayImage) { setCategory('image'); setImageEdit(false) }
    else if (!entry) setCategory(inferredImageCategory(id))
    if (entry) {
      setCategory(entry.modality)
      setImageEdit(entry.operations.includes('image.edit'))
    }
  }
  const probeCli = async (): Promise<void> => {
    if (!cli || !currentConnection) return
    if (apiKey.trim() || currentConnection.baseUrl !== baseUrl.trim().replace(/\/+$/, ''))
      return toast('请先保存修改后的连接，再检测本机 CLI')
    const revision = connectionRevision.current
    if (!start()) return
    setCliStatus('正在检测本机 CLI 和登录状态…')
    try {
      const result = await window.api.gateway.testProvider({
        id: currentConnection.id, name: currentConnection.name, baseURL: currentConnection.baseUrl,
        specId: cli === 'vidu-cli' ? 'vidu' : 'dreamina', models: []
      })
      if (revision === connectionRevision.current)
        setCliStatus(result.ok ? result.data.message : result.error.message)
    } catch {
      if (revision === connectionRevision.current) setCliStatus('检测失败，请检查本机 CLI')
    } finally {
      finish()
    }
  }
  const saveConnection = async (): Promise<void> => {
    if (!connectionName.trim() || !baseUrl.trim()) return toast('请填写连接名称和 API 地址')
    if (!connectionId && protocol !== 'dreamina-cli' && !isRelayImageBase(baseUrl) && !apiKey.trim())
      return toast(protocol === 'vidu-cli' ? '请填写 Vidu Token' : '新连接必须填写 API Key')
    if (!start()) return
    try {
      const result = await window.api.models.saveConnection({ id: connectionId || uuid(), name: connectionName.trim(), baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined, protocol })
      if (!result.ok) return toast('保存连接失败：' + result.error.message)
      chooseConnection(result.data)
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
      toast('连接已保存')
    } catch {
      toast('保存连接结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const deleteConnection = async (): Promise<void> => {
    if (!canEdit || !currentConnection) return
    const stamp = capture()
    if (!await useConfirmStore.getState().confirm({
      title: '删除连接「' + currentConnection.name + '」',
      message: '该连接下的模型和验证记录会一并删除，指定此连接的设置也会清除；画布和已生成素材不受影响。',
      confirmText: '删除连接', danger: true
    })) return
    if (!start(stamp)) return toast('连接列表已变化，请重新核对删除对象。')
    try {
      const result = await window.api.models.deleteConnection({ connectionId: currentConnection.id })
      if (!result.ok) return toast('删除连接失败：' + result.error.message)
      if (onConnectionDeleted) {
        onConnectionDeleted()
        void useGatewayStore.getState().load(true)
        toast('连接及其模型已删除')
        return
      }
      resetConnection()
      await Promise.all([refresh('first'), useGatewayStore.getState().load(true)])
      toast('连接及其模型已删除')
    } catch {
      toast('删除结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const saveModel = async (): Promise<void> => {
    const effectiveModelId = relayImage ? modelId || RELAY_IMAGE_MODELS[0] : modelId
    if (!relayImage && !selectedCliModel && !supportedCategory(selectedCategory)) return toast('当前版本不支持该模型类别')
    if (!connectionId || !effectiveModelId.trim()) return toast(connectionId ? '请填写模型 ID' : '请先保存或选择一个连接')
    if (relayImage && !isRelayImageModel(effectiveModelId)) return toast('请选择支持的文生图模型')
    if (cli && !selectedCliModel) return toast('请从 CLI 支持清单中选择模型')
    if (cli && !editingModelId && connectionModels.some((model) => model.modelId === modelId))
      return toast('当前连接已有这个模型，请直接在下方验证或编辑')
    const capabilities = relayImage ? [relayImageCapability()] : selectedCliModel
      ? cliMediaCapabilities(selectedCliModel)
      : makeCapabilities(selectedCategory, imageEdit, imageInput, audioInput)
    if (!start()) return
    try {
      const result = await window.api.models.saveDefinition({
        id: editingModelId || uuid(), connectionId, modelId: effectiveModelId.trim(),
        name: modelName.trim() || selectedCliModel?.name || effectiveModelId.trim(), capabilities,
        metadata: { category: relayImage ? 'image' : selectedCliModel?.modality ?? selectedCategory }
      })
      if (!result.ok) return toast(`保存模型失败：${result.error.message}`)
      const wasEditing = Boolean(editingModelId); resetModel(); await Promise.all([refresh(), useGatewayStore.getState().load(true)]); toast(wasEditing ? '模型已更新' : '模型已添加')
    } catch {
      toast('操作结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const editModel = (model: ModelDefinition): void => { const next = categoryOf(model); categoryChosen.current = true; setModelFormOpen(true); setEditingModelId(model.id); setModelId(model.modelId); setModelName(model.name); setCategory(next); setImageEdit(next === 'image' && model.capabilities.some((x) => x.operation === 'image.edit')); setImageInput(next === 'text' && model.capabilities.some((x) => x.operation === 'text.generate' && x.acceptedAssetKinds.includes('image'))); setAudioInput(next === 'text' && model.capabilities.some((x) => x.operation === 'text.generate' && x.acceptedAssetKinds.includes('audio'))) }
  const validateModel = async (model: ModelDefinition, single?: ModelOperation): Promise<void> => {
    if (!canEdit || model.connectionId !== connectionId) return
    const stamp = capture()
    if (cli && !single) return
    if (cli && (apiKey.trim() || baseUrl.trim().replace(/\/+$/, '') !== currentConnection?.baseUrl))
      return toast('请先保存连接变更，再验证模型')
    const operations = single ? [single] : model.capabilities.map((capability) => capability.operation)
    const includesVoiceClone = operations.includes('voice.clone')
    const includesImageInput = model.capabilities.some((capability) => capability.operation === 'text.generate' && capability.acceptedAssetKinds.includes('image'))
    const includesAudioInput = model.capabilities.some((capability) => capability.operation === 'text.generate' && capability.acceptedAssetKinds.includes('audio'))
    const confirmationMessage = relayImage
      ? '将使用已保存的连接执行一次文生图验证，生成一张测试图片（供应商可能收费）。不会调用文本模型或图片编辑。'
      : cli && single
      ? `将使用已保存的「${currentConnection?.name}」执行一次${operationLabels[single]}，使用内置测试素材，不上传项目内容。供应商可能扣费，账号或会员权限不足时可能失败。验证不会自动运行其他能力。`
      : includesVoiceClone
      ? `将验证 ${operations.join('、')}。语音克隆会先合成约 20 秒的机器测试语音，再上传并登记临时音色，之后用该音色合成一句短文本；其他已声明能力也会分别发起真实请求。MiniMax 可能按各项请求收费，临时音色会保留在 MiniMax 账号中，最长 7 天未调用后由服务端清理。验证通过后，语音克隆节点即可选择此模型。`
      : includesImageInput && includesAudioInput
        ? '将发送内置红色测试图片和 440Hz 测试音调，分别确认图像识别和音频输入。供应商可能收费。'
      : includesImageInput
        ? '将发送内置红色测试图片，验证模型确实能读取图片并用文字回答。供应商可能收费。'
      : includesAudioInput
        ? '将发送内置 440Hz 测试音调，验证模型确实能接收并识别音频。供应商可能收费。'
      : `将对 ${operations.join('、')} 发起最低成本的真实请求，供应商可能收费。验证只证明该能力可调用，不会把它自动指定给任何节点。`
    const previousProof = cli && single ? model.validation[single] : undefined
    const previousTaskWarning = previousProof?.status === 'failed' && previousProof.message?.includes('原任务')
      ? previousProof.message + '。再次验证会创建新任务，可能再次扣费。\n\n'
      : ''
    if (!await useConfirmStore.getState().confirm({ title: `验证模型「${model.name}」`, message: previousTaskWarning + confirmationMessage, confirmText: includesVoiceClone ? '合成并验证' : '开始验证', danger: true })) return
    if (!start(stamp)) return toast('连接列表已变化，请重新核对验证对象。')
    try {
      const results = await Promise.all(operations.map((operation) => window.api.models.validate({ connectionId: model.connectionId, modelDefinitionId: model.id, operation, allowCost: true })))
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
      const pending = results.find((result) => result.ok && result.data.status === 'validating')
      if (pending?.ok) return toast(pending.data.message || '该模型的此项能力正在验证，未重复提交')
      const failedIndex = results.findIndex((result) => !result.ok || result.data.status !== 'verified')
      if (failedIndex >= 0) {
        const verifiedOperations = results.flatMap((result, index) =>
          result.ok && result.data.status === 'verified' ? [operations[index]] : []
        )
        const failure = results[failedIndex]
        const failureText = failure.ok ? failure.data.message : failure.error.message
        return toast(
          verifiedOperations.length
            ? `${verifiedOperations.join('、')} 验证通过；${operations[failedIndex]}未通过：${failureText}`
            : `验证失败：${failureText}`
        )
      }
      toast('验证通过；兼容节点现在可以引用该模型')
    } catch {
      toast('验证结果未确认，请重新读取后核对，勿重复提交。')
    } finally {
      finish()
    }
  }
  const validateAgentToolCalling = async (model: ModelDefinition): Promise<void> => {
    if (!canEdit || model.connectionId !== connectionId) return
    const stamp = capture()
    if (!model.capabilities.some((capability) => capability.operation === 'text.generate'))
      return toast('Agent 工具调用验证只适用于文本生成模型')
    if (!await useConfirmStore.getState().confirm({
      title: `验证 Agent 工具调用「${model.name}」`,
      message: '将发送两次最小的合成请求，验证模型能否按要求调用结构化工具并读取工具结果。供应商可能收费。请求不包含画布、项目或节点内容，也不会执行任何工具。',
      confirmText: '发送两次验证请求',
      danger: true
    })) return
    if (!start(stamp)) return toast('连接列表已变化，请重新核对验证对象。')
    try {
      const result = await window.api.models.validateAgentToolCalling({
        connectionId: model.connectionId,
        modelDefinitionId: model.id,
        allowCost: true
      })
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
      if (!result.ok) return toast(`Agent 工具调用验证失败：${result.error.message}`)
      toast(result.data.status === 'verified' ? 'Agent 工具调用验证通过' : `Agent 工具调用验证未通过：${result.data.message}`)
    } catch {
      toast('验证结果未确认，请重新读取后核对，勿重复提交。')
    } finally {
      finish()
    }
  }
  const discover = async (): Promise<void> => {
    if (!connectionId) return
    const revision = connectionRevision.current
    if (!start()) return
    try {
      const result = await window.api.models.discover({ connectionId })
      if (revision !== connectionRevision.current) return
      if (!result.ok) return toast(result.error.message)
      setDiscovered(cli && LITE_IMAGE_EDITION ? result.data.filter((entry) => cliMediaEntry(cli, entry.id)?.modality === 'image') : result.data)
      toast((cli || relayImage) ? `当前版本支持 ${result.data.length} 个模型，需按能力验证` : `已拉取 ${result.data.length} 个可用模型`)
    } catch {
      toast('未能读取模型清单，请重试。')
    } finally {
      finish()
    }
  }
  const deleteModels = async (ids: string[]): Promise<void> => {
    if (!canEdit || !ids.length) return
    const targets = visibleModels.filter((model) => ids.includes(model.id))
    if (targets.length !== ids.length) return
    const stamp = capture()
    if (!await useConfirmStore.getState().confirm({
      title: ids.length === 1 ? '删除模型「' + targets[0].name + '」' : '删除 ' + ids.length + ' 个模型',
      message: '将删除：' + targets.map((item) => item.name + '（' + item.modelId + '）').join('、') +
        '\n\n会一并删除验证记录及功能指定；画布中的模型设置不会被自动改动。',
      confirmText: '删除模型', danger: true
    })) return
    if (stamp.query !== queryEpoch.current || !start(stamp))
      return toast('模型列表已变化，请重新核对删除对象。')
    try {
      const result = await window.api.models.deleteDefinitions({ modelDefinitionIds: ids })
      if (!result.ok) return toast('删除模型失败：' + result.error.message)
      setSelected(new Set()); resetModel()
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
      toast('已删除 ' + result.data + ' 个模型')
    } catch {
      toast('删除结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const toggle = (modelId: string): void => setSelected((current) => { const next = new Set(current); next.has(modelId) ? next.delete(modelId) : next.add(modelId); return next })
  const options = categories.find((x) => x.value === selectedCategory)!
  const declaredOperations = relayImage ? ['image.generate'] : selectedCliModel?.operations ?? options.operations.filter(
    (operation) => selectedCategory !== 'image' || imageEdit || operation !== 'image.edit'
  )
  const statusMessage = <>
    {phase === 'loading' && <p className="gw-subtitle gw-load-state" role="status">正在读取连接与模型…</p>}
    {phase === 'error' && <div className="gw-subtitle gw-load-state" role="alert">
      未能读取连接与模型。{connections.length > 0 && '上次的列表只供查看，暂不能操作。'}
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void refresh('restore')}>重新读取</button>
    </div>}
  </>
  const editor = (
    <main className={close ? 'gw-main gw-catalog-main' : 'gw-main gw-provider-catalog'} ref={mainRef} aria-busy={phase === 'loading'}>
      {!close && statusMessage}
      {(!close && !connectionId) ? null : <>
      <section className="gw-card">
        {close && <div className="gw-card-head">
          <div>
            <h2>{connectionId ? '编辑连接' : '添加连接'}</h2>
            <p>{protocol === 'vidu-cli'
              ? 'Vidu Token 加密保存在本机。新模型需 CLI 0.2.47 或更高版本。'
              : protocol === 'dreamina-cli'
                ? '新模型建议使用即梦 CLI 1.4.22 或更高版本。首次验证会绑定当前账号，切换账号请新建连接。'
                : '编辑时 API Key 留空即保留原值。'}</p>
          </div>
          {connectionId && <button className="btn-ghost small danger gw-delete-connection" disabled={!canEdit} onClick={() => void deleteConnection()}>删除连接</button>}
        </div>}
        <div className="gw-grid">
          <label><span>{close ? '连接名称' : '名称'}</span><input className="gw-input" disabled={!canEdit} value={connectionName} onChange={(e) => setConnectionName(e.target.value)} /></label>
          <label>
            <span>{close ? '服务商类型' : '厂商模板'}</span>
            <AppSelect className="gw-input" value={protocol} disabled={!canEdit || !!cli}
              onChange={(e) => selectProtocol(e.target.value as Connection['protocol'])}>
              {protocolOptions.filter((x) => !LITE_IMAGE_EDITION || x.value !== 'seedance').map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
            </AppSelect>
          </label>
          {protocol !== 'dreamina-cli' && <>
            <label className="wide">
              <span>{close ? 'API 地址' : 'Base URL'}</span>
              {protocol === 'vidu-cli'
                ? <AppSelect className="gw-input" disabled={!canEdit} value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setApiKey(''); setCliStatus('') }}>
                    <option value={VIDU_BASE_URL}>{VIDU_BASE_URL}</option>
                    <option value="https://service.vidu.com">https://service.vidu.com</option>
                  </AppSelect>
                : <input className="gw-input" disabled={!canEdit} value={baseUrl} placeholder="https://api.example.com/v1" onChange={(e) => setBaseUrl(e.target.value)} />}
            </label>
            <label className="wide">
              <span>{protocol === 'vidu-cli' ? 'Vidu Token' : 'API Key'}</span>
              <input className="gw-input" disabled={!canEdit} type="password" value={apiKey}
                placeholder={isRelayImageBase(baseUrl) ? (connectionId ? '留空保留已保存密钥，或使用已配置环境变量' : '粘贴密钥，或留空使用已配置环境变量') : connectionId ? '留空以保留已保存的密钥' : '粘贴密钥，仅加密保存于本机'}
                onChange={(e) => { setApiKey(e.target.value); setCliStatus('') }} />
            </label>
          </>}
        </div>
        {isRelayImageBase(baseUrl) && <p className="gw-capability">仅文生图，不需要文本模型；手动密钥加密保存在本机。</p>}
        {protocol === 'dreamina-cli' && <DreaminaSessionControls key={connectionId} disabled={!canEdit} onSessionChange={() => setCliStatus('')} />}
        {close && <div className="gw-actions">
          <button className="btn-primary" disabled={!canEdit} onClick={() => void saveConnection()}>保存连接</button>
          {cli && <button className="btn-ghost" disabled={!canEdit} onClick={() => void probeCli()}>检测本机 CLI</button>}
          {connectionId && <button className="btn-ghost" disabled={!canEdit} onClick={() => void discover()}>{cli ? '查看支持清单' : '拉取可用模型'}</button>}
        </div>}
        {cliStatus && <p role="status" className="gw-capability">{cliStatus}（仅检测连接，不验证生成能力）</p>}
      </section>
      {!close && <div className="gw-models-head">
        <span className="gw-label gw-model-count">模型列表 · {connectionModels.length}</span>
        <button className="btn-ghost small" disabled={!canEdit} onClick={() => { resetModel(); setModelFormOpen(true) }}>＋ 添加</button>
      </div>}
      {connectionId && (close || modelFormOpen) && <section className="gw-card" ref={formRef}>
        <div className="gw-card-head">
          <div>
            <h2>{editingModelId ? '编辑模型' : '添加模型'}</h2>
            <p>{cli ? '清单仅表示版本支持，实际可用性取决于登录、额度和模型权限。' : '按输出类型选择分类。文本模型还可接收图片和音频。'}</p>
          </div>
          {(editingModelId || !close) && <button className="btn-ghost small" onClick={resetModel}>取消</button>}
        </div>
        <div className="gw-grid gw-model-fields">
          <label>
            <span>{cli ? '模型' : '模型 ID'}</span>
            {relayImage ? <AppSelect className="gw-input" value={modelId || RELAY_IMAGE_MODELS[0]} disabled={!canEdit || !!editingModelId}
                onChange={e => selectDiscovered(e.target.value)} aria-label="文生图模型">
                {RELAY_IMAGE_MODELS.map(id => <option key={id} value={id}>{id}</option>)}
              </AppSelect> : cli
              ? <AppSelect className="gw-input" value={modelId} disabled={!canEdit || !!editingModelId} aria-label="选择 CLI 模型"
                  onChange={(e) => selectDiscovered(e.target.value)}>
                  <option value="" disabled>选择图片或视频模型</option>
                  {cliMediaCatalog(cli).filter((entry) => supportedCategory(entry.modality)).map((entry) =>
                    <option key={entry.id} value={entry.id}>{entry.modality === 'image' ? '图片 · ' : '视频 · '}{entry.name}</option>)}
                </AppSelect>
              : <input className="gw-input" disabled={!canEdit} value={modelId} placeholder="例如 gpt-image-1" onChange={(e) => changeModelId(e.target.value)} />}
          </label>
          <label><span>显示名称</span><input className="gw-input" disabled={!canEdit} value={modelName} placeholder="默认使用模型 ID" onChange={(e) => setModelName(e.target.value)} /></label>
          {!cli && !relayImage && <>
            <label><span>模型分类</span><AppSelect className="gw-input" disabled={!canEdit} value={selectedCategory} onChange={(e) => { categoryChosen.current = true; setCategory(e.target.value as Category) }}>{categories.filter((item) => supportedCategory(item.value) && (currentConnection?.protocol !== 'seedance' || item.value === 'video')).map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</AppSelect></label>
            {selectedCategory === 'text' && <label className="gw-check"><input type="checkbox" disabled={!canEdit} checked={imageInput} onChange={(e) => setImageInput(e.target.checked)} />支持图片输入（识图）</label>}
            {selectedCategory === 'text' && <label className="gw-check"><input type="checkbox" disabled={!canEdit} checked={audioInput} onChange={(e) => setAudioInput(e.target.checked)} />支持音频输入（听音）</label>}
            {selectedCategory === 'image' && <label className="gw-check"><input type="checkbox" disabled={!canEdit} checked={imageEdit} onChange={(e) => setImageEdit(e.target.checked)} />同时支持图片编辑</label>}
          </>}
        </div>
        {(!cli || selectedCliModel) && <p className="gw-capability" title={declaredOperations.join('、')}>
          声明能力：{declaredOperations.map((operation) => operationLabels[operation] ?? operation).join('、')}
          {selectedCategory === 'text' && imageInput ? ' · 可接收图片（需真实验证）' : ''}
          {selectedCategory === 'text' && audioInput ? ' · 可接收音频（需真实验证）' : ''}
          {selectedCliModel?.operations.includes('image.edit') && ' · 带参考图还需验证图片编辑'}
        </p>}
        <button className="btn-primary" disabled={!canEdit || (!!cli && !selectedCliModel)} onClick={() => void saveModel()}>{editingModelId ? '保存模型' : '添加模型'}</button>
      </section>}
      {connectionId && discovered.length > 0 && <section className="gw-discovered">
        <div className="gw-card-head">
          <div><h2>{cli ? '版本支持清单' : '可使用模型'}</h2>
            <p>{cli ? '选择后保存到此连接。未发起生成，不代表已验证。' : '从当前 URL 拉取；点击“使用”后补充分类并保存。'}</p>
          </div>
          <button className="btn-ghost small" onClick={() => setDiscovered([])}>收起</button>
        </div>
        <div className="gw-discovered-list">{discovered.map((x) =>
          <button key={x.id} className="gw-discovered-row" disabled={!canEdit} onClick={() => selectDiscovered(x.id, x.name)}>
            <span>{cli ? (cliMediaEntry(cli, x.id)?.modality === 'image' ? '图片 · ' : '视频 · ') : ''}{x.name}</span><em>使用</em>
          </button>)}</div>
      </section>}
     {connectionId && <section className="gw-model-section">{close && <div className="gw-card-head"><div><h2>已添加的模型</h2><p>{cli ? '每次只验证一项能力，确认后可能扣费。已通过的能力才会出现在节点中。' : '普通能力验证与 Agent 工具调用验证分别记录；文本生成验证本身不代表支持 Agent。'}</p></div><div className="gw-actions"><input className="gw-input gw-search" value={query} aria-label="搜索模型" placeholder="搜索模型" onChange={(e) => updateQuery(e.target.value)} />{selected.size > 0 && <button className="btn-ghost small danger" disabled={!canEdit} onClick={() => void deleteModels([...selected])}>删除所选（{selected.size}）</button>}</div></div>}{!close && visibleModels.length > 0 && <div className="gw-model-column-head"><span>模型名称</span><span>显示名称</span><span>类别</span></div>}<div className="gw-models">{visibleModels.map((x) => {
  const imageInput = x.capabilities.some((capability) => capability.operation === 'text.generate' && capability.acceptedAssetKinds.includes('image'))
  const audioInput = x.capabilities.some((capability) => capability.operation === 'text.generate' && capability.acceptedAssetKinds.includes('audio'))
  const status = x.capabilities.every((capability) => x.validation[capability.operation]?.status === 'verified') ? 'verified' : x.capabilities.some((capability) => x.validation[capability.operation]?.status === 'failed' || x.validation[capability.operation]?.status === 'unsupported') ? 'failed' : 'pending'
  const toolStatus = x.agentToolCallingValidation?.status === 'verified' ? 'verified' : ['failed', 'unsupported'].includes(x.agentToolCallingValidation?.status ?? '') ? 'failed' : 'pending'
  const actions = <div className="gw-model-card-actions">{!cli && <button className="gw-icon-action" title="验证已声明能力"  aria-label={`验证模型 ${x.name}`} disabled={!canEdit} onClick={() => void validateModel(x)}><Icon name="check" size={15} /></button>}{x.capabilities.some((capability) => capability.operation === 'text.generate') && <button className="gw-verify-tool-button" aria-label={`验证 Agent 工具调用 ${x.name}`} disabled={!canEdit} onClick={() => void validateAgentToolCalling(x)}>Agent验证</button>}{close && <button className="gw-icon-action" title="编辑" aria-label={`编辑模型 ${x.name}`} disabled={!canEdit} onClick={() => editModel(x)}><Icon name="edit" size={15} /></button>}<button className="gw-icon-action is-danger" title="删除" aria-label={`删除模型 ${x.name}`} disabled={!canEdit} onClick={() => void deleteModels([x.id])}><Icon name="trash" size={15} /></button></div>
  const capabilityActions = (cli || (protocol === 'minimax' && x.capabilities.length > 1)) && <div className="gw-model-card-meta">{x.capabilities.map(({ operation }) => {
      const proof = x.validation[operation]?.status
      const label = operationLabels[operation] ?? operation
      const state = proof === 'verified' ? '已验证' : proof === 'failed' || proof === 'unsupported' ? '验证失败' : proof === 'validating' ? '验证中' : '待验证'
      return <button key={operation} className="btn-ghost small" disabled={!canEdit} title={x.validation[operation]?.message}
        aria-label={`验证 ${x.name} ${label}`} onClick={() => void validateModel(x, operation)}>{label} · {state}</button>
    })}</div>
  if (!close) return (
    <article className="gw-provider-model" key={x.id}>
      <div className="gw-model-row">
        <span className="gw-input" title={x.modelId}>{x.modelId}</span>
        <span className="gw-input" title={x.name}>{x.name}</span>
        <span className="gw-input">{categories.find((item) => item.value === categoryOf(x))?.label}</span>
        <button className="gw-icon-action" title="编辑" aria-label={`编辑模型 ${x.name}`} disabled={!canEdit} onClick={() => editModel(x)}><Icon name="edit" size={15} /></button>
      </div>
      <div className="gw-provider-model-actions">
        <span className={`gw-status gw-status-${status}`}>{status === 'verified' ? '已验证' : status === 'failed' ? '验证失败' : '待验证'}</span>
        {capabilityActions}
        {actions}
      </div>
    </article>
  )
  return <article className="gw-model-card" key={x.id}><input aria-label={`选择 ${x.name}`} type="checkbox" disabled={!canEdit} checked={selected.has(x.id)} onChange={() => toggle(x.id)} /><div className="gw-model-card-main"><strong title={x.name}>{x.name}</strong><span className="gw-model-card-meta">{x.modelId} · {categories.find((item) => item.value === categoryOf(x))?.label}{imageInput ? ' · 可接收图片' : ''}{audioInput ? ' · 可接收音频' : ''}{!cli && <em className={`gw-status gw-status-${status}`}>普通能力：{status === 'verified' ? '已验证' : status === 'failed' ? '验证失败' : '待验证'}</em>}{x.capabilities.some((capability) => capability.operation === 'text.generate') && <em className={`gw-status gw-status-${toolStatus}`}>Agent 工具：{toolStatus === 'verified' ? '已验证' : toolStatus === 'failed' ? '验证失败' : '待验证'}</em>}</span>
    {capabilityActions}
    </div>{actions}</article>
})}{!visibleModels.length && <div className="gw-empty big">{query ? '没有匹配的模型' : cli ? '请选择并添加模型，然后按需验证。' : '还没有模型。可手动添加，或从 URL 拉取可用模型。'}</div>}</div></section>}
      {!close && <div className="gw-foot">
        <button className="btn-ghost" disabled={!canEdit} onClick={() => void discover()}>{cli ? '查看支持清单' : '拉取可用模型'}</button>
        {cli && <button className="btn-ghost" disabled={!canEdit} onClick={() => void probeCli()}>检测本机 CLI</button>}
        <div className="gw-foot-right">
          <button className="btn-ghost danger" disabled={!canEdit} onClick={() => void deleteConnection()}>删除供应商</button>
          <button className="btn-primary" disabled={!canEdit} onClick={() => void saveConnection()}>保存</button>
        </div>
      </div>}</>}</main>
  )
  if (!close) return editor
  return (<ModalShell size="l" title="模型管理" ariaLabel="模型管理" bodyClassName="modal-shell-body--flush" onClose={close}>
    <div className="gw-catalog-shell">
    {statusMessage}
    <div className="gw-body"><aside className="gw-side gw-connections"><div className="gw-side-head"><b>连接</b><button className="gw-side-add" disabled={!canEdit} onClick={resetConnection}>+ 添加连接</button></div>{connections.map((x) => <button key={x.id} className={`gw-item ${connectionId === x.id ? 'active' : ''}`} disabled={busy} onClick={() => chooseConnection(x)}><span className="gw-item-name" title={x.name}>{x.name}</span><span className="gw-item-sub" title={x.baseUrl}>{x.protocol === 'dreamina-cli' ? '即梦 · 本机登录' : x.baseUrl}</span></button>)}{phase === 'ready' && !connections.length && <p className="gw-empty">还没有连接</p>}</aside>{editor}</div>
  </div></ModalShell>)
}
