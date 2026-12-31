import {FlowPlanRequest, FlowPlanReply} from '../../agent-flow/flow-plan'
import {MethodExportInputSchema,MethodImportInputSchema,MethodSelectionSchema,PackageSchema} from '../../agent-flow/method-contracts'
import { ScopedDiscussionContextSchema, ScopedDiscussionSelectionSchema } from '../../agent-flow/scoped-discussion'
import { HumanTaskValueSchema } from '../../agent-flow/node-contracts'
import { HandoffNoteSchema } from '../../agent-flow/stage-contracts'
import { z } from 'zod'
import { identifier, nodeId, project, MODEL_RESPONSE_TIMEOUT_MS, INTERACTIVE_RESPONSE_TIMEOUT_MS } from './common'
import { FlowDefinitionSchema } from '../../agent-flow/flow-definition'
import { AGENT_FLOW_MAX_ACTIVE_MS, FLOW_GRAPH_ERROR_LIMIT, FLOW_GRAPH_ERROR_MESSAGE_LIMIT, FlowGraphSchema } from '../../agent-flow/flow-graph'
import { CollaborationActorSchema, EffectiveCollaborationInputsSchema } from '../../agent-flow/desktop-tasks'
import { HumanDecisionActionSchema, HumanEditedOutputSchema, HumanGateIdSchema, HumanGateViewSchema, HumanDecisionPendingSchema } from '../../agent-flow/human-gate'
import { capabilityDescriptorDtoSchema } from '../../agent-flow/capability-catalog'

/**
 * 内部 Agent Flow 的**观察**操作（F8，flowAgents 族）。
 *
 * 本文件只登记"不伪造内部运行身份即可安全开放"的动作：读取 Flow 任务的持久化观察视图、
 * 读取画布能力目录、读取协作记录。三入口共用同一业务实现：
 * - inspect 走 `FlowAgentDesktopHost.inspect`（与 GUI 面板同一方法），只有在会触发
 *   GUI 宿主本地"会话丢失"判定的运行中状态才降级为只读账本投影（不写账本）；
 * - catalog 走 `FlowAgentDesktopHost.catalog`（与 GUI 同一目录投影）；
 * - collaboration 走 `FlowAgentDesktopHost.collaboration`（只读，不写人工意见/选择）。
 *
 * 未登记（原因见 docs/local-agent-access/28-flow-agents-delivery.md 第 5 节）：
 * cooperate / review / build 提交 / publication —— 协作事件没有外部主体身份维度
 * （外部写 note/submit 会与人工输入不可区分）、审核与建图提交还需要同一宿主模型端口
 * 与新的渲染器权威动作。
 *
 * F8 第二批已开放 run / pause / stop：它们**复用 flow-agents IPC 创建的那一个宿主实例**
 * （经 src/main/agent-access/flow-bridge.ts 的窄接口发布），不另建宿主、不伪造内部身份；
 * start/continue 仍先走与 IPC 入口同一的模型工具调用预检。
 *
 * 新增操作的方法：在本文件的 `FLOW_AGENTS_OPERATIONS` 里登记
 * { effect, description, input }，并在 `FLOW_AGENTS_OUTPUTS` 里给出输出 Schema
 * （registry.ts 用 satisfies Record<AccessOperationId, z.ZodType> 强制成对），
 * 再到 src/main/agent-access/flow-agents-ops.ts 给实现。
 * 共享字段请从 ./common 引入；不要用 .refine()（registry 会对输入 Schema 跑
 * z.toJSONSchema，二选一等约束在执行层校验）。
 */
/** Flow 内部 ID：与 shared/agent-flow/* 的 `id` 规则一致（含 `shape:` 前缀、点与冒号）。 */
const flowId = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const flowAssetRef = z
  .object({
    assetId: flowId,
    versionId: flowId,
    sourceNodeId: flowId,
    sourcePortId: flowId
  })
  .strict()
/** P5：外部建图预览 DTO（不含节点正文/配置，建图内容是业务正文；与 buildPreviewDto 同口径）。 */
const graphPreviewView = z
  .object({
    buildId: flowId,
    projectId: identifier,
    nodeId: flowId,
    semanticRevision: z.string().max(128),
    state: z.enum(['preview', 'committed', 'discarded']),
    coordinatorNodeId: flowId,
    stateNodeId: flowId,
    graph: z.object({ graphId: flowId, name: z.string().max(200) }).strict(),
    nodes: z
      .array(
        z
          .object({
            nodeId: flowId,
            type: z.string().max(40),
            title: z.string().max(200),
            contractVersion: z.number().int().nonnegative(),
            x: z.number(),
            y: z.number()
          })
          .strict()
      )
      .max(128),
    edges: z
      .array(
        z
          .object({
            from: z.object({ nodeId: flowId, portId: flowId }).strict(),
            to: z.object({ nodeId: flowId, portId: flowId }).strict()
          })
          .strict()
      )
      .max(256)
  })
  .strict()
const graphError = z
  .object({
    code: z.string().max(80),
    nodeId: flowId.optional(),
    message: z.string().max(512)
  })
  .strict()
/** ④P6：图定义版本视图（不可变快照）。 */
const graphDefinitionView = z
  .object({
    schemaVersion: z.literal(1),
    definitionId: flowId,
    version: z.number().int().positive(),
    name: z.string().max(120),
    graph: FlowGraphSchema,
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    createdAt: z.number().int().nonnegative()
  })
  .strict()
