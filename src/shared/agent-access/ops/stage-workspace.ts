import {
  StageOutputs,
  WorkspaceExternalInputs as inputs
} from '../../agent-flow/workspace-transport'
import type { AccessOperationSpec } from './common'
type Group = Record<string, AccessOperationSpec>
const read = { effect: 'read', idempotent: true, destructive: false, cost: 'none' } as const
const write = { effect: 'write', idempotent: false, destructive: false, cost: 'none' } as const
export const STAGE_OPERATIONS = {
  'flowStage.refresh.discover':{...read,input:inputs.refreshDiscover,description:'查询当前已保存运行的待刷新环节、固定输入版本差异与原受信主体回执，只读，不创建或续期许可。'},
  'flowStage.refresh.resume':{effect:'execute',idempotent:false,destructive:false,cost:'possible',input:inputs.refreshResume,description:'本人已经提交当前新人工任务后，使用未过期原精确刷新许可继续同一操作；不提交人工内容、不复用旧任务或重开许可。'},
  'flowStage.refresh.preview':{...read,input:inputs.refreshPreview,description:'预览本次选择性刷新、必要依赖、保留待刷新范围与可核验费用上限；不执行。明确指定operationId。'},
  'flowStage.refresh.apply':{effect:'execute',idempotent:false,destructive:false,cost:'possible',interactive:true,input:inputs.refreshApply,description:'申请桌面本人核对精确刷新范围和权威费用上限后执行；不得用客户端批准标志、旧采用许可或未知价格。'},
  'flowStage.refresh.inspect':{...read,input:inputs.refreshInspect,description:'由原受信主体查询精确刷新操作的持久回执；无发送。'},
  'flowStage.refresh.recover':{...write,input:inputs.refreshRecover,description:'只核对原刷新操作已发出的命令及确定提交，不新发命令、模型请求或自动补未发波次。'},
  'flowStage.revisionHistory.list': {
    ...read,
    input: inputs.listRevisionHistory,
    description: '仅读取同项目本次运行此阶段、已核实历史正式版本的清单。'
  },
  'flowStage.revisionHistory.clone': {
    ...write,
    interactive: true,
    input: inputs.cloneRevisionHistory,
    description:
      '请求从已核实正式历史版本建立独立试稿，需本机确认；不采用、不运行、不继承新分支访问。'
  },
  'flowStage.previewAdoption': {
    ...write,
    input: inputs.previewAdoption,
    description:
      '申请当前试稿与原正式版本的预览凭据；不写正式结果。如获准且明确指定 includeBody 才展示完整差异。'
  },
  'flowStage.applyAdoption': {
    ...write,
    interactive: true,
    input: inputs.applyAdoption,
    description: '申请桌面本人核对精确版本、差异和影响并决定是否采用，不自动运行下游。'
  },
  'flowStage.inspectAdoption': {
    ...read,
    input: inputs.inspectAdoption,
    description: '查询精确修订回执或同阶段未结决定的元数据，不执行、确认或恢复。'
  },
  'flowStage.recoverAdoption': {
    ...write,
    input: inputs.recoverAdoption,
    description: '按持久决定核对及恢复修订，绝不发起新的人为批准或模型请求。'
  },
  'flowStage.cancelAdoption': {
    ...write,
    input: inputs.cancelAdoption,
    description: '取消尚未采用的预览或撤回允许撤销的未发布决定；不删除已发布结果。'
  },
  'flowStage.feature': {
    ...read,
    input: inputs.feature,
    description: '查询已打开项目的环节工作区开关；不启用、不授权。'
  },
  'flowStage.list': {
    ...read,
    input: inputs.list,
    description: '分页读取环节分支元数据；不返回正文或分支名称。'
  },
  'flowStage.get': {
    ...read,
    input: inputs.get,
    description:
      '读取指定分支；仅经本人授权并指定 includeBody 时返回允许内容，不返回未发输入或私人笔记。'
  },
  'flowStage.open': {
    ...read,
    input: inputs.open,
    description: '打开环节试稿；只读，不创建持久任务。显式分支和有效授权才可读取内容。'
  },
  'flowStage.save': {
    ...write,
    input: inputs.save,
    description: '按修订号保存授权分支；操作标识取自幂等信封，不改变正式产物。'
  },
  'flowStage.fork': {
    ...write,
    input: inputs.fork,
    description: '从指定分叉点另存授权范围内完成的讨论；不继承分支授权。'
  },
  'flowStage.archive': {
    ...write,
    input: inputs.archive,
    description: '归档已确认的精确试稿修订；不删除正式成果。'
  },
  'flowStage.context': {
    ...read,
    input: inputs.context,
    description: '计算发送预览和最终字节数，仅读取本分支获准材料，不调用供应商。'
  },
  'flowStage.discuss': {
    ...write,
    effect: 'execute',
    cost: 'possible',
    openWorld: true,
    responseTimeoutMs: 180000,
    input: inputs.discuss,
    description:
      '依预览和独立模型许可发送单次文本讨论，外部须 confirmCost；不采用、无工具、不自动重试。'
  },
  'flowStage.discussionScope': {
    ...read,
    input: inputs.discussionScope,
    description: '查看获准分支可用的接收方及发送范围；无模型请求。'
  },
  'flowStage.authorizeDiscussion': {
    ...write,
    interactive: true,
    input: inputs.authorizeDiscussion,
    description: '请求桌面本人授权本分支的模型、材料及用途。外部不可自行同意。'
  },
  'flowStage.revokeDiscussion': {
    ...write,
    input: inputs.revokeDiscussion,
    description: '撤销本主体在此分支的模型许可，不自动发起新请求。'
  },
  'flowStage.requestAccess': {
    ...write,
    interactive: true,
    input: inputs.requestAccess,
    description: '请求桌面本人临时允许本机外部主体访问单一分支；独立于发送模型许可。'
  },
  'flowStage.revokeAccess': {
    ...write,
    input: inputs.revokeAccess,
    description: '撤销当前外部主体在此分支的临时权限。'
  }
} as const satisfies Group
export const STAGE_OUTPUTS = {
  'flowStage.refresh.discover':StageOutputs.refreshDiscover,
  'flowStage.refresh.resume':StageOutputs.refreshResume,
  'flowStage.refresh.preview':StageOutputs.refreshPreview,
  'flowStage.refresh.apply':StageOutputs.refreshApply,
  'flowStage.refresh.inspect':StageOutputs.refreshInspect,
  'flowStage.refresh.recover':StageOutputs.refreshRecover,
  'flowStage.revisionHistory.list': StageOutputs.listRevisionHistory,
  'flowStage.revisionHistory.clone': StageOutputs.cloneRevisionHistory,
  'flowStage.previewAdoption': StageOutputs.previewAdoption,
  'flowStage.applyAdoption': StageOutputs.applyAdoption,
  'flowStage.inspectAdoption': StageOutputs.inspectAdoption,
  'flowStage.recoverAdoption': StageOutputs.recoverAdoption,
  'flowStage.cancelAdoption': StageOutputs.cancelAdoption,
  'flowStage.feature': StageOutputs.feature,
  'flowStage.list': StageOutputs.list,
  'flowStage.get': StageOutputs.get,
  'flowStage.open': StageOutputs.open,
  'flowStage.save': StageOutputs.save,
  'flowStage.fork': StageOutputs.fork,
  'flowStage.archive': StageOutputs.archive,
  'flowStage.context': StageOutputs.context,
  'flowStage.discuss': StageOutputs.discuss,
  'flowStage.discussionScope': StageOutputs.discussionScope,
  'flowStage.authorizeDiscussion': StageOutputs.authorizeDiscussion,
  'flowStage.revokeDiscussion': StageOutputs.revokeDiscussion,
  'flowStage.requestAccess': StageOutputs.requestAccess,
  'flowStage.revokeAccess': StageOutputs.revokeAccess
} as const
