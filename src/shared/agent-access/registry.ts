import { verifyInput, verifyOutput } from './verify'
import {
  recoverRunInput,
  recoverRunOutput,
  recoveryPrecheckInput,
  recoveryPrecheckOutput,
  resumeRunInput,
  resumeRunOutput
} from './run-recovery'
import { z } from 'zod'
import { chatConversationDto, chatOutputBody } from './chat-ops'
import { MAX_VIDEO_MARKERS } from '../video-markers'
import { OPERATION_REQUIREMENTS } from './metadata'
import { SkillCatalogRequestSchema, SkillCatalogSchema } from '../skill-catalog'
import { ACTIVE_NODE_TYPE_IDS } from '../types'
import {
  NODE_ACTION_IDS,
  NODE_ACTION_STATUSES,
  nodeActionSummary,
  validateNodeActionMatrix
} from './node-actions'
import { validateNodeContractSnapshot } from './node-contracts'
export { nodeAccessDirectory } from './node-actions'
import type { AccessOperationSpec } from './ops/common'
import { DEFAULT_RESPONSE_TIMEOUT_MS, INTERACTIVE_RESPONSE_TIMEOUT_MS } from './ops/common'
import {
  bindings,
  empty,
  identifier,
  metadata,
  nodeId,
  page,
  project,
  revision,
  savedMetadata,
  skillSummary,
  templateSummary
} from './ops/common'
import { STAGE_OPERATIONS, STAGE_OUTPUTS } from './ops/stage-workspace'
import { FLOW_AGENTS_OPERATIONS, FLOW_AGENTS_OUTPUTS } from './ops/flow-agents'
import { FLOW_ASSETS_OPERATIONS, FLOW_ASSETS_OUTPUTS } from './ops/flow-assets'
import { FLOW_COMMANDS_OPERATIONS, FLOW_COMMANDS_OUTPUTS } from './ops/flow-commands'
import { HISTORY_OPERATIONS, HISTORY_OUTPUTS } from './ops/history'
import { LIBRARY_OPERATIONS, LIBRARY_OUTPUTS } from './ops/library'
import { NODE_LIBRARY_OPERATIONS, NODE_LIBRARY_OUTPUTS, libraryOriginFields, librarySourceFilter } from './ops/node-library'
import { COMPOSITE_OPERATIONS, COMPOSITE_OUTPUTS } from './ops/composite'
import { SETTINGS_OPERATIONS, SETTINGS_OUTPUTS } from './ops/settings'
import { DIAGNOSTICS_OPERATIONS, DIAGNOSTICS_OUTPUTS } from './ops/diagnostics'
import { PROJECT_SETTINGS_OPERATIONS, PROJECT_SETTINGS_OUTPUTS } from './ops/project-settings'
import { PROJECT_CREATIVE_OPERATIONS, PROJECT_CREATIVE_OUTPUTS } from './ops/project-creative'
import { NODE_CATALOG_OPERATIONS, NODE_CATALOG_OUTPUTS } from './ops/node-catalog'
import { MODEL_ADMIN_OPERATIONS, MODEL_ADMIN_OUTPUTS } from './ops/model-admin'
import { CUSTOM_HTTP_OPERATIONS, CUSTOM_HTTP_OUTPUTS } from './ops/custom-http'
import { MEDIA_ASSET_OPERATIONS, MEDIA_ASSET_OUTPUTS } from './ops/media-assets'
import { LIBRARY_CAPTURE_OPERATIONS, LIBRARY_CAPTURE_OUTPUTS } from './ops/library-capture'
import { CANVAS_HISTORY_OPERATIONS, CANVAS_HISTORY_OUTPUTS } from './ops/canvas-history'
import { PROVIDER_OPERATIONS, PROVIDER_OUTPUTS } from './ops/providers'
import { PROVIDER_NETWORK_OPERATIONS, PROVIDER_NETWORK_OUTPUTS } from './ops/provider-network'
import { PI_CAPABILITY_OPERATIONS, PI_CAPABILITY_OUTPUTS } from './ops/pi-capabilities'
import { WEB_SEARCH_OPERATIONS, WEB_SEARCH_OUTPUTS } from './ops/web-search'
import { PROVIDER_ADMIN_OPERATIONS, PROVIDER_ADMIN_OUTPUTS } from './ops/provider-admin'
import { KEY_PACKAGE_OPERATIONS, KEY_PACKAGE_OUTPUTS } from './ops/key-package'
import { TRANSFER_OPERATIONS, TRANSFER_OUTPUTS } from './ops/transfer'
import {
  GRAPH_PATCH_MAX_OPS,
  GRAPH_VIEW_MAX_EDGES,
  GRAPH_VIEW_MAX_NODES,
  GraphPatchOpsSchema,
  accessClientRef,
  graphEdgeDto,
  graphBackdropDto,
  graphPageInfo,
  graphRelationPages,
  graphGroupDto,
  graphNodeDto
} from './graph-ops'
import {
  NODE_EXECUTE_MAX_NODES,
  canvasAcceptedDto,
  canvasPlanDto,
  canvasScopeHash,
  WorkflowInputsSchema,
  RUN_WAIT_MAX_TIMEOUT_MS,
  nodeRunTaskDto,
  outputValueDto
} from './run-ops'

export const ACCESS_API_VERSION = 1
export const ACCESS_MAX_BYTES = 1024 * 1024
export const ACCESS_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000

