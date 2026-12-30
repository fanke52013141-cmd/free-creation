import {
  StageOutputs,
  WorkspaceExternalInputs as inputs
} from '../../agent-flow/workspace-transport'
import type { AccessOperationSpec } from './common'
type Group = Record<string, AccessOperationSpec>
const read = { effect: 'read', idempotent: true, destructive: false, cost: 'none' } as const
const write = { effect: 'write', idempotent: false, destructive: false, cost: 'none' } as const
export const STAGE_OPERATIONS = {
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
