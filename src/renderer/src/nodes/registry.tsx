/* eslint-disable react-refresh/only-export-components -- 这是纯节点注册表，不导出 React 组件。 */
// NodeType 注册表（扩展点①，见《技术框架与规范》§5.1）
// 新增节点类型 = 写一份 Spec 并 register，核心零改动
import type {
  ActiveNodeTypeId,
  NodeExecutionMode,
  NodeTypeId,
  PortDecl,
  PortType
} from '@shared/types'
import { ACTIVE_NODE_TYPE_IDS } from '@shared/types'
import { nodeSchemaRegistered } from '@shared/node-schemas'
import { portCompatible } from '@shared/port-compatibility'
export { portCompatible }
import { NODE_CATEGORY_IDS, type NodeCategoryId } from '@shared/palette-preferences'
import { DISTRIBUTION_EDITION, DISTRIBUTION_HIDDEN_NODE_TYPES } from '@shared/edition'
import type { NodeExecutor } from '../engine/executor-types'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { NODE_UI, STORYBOARD_UI } from '../canvas/node-ui-tokens'
import type { IconName } from '../components/Icon'
import type { RawNodeOutputs } from './nodeValues'

/** 节点分类，用于创建菜单的二级筛选。顺序即 Tab 顺序。 */
export const NODE_CATEGORIES = [
  { id: 'input', label: '素材输入' },
  { id: 'image', label: '图像处理' },
  { id: 'video', label: '视频处理' },
  { id: 'audio', label: '音频语音' },
  { id: 'ai', label: 'AI 智能体' },
  { id: 'data', label: '数据与代码' }
] as const satisfies ReadonlyArray<{ id: NodeCategoryId; label: string }>

export { NODE_CATEGORY_IDS, type NodeCategoryId }

/**
 * 节点身份色唯一来源，分配表见 docs/NODE_COLOR_SPEC.md（v1.4，2026-11-02）。
 * 六族色相带：输入玫红、图片绿、视频蓝、声音紫、AI 青蓝、数据橙；
 * 颜色绑定稳定节点 ID，族内用色相偏移 + 明度/色度阶梯区分同类功能。
 */
export const NODE_ACCENTS = {
  text: '#F9A8D4',
  image: '#4ADE80',
  'image-crop': '#ABE9CC',
  'image-split': '#9EEB50',
  'image-gen': '#2FAE46',
  'image-edit': '#1DBFA1',
  website: '#FB637E',
  video: '#60A5FA',
  'video-asset': '#A8D6FF',
  'video-frame': '#6CC9FF',
  'video-clip': '#5583FE',
  'video-audio': '#7788C9',
  'video-depth': '#8491E2',
  'video-clay': '#D1DAF6',
  timeline: '#239AD3',
  audio: '#E7CBFA',
  'sound-adjust': '#AEA0F4',
  'silence-trim': '#B455D6',
  'asr-subtitle': '#E26EE5',
  'vocal-separate': '#B17DB5',
  speech: '#C084FC',
  tts: '#9269E4',
  'voice-design': '#DDA7EA',
  file: '#EA7AAE',
  chat: '#A9E4E6',
  'ai-process': '#009D8E',
  processor: '#C97152',
  json: '#FF9C58',
  structured: '#FACF9E',
  code: '#C26E12',
  storyboard: '#A4B2E2',
  iterate: '#D99C00',
  script: '#CC6526',
  group: '#9E765F',
  compose: '#CD8E5E',
  agent: '#59D4CD',
  'state-machine': '#49D2EA',
  'ai-review': '#00AEBD',
  'human-task': '#E0A458',
  composite: '#7C9CFF'
} satisfies Record<Exclude<NodeTypeId, 'director'>, string>

/** 图标前景按主题统一加深；卡片强调色、端口和数据类型色仍使用原身份色。 */
export function nodeIconColor(color: string): string {
  return `color-mix(in srgb, ${color} var(--node-identity-strength, 100%), #17232d)`
}

export interface PreviewPayload {
  kind: 'image' | 'video' | 'audio'
  url: string
  title: string
}

export interface NodeBodyProps {
  /** Current canvas projection, including edge and dependency freshness. */
  currentOutputs?: import('@shared/engine/values').RawNodeOutputs
  shape: NodeCardShape
  openPreview: (p: PreviewPayload) => void
  /** 已由画布计算的阻断提示；节点不得自行重复计算运行准入。 */
  blockedInput?: { reason?: string; label: string }
}