export const ACCESS_OPERATIONS = {
  'skill.catalog': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '分页查询当前桌面已保存项目可见的 Flow / Pi 技能目录，区分来源并返回精确版本、摘要和库存状态；不返回正文、密钥或运行授权。',
    input: SkillCatalogRequestSchema
  },
  'skill.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '分页查询已安装技能的名称、固定版本和摘要，不返回指令正文',
    input: page
  },
  'skill.install': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '安装本机 SKILL.md、JSON 技能包或扁平技能目录；name 为独立技能名称；仅支持指令与文本参考，不执行脚本',
    input: z
      .object({ sourcePath: z.string().min(2).max(1000), name: z.string().trim().min(1).max(120) })
      .strict()
  },
  'chat.skill.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '分页查询项目已保存的 AI 对话节点及其绑定技能版本；活动画布的未保存修改不在结果中',
    input: project
      .extend({
        offset: z.number().int().min(0).max(100000).default(0),
        limit: z.number().int().min(1).max(100).default(50)
      })
      .strict()
  },
  'chat.skill.bind': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description:
      '替换当前打开的 AI 对话节点的完整技能集合（空数组为清空），经桌面保存；必须使用已安装的固定版本，不启动对话',
    input: revision
      .extend({ nodeId, skills: bindings, maxSteps: z.number().int().min(1).max(12).default(6) })
      .strict()
  },
  'node.library.save': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '以独立 name 将指定 AI 对话节点和固定版本技能保存到节点库；排除聊天记录、附件与运行结果',
    input: revision.extend({ nodeId, name: z.string().trim().min(1).max(120) }).strict()
  },
  'node.library.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '分页查询官方和个人节点库条目（source 可筛选），不返回配置正文',
    input: page.extend({ source: librarySourceFilter }).strict()
  },
  'graph.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取节点、连线、分组、背景板；节点用 offset/limit，其他集合用 pages 独立分页；pages.*.nextOffset 为 null 表示读完。config 与正文走 node.get。',
    input: project
      .extend({
        view: z.enum(['persisted', 'latest']).default('persisted'),
        pages: graphRelationPages.optional(),
        offset: z.number().int().min(0).max(100000).default(0),
        limit: z.number().int().min(1).max(GRAPH_VIEW_MAX_NODES).default(100)
      })
      .strict()
  },
  'node.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取单个已保存节点的类型、契约版本、配置、正文、端口与连线引用；运行事实与结果经 run/output 族查询',
    input: project.extend({ nodeId }).strict()
  },
  'graph.patch': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '向当前打开项目提交一批类型化画布编辑（建/改/删节点与连线）；整体校验后原子应用并保存；返回ID映射与保存版本。autoLayout=true 时应用后在同一撤销步内智能整理坐标',
    input: revision
      .extend({ ops: GraphPatchOpsSchema, autoLayout: z.boolean().default(false) })
      .strict()
  },
  'graph.patch.propose': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '【推荐外部建图入口】提交一批全 34 节点/复合节点流的类型化画布变更提案：校验全部引用与契约后持久化为画布幽灵预览（零画布写入），用户在画布预览后可点击「确认落画布」或由外部调 graph.patch.confirm 经桌面人工确认后落盘',
    input: revision
      .extend({
        name: z.string().trim().min(1).max(120).optional(),
        ops: GraphPatchOpsSchema,
        autoLayout: z.boolean().default(false)
      })
      .strict()
  },
  'graph.patch.confirm': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    // BL-01 人工决定：落画布前必须在桌面弹窗由人确认，拒绝/超时/无桌面均零副作用。
    interactive: true,
    description:
      '确认并原子应用一条已持久化的 graph.patch.propose 幽灵预览（单撤销步 + 保存屏障 + 版本核对）；BL-01 人工决定动作，外部调用会在桌面弹出确认，只有人点击允许才生效，拒绝/超时/无桌面均零副作用',
    input: project.extend({ previewId: z.string().min(1).max(120) }).strict()
  },
  'graph.patch.discard': {
    effect: 'write',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '取消一条待确认的 graph.patch.propose 幽灵预览（清除画布幽灵展示）；已落盘的预览幂等返回 committed',
    input: project.extend({ previewId: z.string().min(1).max(120) }).strict()
  },
  'graph.layout': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '对当前打开项目按拓扑分层/角色泳道/网格重排节点坐标（与 GUI 智能整理同一算法）；只改位置不改配置，单撤销步并保存',
    input: revision
      .extend({
        mode: z.enum(['auto', 'flow', 'lanes', 'grid']).default('auto'),
        nodeIds: z.array(z.string().min(1).max(180)).min(1).max(GRAPH_VIEW_MAX_NODES).optional()
      })
      .strict()
  },
  'graph.runPlan': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '预览当前已打开画布的整图运行范围，返回节点与连线数量、图版本及范围指纹。与桌面整图运行一致，不接管 Agent 托管节点，不执行、不计费。',
    input: project
  },
  'graph.execute': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    description:
      '用 graph.runPlan 的图版本和范围指纹原样提交一次整图任务，不传节点列表。画布输入、费用及人工确认不由 Agent 代填。返回一个 taskId，供 run.get / run.wait / run.cancel 操作本次整图。',
    input: revision.extend({ expectedScopeHash: canvasScopeHash }).strict()
  },
  'node.runPlan': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '预检当前打开画布的目标节点及上游闭包，列出可确定的缺失输入及端口类型。只读，不调用模型。',
    input: project.extend({ nodeIds: z.array(nodeId).min(1).max(NODE_EXECUTE_MAX_NODES) }).strict()
  },
  'node.execute': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    description:
      '向当前打开项目提交节点执行（single=仅该节点读取已持久化上游；subgraph=所选节点及其上游闭包）；subgraph 可传 inputs 补齐缺失端口（媒体使用项目 mediaId）；计费上游及循环体（含 single 循环）需获用户同意后传 confirmPaidRerun=true。已交接的独立生图可在关画布后继续。返回持久任务 ID，最终状态以 run.get 为准。',
    input: revision
      .extend({
        nodeIds: z.array(nodeId).min(1).max(NODE_EXECUTE_MAX_NODES),
        mode: z.enum(['single', 'subgraph']).default('subgraph'),
        confirmPaidRerun: z.boolean().default(false),
        inputs: WorkflowInputsSchema.optional()
      })
      .strict()
      .superRefine((value, ctx) => {
        if (value.mode === 'single' && value.nodeIds.length !== 1)
          ctx.addIssue({
            code: 'custom',
            path: ['nodeIds'],
            message: 'single mode requires exactly one nodeId'
          })
      })
  },
  'run.verify': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    responseTimeoutMs: 45000,
    description: '只读核验本次任务指定端口的正式媒体产物及可读性；未知时不得盲目补跑。',
    input: verifyInput
  },
  'run.recoveryPrecheck': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    responseTimeoutMs: 45000,
    description:
      '只读检查外部任务的执行计划与断点：列出可凭原供应商任务号取回的步骤、无任务号必须人工核对的步骤；不访问网络、不修改任务或媒体。',
    input: recoveryPrecheckInput
  },
  'run.recover': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    responseTimeoutMs: 90000,
    description:
      '只查询原供应商任务并取回已生成的结果/素材，绝不发起新的生成提交。仅处理有原供应商任务号的失败或中断步骤；缺少任务号返回 MANUAL_RECONCILIATION_REQUIRED；不把原 Run 伪造成成功终态。',
    input: recoverRunInput
  },
  'run.resume': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    responseTimeoutMs: 90000,
    description:
      '安全续跑失败或已取消的原任务：沿用同一 taskId 增加 attempt，跳过台账中已成功且有持久输出的步骤；先按原供应商任务号取回/核对，未完成且无原任务号时拒绝。必须带最新 expectedGraphVersion、expectedRecoveryRevision 与 confirmPaidRerun=true；临时输入无法重建、原任务仍在处理或人工核对未完成时分别返回 RECOVERY_INPUT_UNAVAILABLE / ORIGINAL_TASK_PENDING / MANUAL_RECONCILIATION_REQUIRED。最终状态仍以 run.get 为准。',
    input: resumeRunInput
  },
  'run.wait': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '等待任务到达终态或超时；返回任务当前状态，不自动重放或取消任务',
    input: project
      .extend({
        taskId: z.string().regex(/^[a-zA-Z0-9_:-]{1,160}$/),
        timeoutMs: z.number().int().min(100).max(RUN_WAIT_MAX_TIMEOUT_MS).default(30000)
      })
      .strict()
  },
  'run.cancel': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description:
      '请求取消指定项目的在途任务。可取消已交接的独立生图。取消请求与取消确认分开，最终状态以 run.get 为准。',
    input: project.extend({ taskId: z.string().regex(/^[a-zA-Z0-9_:-]{1,160}$/) }).strict()
  },
  'output.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取节点最近一次正式输出投影（确定性文本/JSON/processor/媒体引用等已登记类型）；运行事实来自真实运行记录，不可伪造',
    input: project.extend({ nodeId }).strict()
  },
  'media.import': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '把本机文件登记为项目受控媒体（复制入库、去敏索引）；filePath 必须位于数据目录下的受控 agent-exports 目录内；返回受控 mediaId 供节点引用，不接收二进制报文',
    input: project
      .extend({
        filePath: z.string().min(2).max(1000),
        name: z.string().trim().min(1).max(120).optional()
      })
      .strict()
  },
  'media.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '分页读取项目受控媒体摘要（kind/mime/尺寸/相对引用路径），不返回绝对路径或文件正文',
    input: project
      .extend({
        offset: z.number().int().min(0).max(100000).default(0),
        limit: z.number().int().min(1).max(200).default(50)
      })
      .strict()
  },
  'media.delete': {
    effect: 'delete',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description:
      '删除项目受控媒体（磁盘文件+索引）；mediaId 必须属于指定项目；回执含保存图中引用计数，不校验引用为空（与 GUI 面板删除同一规则）',
    input: project.extend({ mediaId: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/) }).strict()
  },
  'chat.read': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取对话节点的会话目录（含活动会话标记与模型配置摘要）；消息正文经 chat.messages 显式读取',
    input: project.extend({ nodeId }).strict()
  },
  'chat.messages': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '分页读取指定会话的消息正文（role/content/意图/附件引用）；助手回复是模型真实输出，不可伪造',
    input: project
      .extend({
        nodeId,
        sessionId: z.string().min(1).max(80).optional(),
        offset: z.number().int().min(0).max(10000).default(0),
        limit: z.number().int().min(1).max(200).default(50)
      })
      .strict()
  },
  'model.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '分页读取本地模型ID、启用状态与能力验证状态；不联网探测，不返回凭据、地址或配置',
    input: page
  },
  'library.search': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '分页检索资源库摘要；不返回组件正文、媒体路径或资源包',
    input: z
      .object({
        query: z.string().max(300).optional(),
        cursor: z
          .string()
          .regex(/^\d{1,6}$/)
          .optional(),
        limit: z.number().int().min(1).max(100).default(40),
        includeArchived: z.boolean().default(false)
      })
      .strict()
  },
  'library.create_resource': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '创建单图图片资源（一张图片+名称）；图片取自本机已存在的文件路径，不接收网络地址、二进制报文或额外组件',
    input: z
      .object({
        title: z.string().trim().min(1).max(180),
        imagePath: z.string().min(2).max(500),
        description: z.string().max(2000).optional(),
        tags: z.array(z.string().trim().min(1).max(40)).max(20).optional()
      })
      .strict()
  },
  'run.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '按项目和taskId读取持久化内部Agent任务基础状态；不含命令、模型媒体任务、正文或控制操作',
    input: project.extend({ taskId: z.string().regex(/^[a-zA-Z0-9_:-]{1,160}$/) }).strict()
  },
  'diagnostics.summary': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取诊断存储健康计数；不返回事件正文或诊断包，不代表任务执行成功',
    input: empty
  },
  'app.status': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取本地应用版本与实例身份',
    input: empty
  },
  'capability.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取当前已开放操作及其输入契约',
    input: empty
  },
  'node.type.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取全部 Active 节点的逐动作接入状态、契约版本与证据；具体写/执行仍按各操作契约准入',
    input: empty
  },
  'project.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '分页读取项目摘要。可筛选名称，并按项目操作时间由旧到新排序。',
    input: z
      .object({
        offset: z.number().int().min(0).max(100000).default(0),
        limit: z.number().int().min(1).max(100).default(50),
        query: z.string().max(200).optional(),
        sort: z.literal('last-operated-asc').optional()
      })
      .strict()
  },
  'project.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取已保存项目摘要与内容数量，不返回原始快照',
    input: project
  },
  'project.create': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '幂等新建空项目',
    input: z.object({ name: z.string().trim().min(1).max(200) }).strict()
  },
  'project.open': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '保存当前画布后在桌面打开项目，已交接的独立生图继续运行。等待目标画布就绪。',
    input: project
  },
  'project.update': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '按版本修改项目名称（规范主操作）；活动画布先保存并同步版本',
    input: revision.extend({ name: z.string().trim().min(1).max(200) }).strict()
  },
  'project.rename': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '按已保存版本修改项目名称；活动画布经保存握手同步',
    input: revision.extend({ name: z.string().trim().min(1).max(200) }).strict()
  },
  'project.save': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '保存当前权威内容；活动画布等待最新编辑落盘，不接收客户端快照',
    input: revision
  },
  'project.clone': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '固定源版本复制项目（媒体ID/引用重映射）；活动源画布先保存，克隆不继承运行任务',
    input: revision.extend({ name: z.string().trim().min(1).max(120) }).strict()
  },
  'project.delete.precheck': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取删除影响摘要与占用阻塞项，无阻塞时签发短期确认令牌',
    input: project
  },
  'project.delete': {
    effect: 'delete',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description: '凭预检令牌硬删除项目；拒绝活动画布、运行/未知占用，令牌过期或事实漂移需重新预检',
    input: z
      .object({
        projectId: identifier,
        impactToken: z.string().min(1).max(1024).optional()
      })
      .strict()
  },
  'project.export': {
    effect: 'export',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '活动画布先保存最新编辑，再导出完整项目到受控目录，不覆盖文件',
    input: revision
      .extend({ fileName: z.string().regex(/^[a-zA-Z0-9_-]{1,100}\.canvasbundle$/) })
      .strict()
  },
  // 以下按业务族拆分到 ./ops/*，各族维护自己的操作与输出 Schema；
  // 对外的 operationDirectory/契约快照必须与拆分前等价。
  ...LIBRARY_OPERATIONS,
  ...NODE_LIBRARY_OPERATIONS,
  ...COMPOSITE_OPERATIONS,
  ...HISTORY_OPERATIONS,
  ...TRANSFER_OPERATIONS,
  ...FLOW_AGENTS_OPERATIONS,
  ...STAGE_OPERATIONS,
  ...FLOW_COMMANDS_OPERATIONS,
  ...FLOW_ASSETS_OPERATIONS,
  ...SETTINGS_OPERATIONS,
  ...DIAGNOSTICS_OPERATIONS,
  ...PROJECT_SETTINGS_OPERATIONS,
  ...PROJECT_CREATIVE_OPERATIONS,
  ...NODE_CATALOG_OPERATIONS,
  ...MODEL_ADMIN_OPERATIONS,
  ...CUSTOM_HTTP_OPERATIONS,
  ...MEDIA_ASSET_OPERATIONS,
  ...LIBRARY_CAPTURE_OPERATIONS,
  ...CANVAS_HISTORY_OPERATIONS,
  ...PROVIDER_OPERATIONS,
  ...PROVIDER_NETWORK_OPERATIONS,
  ...PI_CAPABILITY_OPERATIONS,
  ...WEB_SEARCH_OPERATIONS,
  ...PROVIDER_ADMIN_OPERATIONS,
  ...KEY_PACKAGE_OPERATIONS
} as const satisfies Record<string, AccessOperationSpec>
export type AccessOperationId = keyof typeof ACCESS_OPERATIONS

