// 核心数据模型（双进程共享单一事实源，见《技术框架与规范》§4）

import type { WorkspaceProfile } from '../workspace-profile'
import type { ProjectCreativeProfile } from '../project-creative'
import { DREAMINA_IMAGE_MODELS, DREAMINA_VIDEO_MODELS } from '../dreamina-models'
import { QIANWEN_WEB_VIDEO_MODELS } from '../qianwen-web-models'
import { VIDU_BASE_URL } from '../vidu-cli'
import { VIDU_IMAGE_MODELS, VIDU_VIDEO_MODELS } from '../vidu-models'

/**
 * 能在新画布中创建、维护并完整执行的节点类型。
 * 类型、注册表和契约测试必须引用这一份运行时清单，避免新节点已上线却漏出快照门禁。
 */
export const ACTIVE_NODE_TYPE_IDS = [
  'text',
  'image',
  'image-crop',
  'image-split',
  'image-gen',
  'image-edit',
  'website',
  'video',
  'video-asset',
  'video-frame',
  'video-clip',
  'video-depth',
  'video-clay',
  'timeline',
  'audio',
  'sound-adjust',
  'silence-trim',
  'asr-subtitle',
  'file',
  'speech',
  'tts',
  'voice-design',
  'chat',
  'processor',
  'code',
  'json',
  'structured',
  'storyboard',
  'ai-process',
  'iterate',
  'agent',
  'state-machine',
  'ai-review',
  'human-task'
] as const

export type ActiveNodeTypeId = (typeof ACTIVE_NODE_TYPE_IDS)[number]

/**
 * 仅由运行器物化、不能从节点面板新建的资产承载类型。
 *
 * `video-asset` 曾在此列（只能由视频节点产物生成）。用户 2026-09-18 拍板：
 * 视频必须像图片一样可以直接上传素材，因此它升级为可创建节点，本清单目前为空。
 */
export const INTERNAL_NODE_TYPE_IDS = ['composite'] as const
export type InternalNodeTypeId = (typeof INTERNAL_NODE_TYPE_IDS)[number]

/**
 * 已退役的内部类型。它们绝不能出现在新增节点入口；仍注册以读取历史项目。
 *
 * `video-audio`（截音频）2026-09-18 起退役：用户拍板与「截视频」合并为「视频截取」
 * 单节点（画面/音频两条输出由同一份起止时间驱动）。旧画布里的截音频节点继续按原契约
 * 执行，不会被改写。
 * `vocal-separate`（独立人声分离）2026-09-25 起退役：视频操作直接在同一次任务内产出人声；
 * 历史画布仍保留此类型以读取旧数据，但新流程不再创建独立节点。
 */
export const LEGACY_NODE_TYPE_IDS = [
  'director', // Opaque historical identifier only (no registered node, ports or executor).
  'script',
  'video-audio',
  'vocal-separate',
  'group',
  'compose'
] as const

export type LegacyNodeTypeId = (typeof LEGACY_NODE_TYPE_IDS)[number]

/** 内部图数据可引用的完整类型集合。 */
export type NodeTypeId = ActiveNodeTypeId | InternalNodeTypeId | LegacyNodeTypeId

/**
 * 节点之间允许传递的数据类型。文本与 Markdown 都以字符串传输，但保留语义类型；
 * JSON 是结构化值；媒体类型传递资产引用而不是把二进制塞进连线。
 *
 * 新增类型前必须同步更新：节点契约规范、兼容矩阵、执行器数据包和右侧契约面板。
 * 规范入口：/NODE_CONTRACT_SPEC.md
 */
/** 循环当前项的临时作用域通道；运行时按当前项内容注入 JSON 或类型化媒体值。 */
export type PortType =
  | 'text'
  | 'markdown'
  | 'json'
  | 'iteration'
  | 'camera'
  | 'image'
  | 'video'
  | 'audio'
  | 'file'
  | 'any'

export type PortCardinality = 'one' | 'many'