/** 节点自有设置面板。用于复杂配置，不让 NodeContractPanel 按节点类型写分支。 */
export interface NodeSettingsProps {
  shape: NodeCardShape
  editor: import('tldraw').Editor
  projectId: string
}

export interface NodeTypeSpec {
  type: NodeTypeId
  /** 输入输出契约版本。端口 ID、类型、必填性或 Schema 破坏性变化时必须递增。 */
  contractVersion: number
  label: string
  icon: IconName
  color: string
  defaultSize: { w: number; h: number }
  /**
   * 尺寸策略。缺省 `standard`：默认 340×300（呈现规范 §22），手动缩放高度夹在 UI 规范档位内，
   * 宽高异常时会被旧尺寸迁移重置。
   * `content`：默认尺寸由节点自己的令牌声明，宽高随内容自适应增长（分镜板）。
   * `free`：默认尺寸由节点自己的令牌声明，宽高完全由用户控制，不参与内容自适应
   * （时间线）。后两种都不进入旧尺寸迁移，也禁止再往 NodeCardShape /
   * NodeCardView 里加按类型判断的白名单。
   */
  sizePolicy?: 'standard' | 'content' | 'free'
  /** Only for creation; loading/importing existing nodes must retain their saved config. */
  initialConfig?: string
  /** 节点的业务职责；在选中节点的右侧 I/O 面板中常驻呈现。 */
  description: string
  /** 创建菜单二级筛选分类。 */
  category: NodeCategoryId
  /** 是否出现在新增节点入口；退役节点保留执行与数据兼容，但不允许再新建。 */
  creatable?: boolean
  /** 输入/输出端口声明，连线类型校验与端口圆点渲染的依据 */
  ports: { in: PortDecl[]; out: PortDecl[] }
  /**
   * 已持久化状态到端口数据的投影。每个有输出端口的节点都必须提供，避免由中央
   * switch 猜测节点类型；执行器只负责产生状态，投影只负责暴露已声明的输出。
   */
  projectOutputs?: (shape: NodeCardShape) => RawNodeOutputs
  /**
   * 输出真值来自哪里，决定「上一次运行没成功」时下游还能不能读到输出：
   * - `run`（缺省）：输出只是最近一次成功运行的产物。运行失败或被跳过时不得向下游暴露，
   *   否则上游卡片上留着旧产物、下游却按它继续算，等于把旧结果伪装成新结果。
   * - `document`：props 本身就是真值（文本节点的正文、资产节点的 mediaPath），
   *   用户改完即生效，不需要先跑一次；这类节点的运行只做校验与审计。
   * 只有 projectOutputs 完全不读 meta.nodeResult / meta.nodeExtra 的节点才能声明 document。
   */
  outputSource?: 'run' | 'document'
  /**
   * 仅用于具备已完成历史交付的运行型节点。失败/执行中也可以读取已确认快照或
   * 最近一次已完成回复，但不得把草稿或流式半成品当新结果，且仍必须经过付费重跑确认。
   */
  projectsCommittedHistory?: boolean
  /** 节点运行方式；默认 auto。 */
  executionMode?: NodeExecutionMode
  /** Staged capabilities must expose an honest blocked state before production execution is available. */
  executionDisabledReason?: string
  /**
   * 可选：根据节点实例配置动态解析端口。如果提供，优先于静态 ports 使用。
   * 用于代码节点等需要用户自定义输入端口的场景。
   * 静态 ports 仍用于注册校验和契约快照测试。
   */
  resolvePorts?: (shape: NodeCardShape) => { in: PortDecl[]; out: PortDecl[] }
  /**
   * 节点自注册执行器（契约规范 P3）。运行器按 nodeType 取出并调用 execute；
   * 新增普通节点只需在此注入自己的执行器，无需修改核心运行器。
   * 未声明执行器的节点在全局运行时会被标记为「未实现」并跳过，但不影响注册。
   */
  executor?: NodeExecutor
  /** 可选的节点专属设置界面；缺省时右侧面板仅展示安全的配置预览。 */
  SettingsPanel?: React.ComponentType<NodeSettingsProps>
  Body: React.ComponentType<NodeBodyProps>
}