/**
 * 可能访问外网或外部实体的操作。MCP 客户端可据此设置 openWorldHint；
 * 各操作也可在自己的 spec 中用 openWorld 显式覆盖。
 */
const OPEN_WORLD_OPERATION_IDS: ReadonlySet<string> = new Set([
  'webSearch.run',
  'provider.testConnection',
  'provider.probe',
  'model.validate',
  'model.discover',
  'model.validateAgentToolCalling',
  'dreamina.login.start',
  'dreamina.login.check',
  'graph.execute',
  'qianwen.status',
  'qianwen.login.open',
  'environment.videoEngine.install',
  'node.execute',
  'run.resume',
  'flowAgent.run',
  'flowAgent.cooperate',
  'flowAgent.build.propose',
  'flowAgent.review',
  'composite.execute',
  'composite.run.retry',
  'composite.run.resume'
])

/** 返回带默认元数据的操作声明；CLI/MCP/目录必须共用这一份。 */
export function operationSpec(id: AccessOperationId): AccessOperationSpec {
  const spec = ACCESS_OPERATIONS[id] as AccessOperationSpec
  return {
    ...spec,
    openWorld: spec.openWorld ?? OPEN_WORLD_OPERATION_IDS.has(id),
    operationVersion: spec.operationVersion ?? 1
  }
}