/**
 * 节点的运行方式。
 * auto：工作流可以直接调用执行器；manual-publish：节点拥有交互式工作区，只有用户
 * 明确“发布”后才产生新的下游数据；display-only：仅显示数据，不参与执行。
 */
export type NodeExecutionMode = 'auto' | 'manual-publish' | 'display-only'

/** JSON 端口的稳定结构标识。结构变化必须提升 version，不能静默修改旧版本。 */
export interface PortSchemaRef {
  id: string
  version: number
}

export type MediaKind = 'image' | 'video' | 'audio' | 'file'

export interface PortDecl {
  /** 同组输入端口合计必须恰好收到一个值。 */
  exclusiveGroup?: string
  /** 稳定机器 ID；发布后不可改名或复用，必须以 in- / out- 开头。 */
  id: string
  /** 用户可见名称，可以调整，不参与历史连线寻址。 */
  name: string
  dir: 'in' | 'out'
  type: PortType
  /** 输入：执行前必须存在；输出：成功执行后必须产生。 */
  required: boolean
  /** 输入端允许的一条/多条上游连线；与 JSON 值本身是否为数组无关。 */
  cardinality: PortCardinality
  /** 右侧契约面板展示的业务语义，禁止只写“输入/输出”。 */
  description: string
  /** JSON 端口必须提供结构引用；通用 JSON 使用 json.any。 */
  schema?: PortSchemaRef
}

export type NodeContent =
  | { kind: 'text'; text: string }
  | { kind: 'json'; data: unknown }
  | { kind: 'media'; mediaId: string }
  | { kind: 'chat'; messages: unknown[] }
  | { kind: 'empty' }

export type ExecStatus =
  'idle' | 'pending' | 'queued' | 'running' | 'success' | 'failed' | 'cancelled' | 'cached'

export interface ExecState {
  status: ExecStatus
  error?: { stage: string; reason: string; raw?: string }
  updatedAt?: number
}

export interface CanvasNode {
  id: string
  type: NodeTypeId
  /** 保存快照时使用的节点契约版本，供后续端口迁移判断。 */
  contractVersion: number
  title: string
  x: number
  y: number
  w: number
  h: number
  ports: PortDecl[]
  params: Record<string, unknown>
  content: NodeContent
  exec: ExecState
  meta: {
    source: 'upload' | 'generate' | 'derive' | 'input'
    createdAt: number
    taskId?: string
    derivedFrom?: string
    /** W3：composite 引用形态实例由宿主解析发布仓库后缓存的固定版本快照。 */
    compositeManifest?: unknown
  }
}

export interface CanvasEdge {
  id: string
  from: { nodeId: string; portId: string }
  to: { nodeId: string; portId: string }
  /** 批量连线时的接入顺序（1 起）：多值端口按它决定 图N/输入序 */
  connectOrder?: number
}

export interface GroupDecl {
  id: string
  name: string
  nodeIds: string[]
  kind: 'plain' | 'storyboard' | 'generator'
}

export interface ProjectMeta {
  lastOperatedAt?: number
  id: string
  name: string
  createdAt: number
  updatedAt: number
  coverMediaId?: string
  graphVersion: number
}

// project.json 结构。tldrawSnapshot 保存画布原始状态（含视口）；
// nodes/edges 是我们自己的图数据，M2 节点系统起开始填充。
export interface ProjectFile {
  version: 1
  meta: ProjectMeta
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  groups: GroupDecl[]
  tldrawSnapshot?: unknown
  /** Optional for backwards compatibility with existing project files. */
  workspaceProfile?: WorkspaceProfile
  /** 项目创作档案（项目说明书 + 视觉参考锚点）；旧项目缺省按空白档案解释。 */
  creativeProfile?: ProjectCreativeProfile
}

export interface MediaAsset {
  /** Transient gateway hint: retrieval of a prior job has no trustworthy new generation time. */
  generationRecovered?: boolean
  id: string
  kind: MediaKind
  mime: string
  path: string
  sizeBytes: number
  width?: number
  height?: number
  durationSec?: number
  thumbPath?: string
  createdAt: number
  /** 原始文件名（不含扩展名），节点标题用 */
  name?: string
  /** 文本类小文件（txt/md/json）的正文内容，建文本节点时直接填充 */
  textContent?: string
}

