import { chatControls, ChatControlsSchema, type ChatCheck, type ChatControls } from '@free-creation/model-contracts'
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
import { VIDU_BASE_URL } from '@shared/vidu-cli'
import {
  QIANWEN_DEFAULT_BASE_URL,
  QIANWEN_MODEL_PRESETS,
  qianwenHasSystemVoice,
  qianwenSupportsClone,
  qianwenSupportsDesign,
  qianwenSupportsSpeech
} from '@shared/qianwen-tts'
import { DreaminaSessionControls } from './DreaminaSessionControls'
import { useGatewayStore } from '../stores/gateway'
import { toast } from '../stores/toast'
import { useConfirmStore } from '../stores/confirm'
import { AppSelect } from '../components/AppSelect'
import { Icon } from '../components/Icon'
import { ChatModelAdvanced } from './ChatModelAdvanced'
import { customHttpConfigIssues, type CustomHttpDeclaration } from '../../../shared/custom-http'
import { importCustomHttpCurl } from '../../../shared/custom-http-curl'
import './ModelCatalogEditor.css'

type Category = 'text' | 'image' | 'video' | 'speech' | 'clone' | 'design'
const categories: Array<{ value: Category; label: string; operations: ModelOperation[] }> = [
  { value: 'text', label: '文本模型', operations: ['text.generate'] },
  { value: 'image', label: '图片模型', operations: ['image.generate', 'image.edit'] },
  { value: 'video', label: '视频模型', operations: ['video.generate'] },
  { value: 'speech', label: '语音合成', operations: ['speech.synthesize'] },
  { value: 'clone', label: '语音克隆', operations: ['voice.clone'] },
  { value: 'design', label: '音色设计', operations: ['voice.design'] }
]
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
  { value: 'custom-http', label: '自定义 HTTP（声明式映射，仅文生图）' },
  { value: 'openai-compatible', label: 'OpenAI 兼容（中转站 / 自定义）' }, { value: 'openai', label: 'OpenAI 官方' }, { value: 'openrouter', label: 'OpenRouter' }, { value: 'google', label: 'Google Gemini' }, { value: 'anthropic', label: 'Anthropic Claude' }, { value: 'minimax', label: 'MiniMax' }, { value: 'qianwen', label: '千问 AI 平台（语音）' }, { value: 'volcengine', label: '火山引擎 / 豆包' }, { value: 'toapis', label: 'ToAPIs' }, { value: 'custom', label: '其他自定义协议' }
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
const chatCheckLabels: Record<ChatCheck, string> = {
  text: '文本', image: '图片输入', audio: '音频输入', streaming: '流式输出',
  structured: '结构化输出', off: '关闭', low: '低', medium: '中', high: '高', xhigh: '极高'
}
const makeCapabilities = (category: Category, imageEdit: boolean, imageInput: boolean, audioInput: boolean): Capability[] => {
  const all = categories.find((x) => x.value === category)!.operations
  const ops: ModelOperation[] = category === 'image' && !imageEdit ? ['image.generate'] : all
  return ops.map((operation) => ({ operation, asynchronous: ['video.generate', 'voice.clone', 'voice.design'].includes(operation), streaming: operation === 'text.generate', acceptedAssetKinds: operation === 'text.generate' ? [...(imageInput ? ['image' as const] : []), ...(audioInput ? ['audio' as const] : [])] : [], producedAssetKinds: [], controls: {} }))
}
const qianwenSupportedOps = (id: string, ops: readonly ModelOperation[]): ModelOperation[] => {
  const trimmed = id.trim()
  return ops.filter((op) => op === 'speech.synthesize' ? qianwenSupportsSpeech(trimmed) : op === 'voice.clone' ? qianwenSupportsClone(trimmed) : op === 'voice.design' ? qianwenSupportsDesign(trimmed) : false)
}
const makeQianwenCapabilities = (ops: readonly ModelOperation[]): Capability[] =>
  ops.map((operation) => ({ operation, asynchronous: operation !== 'speech.synthesize', streaming: false, acceptedAssetKinds: [], producedAssetKinds: [], controls: {} }))

const CUSTOM_HTTP_SAMPLE = JSON.stringify({
  protocol: 'custom-http@1',
  mode: 'sync',
  auth: { type: 'bearer' },
  requestTimeoutMs: 120000,
  request: {
    method: 'POST',
    path: '/v1/images/generations',
    body: { model: '{{model}}', prompt: '{{prompt}}', size: '{{size}}', n: 1 }
  },
  response: { image: { path: 'data[0].url', encoding: 'auto' } }
}, null, 2)