// 包传输类导入按明确能力范围判定，不用名称子串一票否决（一致性计划 F1 要求）。
// 2026-11-08 F7 独立验收后，完整项目包/结构包/资源包导入与资源包导出已解除阻断：
// 它们复用 GUI 同一 store 服务，并且外部入口只接受受控导出目录内的包文件
// （暂存、媒体 ID/相对路径全量重映射、凭据剥离、失败清理、sha256/字节回执）。
// 凭据导入的**受控正道**是 provider.package.importProviders（F9：license 门 +
// GUI 人工确认后才写入）。下面两项是**永不开注册**的预留阻断位（自检会拒绝
// 注册同名操作），防止旧设想借旁路复活；其安全设计责任已由 F9 受控路径承接：
// - keys.importProviders：旧设想的直连凭据导入，会越过密钥库/设备授权边界。
// - workspace.import：旧设想的工作区合并导入，跨项目冲突裁决无同源服务。
const PACKAGE_IMPORT_BLOCKLIST: ReadonlySet<string> = new Set([
  'keys.importProviders',
  'workspace.import'
])

export const AccessRequestSchema = z
  .object({
    apiVersion: z.literal(ACCESS_API_VERSION),
    operationVersion: z.number().int().min(1).max(99),
    operationId: z.string().min(1).max(80),
    requestId: identifier,
    expectedDataStoreId: z.string().uuid(),
    clientId: z.string().regex(/^(?:cli|mcp(?:-[a-f0-9]{16})?)$/).optional(),
    idempotencyKey: z
      .string()
      .regex(/^\d{13}:[a-f0-9-]{36}$/)
      .optional(),
    input: z.unknown()
  })
  .strict()