export interface MediaImportError {
  path: string
  reason: string
}

export interface MediaImportResult {
  assets: MediaAsset[]
  errors: MediaImportError[]
}

export interface AsyncTask {
  id: string
  providerId: string
  modelId: string
  nodeId: string
  projectId: string
  kind: 'image' | 'video' | 'audio' | 'chat'
  status: 'pending' | 'submitted' | 'running' | 'success' | 'failed' | 'cancelled'
  input: unknown
  output?: { mediaId?: string; text?: string }
  error?: string
  attempts: number
  createdAt: number
  updatedAt: number
}

// ── M4 模型网关（见《M4-模型网关-开源方案调研》）──

export type ModelModality = 'text' | 'image' | 'video' | 'audio'

export interface ChatInputReference {
  nodeId: string
  portId: string
  runId: string
  assetId?: string
  versionId?: string
  contentHash: string
}

export interface ChatMessage {
  /** 上游引用只记来源和指纹；正文只保存用户原话，避免多轮叠加。 */
  inputRefs?: ChatInputReference[]
  /** 工具活动的公开摘要，不保存参数、返回体或凭据。 */
  agentSteps?: Array<{ name: string; status: 'running' | 'done' | 'failed' }>
  /** 旧会话无此标记，兼容为已完成。 */
  completion?: 'streaming' | 'complete'
  role: 'system' | 'user' | 'assistant'
  content: string
  /** 模型明确返回的推理文本；不生成、不推测，仅用于折叠展示。 */
  reasoning?: string
  /** 显式生图入口；保持正文为可编辑文本，重生成仍走同一种能力。 */
  intent?: 'image'
  images?: ChatImageAttachment[]
}

export interface ChatImageAttachment {
  mediaId: string
  mediaPath: string
  name: string
  mime: string
}

export interface GatewayModelInfo {
  /** 发给 API 的模型 ID */
  id: string
  /** UI 显示名（缺省用 id） */
  name?: string
  modality: ModelModality
  /** 已验证且允许节点调用的精确操作；旧供应商记录缺省时保持兼容。 */
  operations?: string[]
  contextLimit?: number
  outputLimit?: number
  imageInput?: boolean
  audioInput?: boolean
  reasoningEfforts?: import('@free-creation/model-contracts').ReasoningEffort[]
  toolCalling?: boolean
  chatSettings?: import('@free-creation/model-contracts').ChatModelSettings
}

export type ProviderSpecId =
  | 'image-relay-999'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'glm'
  | 'doubao'
  | 'relay'
  | 'minimax'
  | 'qianwen'
  | 'seedance'
  | 'volc-speech'
  | 'toapis'
  | 'openrouter'
  | 'dreamina'
  | 'qianwen-web'
  | 'vidu'
  | 'custom-http'

export interface ProviderConfig {
  /** Exact, verified migrated connection only. Never match accounts by model name. */
  legacyProviderId?: string
  /** Main-only OAuth identity binding; never project to a renderer, export or log. */
  dreaminaAccountFingerprint?: string
  /** Main-only catalog headers. Never expose them in ProviderSummary. */
  headers?: Record<string, string>
  /** Main-only declarative mapping for `custom-http@1`; never projected to summaries/logs. */
  customHttp?: import('../custom-http').CustomHttpDeclaration
  id: string
  name: string
  specId: ProviderSpecId
  baseURL: string
  apiKey: string
  models: GatewayModelInfo[]
  createdAt: number
}

/**
 * 可安全发送给渲染进程的供应商信息。API Key 只能停留在主进程的 ProviderConfig 中；
 * UI 仅需知道密钥是否已配置，以及一段用于辨认的脱敏预览（首尾各 5 位）。
 */