const graphDefinitionDiffView = z
  .object({
    nameChanged: z.boolean(),
    goalChanged: z.boolean(),
    nodes: z
      .array(
        z
          .object({
            nodeId: flowId,
            change: z.enum(['added', 'removed', 'changed']),
            fields: z.array(z.string().max(40)).max(16).optional()
          })
          .strict()
      )
      .max(128),
    edgesAdded: z
      .array(
        z
          .object({
            from: z.object({ nodeId: flowId, portId: flowId }).strict(),
            to: z.object({ nodeId: flowId, portId: flowId }).strict()
          })
          .strict()
      )
      .max(256),
    edgesRemoved: z
      .array(
        z
          .object({
            from: z.object({ nodeId: flowId, portId: flowId }).strict(),
            to: z.object({ nodeId: flowId, portId: flowId }).strict()
          })
          .strict()
      )
      .max(256)
  })
  .strict()
const flowTaskView = z
  .object({
    taskId: flowId,
    state: z.enum(['ready', 'running', 'waiting', 'blocked', 'completed', 'failed', 'cancelled']),
    waitKind: z.enum(['human', 'reconcile']).nullable(),
    waitReason: z.enum(['human', 'active-child', 'pending-review', 'blocked', 'paused']).optional(),
    children: z.array(z.object({
      nodeId: flowId, taskId: flowId, state: z.string().max(40)
    }).strict()).max(128).optional(),
    waitRevision: z.number().int().nonnegative(),
    paused: z.boolean().optional(),
    humanGate: HumanGateViewSchema.optional(),
    humanDecisionPending: HumanDecisionPendingSchema.optional(),
    decisions: z.number().int().nonnegative(),
    tools: z.number().int().nonnegative(),
    code: z.string().max(120).optional(),
    prepared: z.boolean().optional(),
    phase: z.string().max(80).optional(),
    recovery: z
      .object({ reasons: z.array(z.string().max(80)).max(8), canRestore: z.boolean() })
      .strict()
      .optional(),
    reviewFeedback: z
      .object({
        reviewNodeId: flowId,
        reviewId: flowId,
        feedback: z.string().max(16384),
        round: z.number().int().nonnegative(),
        state: z.string().max(40),
        subjects: z.array(flowAssetRef).max(128)
      })
      .strict()
      .optional()
  })
  .strict()

/**
 * F8 收官：建图预览/提交与模型审核。两者都只经由 flow-bridge 发布的同一宿主实例
 * （FlowBuilderHost / FlowReviewHost）执行，不另建实例、不伪造运行身份：
 * - inspect 只读已持久化预览，不调模型、不改画布；
 * - propose 走与 IPC 入口相同的模型工具调用预检，预检失败时零模型请求；
 * - commit 只按 buildId 交给渲染器权威动作（commitFlowBuild：单撤销步 + 保存屏障 +
 *   authorize/confirm），外部不能自带预览内容，也不能把未预览的图直接写进画布；
 * - review 的结论由模型产生，外部只能提交与读取，**不能改写通过/不通过**。
 * 未登记的原因见 41 号台账第 5 节：cooperate（协作事件无外部主体身份维度）与
 * publication（发布需要人工授权 + 渲染器等待/继续协议）。
 */
const buildId = flowId
const buildStepDto = z
  .object({
    title: z.string().max(120),
    goal: z.string().max(4096),
    mode: z.enum(['autonomous', 'collaborative']),
    capability: z.string().max(80)
  })
  .strict()
const buildNodeDto = z
  .object({
    nodeId: flowId,
    type: z.string().max(40),
    title: z.string().max(120),
    contractVersion: z.number().int().nonnegative(),
    x: z.number(),
    y: z.number()
  })
  .strict()
const buildPreviewDto = z
  .object({
    buildId,
    projectId: identifier,
    nodeId,
    semanticRevision: flowId,
    state: z.enum(['preview', 'committed', 'discarded']),
    plan: z
      .object({
        title: z.string().max(120),
        topology: z.enum(['sequential', 'parallel-fork']),
        steps: z.array(buildStepDto).max(4)
      })
      .strict(),
    /** 只给节点身份与几何；正文/配置属于建图内容，不进入外部响应与日志。 */
    nodes: z.array(buildNodeDto).max(64),
    edges: z
      .array(
        z
          .object({
            from: z.object({ nodeId: flowId, portId: flowId }).strict(),
            to: z.object({ nodeId: flowId, portId: flowId }).strict()
          })
          .strict()
      )
      .max(128)
  })
  .strict()
const reviewDecisionDto = z
  .object({
    reviewId: flowId,
    cycleId: flowId,
    reviewNodeId: flowId,
    reviewRevision: z.number().int().nonnegative(),
    rulesVersion: flowId,
    passed: z.boolean(),
    feedback: z.string().max(16384),
    evidenceScope: z.enum([
      'complete-text-json',
      'complete-image',
      'complete-audio',
      'sampled',
      'audio-video-timeline',
      'partial'
    ]),
    subjects: z.array(flowAssetRef).max(128),
    issues: z
      .array(
        z
          .object({
            assetId: flowId,
            versionId: flowId,
            feedback: z.string().max(4096)
          })
          .strict()
      )
      .max(128)
  })
  .strict()

/** AF-06：流程定义版本 DTO（不可变定义快照，与运行分离）。 */
const flowDefinitionDto = FlowDefinitionSchema