export type AccessRequest = z.infer<typeof AccessRequestSchema>
export interface AccessResponse {
  apiVersion: 1
  requestId: string
  operationId: string
  traceId: string
  status: 'completed' | 'failed' | 'unknown'
  idempotencyKey?: string
  data?: unknown
  error?: {
    code: string
    phase: string
    retryable: boolean
    detail?: string
    currentGraphVersion?: number
    /** Query via run.get instead of resubmitting after a lost handshake. */
    taskId?: string
  }
}

export const AccessResponseSchema = z
  .object({
    apiVersion: z.literal(1),
    requestId: z.string(),
    operationId: z.string(),
    traceId: z.string(),
    status: z.enum(['completed', 'failed', 'unknown']),
    idempotencyKey: z.string().optional(),
    data: z.json().optional(),
    error: z
      .object({
        code: z.string(),
        phase: z.string(),
        retryable: z.boolean(),
        detail: z.string().max(300).optional(),
        /**
         * 版本冲突时服务端看到的**当前**图版本（结构化）。
         * 客户端拿到它可以直接用该版本重试，不必解析 detail 文本。
         */
        currentGraphVersion: z.number().int().nonnegative().optional(),
        taskId: identifier.optional()
      })
      .strict()
      .optional()
  })
  .strict()

