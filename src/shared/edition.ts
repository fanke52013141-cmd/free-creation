/**
 * 发行版构建开关。
 *
 * `CANVAS_DISTRIBUTION=1 npm run build` 时 electron-vite 注入 `__CANVAS_DISTRIBUTION__=true`：
 * - 主进程跳过授权门禁与设备密钥库（API Key 走系统安全存储，导入即用）；
 * - 渲染层隐藏发行版裁剪的节点类型（见 DISTRIBUTION_HIDDEN_NODE_TYPES）。
 * 常规开发/测试构建该值为 false，行为与主线完全一致。
 */
declare const __CANVAS_DISTRIBUTION__: boolean
declare const __CANVAS_OWNER__: boolean
declare const __CANVAS_LITE_EDITION__: string | null
declare const __CANVAS_COMMERCIAL_OFFLINE__: boolean

const distributionRequested =
  typeof __CANVAS_DISTRIBUTION__ === 'boolean' && __CANVAS_DISTRIBUTION__
const ownerRequested = typeof __CANVAS_OWNER__ === 'boolean' && __CANVAS_OWNER__

/** 独立的付费离线版，由构建固定；不是任何运行时环境开关。 */
export const COMMERCIAL_OFFLINE_EDITION: boolean =
  typeof __CANVAS_COMMERCIAL_OFFLINE__ === 'boolean' && __CANVAS_COMMERCIAL_OFFLINE__

const requestedLite = typeof __CANVAS_LITE_EDITION__ === 'string' ? __CANVAS_LITE_EDITION__ : null
const independentLite = !COMMERCIAL_OFFLINE_EDITION && !distributionRequested && !ownerRequested
export const LITE_IMAGE_EDITION = independentLite && requestedLite === 'lite-image'
export const LITE_MEDIA_EDITION = independentLite && requestedLite === 'lite-media'
export const LITE_EDITION = LITE_IMAGE_EDITION || LITE_MEDIA_EDITION
export const LITE_IDENTITY = LITE_EDITION ? Object.freeze({
  appId: LITE_IMAGE_EDITION ? 'com.canvas-studio.lite-image' : 'com.canvas-studio.lite-media',
  dataDirectory: LITE_IMAGE_EDITION ? 'canvas-studio-lite-image' : 'canvas-studio-lite-media',
  productName: LITE_IMAGE_EDITION ? 'Free Creation Lite Image' : 'Free Creation Lite Media'
}) : null

const imageNodes = new Set([
  'text', 'file', 'website', 'image', 'image-gen', 'image-edit', 'image-crop', 'image-split',
  'ai-process', 'chat'
])
const mediaNodes = new Set([
  'video', 'video-asset', 'video-clip', 'video-frame', 'timeline', 'speech', 'audio',
  'sound-adjust', 'silence-trim'
])
/** Internal node type IDs, not palette labels. An unknown/new ID is never implicitly exposed in Lite. */
export function isEditionNodeTypeAllowed(type: string): boolean {
  return !LITE_EDITION || imageNodes.has(type) || (LITE_MEDIA_EDITION && mediaNodes.has(type))
}

export const COMMERCIAL_OFFLINE_EDITION_CONFLICT =
  COMMERCIAL_OFFLINE_EDITION && (distributionRequested || ownerRequested || requestedLite !== null)
export const COMMERCIAL_OFFLINE_APP_ID = 'com.canvas-studio.commercial-offline'
export const COMMERCIAL_OFFLINE_USER_DATA_DIR = 'canvas-studio-commercial-offline'

// 冲突时商品版仍不进入任何免授权分支；主进程随后拒绝不合法的构建配置。
export const DISTRIBUTION_EDITION: boolean = !COMMERCIAL_OFFLINE_EDITION && distributionRequested

/**
 * 自用版（`CANVAS_OWNER=1 npm run build:personal`）：
 * - 跳过授权门禁；可复用本机已有设备密钥库，新数据目录使用系统安全存储（DPAPI）；
 * - **不裁剪节点**：保留全部节点/分类（发行版会精简调色板和节点集）；
 * - 仅用于本机自用打包，不得对外分发。
 */
export const OWNER_EDITION: boolean = !COMMERCIAL_OFFLINE_EDITION && ownerRequested

/** 历史免授权发行版和本机自用版。独立付费版不使用这些开关。 */
export const LICENSE_GATE_DISABLED: boolean = DISTRIBUTION_EDITION || OWNER_EDITION || LITE_EDITION

/**
 * 发行版裁剪的节点类型。
 *
 * **2026-11-08 用户决定：不做发行版节点裁剪。**
 * 产品要求是"所有节点都能被人操作，也都能被 Agent 操作"；任何被裁掉的类型都会造成
 * 人能做/Agent 不能做（或反之）的能力缺口，与 GUI/CLI/MCP 三入口一致性的目标冲突。
 *
 * 因此这里保持为空集合：注册、Dock、拖线菜单、新建项目选择器与外部接入
 * （ACTIVE_NODE_TYPE_IDS）看到的是**同一套 32 类节点**。
 * 机制保留（而不是删掉判断）是为了将来若确实需要裁剪时，只需填这张表，且
 * 三入口会**同时**收敛，不会出现单边缺口。
 */
export const DISTRIBUTION_HIDDEN_NODE_TYPES: ReadonlySet<string> = new Set([])