export const FLOW_AGENTS_OPERATIONS = {
  'flowMethod.export': {effect:'read',idempotent:true,destructive:false,cost:'none',description:'导出指定版本的不含项目正文、密钥和历史的可复用方法包',input:MethodExportInputSchema},
  'flowMethod.importPreview': {effect:'write',idempotent:true,destructive:false,cost:'none',description:'使用目标项目重新绑定素材和能力，仅生成预览，不运行、不继承授权、不自动应用',input:MethodImportInputSchema},
  'flowAgent.inspect': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取已保存 Agent Flow 任务的观察视图（状态/等待/决策与工具计数/审核反馈）；只读账本事实，不判定会话存活、不触发会话恢复、不改写任务状态',
    input: project.extend({ nodeId }).strict()
  },
  // AF-02：阶段输入编制预览（只读）。默认返回摘要与大小，正文需 includeBody 显式读取；
  // 与 GUI 阶段详情同一宿主方法，不另写编制器。
  'flowStage.context.preview': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '预览固定顺序主控某阶段的输入编制清单（当前已交付事实下会采用的字段/片段、缺项、预算）；只读，默认不含正文，includeBody=true 才返回内容；无运行或无阶段输入声明返回 null',
    input: project
      .extend({ nodeId, stageKey: flowId, includeBody: z.boolean().optional() })
      .strict()
  },
  // C 组：返工影响预览（只读）。列出将作废的交付、将重跑的阶段与当前是否可返工，