export const ACCESS_OUTPUTS = {
  'skill.catalog': SkillCatalogSchema,
  'skill.list': z
    .object({ items: z.array(skillSummary).max(100), total: z.number().int().nonnegative() })
    .strict(),
  'skill.install': skillSummary,
  'chat.skill.list': z
    .object({
      graphVersion: z.number().int().nonnegative(),
      nodes: z.array(z.object({ nodeId, title: z.string(), skills: bindings }).strict()).max(100),
      total: z.number().int().nonnegative()
    })
    .strict(),
  'chat.skill.bind': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      saved: z.literal(true),
      skills: bindings
    })
    .strict(),
  'node.library.save': templateSummary,
  'node.library.list': z
    .object({ items: z.array(templateSummary.extend(libraryOriginFields)).max(100), total: z.number().int().nonnegative() })
    .strict(),
  'model.list': z
    .object({
      models: z
        .array(
          z
            .object({
              id: z.string().max(200),
              connectionId: z.string().max(200),
              modelId: z.string().max(300),
              enabled: z.boolean(),
              connectionEnabled: z.boolean(),
              capabilitiesTruncated: z.boolean(),
              capabilities: z
                .array(
                  z
                    .object({
                      operation: z.string().max(80),
                      validation: z.enum([
                        'unverified',
                        'validating',
                        'verified',
                        'failed',
                        'unsupported'
                      ])
                    })
                    .strict()
                )
                .max(32)
            })
            .strict()
        )
        .max(100),
      total: z.number().int().nonnegative(),
      reachability: z.literal('not-probed')
    })
    .strict(),
  'library.search': z
    .object({
      items: z
        .array(
          z
            .object({
              id: identifier,
              title: z.string().max(200),
              formPreset: z.enum(['image', 'prompt', 'character', 'scene', 'style', 'custom']),
              latestRevisionId: identifier,
              revisionNumber: z.number().int().positive(),
              componentCount: z.number().int().nonnegative(),
              updatedAt: z.number(),
              archived: z.boolean()
            })
            .strict()
        )
        .max(100),
      nextCursor: z.string().nullable()
    })
    .strict(),
  'library.create_resource': z
    .object({
      resourceId: identifier,
      revisionId: identifier,
      revisionNumber: z.number().int().positive(),
      title: z.string().max(200),
      imageSha256: z.string().regex(/^[a-f0-9]{64}$/)
    })
    .strict(),
  'run.get': z.union([
    // flow-agent-task 分支保持既有字段不变（旧客户端兼容）。
    z
      .object({
        projectId: identifier,
        taskId: z.string().max(160),
        source: z.literal('flow-agent-task'),
        state: z.enum([
          'ready',
          'running',
          'waiting',
          'blocked',
          'completed',
          'failed',
          'cancelled'
        ]),
        waitRevision: z.number().int().nonnegative(),
        waitKind: z.enum(['human', 'reconcile']).nullable(),
        reconcileRequired: z.boolean(),
        stateReason: z
          .enum(['HUMAN_REQUIRED', 'RECONCILE_REQUIRED', 'TASK_BLOCKED', 'TASK_FAILED'])
          .nullable(),
        allowedActions: z.array(z.never()).max(0)
      })
      .strict(),
    nodeRunTaskDto
  ]),
  'diagnostics.summary': z
    .object({
      available: z.boolean(),
      degraded: z.boolean(),
      received: z.number().int().nonnegative(),
      written: z.number().int().nonnegative(),
      queueDepth: z.number().int().nonnegative(),
      droppedTotal: z.number().int().nonnegative(),
      writeFailures: z.number().int().nonnegative(),
      badLines: z.number().int().nonnegative()
    })
    .strict(),
  'app.status': z
    .object({
      instanceId: z.string().uuid(),
      dataStoreId: z.string().uuid(),
      appVersion: z.string(),
      apiVersion: z.literal(1),
      nextIdempotencyKey: z.string()
    })
    .strict(),
  'capability.list': z
    .object({
      operations: z.array(z.json()),
      /** 错误码目录（code/meaning/hint），供客户端做机器可读的错误分支。 */
      errorCatalog: z
        .array(z.object({ code: z.string(), meaning: z.string(), hint: z.string() }).strict())
        .optional(),
      limitations: z.array(z.string())
    })
    .strict(),
  'graph.get': z
    .object({
      projectId: identifier,
      view: z.enum(['persisted', 'latest']),
      graphVersion: z.number().int().nonnegative(),
      /** latest 视图为 true 时表示权威宿主尚有未保存编辑，磁盘版本可能落后。 */
      unsaved: z.boolean(),
      total: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
      nodes: z.array(graphNodeDto).max(GRAPH_VIEW_MAX_NODES),
      edges: z.array(graphEdgeDto).max(GRAPH_VIEW_MAX_EDGES),
      groups: z.array(graphGroupDto).max(GRAPH_VIEW_MAX_NODES),
      backdrops: z.array(graphBackdropDto).max(GRAPH_VIEW_MAX_NODES),
      pages: graphPageInfo
    })
    .strict(),
  'node.get': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      node: graphNodeDto.extend({
        text: z.string(),
        config: z.json().nullable(),
        mediaId: z.string().optional(),
        mediaPath: z.string().optional(),
        mediaMime: z.string().optional(),
        videoMarkers: z.array(z.object({
          mediaId: z.string().min(1).max(200),
          timesMs: z.array(z.number().int().nonnegative()).max(MAX_VIDEO_MARKERS)
        }).strict()).optional(),
        exec: z.string().max(40),
        edgesIn: z.array(graphEdgeDto).max(GRAPH_VIEW_MAX_EDGES),
        edgesOut: z.array(graphEdgeDto).max(GRAPH_VIEW_MAX_EDGES)
      })
    })
    .strict(),
  'graph.patch': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      saved: z.literal(true),
      created: z
        .array(z.object({ ref: accessClientRef.optional(), nodeId: z.string().max(180) }).strict())
        .max(GRAPH_PATCH_MAX_OPS),
      /** 本批创建的 tldraw group：供后续 group.delete 解组使用（节点之外的形状没有 nodeId）。 */
      groups: z
        .array(z.object({ ref: accessClientRef.optional(), groupId: z.string().max(180) }).strict())
        .max(GRAPH_PATCH_MAX_OPS)
        .optional(),
      applied: z
        .object({
          nodeCreated: z.number().int().nonnegative(),
          nodeUpdated: z.number().int().nonnegative(),
          nodeDeleted: z.number().int().nonnegative(),
          edgeCreated: z.number().int().nonnegative(),
          edgeDeleted: z.number().int().nonnegative()
        })
        .strict(),
      /** autoLayout=true 时的智能整理结果（L2）；未启用则缺省。 */
      layout: z
        .object({
          mode: z.enum(['flow', 'lanes', 'grid']),
          moved: z.number().int().nonnegative()
        })
        .strict()
        .optional()
    })
    .strict(),
  'graph.patch.propose': z
    .object({
      projectId: identifier,
      previewId: z.string().min(1).max(120),
      name: z.string().min(1).max(160),
      state: z.literal('preview'),
      expectedGraphVersion: z.number().int().nonnegative(),
      autoLayout: z.boolean(),
      summary: z
        .object({
          nodeCreated: z.number().int().nonnegative(),
          nodeUpdated: z.number().int().nonnegative(),
          nodeDeleted: z.number().int().nonnegative(),
          edgeCreated: z.number().int().nonnegative(),
          edgeDeleted: z.number().int().nonnegative(),
          timelineMarkers: z.array(z.string().max(260)).max(32).optional()
        })
        .strict(),
      nodeCount: z.number().int().nonnegative(),
      edgeCount: z.number().int().nonnegative()
    })
    .strict(),
  'graph.patch.confirm': z
    .object({
      projectId: identifier,
      previewId: z.string().min(1).max(120),
      state: z.literal('committed'),
      graphVersion: z.number().int().nonnegative(),
      saved: z.literal(true),
      created: z
        .array(z.object({ ref: accessClientRef.optional(), nodeId: z.string().max(180) }).strict())
        .max(GRAPH_PATCH_MAX_OPS),
      groups: z
        .array(z.object({ ref: accessClientRef.optional(), groupId: z.string().max(180) }).strict())
        .max(GRAPH_PATCH_MAX_OPS)
        .optional(),
      applied: z
        .object({
          nodeCreated: z.number().int().nonnegative(),
          nodeUpdated: z.number().int().nonnegative(),
          nodeDeleted: z.number().int().nonnegative(),
          edgeCreated: z.number().int().nonnegative(),
          edgeDeleted: z.number().int().nonnegative()
        })
        .strict(),
      layout: z
        .object({
          mode: z.enum(['flow', 'lanes', 'grid']),
          moved: z.number().int().nonnegative()
        })
        .strict()
        .optional()
    })
    .strict(),
  'graph.patch.discard': z
    .object({
      projectId: identifier,
      previewId: z.string().min(1).max(120),
      state: z.enum(['discarded', 'committed'])
    })
    .strict(),
  'graph.layout': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      saved: z.literal(true),
      mode: z.enum(['flow', 'lanes', 'grid']),
      moved: z.number().int().nonnegative()
    })
    .strict(),
  'node.runPlan': z
    .object({
      graphVersion: z.number().int().nonnegative(),
      nodeCount: z.number().int().nonnegative(),
      missing: z.array(
        z
          .object({
            nodeId,
            title: z.string(),
            portId: z.string(),
            label: z.string(),
            type: z.string()
          })
          .strict()
      )
    })
    .strict(),
  'graph.runPlan': canvasPlanDto,
  'graph.execute': canvasAcceptedDto,
  'node.execute': z
    .object({
      projectId: identifier,
      taskId: z.string().max(160),
      accepted: z.literal(true),
      mode: z.enum(['single', 'subgraph']),
      nodeIds: z.array(z.string()).max(NODE_EXECUTE_MAX_NODES),
      state: z.enum(['accepted', 'running'])
    })
    .strict(),
  'run.verify': verifyOutput,
  'run.recoveryPrecheck': recoveryPrecheckOutput,
  'run.recover': recoverRunOutput,
  'run.resume': resumeRunOutput,
  'run.wait': nodeRunTaskDto,
  'run.cancel': z
    .object({
      projectId: identifier,
      taskId: z.string().max(160),
      state: z.enum(['cancel-requested', 'cancelled', 'completed', 'failed', 'handed-off']),
      /** 登记了取消意图不等于已停止；整图宿主的控制回执独立返回。 */
      cancelRequested: z.boolean(),
      delivery: z.enum(['acknowledged', 'unconfirmed', 'not-needed']).optional()
    })
    .strict(),
  'output.get': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      nodeId,
      nodeType: z.string().max(60),
      outputSource: z.enum(['document', 'run', 'manual-publish', 'display-only', 'unknown']),
      outputs: z.array(outputValueDto).max(32),
      projection: z.string().max(60)
    })
    .strict(),
  'media.import': z
    .object({
      projectId: identifier,
      mediaId: z.string().max(40),
      kind: z.enum(['image', 'video', 'audio', 'file']),
      mime: z.string().max(120),
      path: z.string().max(300),
      sizeBytes: z.number().int().nonnegative(),
      name: z.string().max(200)
    })
    .strict(),
  'chat.read': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      nodeId,
      modelKey: z.string().max(200),
      system: z.string().max(2000),
      activeConversationId: z.string().max(80).nullable(),
      conversations: z.array(chatConversationDto).max(50)
    })
    .strict(),
  'chat.messages': z
    .object({
      projectId: identifier,
      nodeId,
      sessionId: z.string().max(80),
      outputPolicy: chatOutputBody.optional(),
      total: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
      messages: z
        .array(
          z
            .object({
              role: z.enum(['system', 'user', 'assistant']),
              content: z.string(),
              completion: z.enum(['streaming', 'complete']).optional(),
              reasoning: z.string().optional(),
              intent: z.string().max(40).optional(),
              images: z
                .array(
                  z
                    .object({
                      mediaId: z.string().max(160),
                      mediaPath: z.string().max(300),
                      name: z.string().max(200),
                      mime: z.string().max(120)
                    })
                    .strict()
                )
                .max(8)
                .optional()
            })
            .strict()
        )
        .max(200)
    })
    .strict(),
  'media.delete': z
    .object({
      projectId: identifier,
      deleted: z.literal(true),
      mediaId: z.string().max(40),
      referencedBySavedNodes: z.number().int().nonnegative()
    })
    .strict(),
  'media.list': z
    .object({
      projectId: identifier,
      total: z.number().int().nonnegative(),
      items: z
        .array(
          z
            .object({
              /** 统一主键别名：与 mediaId 同值，便于跨族统一用 id 寻址。 */
              id: z.string().max(40),
              mediaId: z.string().max(40),
              kind: z.enum(['image', 'video', 'audio', 'file']),
              mime: z.string().max(120),
              path: z.string().max(300),
              sizeBytes: z.number().int().nonnegative(),
              name: z.string().max(200),
              /** 是否有生成来源（谱系）；有则可用 media.getRecipe 查详情。 */
              hasRecipe: z.boolean()
            })
            .strict()
        )
        .max(200)
    })
    .strict(),
  'node.type.list': z
    .object({
      nodes: z.array(
        z
          .object({
            typeId: z.enum(ACTIVE_NODE_TYPE_IDS),
            contractVersion: z.number().int().nonnegative().optional(),
            actions: z.array(
              z
                .object({
                  actionId: z.enum(NODE_ACTION_IDS),
                  label: z.string().max(120),
                  status: z.enum(NODE_ACTION_STATUSES),
                  evidence: z.string().min(4).max(300)
                })
                .strict()
            ),
            summary: z
              .object({
                desktopTested: z.number().int().nonnegative(),
                contractTested: z.number().int().nonnegative(),
                planned: z.number().int().nonnegative(),
                notApplicable: z.number().int().nonnegative()
              })
              .strict()
          })
          .strict()
      ),
      summary: z
        .object({
          nodes: z.number().int().nonnegative(),
          actions: z.number().int().nonnegative(),
          byStatus: z
            .object({
              'desktop-tested': z.number().int().nonnegative(),
              'contract-tested': z.number().int().nonnegative(),
              implemented: z.number().int().nonnegative(),
              planned: z.number().int().nonnegative(),
              'not-applicable': z.number().int().nonnegative()
            })
            .strict()
        })
        .strict()
    })
    .strict(),
  'project.list': z
    .object({ projects: z.array(metadata), total: z.number().int().nonnegative() })
    .strict(),
  'project.get': z
    .object({
      meta: metadata,
      nodeCount: z.number().int().nonnegative(),
      edgeCount: z.number().int().nonnegative(),
      groupCount: z.number().int().nonnegative(),
      saved: z.literal(true)
    })
    .strict(),
  'project.create': savedMetadata,
  'project.open': z.object({ meta: metadata, opened: z.literal(true) }).strict(),
  'project.update': savedMetadata,
  'project.rename': savedMetadata,
  'project.save': z
    .object({ graphVersion: z.number().int().nonnegative(), saved: z.literal(true) })
    .strict(),
  'project.clone': savedMetadata,
  'project.delete.precheck': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      impact: z
        .object({
          nodeCount: z.number().int().nonnegative(),
          edgeCount: z.number().int().nonnegative(),
          groupCount: z.number().int().nonnegative(),
          mediaCount: z.number().int().nonnegative(),
          mediaBytes: z.number().int().nonnegative(),
          libraryUsageCount: z.number().int().nonnegative()
        })
        .strict(),
      blockers: z.array(z.enum(['ACTIVE_PROJECT', 'RECOVERY_COPY', 'TASK_OCCUPANCY'])),
      impactToken: z.string().min(1).max(1024).optional(),
      expiresAt: z.number().int().positive().optional()
    })
    .strict(),
  'project.delete': z
    .object({
      deleted: z.literal(true),
      projectId: identifier,
      graphVersion: z.number().int().nonnegative()
    })
    .strict(),
  'project.export': z
    .object({
      path: z.string(),
      sourceGraphVersion: z.number().int().nonnegative(),
      byteSize: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      missingMediaCount: z.literal(0)
    })
    .strict(),
  ...LIBRARY_OUTPUTS,
  ...NODE_LIBRARY_OUTPUTS,
  ...COMPOSITE_OUTPUTS,
  ...HISTORY_OUTPUTS,
  ...TRANSFER_OUTPUTS,
  ...FLOW_AGENTS_OUTPUTS,
  ...STAGE_OUTPUTS,
  ...FLOW_COMMANDS_OUTPUTS,
  ...FLOW_ASSETS_OUTPUTS,
  ...SETTINGS_OUTPUTS,
  ...DIAGNOSTICS_OUTPUTS,
  ...PROJECT_SETTINGS_OUTPUTS,
  ...PROJECT_CREATIVE_OUTPUTS,
  ...NODE_CATALOG_OUTPUTS,
  ...MODEL_ADMIN_OUTPUTS,
  ...CUSTOM_HTTP_OUTPUTS,
  ...MEDIA_ASSET_OUTPUTS,
  ...LIBRARY_CAPTURE_OUTPUTS,
  ...CANVAS_HISTORY_OUTPUTS,
  ...PROVIDER_OUTPUTS,
  ...PROVIDER_NETWORK_OUTPUTS,
  ...PI_CAPABILITY_OUTPUTS,
  ...WEB_SEARCH_OUTPUTS,
  ...PROVIDER_ADMIN_OUTPUTS,
  ...KEY_PACKAGE_OUTPUTS
} satisfies Record<AccessOperationId, z.ZodType>
export type AccessOutput<K extends AccessOperationId> = z.infer<(typeof ACCESS_OUTPUTS)[K]>