type ListedConnection = Pick<Connection, 'id' | 'name' | 'protocol' | 'baseUrl' | 'metadata'>
export function ModelCatalogEditor({
  requestedConnection,
  onCatalogSaved,
  onConnectionDeleted
}: {
  requestedConnection: string
  onCatalogSaved?: () => void
  onConnectionDeleted: () => void
}): React.JSX.Element {
  const [connections, setConnections] = useState<ListedConnection[]>([])
  const [models, setModels] = useState<ModelDefinition[]>([])
  const [connectionId, setConnectionId] = useState('')
  const [connectionName, setConnectionName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [protocol, setProtocol] = useState<Connection['protocol']>('openai-compatible')
  const [customHttpText, setCustomHttpText] = useState('')
  const [curlText, setCurlText] = useState('')
  const [curlWarnings, setCurlWarnings] = useState<string[]>([])
  const [editingModelId, setEditingModelId] = useState('')
  const [modelFormOpen, setModelFormOpen] = useState(false)
  const [modelId, setModelId] = useState('')
  const [modelName, setModelName] = useState('')
  const [category, setCategory] = useState<Category>('text')
  const [qianwenOps, setQianwenOps] = useState<ModelOperation[]>(['speech.synthesize'])
  const [imageEdit, setImageEdit] = useState(false)
  const [imageInput, setImageInput] = useState(false)
  const [audioInput, setAudioInput] = useState(false)
  const [advanced, setAdvanced] = useState<ChatControls>({ reasoningEfforts: [], toolCalling: false })
  const [streaming, setStreaming] = useState(true)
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
    setQianwenOps(['speech.synthesize'])
    setImageEdit(false)
    setImageInput(false)
    setAudioInput(false)
    setStreaming(true)
    setAdvanced({ reasoningEfforts: [], toolCalling: false })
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
    setCustomHttpText(
      connection?.protocol === 'custom-http' && connection.metadata?.customHttp
        ? JSON.stringify(connection.metadata.customHttp, null, 2)
        : connection?.protocol === 'custom-http' ? CUSTOM_HTTP_SAMPLE : ''
    )
    setCurlText('')
    setCurlWarnings([])
    setApiKey('')
    setCliStatus('')
    setDiscovered([])
    resetModel()
  }, [resetModel])
  const load = useCallback((select: 'keep' | 'restore' = 'keep'): Promise<void> => {
    const epoch = { ready: false }
    dataEpoch.current = epoch
    const revision = connectionRevision.current
    const current = (): boolean => dataEpoch.current === epoch
    return Promise.resolve().then(() => current()
      ? Promise.all([
          window.api.models.listConnections(),
          window.api.models.listDefinitions(requestedConnection)
        ])
      : undefined
    ).then((reply) => {
      if (!reply || !current()) return
      const [connections, definitions] = reply
      if (!connections.ok || !definitions.ok) {
        setPhase('error')
        return
      }
      const listed = connections.data.map(({ id, name, protocol, baseUrl, metadata }) => ({ id, name, protocol, baseUrl, metadata }))
      setConnections(listed)
      setModels(definitions.data)
      if (revision === connectionRevision.current) {
        const selected = connections.data.find((item) => item.id === (
          select === 'restore' ? requestedConnection ?? lastConnectionId.current : lastConnectionId.current
        ))
        if (select === 'restore' || (lastConnectionId.current && !selected))
          chooseConnection(selected)
      }
      epoch.ready = true
      setPhase('ready')
    }).catch(() => {
      if (current()) setPhase('error')
    })
  }, [chooseConnection, requestedConnection])
  useLayoutEffect(() => {
    void load('restore')
    return () => { dataEpoch.current = { ready: false } }
  }, [load])
  useLayoutEffect(() => {
    if (!editingModelId && !modelFormOpen) return
    formRef.current?.scrollIntoView({ block: 'start' })
    formRef.current?.querySelector<HTMLElement>('input:not([disabled]), button[role="combobox"]:not([disabled])')?.focus({ preventScroll: true })
  }, [editingModelId, modelFormOpen])
  const refresh = async (select: 'keep' | 'restore' = 'keep'): Promise<void> => {
    setPhase('loading')
    await load(select)
  }
  const canEdit = phase === 'ready' && !busy
  const capture = (): { epoch: { ready: boolean }; revision: number } => ({
    epoch: dataEpoch.current,
    revision: connectionRevision.current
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
  const cli = isCliMediaProtocol(currentConnection?.protocol) ? currentConnection.protocol : undefined
  const relayImage = isRelayImageBase(currentConnection?.baseUrl)
  const selectedCliModel = cliMediaEntry(cli, modelId)
  const connectionModels = useMemo(() => models.filter((x) => x.connectionId === connectionId), [models, connectionId])
  const selectProtocol = (next: Connection['protocol']): void => {
    if (next === protocol) return
    if (connectionId && (isCliMediaProtocol(next) || isCliMediaProtocol(protocol))) {
      toast('请添加独立的 CLI 连接，避免覆盖已有账号或模型')
      return
    }
    if (connectionId && ((protocol === 'qianwen') !== (next === 'qianwen'))) {
      toast('请新建千问连接，避免覆盖现有密钥和模型。')
      return
    }
    setApiKey('')
    setDiscovered([])
    setCliStatus('')
    setCurlText('')
    setCurlWarnings([])
    resetModel()
    setProtocol(next)
    if (next === 'custom-http') {
      setCategory('image')
      setImageEdit(false)
      setCustomHttpText(CUSTOM_HTTP_SAMPLE)
      return
    }
    setCustomHttpText('')
    if (next === 'vidu-cli') {
      setBaseUrl(VIDU_BASE_URL)
      setConnectionName('Vidu')
    } else if (next === 'dreamina-cli') {
      setBaseUrl(DREAMINA_CATALOG_ORIGIN)
      setConnectionName('即梦')
    } else if (next === 'qianwen') {
      // 千问默认华北 2（北京）；按产品要求不再提供北京/新加坡快捷按钮，特殊地域由用户手动改 Base URL。
      setBaseUrl(QIANWEN_DEFAULT_BASE_URL)
      setConnectionName('千问 AI 平台')
    } else if (isCliMediaProtocol(protocol)) {
      setBaseUrl('')
      setConnectionName('')
    }
  }
  const selectQianwenPreset = (id: string): void => {
    setModelId(id)
    setModelName('')
    const preset = QIANWEN_MODEL_PRESETS.find((item) => item.modelId === id)
    const nextOps = preset ? qianwenSupportedOps(id, preset.operations) : qianwenSupportedOps(id, qianwenOps)
    setQianwenOps(nextOps.length ? nextOps : qianwenSupportedOps(id, ['speech.synthesize']))
  }
  const selectDiscovered = (id: string, name?: string): void => {
    const entry = cliMediaEntry(cli, id)
    resetModel()
    setModelFormOpen(true)
    setModelId(id)
    setModelName(name ?? entry?.name ?? id)
    if (relayImage) { setCategory('image'); setImageEdit(false) }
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
    let metadata: Record<string, unknown> | undefined
    if (protocol === 'custom-http' || currentConnection?.metadata?.customHttp !== undefined) {
      metadata = { ...(currentConnection?.metadata ?? {}) }
      if (protocol === 'custom-http') {
        let parsed: unknown
        try {
          parsed = JSON.parse(customHttpText)
        } catch {
          return toast('声明式映射不是有效 JSON，请修正后再保存')
        }
        const issues = customHttpConfigIssues(parsed)
        if (issues.length) return toast(`${issues[0]!.code}：${issues[0]!.path} · ${issues[0]!.message}`)
        metadata.customHttp = parsed as CustomHttpDeclaration
      } else {
        delete metadata.customHttp
      }
    }
    if (!start()) return
    try {
      const result = await window.api.models.saveConnection({ id: connectionId || uuid(), name: connectionName.trim(), baseUrl: baseUrl.trim(), apiKey: isRelayImageBase(baseUrl) ? undefined : apiKey.trim() || undefined, protocol, ...(metadata ? { metadata: metadata as never } : {}) })
      if (!result.ok) return toast('保存连接失败：' + result.error.message)
      chooseConnection(result.data)
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
      onCatalogSaved?.()
      toast('连接已保存')
    } catch {
      toast('保存连接结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const extractCurl = (): void => {
    if (!curlText.trim()) return toast('请先粘贴一条生图请求的 cURL')
    try {
      const imported = importCustomHttpCurl(curlText)
      setBaseUrl(imported.baseUrl)
      setCustomHttpText(JSON.stringify(imported.declaration, null, 2))
      if (imported.secret) setApiKey(imported.secret)
      setCurlWarnings(imported.warnings)
      toast(imported.secretDetected ? '已提取声明草稿并剥离密钥，密钥仅填入上方密码框' : '已提取声明草稿；未识别到鉴权凭据，请手动填写 API Key')
    } catch (error) {
      toast(error instanceof Error ? error.message : '无法解析该 cURL')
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
      onConnectionDeleted()
      void useGatewayStore.getState().load(true)
      toast('连接及其模型已删除')
    } catch {
      toast('删除结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const saveModel = async (): Promise<void> => {
    const effectiveModelId = relayImage ? modelId || RELAY_IMAGE_MODELS[0] : modelId
    if (!connectionId || !effectiveModelId.trim()) return toast(connectionId ? '请填写模型 ID' : '请先保存或选择一个连接')
    if (relayImage && !isRelayImageModel(effectiveModelId)) return toast('请选择支持的文生图模型')
    if (cli && !selectedCliModel) return toast('请从 CLI 支持清单中选择模型')
    if (cli && !editingModelId && connectionModels.some((model) => model.modelId === modelId))
      return toast('当前连接已有这个模型，请直接在下方验证或编辑')
    const effectiveQianwenOps = protocol === 'qianwen' ? qianwenSupportedOps(effectiveModelId, qianwenOps) : []
    if (protocol === 'qianwen' && effectiveQianwenOps.length === 0)
      return toast('请选择非实时型号，并勾选至少一项语音能力。')
    const checkedControls = ChatControlsSchema.safeParse(advanced)
    if (category === 'text' && protocol !== 'qianwen' && !checkedControls.success) return toast(checkedControls.error.issues[0].message)
    const capabilities = relayImage ? [relayImageCapability()] : selectedCliModel
      ? cliMediaCapabilities(selectedCliModel)
      : protocol === 'custom-http'
        ? [{ operation: 'image.generate' as const, asynchronous: false, streaming: false, acceptedAssetKinds: [], producedAssetKinds: [], controls: {} }]
        : protocol === 'qianwen'
        ? makeQianwenCapabilities(effectiveQianwenOps)
        : makeCapabilities(category, imageEdit, imageInput, audioInput).map(capability =>
          capability.operation === 'text.generate'
            ? { ...capability, streaming, controls: { chat: advanced as unknown as Capability['controls'][string] } }
            : capability
        )
    const categoryMeta: Category = protocol === 'custom-http' ? 'image' : protocol === 'qianwen'
      ? (effectiveQianwenOps.includes('speech.synthesize') ? 'speech' : effectiveQianwenOps.includes('voice.clone') ? 'clone' : 'design')
      : category
    if (!start()) return
    try {
      const result = await window.api.models.saveDefinition({
        id: editingModelId || uuid(), connectionId, modelId: effectiveModelId.trim(),
        name: modelName.trim() || selectedCliModel?.name || effectiveModelId.trim(), capabilities,
        metadata: { category: relayImage ? 'image' : selectedCliModel?.modality ?? categoryMeta }
      })
      if (!result.ok) return toast(`保存模型失败：${result.error.message}`)
      const wasEditing = Boolean(editingModelId)
      resetModel()
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
      onCatalogSaved?.()
      toast(wasEditing ? '模型已更新' : '模型已添加')
    } catch {
      toast('操作结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const editModel = (model: ModelDefinition): void => {
    const next = categoryOf(model)
    const capability = model.capabilities.find(item => item.operation === 'text.generate')
    setModelFormOpen(true)
    setEditingModelId(model.id)
    setModelId(model.modelId)
    setModelName(model.name)
    setCategory(next)
    if (protocol === 'qianwen') {
      setQianwenOps(qianwenSupportedOps(model.modelId, model.capabilities.map((item) => item.operation)))
    }
    setImageEdit(next === 'image' && model.capabilities.some(item => item.operation === 'image.edit'))
    setImageInput(capability?.acceptedAssetKinds.includes('image') ?? false)
    setAudioInput(capability?.acceptedAssetKinds.includes('audio') ?? false)
    setStreaming(capability?.streaming ?? true)
    setAdvanced(chatControls(capability) ?? { reasoningEfforts: [], toolCalling: model.agentToolCallingValidation?.status === 'verified' || undefined })
  }
  const checkChat = async (model: ModelDefinition, checks: ChatCheck[], checkTools = false): Promise<void> => {
    if (!canEdit || model.connectionId !== connectionId) return
    const stamp = capture()
    if (!await useConfirmStore.getState().confirm({
      title: '检测模型能力',
      message: `即将发送 ${checks.length + (checkTools ? 2 : 0)} 次合成验证请求。供应商可能收费。`,
      confirmText: '开始检测'
    })) return
    if (!start(stamp)) return
    try {
      for (const chatCheck of checks) {
        const result = await window.api.models.validate({
          connectionId: model.connectionId, modelDefinitionId: model.id,
          operation: 'text.generate', chatCheck, allowCost: true
        })
        if (!result.ok) { toast(result.error.message); break }
      }
      if (checkTools) {
        const result = await window.api.models.validateAgentToolCalling({
          connectionId: model.connectionId, modelDefinitionId: model.id, allowCost: true
        })
        if (!result.ok) toast(result.error.message)
      }
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
    } catch {
      toast('检测结果未确认，请刷新模型状态后核对。')
    } finally {
      finish()
    }
  }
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
    const confirmationMessage = protocol === 'custom-http'
      ? '将按已保存的 custom-http@1 声明向该模型发起一次真实文生图验证（供应商可能计费；异步任务最长等待约 180 秒），并下载校验返回图片；测试图片不会保存到项目。验证通过前，该模型不会开放给节点或外部 Agent。'
      : protocol === 'qianwen'
      ? [
          `千问 ${model.modelId} 将发起真实请求：${operations.map((op) => operationLabels[op] ?? op).join('、')}。`,
          operations.includes('speech.synthesize')
            ? '· 合成短音频，按字符计费。无内置音色时会先创建临时音色并尝试自动清理。'
            : '',
          operations.includes('voice.clone')
            ? '· 克隆会合成约 70 字参考语音，再用临时音色合成一次，两次均按字符计费。无内置音色时用 qwen-audio-3.0-tts-flash 生成参考语音。审核最长等待 90 秒。'
            : '',
          operations.includes('voice.design')
            ? '· 音色设计仅限北京地域，将免费创建临时音色并检查试听音频。'
            : '',
          operations.includes('voice.clone') || operations.includes('voice.design')
            ? '临时音色会自动清理。若清理失败，请按提示手动删除，以免占用配额。'
            : ''
        ].filter(Boolean).join('\n')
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
    if (chatControls(model.capabilities.find(item => item.operation === 'text.generate'))?.toolCalling === false)
      return toast('请先在高级配置中启用工具调用')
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
      setDiscovered(result.data)
      toast((cli || relayImage) ? `当前版本支持 ${result.data.length} 个模型，需按能力验证` : `已拉取 ${result.data.length} 个可用模型`)
    } catch {
      toast('未能读取模型清单，请重试。')
    } finally {
      finish()
    }
  }
  const deleteModels = async (ids: string[]): Promise<void> => {
    if (!canEdit || !ids.length) return
    const targets = connectionModels.filter((model) => ids.includes(model.id))
    if (targets.length !== ids.length) return
    const stamp = capture()
    if (!await useConfirmStore.getState().confirm({
      title: ids.length === 1 ? '删除模型「' + targets[0].name + '」' : '删除 ' + ids.length + ' 个模型',
      message: '将删除：' + targets.map((item) => item.name + '（' + item.modelId + '）').join('、') +
        '\n\n会一并删除验证记录及功能指定；画布中的模型设置不会被自动改动。',
      confirmText: '删除模型', danger: true
    })) return
    if (!start(stamp))
      return toast('模型列表已变化，请重新核对删除对象。')
    try {
      const result = await window.api.models.deleteDefinitions({ modelDefinitionIds: ids })
      if (!result.ok) return toast('删除模型失败：' + result.error.message)
      resetModel()
      await Promise.all([refresh(), useGatewayStore.getState().load(true)])
      onCatalogSaved?.()
      toast('已删除 ' + result.data + ' 个模型')
    } catch {
      toast('删除结果未确认，请重新读取后核对。')
    } finally {
      finish()
    }
  }
  const options = categories.find((x) => x.value === category)!
  const effectiveQianwenOps = qianwenSupportedOps(modelId, qianwenOps)
  const declaredOperations: ModelOperation[] = protocol === 'custom-http' ? ['image.generate'] : protocol === 'qianwen' ? effectiveQianwenOps : relayImage ? ['image.generate'] : selectedCliModel?.operations ?? options.operations.filter(
    (operation) => category !== 'image' || imageEdit || operation !== 'image.edit'
  )
  const statusMessage = <>
    {phase === 'loading' && <p className="gw-subtitle gw-load-state" role="status">正在读取连接与模型…</p>}
    {phase === 'error' && <div className="gw-subtitle gw-load-state" role="alert">
      未能读取连接与模型。{connections.length > 0 && '上次的列表只供查看，暂不能操作。'}
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void refresh('restore')}>重新读取</button>
    </div>}
  </>
  return (
    <main className="gw-main gw-provider-catalog" ref={mainRef} aria-busy={phase === 'loading'}>
      {statusMessage}
      {connectionId && <>
      <section className="gw-card">
        <div className="gw-grid">
          <label><span>名称</span><input className="gw-input" disabled={!canEdit} value={connectionName} onChange={(e) => setConnectionName(e.target.value)} /></label>
          <label>
            <span>厂商模板</span>
            <AppSelect className="gw-input" value={protocol} disabled={!canEdit || !!cli}
              onChange={(e) => selectProtocol(e.target.value as Connection['protocol'])}>
              {protocolOptions.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
            </AppSelect>
          </label>
          {protocol !== 'dreamina-cli' && <>
            {/* Base URL 保持可编辑输入框；千问默认北京地址在协议切换时预填，已移除地域切换按钮（2026-12-31）。 */}
            <label className="wide">
              <span>Base URL</span>
              {protocol === 'vidu-cli'
                ? <AppSelect className="gw-input" disabled={!canEdit} value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setApiKey(''); setCliStatus('') }}>
                    <option value={VIDU_BASE_URL}>{VIDU_BASE_URL}</option>
                    <option value="https://service.vidu.com">https://service.vidu.com</option>
                  </AppSelect>
                : <input className="gw-input" disabled={!canEdit} value={baseUrl} placeholder={protocol === 'qianwen' ? QIANWEN_DEFAULT_BASE_URL : 'https://api.example.com/v1'} onChange={(e) => setBaseUrl(e.target.value)} />}
            </label>
            <label className="wide">
              <span>{protocol === 'vidu-cli' ? 'Vidu Token' : 'API Key'}</span>
              <input className="gw-input" disabled={!canEdit || isRelayImageBase(baseUrl)} type="password" value={isRelayImageBase(baseUrl) ? '' : apiKey}
                placeholder={isRelayImageBase(baseUrl) ? '读取已绑定到本接口的 OPENAI_API_KEY' : connectionId ? '留空以保留已保存的密钥' : '粘贴密钥，仅加密保存于本机'}
                onChange={(e) => { setApiKey(e.target.value); setCliStatus('') }} />
            </label>
          </>}
        </div>
        {protocol === 'custom-http' && <div className="gw-custom-http" style={{ display: 'grid', gap: 10, marginTop: 12 }}>
          <label>
            <span className="gw-label">声明式映射（custom-http@1 · 仅文生图）</span>
            <textarea className="gw-input" rows={12} spellCheck={false} disabled={!canEdit} value={customHttpText}
              aria-label="自定义 HTTP 声明式映射 JSON"
              onChange={(e) => setCustomHttpText(e.target.value)}
              style={{ width: '100%', fontFamily: 'monospace', resize: 'vertical' }} />
          </label>
          <p className="gw-capability" style={{ margin: 0 }}>
            支持 HTTPS JSON 同步请求和异步轮询。可用占位符 {'{{prompt}}'} / {'{{model}}'} / {'{{size}}'} / {'{{aspectRatio}}'}（轮询路径用 {'{{taskId}}'}）。保存后需验证生图，可能产生费用。
          </p>
          <label>
            <span className="gw-label">从 cURL 提取草稿（本地解析，不执行命令）</span>
            <textarea className="gw-input" rows={4} spellCheck={false} disabled={!canEdit} value={curlText}
              placeholder="curl -X POST 'https://api.example.com/v1/images/generations' -H 'Authorization: Bearer ...' -H 'Content-Type: application/json' -d '{&quot;model&quot;:&quot;...&quot;,&quot;prompt&quot;:&quot;...&quot;}'"
              onChange={(e) => setCurlText(e.target.value)}
              style={{ width: '100%', fontFamily: 'monospace', resize: 'vertical' }} />
          </label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button type="button" className="btn-ghost small" disabled={!canEdit || !curlText.trim()} onClick={extractCurl}>提取到上方映射</button>
            <span className="gw-capability">提取会剥离鉴权头、Cookie 和疑似密钥字段；密钥只填入上方本地密码框。</span>
          </div>
          {curlWarnings.length > 0 && <ul className="gw-capability" style={{ margin: 0 }}>
            {curlWarnings.map((warning) => <li key={warning}>{warning}</li>)}
          </ul>}
        </div>}
        {protocol === 'dreamina-cli' && <DreaminaSessionControls key={connectionId} disabled={!canEdit} onSessionChange={() => setCliStatus('')} />}
        {cliStatus && <p role="status" className="gw-capability">{cliStatus}（仅检测连接，不验证生成能力）</p>}
      </section>
      <div className="gw-models-head">
        <span className="gw-label gw-model-count">模型列表 · {connectionModels.length}</span>
        <button className="btn-ghost small" disabled={!canEdit} onClick={() => { resetModel(); if (protocol === 'qianwen') selectQianwenPreset('qwen-audio-3.0-tts-flash'); setModelFormOpen(true) }}>＋ 添加</button>
      </div>
      {modelFormOpen && <section className="gw-card" ref={formRef}>
        <div className="gw-card-head">
          <div>
            <h2>{editingModelId ? '编辑模型' : '添加模型'}</h2>
            {cli && <p>使用前请确认登录状态、额度和模型权限。</p>}
          </div>
          <button className="btn-ghost small" onClick={resetModel}>取消</button>
        </div>
        <div className="gw-grid gw-model-fields">
          {protocol === 'qianwen' && (
            <label className="wide">
              <span>型号预设</span>
              <AppSelect className="gw-input" value={QIANWEN_MODEL_PRESETS.some((item) => item.modelId === modelId) ? modelId : ''} disabled={!canEdit || !!editingModelId} aria-label="千问官方型号预设" onChange={(e) => { if (e.target.value) selectQianwenPreset(e.target.value) }}>
                <option value="">{modelId ? '自定义型号' : '选择型号'}</option>
                {QIANWEN_MODEL_PRESETS.map((preset) => <option key={preset.modelId} value={preset.modelId}>{preset.label}</option>)}
              </AppSelect>
            </label>
          )}
          <label>
            <span>{cli ? '模型' : '模型 ID'}</span>
            {relayImage ? <AppSelect className="gw-input" value={modelId || RELAY_IMAGE_MODELS[0]} disabled={!canEdit || !!editingModelId}
                onChange={e => selectDiscovered(e.target.value)} aria-label="文生图模型">
                {RELAY_IMAGE_MODELS.map(id => <option key={id} value={id}>{id}</option>)}
              </AppSelect> : cli
              ? <AppSelect className="gw-input" value={modelId} disabled={!canEdit || !!editingModelId} aria-label="选择 CLI 模型"
                  onChange={(e) => selectDiscovered(e.target.value)}>
                  <option value="" disabled>选择图片或视频模型</option>
                  {cliMediaCatalog(cli).map((entry) =>
                    <option key={entry.id} value={entry.id}>{entry.modality === 'image' ? '图片 · ' : '视频 · '}{entry.name}</option>)}
                </AppSelect>
              : <input className="gw-input" disabled={!canEdit} value={modelId} placeholder={protocol === 'qianwen' ? '例如 qwen-audio-3.0-tts-flash' : '例如 gpt-image-1'} onChange={(e) => setModelId(e.target.value)} />}
          </label>
          <label><span>显示名称</span><input className="gw-input" disabled={!canEdit} value={modelName} placeholder="默认使用模型 ID" onChange={(e) => setModelName(e.target.value)} /></label>
          {protocol === 'qianwen' && (
            <div className="wide gw-voice-options">
              <span className="gw-label">语音能力</span>
              <div className="gw-voice-checks">
                <label className="gw-check"><input type="checkbox" disabled={!canEdit || !qianwenSupportsSpeech(modelId)} checked={effectiveQianwenOps.includes('speech.synthesize')} onChange={(e) => setQianwenOps((prev) => e.target.checked ? [...prev.filter((x) => x !== 'speech.synthesize'), 'speech.synthesize'] : prev.filter((x) => x !== 'speech.synthesize'))} />语音合成</label>
                <label className="gw-check"><input type="checkbox" disabled={!canEdit || !qianwenSupportsClone(modelId)} checked={effectiveQianwenOps.includes('voice.clone')} onChange={(e) => setQianwenOps((prev) => e.target.checked ? [...prev.filter((x) => x !== 'voice.clone'), 'voice.clone'] : prev.filter((x) => x !== 'voice.clone'))} />语音克隆</label>
                <label className="gw-check"><input type="checkbox" disabled={!canEdit || !qianwenSupportsDesign(modelId)} checked={effectiveQianwenOps.includes('voice.design')} onChange={(e) => setQianwenOps((prev) => e.target.checked ? [...prev.filter((x) => x !== 'voice.design'), 'voice.design'] : prev.filter((x) => x !== 'voice.design'))} />音色设计</label>
              </div>
              {modelId.trim() && !qianwenHasSystemVoice(modelId.trim()) && qianwenSupportsSpeech(modelId.trim()) && (
                <p className="gw-capability">无内置音色。合成时请填写音色 ID 或连接音色档案。</p>
              )}
            </div>
          )}
          {protocol === 'custom-http' && <p className="gw-capability" style={{ gridColumn: '1 / -1', margin: 0 }}>
            仅支持文生图。模型 ID 对应 {'{{model}}'}。
          </p>}
          {!cli && !relayImage && protocol !== 'qianwen' && protocol !== 'custom-http' && <>
            <label><span>模型分类</span><AppSelect className="gw-input" disabled={!canEdit} value={category} onChange={(e) => setCategory(e.target.value as Category)}>{categories.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</AppSelect></label>
            {category === 'text' && <ChatModelAdvanced key={editingModelId ?? 'new'}
              value={{ imageInput, audioInput, streaming, controls: advanced }}
              disabled={!canEdit}
              onChange={next => {
                setImageInput(next.imageInput)
                setAudioInput(next.audioInput)
                setStreaming(next.streaming)
                setAdvanced(next.controls)
              }} />}
            {category === 'image' && <label className="gw-check"><input type="checkbox" disabled={!canEdit} checked={imageEdit} onChange={(e) => setImageEdit(e.target.checked)} />同时支持图片编辑</label>}
          </>}
        </div>
        {protocol === 'qianwen' ? (declaredOperations.length === 0 && <p className="gw-capability">请填写支持的模型 ID 并勾选语音能力。</p>) : (!cli || selectedCliModel) && <p className="gw-capability" title={declaredOperations.join('、')}>
          声明能力：{declaredOperations.map((operation) => operationLabels[operation] ?? operation).join('、')}
          {category === 'text' && imageInput ? ' · 可接收图片（需真实验证）' : ''}
          {category === 'text' && audioInput ? ' · 可接收音频（需真实验证）' : ''}
          {selectedCliModel?.operations.includes('image.edit') && ' · 带参考图还需验证图片编辑'}
        </p>}
        <button className="btn-primary" disabled={!canEdit || (!!cli && !selectedCliModel)} onClick={() => void saveModel()}>{editingModelId ? '保存模型' : '添加模型'}</button>
      </section>}
      {connectionId && discovered.length > 0 && <section className="gw-discovered">
        <div className="gw-card-head">
          <div><h2>{cli ? '版本支持清单' : '可使用模型'}</h2>
            {cli && <p>添加后仍需验证。</p>}
          </div>
          <button className="btn-ghost small" onClick={() => setDiscovered([])}>收起</button>
        </div>
        <div className="gw-discovered-list">{discovered.map((x) =>
          <button key={x.id} className="gw-discovered-row" disabled={!canEdit} onClick={() => selectDiscovered(x.id, x.name)}>
            <span>{cli ? (cliMediaEntry(cli, x.id)?.modality === 'image' ? '图片 · ' : '视频 · ') : ''}{x.name}</span><em>使用</em>
          </button>)}</div>
      </section>}
     {connectionId && <section className="gw-model-section">{connectionModels.length > 0 && <div className="gw-model-column-head"><span>模型 ID</span><span>显示名称</span><span>类别</span></div>}<div className="gw-models">{connectionModels.map((x) => {
  const imageInput = x.capabilities.some((capability) => capability.operation === 'text.generate' && capability.acceptedAssetKinds.includes('image'))
  const audioInput = x.capabilities.some((capability) => capability.operation === 'text.generate' && capability.acceptedAssetKinds.includes('audio'))
  const status = x.capabilities.every((capability) =>
    x.validation[capability.operation]?.status === 'verified' ||
    (capability.operation === 'text.generate' && x.chatValidation?.text?.status === 'verified')) ? 'verified' : x.capabilities.some((capability) => x.validation[capability.operation]?.status === 'failed' || x.validation[capability.operation]?.status === 'unsupported') ? 'failed' : 'pending'
  const textCapability = x.capabilities.find(capability => capability.operation === 'text.generate')
  const controls = chatControls(textCapability)
  const checks: ChatCheck[] = ['text']
  if (imageInput) checks.push('image')
  if (audioInput) checks.push('audio')
  if (textCapability?.streaming) checks.push('streaming')
  if (controls?.structuredOutput) checks.push('structured')
  checks.push(...(controls?.reasoningEfforts ?? []))
  const checkButtons = textCapability && <div className="gw-model-advanced-checks">
    <button type="button" className="gw-verify-tool-button" disabled={!canEdit} onClick={() => void checkChat(x, checks, controls?.toolCalling === true)}>检测已声明能力</button>
    {checks.map(check => {
      const status = x.chatValidation?.[check]?.status
      const legacy = x.validation['text.generate']?.status
      const verified = status === 'verified' || (!status && check === 'text' && legacy === 'verified')
      const checkLabel = check === 'off' || check === 'low' || check === 'medium' || check === 'high' || check === 'xhigh'
        ? '思考 · ' + chatCheckLabels[check] : chatCheckLabels[check]
      return <button key={check} type="button" className="gw-verify-tool-button" disabled={!canEdit}
        onClick={() => void checkChat(x, [check])}>
        {checkLabel} · {verified ? '已验证' : status === 'failed' ? '未通过' : status === 'unsupported' ? '不支持' : status === 'validating' ? '检测中' : '待检测'}
      </button>
    })}
  </div>
  const actions = <div className="gw-model-card-actions">{!cli && !textCapability && <button className="gw-icon-action" title="验证模型能力"  aria-label={`验证模型 ${x.name}`} disabled={!canEdit} onClick={() => void validateModel(x)}><Icon name="check" size={15} /></button>}{x.capabilities.some((capability) => capability.operation === 'text.generate') && <button className="gw-verify-tool-button" aria-label={`验证 Agent 工具调用 ${x.name}`} disabled={!canEdit || controls?.toolCalling === false} onClick={() => void validateAgentToolCalling(x)}>Agent验证</button>}<button className="gw-icon-action is-danger" title="删除" aria-label={`删除模型 ${x.name}`} disabled={!canEdit} onClick={() => void deleteModels([x.id])}><Icon name="trash" size={15} /></button></div>
  const capabilityActions = (cli || (protocol === 'minimax' && x.capabilities.length > 1) || (protocol === 'qianwen' && x.capabilities.length > 0)) && <div className="gw-model-card-meta">{x.capabilities.map(({ operation }) => {
      const proof = x.validation[operation]?.status
      const label = operationLabels[operation] ?? operation
      const state = proof === 'verified' ? '已验证' : proof === 'failed' || proof === 'unsupported' ? '验证失败' : proof === 'validating' ? '验证中' : '待验证'
      return <button key={operation} className="btn-ghost small" disabled={!canEdit} title={x.validation[operation]?.message}
        aria-label={`验证 ${x.name} ${label}`} onClick={() => void validateModel(x, operation)}>{label} · {state}</button>
    })}</div>
  return (
    <article className="gw-provider-model" key={x.id}>
      <div className="gw-model-row">
        <span className="gw-input" title={x.modelId}>{x.modelId}</span>
        <span className="gw-input" title={x.name}>{x.name}</span>
        <span className="gw-input">{protocol === 'qianwen' ? '音频' : categories.find((item) => item.value === categoryOf(x))?.label}</span>
        <button className="gw-icon-action" title="编辑" aria-label={`编辑模型 ${x.name}`} disabled={!canEdit} onClick={() => editModel(x)}><Icon name="edit" size={15} /></button>
      </div>
      <div className="gw-provider-model-actions">
        {protocol !== 'qianwen' && <span className={`gw-status gw-status-${status}`}>{status === 'verified' ? '已验证' : status === 'failed' ? '验证失败' : '待验证'}</span>}
        {capabilityActions}
        {actions}
      </div>
      {checkButtons}
    </article>
  )
})}{!connectionModels.length && !modelFormOpen && <div className="gw-empty big">暂无模型</div>}</div></section>}
      <div className="gw-foot">
        {protocol !== 'qianwen' && <button className="btn-ghost" disabled={!canEdit} onClick={() => void discover()}>{cli ? '查看支持清单' : '拉取可用模型'}</button>}
        {cli && <button className="btn-ghost" disabled={!canEdit} onClick={() => void probeCli()}>检测本机 CLI</button>}
        <div className="gw-foot-right">
          <button className="btn-ghost danger-text gw-delete-provider" disabled={!canEdit} onClick={() => void deleteConnection()}>删除供应商</button>
          <button className="btn-primary" disabled={!canEdit} onClick={() => void saveConnection()}>保存</button>
        </div>
      </div></>}</main>
  )
}
