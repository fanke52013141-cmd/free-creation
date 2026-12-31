/**
 * 外部接入的**自描述元数据**（B 组优化）：
 * - `OPERATION_REQUIREMENTS`：每个操作需要先满足什么（画布已打开 / Agent 节点 / 已配置模型…）
 * - `ACCESS_ERROR_CATALOG`：可能返回的业务错误码及含义（机器可读）
 *
 * 为什么需要：很多操作有硬前置（节点库只收 chat/agent 节点、物化要求目标画布已打开、
 * Flow 需要已配置模型）。在此之前 Agent 只能靠试错撞出 `CHAT_NODE_REQUIRED` 这类码，
 * 也无法枚举"我可能收到哪些错误码"。这两张表通过 `capability.list` 暴露给客户端。
 *
 * 维护约束（2026-11-20 规范审查）：本表只登记 Registry 实际注册的操作 ID；
 * 操作总数以 `docs/local-agent-access/generated/contracts.json` 为唯一机器真值，
 * 文档与注释不得手写"当前共 N 项"式计数。幽灵条目（引用未注册操作）会让
 * capability.list 自相矛盾，登记新操作时必须同包核对本表。
 */

/** 前置条件键：稳定的机器可读标识（不要用自然语言）。 */
export const OPERATION_REQUIREMENTS: Record<string, readonly string[]> = {
  // 需要目标项目已在桌面画布中打开
  'graph.get': ['openProject'],
  'graph.runPlan': ['openProject'],
  'graph.execute': ['openProject', 'canvasRunPlan'],
  'graph.patch': ['openProject'],
  'graph.patch.propose': ['openProject'],
  'graph.patch.confirm': ['openProject'],
  'graph.patch.discard': ['openProject'],
  'node.get': ['openProject'],
  'node.execute': ['openProject', 'verifiedModel'],
  'run.get': ['openProject'],
  'run.wait': ['openProject'],
  'run.verify': ['openProject'],
  'run.recoveryPrecheck': ['project'],
  'run.recover': ['project'],
  'run.resume': ['openProject'],
  'run.cancel': ['openProject'],
  'output.get': ['openProject'],
  'canvas.history': ['openProject'],
  'canvas.selection.get': ['openProject'],
  'history.restore.request': ['openProject', 'snapshot'],
  'history.restore.status': ['openProject'],
  'project.save': ['openProject'],
  'project.update': ['openProject'],
  'project.close': ['openProject'],
  'project.nodeVisibility.set': ['openProject'],
  'project.creative.get': ['project'],
  'project.creative.update': ['project'],
  'project.creativeAnchor.upsert': ['project'],
  'project.creativeAnchor.confirm': ['openProject'],
  'project.creativeAnchor.disable': ['project'],
  'project.generationConcurrency.get': ['project'],
  'project.generationConcurrency.set': ['project'],
  'flowPlan.suggest':['openProject','stageWorkspaceV1','verifiedModel'],
  'flowMethod.export': ['openProject', 'stageWorkspaceV1'],
  'flowMethod.importPreview': ['openProject', 'stageWorkspaceV1'],
  'flowAgent.catalog': ['openProject'],
  'flowAgent.inspect': ['openProject', 'agentNode'],
  'flowStage.list': ['openProject', 'stageWorkspaceV1'],
  'flowStage.get': ['openProject', 'stageWorkspaceV1'],
  'flowStage.open': ['openProject', 'stageWorkspaceV1'],
  'flowStage.save': ['openProject', 'stageWorkspaceV1'],
  'flowStage.fork': ['openProject', 'stageWorkspaceV1'],
  'flowStage.archive': ['openProject', 'stageWorkspaceV1'],
  'flowStage.context': ['openProject', 'stageWorkspaceV1'],
  'flowStage.discuss': ['openProject', 'stageWorkspaceV1'],
  'flowStage.discussionScope': ['openProject', 'stageWorkspaceV1'],
  'flowStage.authorizeDiscussion': ['openProject', 'stageWorkspaceV1', 'desktopConfirmation'],
  'flowStage.revokeDiscussion': ['openProject', 'stageWorkspaceV1'],
  'flowStage.requestAccess': ['openProject', 'stageWorkspaceV1', 'desktopConfirmation'],
  'flowStage.revokeAccess': ['openProject', 'stageWorkspaceV1'],
  'flowStage.feature': ['openProject'],
  'flowStage.revisionHistory.list': ['openProject','stageWorkspaceV1'],
  'flowStage.revisionHistory.clone': ['openProject','stageWorkspaceV1','desktopConfirmation'],
  'flowStage.refresh.discover':['openProject','stageWorkspaceV1'],
  'flowStage.refresh.resume':['openProject','stageWorkspaceV1','desktopConfirmation','humanSubmission'],
  'flowStage.refresh.preview':['openProject','stageWorkspaceV1'],
  'flowStage.refresh.apply':['openProject','stageWorkspaceV1','desktopConfirmation'],
  'flowStage.refresh.inspect':['openProject','stageWorkspaceV1'],
  'flowStage.refresh.recover':['openProject','stageWorkspaceV1'],
  'flowStage.previewAdoption': ['openProject','stageWorkspaceV1'],
  'flowStage.applyAdoption': ['openProject','stageWorkspaceV1','desktopConfirmation'],
  'flowStage.inspectAdoption': ['openProject','stageWorkspaceV1'],
  'flowStage.recoverAdoption': ['openProject','stageWorkspaceV1'],
  'flowStage.cancelAdoption': ['openProject','stageWorkspaceV1'],
  'flowStage.context.preview': ['openProject', 'agentNode'],
  'flowStage.rework': ['openProject', 'agentNode'],
  'flowStage.reworkPreview': ['openProject', 'agentNode'],
  'flowDefinition.publish': ['openProject', 'agentNode'],
  'flowDefinition.list': ['openProject'],
  'flowDefinition.get': ['openProject'],
  'flowDefinition.diff': ['openProject'],
  'flowAgent.collaboration': ['openProject', 'agentNode', 'agentTask'],
  'flowAgent.cooperate': ['openProject', 'agentNode', 'agentTask'],
  'flowAgent.run': ['openProject', 'agentNode', 'verifiedModel'],
  'flowAgent.pause': ['openProject', 'agentNode', 'agentTask'],
  'flowAgent.stop': ['openProject', 'agentNode', 'agentTask'],
  'flowAgent.build.inspect': ['openProject', 'agentNode'],
  'flowAgent.build.propose': ['openProject', 'agentNode', 'verifiedModel'],
  'flowAgent.build.commit': ['openProject', 'agentNode', 'buildPreview'],
  'flowAgent.review': ['openProject', 'agentNode', 'verifiedModel'],
  'humanTask.submit': ['openProject'],
  'humanTask.get': ['openProject'],
  'flow.command.lookup': ['openProject'],
  'flow.command.availability': ['openProject'],
  'flow.command.check': ['openProject', 'command'],
  'flow.command.reconcile': ['openProject'],
  'flow.command.dispatch': ['openProject', 'command'],
  'flow.command.abort': ['openProject', 'command'],
  'flowAsset.submit': ['openProject', 'node'],
  'flowAsset.read': ['openProject', 'flowAsset'],
  'library.resource.materialize': ['openProject'],
  'library.materialization.discard': ['openProject'],
  'node.library.save': ['openProject', 'chatNode'],
  'node.library.insert': ['openProject', 'nodeLibraryEntry'],
  'node.library.duplicate': ['nodeLibraryEntry'],
  'node.library.update': ['nodeLibraryEntry'],
  'node.library.delete': ['nodeLibraryEntry'],
  'node.library.get': ['nodeLibraryEntry'],
  'composite.search': [],
  'composite.planFromSelection': ['openProject'],
  'composite.get': [],
  'composite.expand': ['openProject'],
  'composite.execute': ['openWorkbench','costConfirm'],
  'composite.run.retry': ['openWorkbench'],
  'composite.run.resume': ['openWorkbench'],
  'composite.draft.get': [],
  'composite.draft.save': [],
  'composite.validate': [],
  'composite.publish': [],
  'composite.archive': [],
  'composite.references': [],
  'composite.delete': [],
  'composite.upgrade.preview': ['openProject'],
  'composite.upgrade.apply': ['openProject'],
  'composite.run.get': [],
  'composite.version.list': [],
  'composite.run.list': [],
  'node.library.compose': ['nodeLibraryEntry'],
  'skill.catalog': ['openProject'],
  'chat.skill.list': ['openProject', 'chatNode'],
  'chat.skill.bind': ['openProject', 'chatNode'],
  'chat.read': ['openProject', 'chatNode'],
  'chat.messages': ['openProject', 'chatNode'],
  'provider.testConnection': ['savedProvider', 'networkConfirm'],
  'pi.capability.list': ['openProject', 'node'],
  'pi.capability.configure': ['openProject', 'node', 'desktopApproval'],
  'webSearch.run': ['savedConnection', 'networkConfirm', 'costConfirm'],
  'model.validate': ['savedConnection', 'modelDefinition', 'networkConfirm', 'costConfirm'],
  'model.definition.save': ['savedConnection'],
  'model.customHttp.validateConfig': [],
  'model.customHttp.importCurl': [],
  'model.binding.save': ['savedConnection', 'modelDefinition'],
  'model.binding.resolve': ['savedConnection', 'modelDefinition'],
  'provider.package.seal': ['activeLicense', 'recipientCredential'],
  'provider.package.preview': ['activeLicense', 'keyPackage'],
  'environment.videoEngine.install': ['pythonRuntime', 'installConfirm'],
  'media.import': ['project'],
  'media.batchExport': ['project'],
  'media.planPlacement': ['project'],
  'media.getRecipe': ['project', 'projectMedia'],
  'project.export': ['openProject'],
  'project.exportStructure': ['savedCanvasSnapshot'],
  'project.import': ['exportRootPackage'],
  'project.importStructure': ['exportRootPackage'],
  'library.import': ['exportRootPackage'],
  'history.restore': ['openProject', 'snapshot'],
  'history.restore.precheck': ['snapshot'],
  'history.snapshot.create': ['openProject'],
  'history.recovery.resolve': ['pendingRecovery'],
  'skill.install': ['skillPackage'],
  'workspace.palettePreferences.save': ['none'],
  'diagnostics.exportBundle': ['diagnosticsStore']
}