/**
 * 所有可创建节点的初始画布尺寸。节点内部可以呈现不同内容，但初始占位必须一致；
 * 复杂配置放入右侧详情面板，不能以更大的默认卡片破坏画布节奏。
 * 真值来源是 NODE_UI Token（呈现规范 v1.0 §22），NodeCardShape 同源引用。
 */
export const STANDARD_NODE_SIZE = { w: NODE_UI.width, h: NODE_UI.height.default } as const

// 端口类型色只用于拖线兼容提示；静止端口沿用节点主色，连接后的输入点继承来源节点色。
export const PORT_COLORS: Record<PortType, string> = {
  text: '#38bdf8',
  markdown: '#7dd3fc',
  json: '#fbbf24',
  iteration: '#f97316',
  camera: '#f59e0b',
  image: '#4ade80',
  video: '#22d3ee',
  audio: '#60a5fa',
  file: '#94a3b8',
  any: '#c084fc'
}

/**
 * 端口类型的中文名。端口 tooltip 与拖线时的可连接标签都用它，
 * 避免用户看到 `源视频 · video` 这类中英混排、需要自己猜的类型串。
 */
export const PORT_TYPE_LABELS: Record<PortType, string> = {
  text: '文本',
  markdown: 'Markdown',
  json: 'JSON',
  iteration: '循环项',
  camera: '摄像机',
  image: '图片',
  video: '视频',
  audio: '音频',
  file: '文件',
  any: '任意'
}


/** 旧版本曾把画布坐标误当成缩略图单位，历史快照中会出现几千像素宽的节点。 */
const LEGACY_DEFAULT_SIZES: Partial<Record<NodeTypeId, { w: number; h: number }>> = {
  text: { w: 520, h: 300 },
  image: { w: 2880, h: 480 },
  'image-gen': { w: 340, h: 240 },
  video: { w: 2880, h: 480 },
  audio: { w: 2520, h: 240 },
  chat: { w: 2520, h: 340 },
  script: { w: 3240, h: 640 },
  processor: { w: 2520, h: 260 },
  json: { w: 2520, h: 400 },
  code: { w: 2880, h: 440 },
  storyboard: { w: 3420, h: 640 }
}

// 本轮规范化前曾发布过一组宽度不一致的尺寸；只匹配这些默认值，避免覆盖用户手动调整。
const PRE_STANDARD_DEFAULT_SIZES: Partial<Record<NodeTypeId, { w: number; h: number }>> = {
  text: { w: 320, h: 190 },
  image: { w: 320, h: 240 },
  'image-gen': { w: 340, h: 240 },
  video: { w: 320, h: 240 },
  audio: { w: 320, h: 180 },
  chat: { w: 320, h: 210 },
  script: { w: 400, h: 320 },
  processor: { w: 360, h: 210 },
  code: { w: 360, h: 260 },
  storyboard: { w: 420, h: 320 }
}

// 统一 340 × 260 规范之前已创建的默认卡片。仅列出曾作为默认值发布过的尺寸，
// 不会覆盖用户手动拉伸后的节点。
const PRIOR_UNIFIED_SIZES: Partial<Record<NodeTypeId, { w: number; h: number }>> = {
  text: { w: 340, h: 200 },
  image: { w: 340, h: 240 },
  video: { w: 340, h: 240 },
  audio: { w: 340, h: 190 },
  chat: { w: 340, h: 220 },
  script: { w: 340, h: 300 },
  processor: { w: 340, h: 210 },
  json: { w: 340, h: 230 },
  code: { w: 340, h: 260 },
  storyboard: { w: 340, h: 300 }
}

/** 历史兼容保护值（呈现规范 §3.2）：仅作为旧项目异常尺寸迁移阈值使用（legacyGuard=1200）；
 *  内容自适应高度已改为固定档位（见 node-ui-tokens 的 resolveNodeHeight，自动增长封顶 480），
 *  不再以此值作为产品设计层的自动高度标准。 */
export const MAX_AUTO_NODE_HEIGHT = NODE_UI.height.legacyGuard