// 供 GUI 确认弹窗与外部预检使用；不修改任何运行事实。
  'flowStage.reworkPreview': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '预览固定顺序阶段或图模式节点局部返工的影响：将重跑的阶段（该阶段及下游）、将被标为过期并移入历史的既有交付、保留的交付数量、受影响未完成子任务数与当前是否可返工；只读，不修改运行事实',
    input: project.extend({ nodeId, stageKey: flowId }).strict()
  },
  // AF-05：局部返工（写）。从指定阶段起重跑，仅影响该阶段及下游；上游不重跑；
  // 旧交付保留为历史，下游标过期；有界轮次；在途命令未结算时拒绝。与 GUI 同一宿主方法。
  'flowStage.rework': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '对固定顺序阶段或图模式节点执行局部返工。图模式使用节点 ID 作为 stageKey，按数据、条件和审核依赖确定影响范围。确认后由主控继续执行，旧交付留存，未结算命令阻止返工。',
    input: project.extend({ nodeId, stageKey: flowId }).strict()
  },
  // AF-06：流程定义版本（与运行分离）。定义为固定顺序主控的可复用快照，不可变。
  'flowDefinition.publish': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '从固定顺序主控的已保存配置发布一个不可变流程定义版本（阶段/方法/输入/进入条件快照，版本递增）；只存定义内容，不存运行正文/产物；非固定顺序如实拒绝',
    input: project
      .extend({ definitionId: flowId, name: z.string().min(1).max(120), coordinatorNodeId: nodeId })
      .strict()
  },
  'flowDefinition.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '列出项目各流程定义的最新版本（只读定义快照，不含运行产物）',
    input: project
  },
  'flowDefinition.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取某流程定义指定版本（缺省最新）；不存在返回 null',
    input: project
      .extend({ definitionId: flowId, version: z.number().int().positive().optional() })
      .strict()
  },
  'flowDefinition.diff': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '差异预览：比较同一流程定义两个版本的名称/目标/阶段增删改及变更字段（只读）',
    input: project
      .extend({
        definitionId: flowId,
        versionA: z.number().int().positive(),
        versionB: z.number().int().positive()
      })
      .strict()
  },
  'flowRun.overview': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      'O3：读取某协调运行的一次流程运行统一总览（状态/阶段/修订/子任务 + 可回放事件时间线，事件来源 user/agent 归因）；只读投影，权威仍是命令账本与运行实例；不存在返回 null',
    input: project.extend({ nodeId: flowId }).strict()
  },
  'flowGraph.validate': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      'O4-P5：静态校验外部生成的 FlowGraph（引用/参与合法性/环须有界/可达/预算），返回 ok 与稳定错误码；只读，不写画布、不执行',
    input: z.object({ graph: FlowGraphSchema }).strict()
  },
  'flowGraph.compile': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      'O4-P5：把 FlowGraph 编译为画布图预览（节点配置+边+派生状态机，与建图预览同构）；只读预览不写画布；非法图返回 ok=false 与错误',
    input: z.object({ graph: FlowGraphSchema }).strict()
  },
  'flowPlan.suggest': {
    effect:'write',idempotent:true,destructive:false,cost:'none',
    description:'从受支持的任务描述或显式模板生成可修改的流程预览。不会执行节点；须在桌面确认才能落图。',
    input:FlowPlanRequest
  },
  'flowGraph.propose': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      'P5：外部已生成 FlowGraph 的建图提案——校验+编译+持久化预览（flow_builds source=graph，锚点=编译 coordinator）；不调模型、不写画布；同图同 requestId 幂等返回同 buildId；落画布须人在 GUI 确认（flowGraph.confirm），外部不能自确认',
    input: project.extend({ graph: FlowGraphSchema, requestId: flowId.optional() }).strict()
  },
  'flowGraph.preview': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      'P5：读取外部建图预览（最近一次或指定 buildId）；只读，不调模型不改画布；已保存图含预览节点时自动 promote committed',
    input: project.extend({ buildId: flowId.optional() }).strict()
  },
  'flowGraph.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: 'P5：列出本项目的外部建图预览（含 preview/committed/discarded）；只读',
    input: project
  },
  'flowGraph.discard': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description: 'P5：取消外部建图预览（置 discarded）；已 committed 的预览幂等返回 committed，不可取消',
    input: project.extend({ buildId: flowId }).strict()
  },
  'flowGraph.confirm': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    // 人工决定：返回前等人在 GUI 点「允许落画布」，CLI 不能按 15s 默认超时放弃。
    interactive: true,
    description:
      'P5.3：确认外部建图预览落画布——经渲染器权威 commitFlowGraph（authorize/CAS/单撤销步/保存屏障/confirm），与 GUI 预览面板同一动作；main 按 buildId 触发并核对落盘 committed 与节点真实存在；外部不能绕渲染器自确认；BL-01：这是人工决定，外部调用会在桌面弹出确认，只有人点允许才生效，拒绝/超时/无桌面分别返回 HUMAN_DENIED / HUMAN_DECISION_TIMEOUT / DESKTOP_UNAVAILABLE（均零副作用）',
    input: project.extend({ buildId: flowId }).strict()
  },
  'flowGraph.proposeFromDefinition': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '④P6：从图定义版本创建运行——读定义的 FlowGraph→经建图提案管线（校验/编译/持久化预览）；落画布仍须人工确认（flowGraph.confirm），不改模板',
    input: project
      .extend({
        definitionId: flowId,
        version: z.number().int().positive().optional(),
        requestId: flowId.optional()
      })
      .strict()
  },
  'flowGraphDefinition.publish': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '④P6：发布 FlowGraph 定义版本（不可变快照，与运行分离）；校验图→contentHash→版本递增；同内容也允许新版本以便评测',
    input: project
      .extend({ definitionId: flowId, name: z.string().min(1).max(120), graph: FlowGraphSchema })
      .strict()
  },
  'flowGraphDefinition.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '④P6：列出本项目的图定义（每个 definitionId 的最新版本）；只读',
    input: project
  },
  'flowGraphDefinition.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '④P6：读取图定义（指定版本或最新）；只读',
    input: project
      .extend({ definitionId: flowId, version: z.number().int().positive().optional() })
      .strict()
  },
  'flowGraphDefinition.diff': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '④P6：比较两个图定义版本的名称/总目标/节点（增删改）/数据边（增删）；只读纯函数',
    input: project
      .extend({
        definitionId: flowId,
        versionA: z.number().int().positive(),
        versionB: z.number().int().positive()
      })
      .strict()
  },
  'flowAgent.catalog': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取当前打开画布的 Agent 能力目录（可用文本模型、受控工具、固定版本技能摘要、可编排能力：节点能力 + 已发布节点流，含端口/参与形态/成本/网络/可调度性与不可调度原因）；要求项目已在桌面打开，不返回技能指令正文',
    input: project
  },
  'flowAgent.collaboration': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取指定 Agent 任务的协作记录（目标/消息/固定输入/候选成果）；指定 discussionProtocol=scoped-v2 才返回本轮可明确选择的讨论范围。只读，不写意见、选择或继续',
    input: project.extend({ nodeId, discussionProtocol: z.literal('scoped-v2').optional() }).strict()
  },
  // F8 收官：协作事件写入（与 GUI 面板同一宿主实例与同一任务表）。
  // 外部主体身份：提交里显式声明 actor=external，落在协作事件上，与人工输入可区分；
  // discuss/revise 会真实调用模型，因此先走与 IPC 入口同一的工具调用预检。
  'flowAgent.cooperate': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    // submit / accepted=true 是人工决定：返回前等人在 GUI 点「允许」。
    interactive: true,
    description:
      '向指定 Agent 任务写入一次协作事件（note/discuss/submit/revise），与 GUI 共用宿主与任务表；discuss/revise 可能真实调用模型并先做预检。scoped-v2 仅讨论本轮授权材料；只有附 discussionSelection 才包含明确选择的工作稿或当轮事件，讨论不可执行或采纳。事件标记 actor=external，版本由宿主核对。action=submit 或 accepted=true 属人工决定，外部需人在桌面允许；拒绝/超时/无桌面不提交决定。',
    input: project
      .extend({
        nodeId,
        taskId: flowId,
        waitRevision: z.number().int().nonnegative(),
        revision: z.number().int().nonnegative(),
        eventId: flowId,
        action: z.enum(['note', 'discuss', 'submit', 'revise']),
        text: z.string().max(4096),
        accepted: z.boolean().optional(),
        decision: HumanDecisionActionSchema.optional(),
        gateId: HumanGateIdSchema.optional(),
        editedOutput: HumanEditedOutputSchema.optional(),
        handoffNote: HandoffNoteSchema.optional(),
        selectedOutputs: z.array(flowAssetRef).max(128).optional(),
        selectedInputs: z.array(flowAssetRef).max(128).optional(),
        discussionSelection: ScopedDiscussionSelectionSchema.optional()
      })
      .strict()
  },
  // F8：运行控制。它们只经由"启动时创建的那一个宿主实例"执行（见 flow-bridge），
  // 因此不会出现两个权威；start/continue 的第一道闸门是模型工具调用预检，
  // 预检失败发生在任何模型请求之前（付费路径不会被偷偷触发）。
  'flowAgent.run': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    // A continue may wait for approval before using the full active budget.
    responseTimeoutMs: INTERACTIVE_RESPONSE_TIMEOUT_MS + AGENT_FLOW_MAX_ACTIVE_MS,
    // action=continue 命中人工等待时，返回前等人在 GUI 点「允许继续」。
    interactive: true,
    description:
      '在当前打开的 Agent 节点上启动/继续/对账/恢复内部 Agent 运行（与 GUI 面板同一宿主实例与同一任务账本）；start/continue 先做模型工具调用预检，失败发生在任何模型请求之前；FLOW_CONTEXT_OVER_BUDGET 的 continue 可携带 contextMaterial，main 先让人在桌面预览材料并确认后再转发；不新建宿主、不伪造运行身份',
    input: project
      .extend({
        nodeId,
        action: z.enum(['start', 'continue', 'reconcile', 'restore']),
        methodVersion: MethodSelectionSchema.optional(),
        eventId: flowId.optional(),
        expectedTaskId: flowId.optional(),
        expectedWaitRevision: z.number().int().nonnegative().optional(),
        /** BL-40：上下文超限等待的替代材料；main 会先让人在桌面预览并确认。 */
        contextMaterial: HandoffNoteSchema.optional()
      })
      .strict()
  },
  'flowAgent.pause': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '请求暂停当前打开的 Agent 任务（下一次安全点生效）；任务不存在如实返回 NOT_FOUND，不伪造暂停结果；可带 expectedTaskId 防止误停替代任务',
    input: project.extend({ nodeId, expectedTaskId: flowId.optional() }).strict()
  },
  'flowAgent.stop': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description:
      '停止当前打开的 Agent 任务（与 GUI 停止按钮同一宿主方法）；调用后的终态仍以 flowAgent.inspect 读取的账本事实为准；可带 expectedTaskId 绑定原任务',
    input: project.extend({ nodeId, expectedTaskId: flowId.optional() }).strict()
  },
  // F8 历史兼容：内置上帝 Agent（role=builder）已退役，新外部建图统一走 graph.patch.propose / graph.patch.confirm。
  'flowAgent.build.inspect': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '【已废弃，仅历史兼容】读取旧 builder 角色的建图预览；内置上帝 Agent 已退役，新外部建图请改用 graph.patch.propose / graph.patch.confirm',
    input: project.extend({ nodeId, buildId: flowId.optional() }).strict()
  },
  'flowAgent.build.propose': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    responseTimeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
    description:
      '【已废弃，仅历史兼容】在旧 builder 角色的 Agent 节点上生成预览；内置上帝 Agent 已退役，新外部建图请改用 graph.patch.propose（支持全部 34 节点与幽灵预览）',
    input: project.extend({ nodeId }).strict()
  },
  'flowAgent.build.commit': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    // 人工决定：返回前等人在 GUI 点「允许落画布」。
    interactive: true,
    description:
      '【已废弃，仅历史兼容】提交旧 builder 建图预览（人工决定需桌面确认）；内置上帝 Agent 已退役，新外部建图请改用 graph.patch.confirm',
    input: project.extend({ nodeId, buildId }).strict()
  },
  // F8 收官：模型审核（FlowReviewHost，同一实例）。审核结论由模型产生，外部只能提交与读取。
  'flowAgent.review': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    responseTimeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
    description:
      '在 ai-review 节点上提交一次模型审核并读取报告（与 GUI 同一 FlowReviewHost 与同一证据/预算规则）；审核结论由模型产生，外部不能改写为通过；需要已验证工具调用能力的模型，模型预检失败时零模型请求；request/trace/span 由 main 生成',
    input: project.extend({ nodeId }).strict()
  },
  // C3：状态机外部事件——与 GUI「提交事件」按钮同一语义（写 meta.stateMachinePending，
  // 运行节点时由 stateMachineExecutor 校验修订与迁移并推进）；外部不能直接改状态。
  'flowStateMachine.submitEvent': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    // 人工决定：外部代拟人工事件前必须由人在 GUI 确认。
    interactive: true,
    description:
      '向状态机节点提交一个人工事件（与 GUI 提交事件按钮同一待处理写入）；携带观察到的 expectedRevision，过期提交拒绝；事件合法性与迁移在运行节点时由同一执行器校验；要求目标项目已在桌面打开；BL-01：这是人工决定，外部调用会在桌面弹出确认，只有人点允许才生效，拒绝/超时/无桌面分别返回 HUMAN_DENIED / HUMAN_DECISION_TIMEOUT / DESKTOP_UNAVAILABLE（均零副作用）',
    input: project
      .extend({
        nodeId,
        event: z.string().trim().min(1).max(120),
        expectedRevision: z.number().int().min(1),
        eventId: flowId.optional()
      })
      .strict()
  },
  'flowStateMachine.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取状态机节点的当前阶段/修订/合法出边事件与待处理提交（只读持久化事实；未运行时按配置初始阶段与修订 1 返回）',
    input: project.extend({ nodeId }).strict()
  },
  // C4：纯人工任务外部提交——与 GUI「提交结果」按钮同一语义（写 meta.humanTaskPending，
  // 运行节点时由 humanTaskExecutor 校验修订/去重并交付）；外部不能直接改完成状态。
  'humanTask.submit': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    // 人工决定：返回前等人在 GUI 点「允许提交」。
    interactive: true,
    description:
      '向人工任务节点提交结果（与 GUI 提交结果按钮同一待处理写入）；携带观察到的 expectedRevision，过期提交拒绝；结果类型须与节点声明一致；完成状态在运行节点时由同一执行器校验；要求目标项目已在桌面打开；BL-01：这是人工决定，外部调用会在桌面弹出确认，只有人点允许才生效，拒绝/超时/无桌面分别返回 HUMAN_DENIED / HUMAN_DECISION_TIMEOUT / DESKTOP_UNAVAILABLE（均零副作用）',
    input: project
      .extend({
        nodeId,
        expectedRevision: z.number().int().min(1),
        submissionId: flowId.optional(),
        handoffNote: HandoffNoteSchema.optional(),
        value: HumanTaskValueSchema
      })
      .strict()
  },
  'humanTask.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取人工任务节点的当前状态/修订/已交付结果与待处理提交（只读持久化事实；未运行时按 pending 修订 1 返回）',
    input: project.extend({ nodeId }).strict()
  }
} as const