export interface ProviderSummary {
  legacyProviderId?: string
  id: string
  name: string
  specId: ProviderSpecId
  baseURL: string
  models: GatewayModelInfo[]
  catalogManaged?: boolean
  createdAt: number
  hasApiKey: boolean
  /** 脱敏预览，如 `sk-ab…wxyz1`；仅用于设置面板展示，禁止用于请求/日志/导出。 */
  apiKeyPreview?: string
}

/** 供应商模板：新增供应商时的预设（渲染端设置面板与主进程驱动映射共用） */
export interface ProviderSpec {
  id: ProviderSpecId
  label: string
  desc: string
  baseURL: string
  /** 该模板主要服务的模态，仅作面板提示 */
  modality: ModelModality
  suggestions: string[]
}

export const PROVIDER_SPECS: ProviderSpec[] = [
  {
    id: 'relay',
    label: '中转站 / 自定义',
    desc: 'OpenAI 兼容端点（BaseURL + Key + Model），常用于 GPT 系列文本与生图',
    baseURL: '',
    modality: 'image',
    suggestions: ['gpt-image-2', 'gpt-5.2']
  },
  {
    id: 'toapis',
    label: 'ToAPIS',
    desc: 'ToAPIS 生图（gpt-image-2 异步任务端点；大陆可用 toapis.cn）',
    baseURL: 'https://toapis.com/v1',
    modality: 'image',
    suggestions: ['gpt-image-2']
  },
  {
    id: 'dreamina',
    label: '即梦（本机 CLI）',
    desc: '即梦 Dreamina 本机 CLI 通道：只需安装并登录，不走 Base URL / API Key，按会员额度计费',
    baseURL: '',
    modality: 'image',
    // 预置清单直接引用白名单，避免"预置"与"能力表"两处各写一份而漂移。
    suggestions: [...DREAMINA_IMAGE_MODELS, ...DREAMINA_VIDEO_MODELS]
  },
  {
    id: 'qianwen-web',
    label: '千问创作（网页额度）',
    desc: '千问创作网页登录态与积分额度：7 个视频模型，支持多参考（@ 图片/音频/视频）与首尾帧，不走 Base URL / API Key',
    baseURL: '',
    modality: 'video',
    suggestions: [...QIANWEN_WEB_VIDEO_MODELS]
  },
  {
    id: 'vidu',
    label: 'Vidu（本机 CLI）',
    desc: 'Vidu 本机 CLI 通道：生图、多参考与首尾帧视频；需要 Vidu Token，具体能力以所选模型为准',
    baseURL: VIDU_BASE_URL,
    modality: 'video',
    suggestions: [...VIDU_VIDEO_MODELS, ...VIDU_IMAGE_MODELS]
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    desc: 'OpenRouter 中转站，生图走 chat-completions 多模态端点',
    baseURL: 'https://openrouter.ai/api/v1',
    modality: 'image',
    suggestions: ['google/gemini-2.5-flash-image']
  },
  {
    id: 'openai',
    label: 'OpenAI 官方',
    desc: 'ChatGPT 官方 API（文本、gpt-image 系列生图与 TTS 配音）',
    baseURL: 'https://api.openai.com/v1',
    modality: 'text',
    suggestions: ['gpt-5.2', 'gpt-image-1', 'gpt-4o-mini-tts']
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    desc: '深度求索官方 API',
    baseURL: 'https://api.deepseek.com',
    modality: 'text',
    suggestions: ['deepseek-chat', 'deepseek-reasoner']
  },
  {
    id: 'qwen',
    label: '通义千问',
    desc: '阿里云百炼 DashScope（OpenAI 兼容模式）',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modality: 'text',
    suggestions: ['qwen-max', 'qwen-plus']
  },
  {
    id: 'kimi',
    label: 'Kimi',
    desc: '月之暗面官方 API',
    baseURL: 'https://api.moonshot.cn/v1',
    modality: 'text',
    suggestions: ['kimi-k2-turbo-preview']
  },
  {
    id: 'glm',
    label: '智谱 GLM',
    desc: '智谱开放平台（OpenAI 兼容）',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    modality: 'text',
    suggestions: ['glm-4.6']
  },
  {
    id: 'doubao',
    label: '豆包（方舟）',
    desc: '火山方舟 OpenAI 兼容端点，模型 ID 用接入点或方舟模型 ID',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    modality: 'text',
    suggestions: []
  },
  {
    id: 'minimax',
    label: 'MiniMax（海螺）',
    desc: 'MiniMax H3 / H3-Max 视频及 Speech 语音服务',
    baseURL: 'https://api.minimaxi.com',
    modality: 'video',
    // speech-2.8-hd 是配音节点的默认 modelId：预设里没有它，按模板建好供应商后
    // 只能选到 turbo 档，要用 HD 得回设置面板手动加一行。
    suggestions: [
      'MiniMax-H3',
      'MiniMax-H3-Max',
      'speech-2.8-hd',
      'speech-2.8-turbo',
      'speech-2.6-hd',
      'speech-2.6-turbo',
      'speech-02-hd',
      'speech-02-turbo',
      'speech-01-hd',
      'speech-01-turbo'
    ]
  },
  {
    id: 'seedance',
    label: 'Seedance（火山方舟）',
    desc: '字节 Seedance 视频生成（方舟账户需余额>200元），模型 ID 带日期版本号',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    modality: 'video',
    suggestions: [
      'doubao-seedance-2-6-261215',
      'doubao-seedance-2-5-260628',
      'doubao-seedance-2-5-flash-261115',
      'doubao-seedance-2-5-260901',
      'doubao-seedance-2-0-260128',
      'doubao-seedance-2-0-fast-260128',
      'doubao-seedance-2-0-mini-260128'
    ]
  },
  {
    // 火山引擎语音合成 1.0：不走 OpenAI 兼容 /audio/speech，
    // 而是 POST /api/v3/tts/create 并返回 Base64 音频与可选字幕时间轴。
    id: 'volc-speech',
    label: '火山引擎语音合成',
    desc: '1.0 使用 OpenSpeech。1.5 另建火山连接，地址 https://ark.cn-beijing.volces.com/api/v3，使用独立方舟密钥。',
    baseURL: 'https://openspeech.bytedance.com',
    modality: 'audio',
    suggestions: ['seed-audio-1.0', 'doubao-seed-audio-1-5-261128']
  },
  {
    id: 'qianwen',
    label: '千问 AI 平台（语音）',
    desc: '千问非实时语音合成、音色设计与音色复刻。默认华北 2（北京）地域地址；新加坡地域不支持音色设计。',
    baseURL: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1',
    modality: 'audio',
    suggestions: [
      'qwen-audio-4-tts',
      'qwen-audio-3.1-tts-plus',
      'qwen-audio-3.1-tts-flash',
      'qwen-audio-3.0-tts-plus',
      'qwen-audio-3.0-tts-flash'
    ]
  }
]

export interface VideoGenParams {
  /** Explicit paid intent (reference mode only); never infer it from a prompt. */
  sourceOperation?: 'edit' | 'extend'
  ratio?: string
  duration?: number
  resolution?: string
  /** Seedance 2.0 生成与画面同步的音频；其他模型由适配器忽略或明确拒绝。 */
  generateAudio?: boolean
  /** 支持时传给供应商的随机种子，-1 表示由供应商随机。 */
  seed?: number
  /** 支持时要求供应商保留水印。 */
  watermark?: boolean
}

/**
 * 图片素材始终通过一个 many 图片端口连接；此字段定义连接后的协议语义，
 * 防止把首尾帧和多模态参考混成同一请求。
 */
export type VideoGenerationMode = 'text' | 'first-frame' | 'first-last-frame' | 'reference'

/** 视频任务对渲染端的投影（tasks 表 kind='video' 行） */
export interface VideoTaskInfo {
  id: string
  projectId: string
  nodeId: string
  providerId: string
  modelId: string
  status: 'submitted' | 'running' | 'unknown' | 'success' | 'failed' | 'cancelled'
  mediaId?: string
  mediaPath?: string
  error?: string
  createdAt: number
  updatedAt: number
}