export function needsNodeSizeMigration(type: string, w: number, h: number): boolean {
  if (type === 'storyboard') return false
  // content/free 尺寸节点（分镜板、时间线）允许任意宽高，不能被当作历史异常尺寸重置。
  const policy = getNodeType(type)?.sizePolicy
  if (policy === 'free' || policy === 'content') return false
  const legacy = LEGACY_DEFAULT_SIZES[type as NodeTypeId]
  if (legacy && w === legacy.w && h === legacy.h) return true
  const preStandard = PRE_STANDARD_DEFAULT_SIZES[type as NodeTypeId]
  if (preStandard && w === preStandard.w && h === preStandard.h) return true
  const priorUnified = PRIOR_UNIFIED_SIZES[type as NodeTypeId]
  if (priorUnified && w === priorUnified.w && h === priorUnified.h) return true
  // 保守处理：只自动修正明显异常的尺寸，避免覆盖用户合理的手动调整。
  // h 阈值必须高于 fitHeight 的自动扩展上限（MAX_AUTO_NODE_HEIGHT），否则
  // 内容自适应拉高过的节点（如拆分 9/16 格的图片节点）会在重开项目时被误重置。
  return w > 900 || h > MAX_AUTO_NODE_HEIGHT + 100
}

/** 轨道线的旧默认高度：210（两轨时代）、230（两轨 + 引用条时代）。 */
export const LEGACY_TIMELINE_HEIGHTS = [210, 230, 255, 286] as const

/**
 * 将历史默认高度迁移到当前三轨默认高度。
 * 用户手动调过的高度保持不动。
 */
export function needsTimelineHeightMigration(type: string, h: number): boolean {
  return type === 'timeline' && (LEGACY_TIMELINE_HEIGHTS as readonly number[]).includes(h)
}

/** 同侧端口在卡片上的纵向落点（px，相对卡片顶部） */
export function portOffsets(count: number, cardH: number): number[] {
  if (count <= 0) return []
  // 首尾也留出相同间隔：n 个连接点把节点高度分成 n + 1 份。
  // 因此 1 个居中，2 个位于 1/3、2/3，3 个位于 1/4、1/2、3/4。
  if (count === 1) return [cardH / 2]
  return Array.from({ length: count }, (_, i) => (cardH * (i + 1)) / (count + 1))
}

const registry = new Map<NodeTypeId, NodeTypeSpec>()

/**
 * 新节点的硬性质量门。规则的完整解释、兼容策略和迁移流程见 /NODE_CONTRACT_SPEC.md。
 * 这里故意在注册阶段直接抛错：不完整的节点不能进入创建菜单，更不能留到运行时猜测。
 */
// The complete board document and the executable first-frame list have distinct, fixed JSON schemas.
function isStoryboardOutputPair(spec: NodeTypeSpec, ports: NodeTypeSpec['ports']): boolean {
  if (spec.type !== 'storyboard') return false
  const json = ports.out.filter(p => p.type === 'json')
  return json.length === 2 &&
    json.some(p => p.id === 'out-json' && p.schema?.id === 'storyboard.shots' && p.schema.version === 1) &&
    json.some(p => p.id === 'out-items' && p.schema?.id === 'list.items' && p.schema.version === 1)
}

// A timecoded subtitle document and an ordered list of video assets serve distinct tasks.
function isTimelineInputPair(spec: NodeTypeSpec, ports: NodeTypeSpec['ports']): boolean {
  if (spec.type !== 'timeline') return false
  const json = ports.in.filter(p => p.type === 'json')
  return json.length === 2 &&
    json.some(p => p.id === 'in-subtitle' && p.schema?.id === 'voice.subtitle' && p.schema.version === 1) &&
    json.some(p => p.id === 'in-items' && p.schema?.id === 'list.items' && p.schema.version === 1)
}