const canvasVersionDto = z.object({
            buildId: flowId,
            diverged: z.boolean(),
            sourceGraph: z.object({
              definitionId: flowId, version: z.number().int().positive(), contentHash: z.string().max(80)
            }).strict().optional()
          }).strict().optional()

export const FLOW_AGENTS_OUTPUTS = {
  'flowMethod.export': project.extend({methodPackage:PackageSchema}).strict(),
  'flowMethod.importPreview': project.extend({preview:graphPreviewView}).strict(),
  'flowAgent.inspect': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      /**
       * desktop-host：权威宿主判定（含会话恢复提示）；ledger-only：任务处于运行/待启动，
       * 外部只读账本事实，不判定 AGENT_SESSION_LOST（那是桌面宿主本地知识）。
       */
      ownership: z.enum(['desktop-host', 'ledger-only']),
      task: flowTaskView.nullable()
    })
    .strict(),
  'flowStage.context.preview': z
    .object({
      projectId: identifier,
      nodeId,
      preview: z
        .object({
          stageKey: flowId,
          manifestHash: z.string().max(80),
          entries: z
            .array(
              z
                .object({
                  sourceStageKey: flowId,
                  path: z.string().max(256),
                  kind: z.string().max(20),
                  bytes: z.number().int().nonnegative(),
                  required: z.boolean(),
                  purpose: z.string().max(256).optional(),
                  value: z.unknown().optional()
                })
                .strict()
            )
            .max(128),
          missing: z.array(z.record(z.string(), z.unknown())).max(128),
          dropped: z.array(z.record(z.string(), z.unknown())).max(128),
          budget: z
            .object({
              limitBytes: z.number().int().positive(),
              usedBytes: z.number().int().nonnegative(),
              exceeded: z.boolean()
            })
            .strict(),
          blocking: z.boolean()
        })
        .strict()
        .nullable()
    })
    .strict(),
  'flowStage.reworkPreview': z
    .object({
      projectId: identifier,
      nodeId,
      impact: z
        .object({
          stageKey: z.string(),
          stageIndex: z.number().int().positive(),
          round: z.number().int().nonnegative(),
          nextRound: z.number().int().nonnegative(),
          maxRounds: z.number().int().positive(),
          willRerunStages: z
            .array(z.object({ stageKey: z.string(), nodeId: z.string() }).strict())
            .max(64),
          staleDeliveries: z
            .array(
              z
                .object({
                  stageKey: z.string(),
                  nodeId: z.string(),
                  acceptedAt: z.number().int().nonnegative(),
                  outputCount: z.number().int().nonnegative()
                })
                .strict()
            )
            .max(128),
          keptDeliveries: z.number().int().nonnegative(),
          activeChildCount: z.number().int().nonnegative(),
          canRework: z.boolean(),
          blockedReason: z.string().optional()
        })
        .strict()
        .nullable()
    })
    .strict(),
  'flowStage.rework': z
    .object({
      projectId: identifier,
      nodeId,
      task: flowTaskView.nullable()
    })
    .strict(),
  'flowDefinition.publish': z
    .object({ projectId: identifier, definition: flowDefinitionDto })
    .strict(),
  'flowDefinition.list': z
    .object({ projectId: identifier, definitions: z.array(flowDefinitionDto).max(256) })
    .strict(),
  'flowDefinition.get': z
    .object({ projectId: identifier, definition: flowDefinitionDto.nullable() })
    .strict(),
  'flowDefinition.diff': z
    .object({
      projectId: identifier,
      definitionId: flowId,
      diff: z
        .object({
          nameChanged: z.boolean(),
          goalChanged: z.boolean(),
          stages: z
            .array(
              z
                .object({
                  stageKey: flowId,
                  change: z.enum(['added', 'removed', 'changed']),
                  fields: z.array(z.string().max(40)).max(16).optional()
                })
                .strict()
            )
            .max(64)
        })
        .strict()
    })
    .strict(),
  'flowRun.overview': z
    .object({
      projectId: identifier,
      canvasVersion: canvasVersionDto,
      overview: z
        .object({
          projectId: identifier,
          nodeId: flowId,
          taskId: flowId,
          state: z.enum([
            'ready',
            'running',
            'waiting',
            'blocked',
            'completed',
            'failed',
            'cancelled'
          ]),
          phase: z.string().max(80),
          revision: z.number().int().nonnegative(),
          goal: z.string().max(16384),
          paused: z.boolean(),
          code: z.string().max(120).optional(),
          waitRevision: z.number().int().nonnegative().optional(),
          waitReason: flowTaskView.shape.waitReason,
          canResumeDispatch: z.boolean().optional(),
          selectiveRefreshHumanWait: z.object({
            nodeId: flowId, taskId: flowId, waitRevision: z.number().int().positive().safe(),
            inputPlanHash: z.string().regex(/^sha256:[a-f0-9]{64}$/)
          }).strict().optional(),
          contextMaterialWait: z.object({
            stageKey: flowId,
            waitRevision: z.number().int().nonnegative(),
            limitBytes: z.number().int().positive().optional(),
            retainedBytes: z.number().int().nonnegative().optional()
          }).strict().optional(),
          executionMode: z.enum(['model', 'fixed-order', 'graph']).optional(),
          sourceGraph: z.object({
            definitionId: flowId, version: z.number().int().positive(), contentHash: z.string().max(80)
          }).strict().optional(),
          canvasVersion: canvasVersionDto,
          staleNodeIds: z.array(flowId).max(64).optional(),
          skippedNodeIds: z.array(flowId).max(64).optional(),
          stalledNodeIds: z.array(flowId).max(64).optional(),
          graph: z.object({
            name: z.string().max(120),
            entry: flowId,
            roles: z.array(z.object({ roleId: flowId, name: z.string().max(120) }).strict()).max(16).optional(),
            exits: z.array(flowId).max(16),
            nodes: z.array(z.object({
              nodeId: flowId,
              title: z.string().max(120),
              kind: z.string().max(40),
              participation: z.string().max(40),
              humanRole: flowId.optional(),
              review: z.object({
                criteria: z.string().max(4096),
                rejectPolicy: z.enum(['rework', 'stop']),
                maxReworks: z.number().int().nonnegative()
              }).strict().optional()
            }).strict()).max(64),
            edges: z.array(z.object({
              from: flowId, to: flowId, kind: z.string().max(40)
            }).strict()).max(256)
          }).strict().optional(),
          reviews: z.array(z.object({
            nodeId: flowId,
            state: z.string().max(40),
            round: z.number().int().nonnegative(),
            responsibleNodeId: flowId.optional(),
            passed: z.boolean().optional(),
            feedback: z.string().max(16384).optional()
          }).strict()).max(64).optional(),
          children: z
            .array(
              z
                .object({
                  nodeId: flowId,
                  taskId: flowId,
                  state: z.string().max(40),
                  goal: z.string().max(8192).optional(),
                  waitKind: z.enum(['human', 'reconcile', 'tool', 'host']).optional(),
                  adoptionPending: z.literal(true).optional(),
                  compositeWait: z.object({ runId: flowId, stepKey: flowId }).strict().optional()
                })
                .strict()
            )
            .max(128),
          events: z
            .array(
              z
                .object({
                  eventId: flowId,
                  revision: z.number().int().nonnegative(),
                  event: z.string().max(120),
                  state: z.string().max(80),
                  source: z.enum(['user', 'agent']),
                  actorSource: z.string().max(145).optional()
                })
                .strict()
            )
            .max(2000)
        })
        .strict()
        .nullable()
    })
    .strict(),
  'flowGraph.validate': z
    .object({
      ok: z.boolean(),
      errors: z
        .array(
          z
            .object({
              code: z.string().max(80),
              nodeId: flowId.optional(),
              message: z.string().max(FLOW_GRAPH_ERROR_MESSAGE_LIMIT)
            })
            .strict()
        )
        .max(FLOW_GRAPH_ERROR_LIMIT)
    })
    .strict(),
  'flowGraph.compile': z
    .object({
      ok: z.boolean(),
      compiled: z
        .object({
          nodes: z
            .array(
              z
                .object({
                  id: flowId,
                  type: z.string().max(40),
                  title: z.string().max(200),
                  text: z.string().max(65536),
                  config: z.string().max(262144),
                  contractVersion: z.number().int().nonnegative(),
                  x: z.number(),
                  y: z.number()
                })
                .strict()
            )
            .max(128),
          edges: z
            .array(
              z
                .object({
                  from: z.object({ nodeId: flowId, portId: flowId }).strict(),
                  to: z.object({ nodeId: flowId, portId: flowId }).strict()
                })
                .strict()
            )
            .max(256),
          coordinatorNodeId: flowId,
          stateNodeId: flowId
        })
        .strict()
        .nullable(),
      errors: z
        .array(
          z
            .object({
              code: z.string().max(80),
              nodeId: flowId.optional(),
              message: z.string().max(FLOW_GRAPH_ERROR_MESSAGE_LIMIT)
            })
            .strict()
        )
        .max(FLOW_GRAPH_ERROR_LIMIT)
    })
    .strict(),
  'flowPlan.suggest': FlowPlanReply,
  'flowGraph.propose': z
    .object({
      ok: z.boolean(),
      preview: graphPreviewView.nullable(),
      errors: z.array(graphError).max(64)
    })
    .strict(),
  'flowGraph.preview': z
    .object({ projectId: identifier, preview: graphPreviewView.nullable() })
    .strict(),
  'flowGraph.list': z
    .object({ projectId: identifier, previews: z.array(graphPreviewView).max(64) })
    .strict(),
  'flowGraph.discard': z
    .object({ projectId: identifier, preview: graphPreviewView })
    .strict(),
  'flowGraph.confirm': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      preview: graphPreviewView,
      committedNodeIds: z.array(flowId).max(128)
    })
    .strict(),
  'flowGraph.proposeFromDefinition': z
    .object({
      ok: z.boolean(),
      preview: graphPreviewView.nullable(),
      errors: z.array(graphError).max(64)
    })
    .strict(),
  'flowGraphDefinition.publish': z
    .object({ projectId: identifier, definition: graphDefinitionView })
    .strict(),
  'flowGraphDefinition.list': z
    .object({ projectId: identifier, definitions: z.array(graphDefinitionView).max(128) })
    .strict(),
  'flowGraphDefinition.get': z
    .object({ projectId: identifier, definition: graphDefinitionView.nullable() })
    .strict(),
  'flowGraphDefinition.diff': z
    .object({ projectId: identifier, definitionId: flowId, diff: graphDefinitionDiffView })
    .strict(),
  'flowAgent.catalog': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      models: z
        .array(
          z
            .object({
              id: z.string().max(200),
              name: z.string().max(200),
              imageInput: z.boolean().optional(),
              audioInput: z.boolean().optional()
            })
            .strict()
        )
        .max(100),
      tools: z
        .array(
          z
            .object({
              id: z.string().max(80),
              version: z.string().max(40),
              name: z.string().max(200)
            })
            .strict()
        )
        .max(50),
      skills: z
        .array(
          z
            .object({
              id: flowId,
              version: flowId,
              name: z.string().max(120),
              description: z.string().max(1000)
            })
            .strict()
        )
        .max(200),
      /** BL-10 / NF-13：能力目录（节点注册表 + 已发布节点流自动生成）。 */
      capabilities: z.array(capabilityDescriptorDtoSchema).max(400)
    })
    .strict(),
  'flowAgent.collaboration': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      task: flowTaskView,
      goal: z.string().max(32768),
      revision: z.number().int().nonnegative(),
      messages: z
        .array(
          z
            .object({
              eventId: flowId,
              kind: z.string().max(40),
              text: z.string().max(4096),
              handoffNote: HandoffNoteSchema.optional(),
              actor: CollaborationActorSchema.optional(),
              reply: z.string().max(4096).optional()
            })
            .strict()
        )
        .max(100),
      inputs: z.array(flowAssetRef).max(256),
      candidates: z.array(flowAssetRef).max(128),
      effectiveInputs: EffectiveCollaborationInputsSchema.optional(),
      /** AF-04：当前工作稿正文（最近一次已提交候选成果）；无候选时缺省。加性可选字段。 */
      workingDraft: z.string().max(1048576).optional(),
      discussionContext: ScopedDiscussionContextSchema.optional()
    })
    .strict(),
  'flowAgent.cooperate': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      task: flowTaskView,
      goal: z.string().max(32768),
      revision: z.number().int().nonnegative(),
      messages: z
        .array(
          z
            .object({
              eventId: flowId,
              kind: z.string().max(40),
              text: z.string().max(4096),
              handoffNote: HandoffNoteSchema.optional(),
              actor: CollaborationActorSchema.optional(),
              reply: z.string().max(4096).optional()
            })
            .strict()
        )
        .max(100),
      inputs: z.array(flowAssetRef).max(256),
      candidates: z.array(flowAssetRef).max(128),
      effectiveInputs: EffectiveCollaborationInputsSchema.optional(),
      /** 与 collaboration 相同：真实宿主已有候选成果时携带当前工作稿。 */
      workingDraft: z.string().max(1048576).optional(),
      discussionContext: ScopedDiscussionContextSchema.optional()
    })
    .strict(),
  'flowAgent.run': z
    .object({
      projectId: identifier,
      nodeId,
      task: flowTaskView,
      historicalReplay: z.literal(true).optional(),
      /** 本次运行产生的固定资产引用（结构与宿主持有的一致，外部只读）。 */
      refs: z.array(z.json()).max(128),
      /** out-text / out-json 等端口产物（只读投影，不改画布）。 */
      outputs: z.record(z.string(), z.json())
    })
    .strict(),
  'flowAgent.pause': z.object({ projectId: identifier, nodeId, task: flowTaskView }).strict(),
  'flowAgent.stop': z.object({ projectId: identifier, nodeId, task: flowTaskView }).strict(),
  'flowAgent.build.inspect': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      build: buildPreviewDto.nullable()
    })
    .strict(),
  'flowAgent.build.propose': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      build: buildPreviewDto
    })
    .strict(),
  'flowAgent.build.commit': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      build: buildPreviewDto,
      /** 已持久化的建图节点 ID（外部可再用 graph.get/node.get 核对）。 */
      committedNodeIds: z.array(flowId).max(64)
    })
    .strict(),
  'flowAgent.review': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      decision: reviewDecisionDto
    })
    .strict(),
  'flowStateMachine.submitEvent': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      /** 提交时观察到的实例修订（待处理事件基于它，运行节点时校验）。 */
      revision: z.number().int().min(1),
      eventId: flowId,
      event: z.string().max(120),
      pending: z.literal(true)
    })
    .strict(),
  'flowStateMachine.get': z
    .object({
      projectId: identifier,
      nodeId,
      state: z.string().max(120),
      revision: z.number().int().min(1),
      legalEvents: z.array(z.string().max(120)).max(256),
      pending: z
        .object({
          eventId: flowId,
          event: z.string().max(120),
          expectedRevision: z.number().int().min(1)
        })
        .strict()
        .nullable()
    })
    .strict(),
  'humanTask.submit': z
    .object({
      projectId: identifier,
      nodeId,
      graphVersion: z.number().int().nonnegative(),
      revision: z.number().int().min(1),
      submissionId: flowId,
      pending: z.literal(true)
    })
    .strict(),
  'humanTask.get': z
    .object({
      projectId: identifier,
      nodeId,
      status: z.enum(['pending', 'completed']),
      revision: z.number().int().min(1),
      outputType: z.enum(['text', 'json', 'image', 'video']),
      result: HumanTaskValueSchema.nullable(),
      handoffNote: HandoffNoteSchema.optional(),
      pending: z
        .object({ submissionId: flowId, expectedRevision: z.number().int().min(1) })
        .strict()
        .nullable()
    })
    .strict()
} as const