/** 业务错误码目录：code → 人读含义 + 调用方该做什么。 */
import { WORKSPACE_ERRORS } from '../agent-flow/workspace-errors'
export const ACCESS_ERROR_CATALOG: readonly { code: string; meaning: string; hint: string }[] = [
  ...Object.entries(WORKSPACE_ERRORS).map(([code,meaning])=>({code,meaning,hint:'查看当前阶段和分支状态，必要时重新确认权限；不自动重发。'})),
  {
    code: 'SKILL_CATALOG_PROJECT_INACTIVE',
    meaning: '技能目录要求目标项目已在桌面打开且有可信本机保存',
    hint: '在桌面打开目标项目并保存，再按同一 projectId 查询'
  },
  {
    code: 'SKILL_CATALOG_SOURCE_CORRUPT',
    meaning: '指定技能目录来源的记录无法验证',
    hint: '核对来源，不要切换到另一来源同名版本来绕过校验'
  },
  {
    code: 'SKILL_CATALOG_SOURCE_UNAVAILABLE',
    meaning: '暂时无法读取指定技能目录来源',
    hint: '检查本机项目与能力库，再刷新只读目录'
  },
  { code: 'PI_NOT_GRANTED', meaning: '节点未获当前版本授权', hint: '核对 pi.capability.list 并在桌面确认 grant' },
  { code: 'PI_CONFIRM_REQUIRED', meaning: '本机用户未同意', hint: '不要自动重试' },
  { code: 'PI_REVISION_MISMATCH', meaning: '技能或工具内容已变更', hint: '重新测试服务并核对版本后再授权' },
  {
    code: 'AUTH_FAILED',
    meaning: '本机授权已失效或未通过，外部操作被拒绝',
    hint: '在桌面重新激活/续期授权后重试；不要重放未知副作用'
  },
  {
    code: 'UNSUPPORTED_OPERATION_VERSION',
    meaning: '调用方请求的操作版本与服务端声明不一致',
    hint: '重新读取 capability.list/contracts，按声明的 operationVersion 调用'
  },
  {
    code: 'INVALID_INPUT',
    meaning: '入参不符合契约（缺字段/类型/格式/多余字段）',
    hint: '按 inputSchema 修正；detail 给出字段路径与原因'
  },
  {
    code: 'UNSUPPORTED_OPERATION',
    meaning: '该操作不存在或未开放',
    hint: '以 capability.list 为准，不要猜操作名'
  },
  { code: 'NOT_FOUND', meaning: '目标对象不存在', hint: '先 list/get 确认 ID' },
  {
    code: 'CREATIVE_REVISION_CONFLICT',
    meaning: '项目创作档案已被其他入口更新',
    hint: '重新调用 project.creative.get 读取最新 creativeRevision 后再提交，不要盲目覆盖'
  },
  { code: 'ANCHOR_NOT_FOUND', meaning: '视觉参考锚点不存在', hint: '先 project.creative.get 查看现有锚点 ID' },
  {
    code: 'ANCHOR_DISABLED',
    meaning: '锚点已停用',
    hint: '重新 proposal 为新候选锚点，确认由桌面用户完成'
  },
  {
    code: 'ANCHOR_MEDIA_MISSING',
    meaning: '锚点引用的媒体文件或索引不存在',
    hint: '重新导入或选择当前项目内的媒体，不要继续引用已删除媒体'
  },
  {
    code: 'ANCHOR_MEDIA_CHANGED',
    meaning: '已确认锚点的媒体内容发生了变化',
    hint: '重新 upsert 为候选锚点并请用户再次确认，不要静默沿用旧摘要'
  },
  {
    code: 'ANCHOR_MEDIA_NOT_IN_PROJECT',
    meaning: '锚点引用的媒体不属于当前项目',
    hint: '先 media.list 确认当前项目的媒体 ID'
  },
  {
    code: 'CREATIVE_ANCHOR_LIMIT',
    meaning: '视觉参考锚点数量达到上限',
    hint: '停用不用的锚点或删除旧候选后再添加'
  },
  { code: 'NODE_NOT_FOUND', meaning: '画布中找不到该节点', hint: '先 graph.get 取现有 nodeId' },
  { code: 'SELECTION_LIMIT_EXCEEDED', meaning: '画布选区超过 256 个对象', hint: '缩小选区再读取；不会发送部分结果' },
  { code: 'MEDIA_NOT_FOUND', meaning: '媒体不存在或不属于该项目', hint: '先 media.list 确认归属' },
  {
    code: 'REVISION_CONFLICT',
    meaning: '图版本或本次整图运行的范围指纹已变化',
    hint: '重读被修改的内容再决定；整图重新调用 graph.runPlan 核对版本和指纹，不要盲目覆盖'
  },
  { code: 'EMPTY_CANVAS', meaning: '当前画布没有可整图运行的节点', hint: '核对打开的项目以及 graph.runPlan 返回的范围' },
  { code: 'DESKTOP_CHANGED', meaning: '请求期间活动画布或桌面宿主已切换', hint: '核验原任务是否已受理，回到目标画布后重新预览' },
  { code: 'DESKTOP_OPERATION_FAILED', meaning: '桌面未能提供可核验的操作回执', hint: '若有 taskId 先查原任务，不要重复提交' },
  { code: 'RESOURCE_BUSY', meaning: '同一项目有写入正在进行', hint: '稍后用相同幂等键重试' },
  {
    code: 'MANUAL_RECONCILIATION_REQUIRED',
    meaning: '中断步骤缺少原供应商任务号，无法自动安全取回',
    hint: '先到原供应商后台人工核对；不要重跑或新建相同生成任务，确认未受理后再决定新任务'
  },
  {
    code: 'ACTIVE_PROJECT_REQUIRED',
    meaning: '该操作要求目标项目是当前打开的画布',
    hint: '先 project.open'
  },
  {
    code: 'FLOW_AGENTS_UNAVAILABLE',
    meaning: 'Flow 宿主未在此实例中运行',
    hint: '确认桌面应用已启动'
  },
  {
    code: 'AGENT_NODE_MISSING',
    meaning: '目标节点不是 Agent 节点',
    hint: '先用 node.type.get 确认类型'
  },
  {
    code: 'AGENT_TASK_MISSING',
    meaning: '该 Agent 节点还没有持久化任务',
    hint: '先 flowAgent.run start'
  },
  {
    code: 'AGENT_GOAL_REQUIRED',
    meaning: 'Agent 缺少目标配置',
    hint: '先在 GUI 或 config 里填写目标'
  },
  {
    code: 'CHAT_NODE_REQUIRED',
    meaning: '该操作只接受 chat/agent 节点',
    hint: '节点库模板只对这两类开放'
  },
  {
    code: 'MODEL_BINDING_NOT_FOUND',
    meaning: '该功能没有可用的模型绑定',
    hint: '先 model.binding.save，并确保模型已验证'
  },
  {
    code: 'UNSUPPORTED_PROTOCOL_FEATURE',
    meaning: '该协议首版不支持这项能力或声明写法',
    hint: 'custom-http@1 仅支持无参考图的 image.generate：固定 HTTPS JSON 同步请求或提交-轮询-取图；不支持脚本、表达式、签名、multipart、WebSocket、视频、语音、向量或图片编辑'
  },
  {
    code: 'INVALID_CUSTOM_HTTP_CONFIG',
    meaning: 'custom-http@1 声明格式无效',
    hint: '先调用 model.customHttp.validateConfig 获取字段路径与原因，修正并重新保存连接'
  },
  {
    code: 'INVALID_CURL',
    meaning: '无法从该 cURL 提取自定义 HTTP 声明',
    hint: '仅支持标准 -X / -H / -d / --url 与 JSON 请求体；检查引号和参数'
  },
  {
    code: 'MODEL_NOT_VERIFIED',
    meaning: '模型未通过能力验证',
    hint: '在 GUI 完成验证（外部不能自行验证成可用）'
  },
  {
    code: 'NETWORK_CONFIRM_REQUIRED',
    meaning: '该操作会访问供应商，必须显式确认',
    hint: '传 confirmNetwork: true'
  },
  {
    code: 'COST_CONFIRM_REQUIRED',
    meaning: '该操作可能计费，必须显式确认',
    hint: '传 confirmCost: true'
  },
  {
    code: 'INSTALL_CONFIRM_REQUIRED',
    meaning: '安装会下载依赖，必须显式确认',
    hint: '传 confirmInstall: true'
  },
  {
    code: 'IMPACT_CONFIRM_REQUIRED',
    meaning: '删除等破坏性操作需要预检 token',
    hint: '先调 delete.precheck 拿 impactToken'
  },
  {
    code: 'PATH_NOT_ALLOWED',
    meaning: '路径不在受控目录内',
    hint: '将待导入文件放入数据目录下的受控 agent-exports 目录后再调用 media.import'
  },
  {
    code: 'PAID_RERUN_CONFIRM_REQUIRED',
    meaning: '可能计费的上游或循环体（含 single 循环）需要明确确认',
    hint: '先说明可能计费的任务和批量规模，征得用户同意后再传 confirmPaidRerun: true'
  },
  {
    code: 'RECOVERY_INPUT_UNAVAILABLE',
    meaning: '原任务使用了临时输入，或已完成步骤的输出没有保存，无法安全重建续跑所需输入',
    hint: '不要重放原任务；按最新图版本重新创建任务，或先补齐并保存上游输出'
  },
  {
    code: 'RECOVERY_REVISION_CONFLICT',
    meaning: '任务的恢复修订号已变化，旧客户端持有的续跑凭据过期',
    hint: '重新调用 run.recoveryPrecheck，使用最新 recoveryRevision 与 expectedGraphVersion 后再试'
  },
  {
    code: 'ORIGINAL_TASK_PENDING',
    meaning: '原供应商任务仍在处理中，当前不能重新提交该步骤',
    hint: '等待原任务完成后再次调用 run.resume（同一 taskId 只会接续原回执，不会重复提交）'
  },
  {
    code: 'RUN_NOT_RESUMABLE',
    meaning: '只有失败或已取消的原任务可以安全续跑',
    hint: '运行中的任务用 run.get / run.wait 查询；已完成任务无需续跑'
  },
  {
    code: 'PATCH_REFERENCE_INVALID',
    meaning: '画布变更中的节点 ID、ref 引用或端口不存在',
    hint: '核对 detail 中的 op 下标、ref 与合法端口列表（可调 node.type.get 查看端口与 configGuide）'
  },
  {
    code: 'EDGE_PORT_INVALID',
    meaning: '连线引用的端口 ID 在源节点或目标节点上不存在',
    hint: '按 detail 列出的合法端口 ID 或 node.type.get 修正（如 video 图片端口为 in-images）'
  },
  {
    code: 'EDGE_INCOMPATIBLE',
    meaning: '连线两端端口数据类型或 Schema 不兼容',
    hint: '检查两端端口 type/schema，必要时插入 processor 或 code 节点做格式转换'
  },
  {
    code: 'EDGE_CYCLE',
    meaning: '连线形成有向环，画布不支持循环依赖',
    hint: '移除形成环路的边，迭代场景请使用 iterate 节点'
  },
  {
    code: 'CONFIG_INVALID',
    meaning: '节点 config 字段不合法（如 code 节点的 params/outputs/inputName 校验失败）',
    hint: '按 detail 提示和 node.type.get 的 configGuide 修正后重提'
  },
  {
    code: 'HUMAN_DENIED',
    meaning: '用户在桌面确认弹窗中拒绝了本次人工决定操作（零副作用）',
    hint: '不要强行重试；向用户说明并按其反馈调整方案'
  },
  {
    code: 'HUMAN_DECISION_TIMEOUT',
    meaning: '桌面人工确认在时限内未收到回复（零副作用）',
    hint: '提示用户注意桌面确认窗，待用户确认可用后再发起新请求'
  },
  {
    code: 'DESKTOP_UNAVAILABLE',
    meaning: '桌面宿主窗口不可用或未就绪',
    hint: '确认 Canvas Studio 桌面应用已启动并处于可用状态'
  },
  { code: 'INPUT_NOT_FOUND', meaning: '受控目录内找不到该输入文件', hint: '确认文件名与位置' },
  { code: 'OUTPUT_EXISTS', meaning: '目标文件已存在（不覆盖）', hint: '换一个文件名' },
  {
    code: 'NODE_EXECUTION_FAILED',
    meaning: '节点执行失败；原始错误文案可能含敏感内容，未对外返回',
    hint: '用 run.get 查看稳定错误码与任务状态，不要直接重跑计费节点'
  },
  {
    code: 'RESPONSE_TOO_LARGE',
    meaning: '操作结果超过单次接入响应上限',
    hint: '改用分页/摘要/受控文件引用，不要重放有副作用的操作'
  },
  {
    code: 'STRUCTURE_SNAPSHOT_MISSING',
    meaning: '项目没有已保存的画布快照',
    hint: '先在 GUI 打开并保存一次'
  },
  {
    code: 'KEYS_SERVICE_UNAVAILABLE',
    meaning: '凭据包服务未就绪（未激活/无密钥库）',
    hint: '确认已激活'
  },
  { code: 'DIAGNOSTICS_UNAVAILABLE', meaning: '诊断存储不可用或降级', hint: '检查数据目录可写' },
  { code: 'STORAGE_UNAVAILABLE', meaning: '项目存储不可用', hint: '检查数据目录可写' },
  {
    code: 'STORAGE_INCONSISTENT',
    meaning: '落盘结果与回执不一致',
    hint: '重新读取核对，不要假定成功'
  },
  {
    code: 'IDEMPOTENCY_CONFLICT',
    meaning: '同一幂等键被用于不同请求',
    hint: '每次新请求用新幂等键'
  },
  { code: 'IDEMPOTENCY_EXPIRED', meaning: '幂等键已过期', hint: '先核对原任务与持久结果；只有确认过的新意图才使用新键，不盲目补发' },
  {
    code: 'OUTCOME_UNKNOWN',
    meaning: '已准入但结果未知（不能假定失败）',
    hint: '用 run.get / list 核对真实结果'
  },
  { code: 'COMPOSITE_UPGRADE_ROLLED_BACK', meaning: '节点流升级保存失败，已核实原图和存储索引未变',
    hint: '处理存储故障，重新读取并预检；本次不可自动重试' },
  { code: 'PUBLISH_DENIED', meaning: '人工拒绝了发布', hint: '不要重放；征求新授权' },
  {
    code: 'VERSION_IMMUTABLE',
    meaning: '同版本已发布且内容不同，不能覆盖',
    hint: '递增主版本后重新发布'
  },
  { code: 'VERSION_NOT_NEWER', meaning: '新版本号不高于当前最新发布', hint: '使用更大的主版本号' },
  {
    code: 'DRAFT_REVISION_CONFLICT',
    meaning: '草稿修订与预期不一致（期间有保存/他人编辑）',
    hint: '重新读取草稿 revision 后重试；本次不会覆盖草稿'
  },
  {
    code: 'PUBLISH_INVALID',
    meaning: '发布契约校验未通过',
    hint: '按 issues 修正端口、映射、依赖或预算后重试'
  },
  {
    code: 'CAPABILITY_IN_USE',
    meaning: '节点流仍被画布实例或其他发布版本嵌套引用，不能物理删除',
    hint: '先用 composite.references 查看引用；移除实例/引用后再删，或改用 composite.archive 归档'
  },
  {
    code: 'UPGRADE_BLOCKED',
    meaning: '实例升级预检未通过（接口不兼容或目标 manifest 无效）',
    hint: '按 impact.breaking/issues 调整连线或目标版本；原实例保持不变'
  },
  {
    code: 'UNKNOWN_NODE_TYPE',
    meaning: '节点类型不存在或不可创建',
    hint: '以 node.type.list 为准'
  },
  { code: 'EMPTY_NODE_VISIBILITY', meaning: '可见集不能为空', hint: '至少保留一个类型' }
]