function portValidationErrors(
  ports: NodeTypeSpec['ports'],
  options: { allowRepeatedNamedInputs?: boolean; allowRepeatedNamedOutputs?: boolean; storyboardOutputPair?: boolean; timelineInputPair?: boolean } = {}
): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const inputTypes = new Set<PortType>()
  const outputTypes = new Set<PortType>()
  for (const [direction, items] of [
    ['in', ports.in],
    ['out', ports.out]
  ] as const) {
    for (const current of items) {
      if (current.dir !== direction) errors.push(`${current.id} 的 dir 与所在分组不一致`)
      if (!new RegExp(`^${direction}-[a-z0-9]+(?:-[a-z0-9]+)*$`).test(current.id)) {
        errors.push(`${current.id} 必须使用 ${direction}- 开头的 kebab-case 稳定 ID`)
      }
      if (ids.has(current.id)) errors.push(`端口 ID 重复：${current.id}`)
      ids.add(current.id)
      if (direction === 'in') {
        if (inputTypes.has(current.type) && !options.allowRepeatedNamedInputs && !(options.timelineInputPair && current.type === 'json')) {
          errors.push(
            `输入端口类型重复：${current.type}。同类素材应使用一个 many 端口或一个集合输入。`
          )
        }
        inputTypes.add(current.type)
      }
      if (direction === 'out') {
        if (outputTypes.has(current.type) && !options.allowRepeatedNamedOutputs && !(options.storyboardOutputPair && current.type === 'json')) {
          errors.push(
            `输出端口类型重复：${current.type}。同类结果应使用一个 many 端口、集合 JSON，或独立资产节点承载。`
          )
        }
        outputTypes.add(current.type)
      }
      if (!current.name.trim()) errors.push(`${current.id} 缺少用户可见名称`)
      if (!current.description.trim()) errors.push(`${current.id} 缺少业务说明`)
      if (typeof current.required !== 'boolean')
        errors.push(`${current.id} 的 required 必须是布尔值`)
      if (current.cardinality !== 'one' && current.cardinality !== 'many') {
        errors.push(`${current.id} 的 cardinality 必须是 one 或 many`)
      }
      if ((current.type === 'json' || current.type === 'camera') && !current.schema) {
        errors.push(`${current.id} 是 ${current.type} 端口，必须声明 schema`)
      }
      if (current.type !== 'json' && current.type !== 'camera' && current.schema) {
        errors.push(`${current.id} 不是 JSON/camera 端口，不应声明 schema`)
      }
      if (
        current.schema &&
        (!current.schema.id.trim() ||
          !Number.isInteger(current.schema.version) ||
          current.schema.version < 1)
      ) {
        errors.push(`${current.id} 的 schema id/version 无效`)
      }
      if (current.schema && !nodeSchemaRegistered(current.schema)) {
        errors.push(
          `${current.id} 引用了未注册的 Schema：${current.schema.id}@${current.schema.version}`
        )
      }
    }
  }
  return errors
}

function validateNodeTypeSpec(spec: NodeTypeSpec): void {
  const errors: string[] = []
  if (!Number.isInteger(spec.contractVersion) || spec.contractVersion < 1) {
    errors.push('contractVersion 必须是大于等于 1 的整数')
  }
  if (!spec.label.trim()) errors.push('label 不能为空')
  if (!spec.description.trim()) errors.push('description 不能为空')
  if (!NODE_CATEGORIES.some((c) => c.id === spec.category)) {
    errors.push('category 必须是已注册的分类之一')
  }
  if (
    spec.executionMode !== undefined &&
    spec.executionMode !== 'auto' &&
    spec.executionMode !== 'manual-publish' &&
    spec.executionMode !== 'display-only'
  ) {
    errors.push('executionMode 必须是 auto、manual-publish 或 display-only')
  }
  if (spec.ports.out.length > 0 && !spec.projectOutputs) {
    errors.push('存在输出端口时必须声明 projectOutputs')
  }
  if (spec.creatable !== false && !ACTIVE_NODE_TYPE_IDS.includes(spec.type as ActiveNodeTypeId)) {
    errors.push('可创建节点必须声明为 ActiveNodeTypeId')
  }
  if (spec.creatable !== false && !spec.executor) {
    errors.push('可创建节点必须声明 executor')
  }
  if (
    !Number.isFinite(spec.defaultSize.w) ||
    !Number.isFinite(spec.defaultSize.h) ||
    spec.defaultSize.w <= 0 ||
    spec.defaultSize.h <= 0
  ) {
    errors.push('defaultSize 必须是大于 0 的有效数字')
  }
  if (
    spec.sizePolicy !== undefined &&
    spec.sizePolicy !== 'standard' &&
    spec.sizePolicy !== 'content' &&
    spec.sizePolicy !== 'free'
  ) {
    errors.push("sizePolicy 必须是 'standard'、'content' 或 'free'")
  }
  // 统一尺寸规范只约束 standard 节点；content/free 节点在各自令牌里声明默认尺寸
  // （storyboard 走 STORYBOARD_UI，timeline 走 TIMELINE_UI）。
  if (spec.creatable !== false && (spec.sizePolicy ?? 'standard') === 'standard') {
    const standard =
      spec.type === 'storyboard'
        ? { w: STORYBOARD_UI.width, h: STORYBOARD_UI.height }
        : { w: STANDARD_NODE_SIZE.w, h: STANDARD_NODE_SIZE.h }
    if (spec.defaultSize.w !== standard.w || spec.defaultSize.h !== standard.h) {
      errors.push(`可创建节点的 defaultSize 必须为 ${standard.w} × ${standard.h}`)
    }
  }

  errors.push(...portValidationErrors(spec.ports, { storyboardOutputPair: isStoryboardOutputPair(spec, spec.ports), timelineInputPair: isTimelineInputPair(spec, spec.ports) }))

  if (errors.length > 0) {
    throw new Error(`节点契约不合法：${spec.type}\n- ${errors.join('\n- ')}`)
  }
}