export function operationResponseSchema(id: AccessOperationId): z.ZodObject {
  return AccessResponseSchema.extend({
    operationId: z.literal(id),
    data: ACCESS_OUTPUTS[id].optional()
  }).strict()
}

export function toolInputSchema(operationId: AccessOperationId): z.ZodObject {
  const spec = ACCESS_OPERATIONS[operationId]
  return z
    .object({
      input: spec.input,
      requestId: identifier.optional(),
      idempotencyKey:
        spec.effect === 'read'
          ? z.string().optional()
          : z
              .string()
              .regex(/^\d{13}:[a-f0-9-]{36}$/)
              .describe(
                '必填幂等键，格式为 "<13位毫秒时间戳>:<小写UUIDv4>"，例如 "1764244200000:550e8400-e29b-41d4-a716-446655440000"'
              )
    })
    .strict()
}

// Explicit declarations: adding an Active type without deciding its access boundary fails the gate.
export const NODE_ACCESS_DECLARATIONS = [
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

export function nodeAccessDirectorySummary(): ReturnType<typeof nodeActionSummary> {
  return nodeActionSummary()
}
/**
 * 对外广播用的 JSON Schema：把"有默认值却出现在 required 里"的字段从 required 移除。
 *
 * 为什么需要：zod 的 `.default()` 在 toJSONSchema 里会同时产生 `default` 与 `required`，
 * 于是契约说"必填"、实际实现却能省略。自动生成的客户端与 LLM 工具调用会因此多传/误判。
 * 这里统一以**实际行为**为准：有默认值 = 可省略。
 */
export function advertisedJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip)
    if (!node || typeof node !== 'object') return node
    const record = node as Record<string, unknown>
    const properties = record.properties
    let required = Array.isArray(record.required) ? [...(record.required as string[])] : undefined
    if (required && properties && typeof properties === 'object') {
      const props = properties as Record<string, unknown>
      required = required.filter((key) => {
        const property = props[key]
        return !(property && typeof property === 'object' && 'default' in (property as object))
      })
      if (required.length === 0) delete record.required
      else record.required = required
    }
    for (const key of Object.keys(record)) {
      if (key === 'required') continue
      record[key] = strip(record[key])
    }
    return record
  }
  return strip(z.toJSONSchema(schema)) as Record<string, unknown>
}