export function registerNodeType(spec: NodeTypeSpec): void {
  validateNodeTypeSpec(spec)
  // 发行版裁剪（src/shared/edition.ts）：注册保留（外部接口/既有工程兼容），
  // 但不可创建——Dock、拖线菜单与新建项目选择器不再出现这些入口。
  if (DISTRIBUTION_EDITION && DISTRIBUTION_HIDDEN_NODE_TYPES.has(spec.type)) {
    registry.set(spec.type, { ...spec, creatable: false })
    return
  }
  registry.set(spec.type, spec)
}

/** 旧节点类型退役时显式移出注册表，开发热更新也不会继续残留在创建菜单。 */
export function unregisterNodeType(type: NodeTypeId): void {
  registry.delete(type)
}

export function getNodeType(type: string): NodeTypeSpec | undefined {
  return registry.get(type as NodeTypeId)
}

/** 解析节点的实际端口：如果有 resolvePorts 则动态解析，否则返回静态 ports。 */
export function getNodePorts(
  spec: NodeTypeSpec,
  shape: NodeCardShape
): { in: PortDecl[]; out: PortDecl[] } {
  const ports = spec.resolvePorts ? spec.resolvePorts(shape) : spec.ports
  // 代码节点允许用户声明具名函数输入/输出字段；组合能力（W3）的公开端口同样
  // 来自用户确认的稳定映射，允许多输出/多输入同类型（每个端口仍有独立稳定 ID）。
  // 相同类型只在这两处重复；其他节点继续遵守同类型单端口规则。
  const repeatedNamed = Boolean(
    spec.resolvePorts && (spec.type === 'code' || spec.type === 'composite')
  )
  const errors = portValidationErrors(ports, {
    allowRepeatedNamedInputs: repeatedNamed,
    storyboardOutputPair: isStoryboardOutputPair(spec, ports),
    timelineInputPair: isTimelineInputPair(spec, ports),
    allowRepeatedNamedOutputs: repeatedNamed
  })
  if (errors.length > 0) {
    throw new Error(`节点动态端口不合法：${spec.type}\n- ${errors.join('\n- ')}`)
  }
  return ports
}

export function allNodeTypes(): NodeTypeSpec[] {
  return Array.from(registry.values()).filter((spec) => spec.creatable !== false)
}

/** 可创建节点的单一真值；菜单、模板和合规检查均以此为准。 */
export function activeNodeTypes(): NodeTypeSpec[] {
  return allNodeTypes()
}

export function isActiveNodeType(type: string): type is ActiveNodeTypeId {
  return activeNodeTypes().some((spec) => spec.type === type)
}

export function mediaUrl(relPath: string): string {
  // 浏览器验收页把小型会话媒体序列化为 data URL，以便刷新后继续裁剪/拆分；
  // Electron 项目仍使用受限的 media:/// 协议，绝不把本地绝对路径暴露到页面。
  if (relPath.startsWith('blob:') || relPath.startsWith('data:')) return relPath
  return `media:///${relPath.split('/').map(encodeURIComponent).join('/')}`
}

/**
 * 2x Retina 缩略图地址（?w=128|680|1024）。
 * data:/blob: URL 或非媒体路径自动回退原地址；大图预览/导出/执行器始终使用 mediaUrl()。
 */
export function mediaThumbUrl(relPath: string, width: 128 | 680 | 1024): string {
  const base = mediaUrl(relPath)
  if (base.startsWith('blob:') || base.startsWith('data:')) return base
  return `${base}?w=${width}`
}