export function operationDirectory(): unknown[] {
  return Object.keys(ACCESS_OPERATIONS).map((operationId) => {
    const spec = operationSpec(operationId as AccessOperationId)
    return {
      operationId,
      operationVersion: spec.operationVersion ?? 1,
      effect: spec.effect,
      idempotent: spec.idempotent,
      destructive: spec.destructive,
      cost: spec.cost,
      description: spec.description,
      interactive: spec.interactive === true,
      responseTimeoutMs:
        spec.responseTimeoutMs ??
        (spec.interactive === true ? INTERACTIVE_RESPONSE_TIMEOUT_MS : DEFAULT_RESPONSE_TIMEOUT_MS),
      openWorld: spec.openWorld === true,
      /** 前置条件（需要先满足什么），供 Agent 自描述规划。 */
      requires: OPERATION_REQUIREMENTS[operationId as AccessOperationId] ?? [],
      inputSchema: advertisedJsonSchema(spec.input),
      outputSchema: z.toJSONSchema(operationResponseSchema(operationId as AccessOperationId)),
      transports: ['cli', 'mcp-stdio', 'mcp-sse']
    }
  })
}
export function validateAccessRegistry(
  activeTypes: readonly string[] = ACTIVE_NODE_TYPE_IDS,
  declarations: readonly string[] = NODE_ACCESS_DECLARATIONS
): string[] {
  const active = new Set<string>(activeTypes)
  const declared = new Set<string>(declarations)
  const errors = [...active].filter((id) => !declared.has(id)).map((id) => `UNDECLARED_NODE:${id}`)
  for (const id of declared) if (!active.has(id)) errors.push(`INACTIVE_NODE:${id}`)
  if (declared.size !== declarations.length) errors.push('DUPLICATE_NODE')
  for (const [id, spec] of Object.entries(ACCESS_OPERATIONS)) {
    if (
      !spec.input ||
      !spec.description ||
      !['read', 'write', 'export', 'delete', 'execute'].includes(spec.effect)
    )
      errors.push(`INVALID_OPERATION:${id}`)
    if (spec.effect === 'read' && (spec.destructive || !spec.idempotent || spec.cost !== 'none'))
      errors.push(`INVALID_READ_ANNOTATIONS:${id}`)
    if (spec.effect === 'delete' && !spec.destructive)
      errors.push(`DELETE_MUST_BE_DESTRUCTIVE:${id}`)
    if (spec.effect === 'export' && spec.destructive)
      errors.push(`EXPORT_MUST_NOT_BE_DESTRUCTIVE:${id}`)
    if (PACKAGE_IMPORT_BLOCKLIST.has(id)) errors.push(`EXCLUDED_OPERATION:${id}`)
  }
  // 逐节点动作矩阵必须自洽：缺类型/缺动作/非法状态/无证据都会让门禁失败。
  errors.push(...validateNodeActionMatrix())
  // 节点契约快照必须覆盖全部 Active 节点（漏节点/坏端口都阻断）。
  errors.push(...validateNodeContractSnapshot())
  return errors
}
