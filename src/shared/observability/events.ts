// 事件注册表（LOGGING_SPEC.md §5/§6）：事件名 → 必填上下文与允许的 attributes。
// 这是字段白名单的单一事实来源：注册表之外的键一律丢弃并计数；
// 新增事件必须同步登记类型、允许属性、负责模块与测试。
import type { DiagnosticsLevel } from './context'

/** attributes 值的受限类型：id（短标识）/int（正整数）/flag（布尔）/short（≤80 字符枚举或标识）。 */
export type DiagnosticsAttributeKind = 'id' | 'int' | 'flag' | 'short'

export interface DiagnosticsEventDefinition {
  /** 稳定事件名，程序按它判断；人读文案在 message。 */
  name: string
  family: string
  defaultLevel: DiagnosticsLevel
  /** 负责层（哪个模块拥有开始/终态，避免双写）。 */
  owner: string
  /** 允许写入的 attribute 键 → 类型。 */
  attributes: Record<string, DiagnosticsAttributeKind>
}

function def(
  name: string,
  defaultLevel: DiagnosticsLevel,
  owner: string,
  attributes: Record<string, DiagnosticsAttributeKind> = {}
): DiagnosticsEventDefinition {
  const familyName = name.split('.').slice(0, -1).join('.')
  return { name, family: familyName, defaultLevel, owner, attributes }
}

const MODEL_ATTRS = {
  operation: 'short',
  providerId: 'id',
  modelId: 'id',
  featureKey: 'short',
  toolCallCount: 'int',
  requestBytes: 'int',
  requestLimitBytes: 'int',
  requestBoundaryCode: 'short',
  finishReason: 'short'
} as const

export const DIAGNOSTICS_EVENTS: Record<string, DiagnosticsEventDefinition> = Object.fromEntries(
  [
    ...['started','completed','failed'].map((phase)=>def('workspace.selective_refresh.'+phase,phase==='failed'?'warn':'info','main/ipc/stage-workspaces.ipc',{operation:'short',source:'short',phase:'short',elapsedMs:'int',code:'short'})),
    ...['started','completed','failed'].map((phase)=>def('workspace.revision_history.'+phase,phase==='failed'?'warn':'info','main/ipc/stage-workspaces.ipc',{operation:'short',source:'short',phase:'short',elapsedMs:'int',code:'short'})),
    ...['started','completed','failed'].map((phase)=>def('workspace.adoption.'+phase,phase==='failed'?'warn':'info','main/ipc/stage-workspaces.ipc',{operation:'short',source:'short',phase:'short',elapsedMs:'int',code:'short'})),
    ...['discussion', 'access'].flatMap((family) =>
      ['started', 'completed', 'failed'].map((phase) =>
        def(`workspace.${family}.${phase}`, phase === 'failed' ? 'warn' : 'info',
          family === 'discussion' ? 'main/agent-flow/workspace-audit' : 'main/ipc/stage-workspaces.ipc', { operation: 'short' }))
    ),
    ...['started', 'completed', 'failed'].map((phase) =>
      def(`workspace.stage.${phase}`, phase === 'failed' ? 'warn' : 'info',
        'main/agent-flow/stage-workspace-host', { operation: 'short' })
    ),
    ...['started', 'completed', 'failed', 'cancelled'].map((stage) =>
      def(
        `provider.export.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/ipc/gateway.ipc',
        {
          phase: 'short',
          code: 'short',
          count: 'int'
        }
      )
    ),
    ...['started', 'completed', 'failed'].map((stage) =>
      def(`dreamina.logout.${stage}`, stage === 'failed' ? 'error' : 'info', 'main/ipc/gateway.ipc')
    ),
    def('project.delete.started', 'info', 'main/ipc/project.ipc.ts'),
    def('project.delete.completed', 'info', 'main/ipc/project.ipc.ts'),
    def('project.delete.failed', 'error', 'main/ipc/project.ipc.ts', { code: 'short' }),
    def('project.delete.pending', 'warn', 'main/store/project-deletion', {
      phase: 'short', count: 'int'
    }),
    def('project.watch.failed', 'warn', 'main/ipc/project-watcher', {
      phase: 'short',
      code: 'short'
    }),
    ...[
      'started',
      'completed',
      'failed',
      'unknown',
      'rejected',
      'task_running',
      'task_completed',
      'task_failed',
      'task_cancelled',
      'server_ready',
      'server_failed'
    ].map((stage) =>
      def(
        `agent.access.${stage}`,
        stage === 'failed' || stage === 'task_failed' || stage === 'server_failed' ? 'error' : 'info',
        'main/agent-access',
        {
          operation: 'short',
          phase: 'short',
          code: 'short'
        }
      )
    ),
    def('agent.access.runs_settled', 'warn', 'main/agent-access/server', {
      count: 'int',
      states: 'short'
    }),
    // C1 原任务取回：只记步骤计数、受控结果枚举与稳定错误码；不记提示词、
    // 完整 URL、供应商 Task ID、请求体或响应正文。只读预检复用 agent.access.*。
    def('agent.run_recovery.started', 'info', 'main/agent-access/run-recover', {
      recoverable: 'int',
      manual: 'int'
    }),
    def('agent.run_recovery.completed', 'info', 'main/agent-access/run-recover', {
      outcome: 'short',
      code: 'short',
      recovered: 'int',
      pending: 'int',
      failed: 'int',
      blocked: 'int',
      manual: 'int'
    }),
    // C2 安全续跑：只记 attempt、复用/重跑步骤计数、受控结果与稳定错误码；
    // 不记节点内容、提示词、输入、供应商 Task ID、URL 或密钥。
    def('agent.run_resume.started', 'info', 'main/agent-access/run-resume', {
      attempt: 'int',
      reused: 'int',
      rerun: 'int'
    }),
    def('agent.run_resume.completed', 'info', 'main/agent-access/run-resume', {
      outcome: 'short',
      code: 'short',
      attempt: 'int',
      reused: 'int',
      rerun: 'int'
    }),
    // BL-01 人工决定：外部 Agent 请求的人工决定未生效时的唯一终态
    // （人拒绝 / 超时 / 无桌面 / 目标画布未打开）。只记操作身份、稳定错误码与原因枚举；
    // 确认框里的业务内容、提示词与密钥一律不入日志。
    def('agent.human_decision.rejected', 'warn', 'main/agent-access/human-decision', {
      operation: 'short',
      code: 'short',
      reason: 'short'
    }),
    ...['started', 'completed', 'failed'].map((stage) =>
      def(
        `workspace.recovery.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/store/workspace-health',
        {
          recoveredImportCount: 'int',
          unlistedProjectCount: 'int',
          missingProjectCount: 'int',
          temporaryFileCount: 'int',
          phase: 'short',
          code: 'short'
        }
      )
    ),
    // Loopback transport receipt, never a substitute for the host's business ledger.
    ...['started', 'completed', 'failed'].map((stage) =>
      def(
        `agent.flow_mcp.${stage}`,
        stage === 'failed' ? 'warn' : 'info',
        'main/agent-flow/flow-mcp-loopback-sdk',
        { phase: 'short' }
      )
    ),
    def('agent.coordination.stage', 'info', 'main/agent-flow/coordinator-reviews', {
      phase: 'short',
      code: 'short',
      reviewId: 'id',
      reworkTaskId: 'id',
      versionId: 'id',
      round: 'int',
      subjectCount: 'int'
    }),
    def('agent.desktop.inspect_failed', 'error', 'main/ipc/flow-agents.ipc', {
      phase: 'short',
      code: 'short'
    }),
    ...['started', 'completed', 'failed', 'cancelled'].map((stage) =>
      def(
        `agent.coordination.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/agent-flow/coordinator-host',
        { phase: 'short', code: 'short', resumesTraceId: 'id' }
      )
    ),
    // AF-01 固定顺序协调：阶段分派/进入条件受阻/等待人工采用（只记身份与计数，不记正文）。
    def('agent.coordination.stage_dispatched', 'info', 'main/agent-flow/coordinator-host', {
      stageKey: 'short',
      carrierNodeId: 'id',
      inputCount: 'int'
    }),
    def('agent.coordination.stage_entry_blocked', 'info', 'main/agent-flow/coordinator-host', {
      stageKey: 'short',
      code: 'short',
      missingCount: 'int'
    }),
    def(
      'agent.coordination.stage_human_decision_missing',
      'info',
      'main/agent-flow/coordinator-host',
      { stageKey: 'short', missingCount: 'int' }
    ),
    // AF-02 输入编制：只记阶段身份/计数/字节数/hash 由宿主侧关联，不记输入正文。
    def('agent.coordination.stage_context_compiled', 'info', 'main/agent-flow/coordinator-host', {
      stageKey: 'short',
      entryCount: 'int',
      usedBytes: 'int'
    }),
    def('agent.coordination.stage_context_blocked', 'info', 'main/agent-flow/coordinator-host', {
      stageKey: 'short',
      code: 'short',
      missingCount: 'int'
    }),
    // AF-05 局部返工：只记阶段身份/轮次/受影响计数，不记交付正文。
    def('agent.coordination.stage_rework', 'info', 'main/agent-flow/coordinator-host', {
      stageKey: 'short',
      round: 'int',
      affectedCount: 'int'
    }),
    def('agent.publication.failed', 'error', 'renderer/engine/flow-command-bridge', {
      phase: 'short'
    }),
    ...['started', 'completed', 'failed'].map((stage) =>
      def(
        `agent.desktop.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/ipc/flow-agents.ipc',
        { phase: 'short', code: 'short', action: 'short', cancellation: 'short' }
      )
    ),
    ...['started', 'completed', 'failed'].map((stage) =>
      def(
        `pi.capabilities.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/pi-capabilities',
        { phase: 'short', code: 'short' }
      )
    ),
    ...['started', 'completed', 'failed'].map((stage) =>
      def(
        `skill.library.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/agent-flow/skill-store',
        { phase: 'short', code: 'short' }
      )
    ),
    ...[
      'started',
      'resumed',
      'waiting',
      'completed',
      'failed',
      'cancelled',
      'blocked',
      'checkpoint_saved',
      'skill_loaded',
      'admission_started',
      'admission_completed',
      'admission_failed',
      'resume_check_started',
      'resume_check_completed',
      'resume_check_failed'
    ].map((stage) =>
      def(
        `agent.runtime.${stage}`,
        stage === 'failed' || stage === 'blocked' || stage.endsWith('_failed') ? 'error' : 'info',
        'main/agent-flow/runtime',
        { phase: 'short', code: 'short', resumesTraceId: 'id' }
      )
    ),
    def('canvas.flow_config.started', 'info', 'renderer/nodes/specs/agentFlow', { phase: 'short' }),
    // 节点流（W1）：运行开始/唯一终态、步骤失败、草稿与不可变发布。
    // 只允许 ID/版本/阶段/计数；正文、提示词、媒体路径和原始异常不得进入事件。
    ...['started', 'completed', 'failed', 'cancelled'].map((stage) =>
      def(
        `composite.run.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/ipc/composite.ipc',
        {
          phase: 'short',
          code: 'short',
          capabilityId: 'id',
          capabilityVersion: 'short',
          parentRunId: 'id',
          instanceNodeId: 'id',
          failureNodeId: 'id',
          failurePortId: 'id',
          failurePublicPortId: 'id',
          stepCount: 'int',
          outputPortCount: 'int'
        }
      )
    ),
    def('composite.run.step_failed', 'warn', 'main/ipc/composite.ipc', {
      phase: 'short',
      code: 'short',
      stepKey: 'id',
      nodeType: 'short'
    }),
    // AF-07：节点流人工等待（只记等待步骤身份，不记提交正文）。
    def('composite.run.waiting', 'info', 'main/ipc/composite.ipc', {
      phase: 'short',
      code: 'short',
      stepKey: 'id'
    }),
    def('composite.draft.saved', 'info', 'main/store/composite.repo', {
      phase: 'short',
      capabilityId: 'id',
      revision: 'int',
      expectedRevision: 'int'
    }),
    def('composite.draft.save_failed', 'warn', 'main/store/composite.repo', {
      phase: 'short',
      code: 'short',
      capabilityId: 'id',
      expectedRevision: 'int'
    }),
    ...['started', 'completed', 'failed'].map((stage) =>
      def(
        `composite.publish.${stage}`,
        stage === 'failed' ? 'error' : 'info',
        'main/store/composite.repo',
        {
          phase: 'short',
          code: 'short',
          capabilityId: 'id',
          version: 'short',
          created: 'flag',
          expectedRevision: 'int',
          revision: 'int'
        }
      )
    ),
    // 节点流（W3）：归档开关与引用保护后的物理删除；只记 ID/开关/稳定 code。
    def('composite.archive.changed', 'info', 'main/store/composite.repo', {
      phase: 'short',
      capabilityId: 'id',
      archived: 'flag'
    }),
    def('composite.delete.completed', 'info', 'main/store/composite.repo', {
      phase: 'short',
      capabilityId: 'id'
    }),
    def('composite.delete.failed', 'warn', 'main/store/composite.repo', {
      phase: 'short',
      code: 'short',
      capabilityId: 'id'
    }),
    def('composite.unpack.started', 'info', 'main/agent-access/composite-unpack-ops', {
      phase: 'short',
      capabilityId: 'id'
    }),
    def('composite.unpack.completed', 'info', 'main/agent-access/composite-unpack-ops', {
      phase: 'short',
      capabilityId: 'id',
      projectCount: 'int',
      instanceCount: 'int'
    }),
    def('composite.unpack.failed', 'warn', 'main/agent-access/composite-unpack-ops', {
      phase: 'short',
      capabilityId: 'id',
      code: 'short'
    }),
    def('canvas.flow_config.applied', 'info', 'renderer/nodes/specs/agentFlow', { phase: 'short' }),
    def('canvas.flow_config.failed', 'error', 'renderer/nodes/specs/agentFlow', {
      phase: 'short',
      code: 'short'
    }),
    def('asset.operation.started', 'info', 'main/ipc/flow-assets.ipc', {
      phase: 'short',
      submissionId: 'id'
    }),
    def('command.operation.started', 'info', 'main/ipc/flow-commands.ipc', {
      commandId: 'id',
      phase: 'short'
    }),
    def('command.operation.completed', 'info', 'main/ipc/flow-commands.ipc', {
      commandId: 'id',
      phase: 'short',
      state: 'short',
      versionId: 'id'
    }),
    def('command.operation.failed', 'error', 'main/ipc/flow-commands.ipc', {
      commandId: 'id',
      phase: 'short',
      code: 'short'
    }),
    def('command.recovered', 'warn', 'main/ipc/flow-commands.ipc', {
      commandId: 'id',
      phase: 'short',
      state: 'short',
      resumesTraceId: 'id'
    }),
    def('command.recovery.started', 'info', 'main/ipc/flow-commands.ipc', { phase: 'short' }),
    def('command.recovery.completed', 'info', 'main/ipc/flow-commands.ipc', {
      phase: 'short',
      commandCount: 'int'
    }),
    def('command.bridge.failed', 'error', 'renderer/engine/flow-command-bridge', {
      commandId: 'id',
      phase: 'short'
    }),
    def('command.canvas_binding_failed', 'error', 'renderer/engine/flow-command-bridge', {
      phase: 'short'
    }),
    def('command.recovery_failed', 'error', 'main/ipc/flow-commands.ipc', {
      commandId: 'id',
      phase: 'short',
      code: 'short'
    }),
    def('asset.placement.started', 'info', 'renderer/canvas/flow-asset-actions', {
      phase: 'short'
    }),
    def('asset.placement.applied', 'info', 'renderer/canvas/flow-asset-actions', {
      phase: 'short'
    }),
    def('asset.placement.failed', 'error', 'renderer/canvas/flow-asset-actions', {
      phase: 'short'
    }),
    def('asset.operation.completed', 'info', 'main/ipc/flow-assets.ipc', {
      phase: 'short',
      submissionId: 'id',
      assetId: 'id',
      versionId: 'id'
    }),
    def('asset.operation.failed', 'error', 'main/ipc/flow-assets.ipc', {
      phase: 'short',
      code: 'short',
      submissionId: 'id'
    }),
    def('agent.probe.started', 'info', 'main/agent-flow/model-probe-electron', { phase: 'short' }),
    def('agent.probe.completed', 'info', 'main/agent-flow/model-probe-electron', {
      phase: 'short'
    }),
    def('agent.probe.failed', 'error', 'main/agent-flow/model-probe-electron', { phase: 'short' }),
    ...[
      'started',
      'resumed',
      'waiting',
      'completed',
      'failed',
      'command_replayed',
      'command_blocked',
      'command_completed',
      'command_unknown',
      'bridge_dispatch',
      'checkpoint_saved',
      'storage_failed'
    ].map((stage) =>
      def(
        `agent.c0.${stage}`,
        stage === 'failed' || stage === 'storage_failed' ? 'error' : 'info',
        'main/agent-flow/c0',
        { phase: 'short', code: 'short', commandId: 'id', targetNodeId: 'id' }
      )
    ),
    def('project.undelete.started', 'info', 'main/ipc/project.ipc.ts'),
    def('project.undelete.completed', 'info', 'main/ipc/project.ipc.ts'),
    def('project.undelete.failed', 'error', 'main/ipc/project.ipc.ts'),
    ...['started', 'completed', 'failed'].map((stage) =>
      def(`agent.evidence.${stage}`, stage === 'failed' ? 'warn' : 'info',
        'main/agent-access/reports', { count: 'int' })
    ),
    def('canvas.batch_flow.created', 'info', 'renderer/canvas/storyboard-batch-flow.ts', {
      itemCount: 'int'
    }),
    def('canvas.batch_flow.failed', 'error', 'renderer/canvas/storyboard-batch-flow.ts'),
    def('search.read.started', 'info', 'renderer/canvas/SearchPalette', { source: 'short' }),
    def('search.read.completed', 'info', 'renderer/canvas/SearchPalette', { source: 'short' }),
    def('search.read.failed', 'warn', 'renderer/canvas/SearchPalette', { source: 'short' }),
    def('search.read.cancelled', 'info', 'renderer/canvas/SearchPalette', { source: 'short' }),
    def('media.files_preflight', 'info', 'main/ipc/media.ipc.ts', { missingCount: 'int' }),
    def('media.files_preflight_failed', 'error', 'main/ipc/media.ipc.ts'),
    // app.*：main 生命周期
    def('app.session_started', 'info', 'main/index.ts'),
    def('app.session_ended', 'info', 'main/index.ts'),
    def('app.previous_session_unclean', 'warn', 'main/index.ts'),
    def('app.process_exited', 'error', 'main/index.ts', { reason: 'short', exitCode: 'int' }),
    // workflow.*：每次调度使用独立 span；暂停只结束该执行段，并非业务成功或取消。
    def('workflow.task_queued', 'info', 'renderer/engine/executor.ts'),
    def('workflow.task_admitted', 'info', 'renderer/engine/executor.ts'),
    def('workflow.task_cancelled', 'info', 'renderer/engine/executor.ts'),
    def('workflow.started', 'info', 'renderer/engine/executor.ts', { itemCount: 'int' }),
    def('workflow.waiting', 'info', 'renderer/engine/executor.ts'),
    def('workflow.completed', 'info', 'renderer/engine/executor.ts', { itemCount: 'int' }),
    def('workflow.failed', 'error', 'renderer/engine/executor.ts', { failedCount: 'int', blockedCount: 'int', reviewCount: 'int' }),
    def('workflow.cancelled', 'info', 'renderer/engine/executor.ts'),
    // node.*：公共执行器（node.stage 是旧 ctx.trace 的通用适配事件）
    def('node.started', 'info', 'renderer/engine/executor.ts', { portCount: 'int' }),
    def('node.document_materialized', 'info', 'renderer/engine/executor.ts'),
    def('node.input_validated', 'info', 'renderer/engine/executor.ts', { portCount: 'int' }),
    def('node.capability_resolved', 'info', 'shared/engine/executors/*', MODEL_ATTRS),
    def('node.output_validated', 'info', 'renderer/engine/executor.ts', { portCount: 'int' }),
    def('node.output_pinned', 'info', 'renderer/canvas/NodeCardView.tsx', { portCount: 'int' }),
    def('node.output_unpinned', 'info', 'renderer/canvas/NodeCardView.tsx'),
    def('artifact.recipe_saved', 'info', 'main/ipc/media.ipc.ts'),
    def('artifact.recipe_started', 'info', 'main/ipc/media.ipc.ts'),
    def('artifact.recipe_read_failed', 'error', 'main/ipc/media.ipc.ts'),
    def('artifact.recipe_failed', 'error', 'main/ipc/media.ipc.ts'),
    def('library.reuse_preview', 'info', 'main/ipc/library.ipc.ts', { missingCount: 'int' }),
    // 本地视频推理环境安装（LOGGING_SPEC：异步安装任务必须有开始/阶段/终态）。
    // 该流程此前只有内存 installStatus，装失败时无法事后定位（GUI 同样缺失）。
    // attributes 只放阶段与稳定码，不放本机绝对路径、下载命令或权重 URL。
    def('video_engine.install.started', 'info', 'main/media/video-conversion.ts', {
      phase: 'short'
    }),
    def('video_engine.install.phase', 'info', 'main/media/video-conversion.ts', {
      phase: 'short'
    }),
    def('video_engine.install.completed', 'info', 'main/media/video-conversion.ts', {
      gpuPresent: 'flag',
      durationMs: 'int'
    }),
    def('video_engine.install.failed', 'error', 'main/media/video-conversion.ts', {
      phase: 'short',
      code: 'short'
    }),
    def('video_engine.install.skipped', 'info', 'main/media/video-conversion.ts', {
      phase: 'short',
      code: 'short'
    }),
    def('node.completed', 'info', 'renderer/engine/executor.ts', { portCount: 'int' }),
    def('node.failed', 'error', 'renderer/engine/executor.ts'),
    def('node.cancelled', 'info', 'renderer/engine/executor.ts'),
    def('node.skipped', 'warn', 'renderer/engine/executor.ts', { reason: 'short' }),
    def('node.stage', 'info', 'shared/engine/executors/*', MODEL_ATTRS),
    def('skill.execution.started', 'info', 'main/gateway/chat-image-skill.ts', {
      ...MODEL_ATTRS,
      skillId: 'id'
    }),
    def('skill.execution.completed', 'info', 'main/gateway/chat-image-skill.ts', {
      ...MODEL_ATTRS,
      skillId: 'id',
      mediaId: 'id'
    }),
    def('skill.execution.failed', 'error', 'main/gateway/chat-image-skill.ts', {
      ...MODEL_ATTRS,
      skillId: 'id'
    }),
    def('media.batch_delete_started', 'info', 'renderer/canvas/side-panel/AssetsPanel.tsx', {
      count: 'int'
    }),
    def('media.batch_delete_cancelled', 'info', 'renderer/canvas/side-panel/AssetsPanel.tsx', {
      count: 'int'
    }),
    def('media.batch_delete_completed', 'info', 'renderer/canvas/side-panel/AssetsPanel.tsx', {
      count: 'int',
      deleted: 'int',
      failed: 'int'
    }),
    def('media.batch_delete_failed', 'error', 'renderer/canvas/side-panel/AssetsPanel.tsx', {
      count: 'int',
      deleted: 'int',
      failed: 'int'
    }),
    def('media.export_started', 'info', 'main/ipc/media.ipc.ts', { projectId: 'id', count: 'int' }),
    def('media.export_completed', 'info', 'main/ipc/media.ipc.ts', {
      projectId: 'id',
      exported: 'int',
      failed: 'int'
    }),
    def('media.export_failed', 'error', 'main/ipc/media.ipc.ts', { projectId: 'id' }),
    def('media.export_cancelled', 'info', 'main/ipc/media.ipc.ts', { projectId: 'id' }),
    // model.request.*：网关调用边界（main 拥有 attempt/终态）
    def('model.request.started', 'info', 'main/gateway/*', MODEL_ATTRS),
    def('model.request.attempt_started', 'info', 'main/gateway/*', MODEL_ATTRS),
    def('model.request.accepted', 'info', 'main/gateway/*', MODEL_ATTRS),
    def('model.request.first_chunk', 'info', 'main/gateway/*', MODEL_ATTRS),
    def('model.request.attempt_failed', 'warn', 'main/gateway/*', MODEL_ATTRS),
    def('model.request.retry_scheduled', 'warn', 'main/gateway/*', {
      ...MODEL_ATTRS,
      waitMs: 'int'
    }),
    def('model.request.completed', 'info', 'main/gateway/*', {
      ...MODEL_ATTRS,
      outputChars: 'int'
    }),
    def('model.request.failed', 'error', 'main/gateway/*', MODEL_ATTRS),
    def('model.request.cancelled', 'info', 'main/gateway/*', MODEL_ATTRS),
    // web.search.*：受控联网搜索（豆包搜索）调用边界。红线：不记 query 正文、
    // 搜索结果正文、密钥或原始异常；failed 只传稳定错误码。
    def('web.search.started', 'info', 'main/gateway/doubao-search.ts', {
      operation: 'short',
      connectionId: 'id'
    }),
    def('web.search.completed', 'info', 'main/gateway/doubao-search.ts', {
      operation: 'short',
      connectionId: 'id',
      resultCount: 'int'
    }),
    def('web.search.failed', 'error', 'main/gateway/doubao-search.ts', {
      operation: 'short',
      connectionId: 'id',
      code: 'short'
    }),
    // task.*：持久任务调度器（视频任务库等）
    def('task.state_changed', 'info', 'main/gateway/video.ts', { state: 'short' }),
    def('task.control.started', 'info', 'main/gateway/video.ts', {}),
    def('task.control.completed', 'info', 'main/gateway/video.ts', { state: 'short' }),
    def('task.poll_summary', 'info', 'main/gateway/video.ts', {
      state: 'short',
      pollCount: 'int',
      transientErrors: 'int'
    }),
    def('task.resume_started', 'info', 'main/gateway/video.ts', { pendingCount: 'int' }),
    def('task.resume_blocked', 'warn', 'main/gateway/video.ts', { reason: 'short' }),
    def('task.completed', 'info', 'main/gateway/video.ts', { state: 'short' }),
    def('task.failed', 'error', 'main/gateway/video.ts', { state: 'short' }),
    // qianwen.*：千问创作网页额度通道（隐藏窗口会话桥与 OSS 素材上传）
    def('qianwen.page_load_failed', 'warn', 'main/gateway/qianwen-web-bridge.ts', {}),
    def('qianwen.material_upload_failed', 'warn', 'main/gateway/qianwen-web-video.ts', {}),
    // media.*：媒体下载/落盘
    def('media.download_started', 'info', 'main/gateway/*', { mediaId: 'id', byteSize: 'int' }),
    def('media.download_completed', 'info', 'main/gateway/*', { mediaId: 'id', byteSize: 'int' }),
    def('media.download_failed', 'error', 'main/gateway/*', { mediaId: 'id' }),
    def('media.persist_started', 'info', 'main/gateway/*', { mediaId: 'id', mime: 'short' }),
    def('media.persist_completed', 'info', 'main/gateway/*', { mediaId: 'id', mime: 'short' }),
    def('media.persist_failed', 'error', 'main/gateway/*', { mediaId: 'id' }),
    def('project.canvas_failed', 'error', 'renderer/canvas/CanvasEditor.tsx'),
    def('application.preload_failed', 'error', 'preload/index.ts'),
    def('application.render_failed', 'error', 'renderer/App.tsx'),
    def('media.document_extract_failed', 'warn', 'main/media/document-text.ts'),
    def('media.read_failed', 'warn', 'main/store/media.repo.ts'),
    def('media.video_thumbnails.started', 'info', 'main/ipc/media.ipc.ts', { count: 'int' }),
    def('media.video_thumbnails.completed', 'info', 'main/ipc/media.ipc.ts', { count: 'int' }),
    def('media.video_thumbnails.failed', 'error', 'main/ipc/media.ipc.ts', { phase: 'short' }),
    // media.silence_trim.*：去气口节点本地变换（检测引擎与裁剪统计；不含路径与音频内容）。
    // 节点终态仍由公共执行器 node.completed/failed/cancelled 独占，这里不重复记。
    def('media.silence_trim.started', 'info', 'main/ipc/media.ipc.ts', { engine: 'short' }),
    def('media.silence_trim.completed', 'info', 'main/ipc/media.ipc.ts', {
      engine: 'short',
      gapCount: 'int',
      removedMs: 'int'
    }),
    def('media.silence_trim.failed', 'error', 'main/ipc/media.ipc.ts', {
      engine: 'short',
      phase: 'short'
    }),
    // media.asr.*：双模式语音转字幕（只记后端、分片数、字幕条数与耗时；严禁记正文、路径或密钥）。
    def('media.asr.started', 'info', 'main/ipc/media.ipc.ts', { backend: 'short' }),
    def('media.asr.completed', 'info', 'main/ipc/media.ipc.ts', {
      backend: 'short',
      chunkCount: 'int',
      sentenceCount: 'int',
      durationMs: 'int'
    }),
    def('media.asr.failed', 'error', 'main/ipc/media.ipc.ts', {
      backend: 'short',
      phase: 'short'
    }),
    def('media.buffer_import.started', 'info', 'main/ipc/media.ipc.ts', {
      byteSize: 'int',
      mime: 'short'
    }),
    def('media.buffer_import.completed', 'info', 'main/ipc/media.ipc.ts', {
      mediaId: 'id',
      byteSize: 'int',
      mime: 'short'
    }),
    def('media.buffer_import.failed', 'error', 'main/ipc/media.ipc.ts', { phase: 'short' }),
    def('media.contact_sheet.input_failed', 'warn', 'renderer/assets/image-contact-sheet.ts', {
      phase: 'short', slot: 'int'
    }),
    def('media.clipboard_read_failed', 'warn', 'renderer/canvas/node-clipboard.ts'),
    ...(['waiting', 'admitted', 'cancelled', 'failed'] as const).map((stage) =>
      def(`generation.queue.${stage}`, stage === 'failed' ? 'warn' : 'info', 'main/gateway/generation-admission.ts', { providerId: 'id' })
    ),
    def('project.generation_concurrency.saved', 'info', 'main/store/project-concurrency.ts', { limit: 'int', phase: 'short' }),
    def('project.generation_concurrency.failed', 'warn', 'main/store/project-concurrency.ts', { phase: 'short' }),
    // project.save / restore / transfer
    def('project.open.failed', 'error', 'main/ipc/project.ipc.ts', {
      phase: 'short',
      code: 'short'
    }),
    def('project.save.started', 'info', 'main/ipc/project.ipc.ts', { operation: 'short' }),
    def('project.save.completed', 'info', 'main/ipc/project.ipc.ts', {
      graphVersion: 'int',
      operation: 'short'
    }),
    def('project.save.conflict', 'warn', 'main/ipc/project.ipc.ts'),
    def('project.save.failed', 'error', 'main/ipc/project.ipc.ts', {
      phase: 'short',
      code: 'short',
      backupUsed: 'flag',
      rollbackFailed: 'flag',
      operation: 'short'
    }),
    def('project.restore.started', 'info', 'renderer/canvas/snapshot-restore.ts'),
    def('project.restore.checkpoint_created', 'info', 'renderer/canvas/snapshot-restore.ts'),
    def('project.restore.completed', 'info', 'renderer/canvas/snapshot-restore.ts'),
    def('project.restore.cancelled', 'info', 'renderer/canvas/snapshot-restore.ts'),
    def('project.restore.failed', 'error', 'renderer/canvas/snapshot-restore.ts'),
    def('project.restore.rollback_completed', 'warn', 'renderer/canvas/snapshot-restore.ts'),
    def('project.restore.rollback_failed', 'error', 'renderer/canvas/snapshot-restore.ts'),
    def('project.transfer.started', 'info', 'main/ipc/project.ipc.ts', { itemCount: 'int' }),
    def('project.transfer.validated', 'info', 'main/ipc/project.ipc.ts', { itemCount: 'int' }),
    def('project.transfer.committed', 'info', 'main/ipc/project.ipc.ts', { itemCount: 'int' }),
    def('project.transfer.rolled_back', 'warn', 'main/ipc/project.ipc.ts'),
    def('project.transfer.failed', 'error', 'main/ipc/project.ipc.ts', {
      operation: 'short',
      phase: 'short',
      code: 'short'
    }),
    def('workspace.template.storage.started', 'info', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id', operation: 'short', phase: 'short'
    }),
    def('workspace.template.storage.completed', 'info', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id', operation: 'short', phase: 'short'
    }),
    def('workspace.template.storage.failed', 'error', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id', operation: 'short', phase: 'short'
    }),
    def('composite.expand.started', 'info', 'renderer/canvas/canvas-diagnostics.ts', {
      entryId: 'id', operation: 'short', phase: 'short'
    }),
    def('composite.expand.completed', 'info', 'renderer/canvas/canvas-diagnostics.ts', {
      entryId: 'id', operation: 'short', phase: 'short'
    }),
    def('composite.expand.failed', 'error', 'renderer/canvas/canvas-diagnostics.ts', {
      entryId: 'id', operation: 'short', phase: 'short'
    }),
    // workspace.template.*：节点库条目改名（GUI 入口，与外部 node.library.update 同一 repo 事务）。
    // 只记条目 ID 与终态；新旧名称正文不入日志（脱敏口径同 project-rename）。
    def('workspace.template.rename.started', 'info', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id',
      operation: 'short'
    }),
    def('workspace.template.rename.completed', 'info', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id',
      operation: 'short'
    }),
    def('workspace.template.rename.failed', 'error', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id',
      operation: 'short'
    }),
    // workspace.template.update.*：节点库条目内容原位覆盖（GUI「编辑节点」+ 外部 node.library.replace）。
    // 只记条目 ID 与终态；节点正文/配置/连线拓扑不入日志。
    def('workspace.template.update.started', 'info', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id',
      operation: 'short'
    }),
    def('workspace.template.update.completed', 'info', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id',
      operation: 'short'
    }),
    def('workspace.template.update.failed', 'error', 'main/ipc/workspace-state.ipc.ts', {
      entryId: 'id',
      operation: 'short'
    }),
    // library.*
    def('library.batch_delete_started', 'info', 'renderer/library/ResourceLibraryPage.tsx', {
      count: 'int'
    }),
    def('library.batch_delete_cancelled', 'info', 'renderer/library/ResourceLibraryPage.tsx', {
      count: 'int'
    }),
    def('library.batch_delete_completed', 'info', 'renderer/library/ResourceLibraryPage.tsx', {
      count: 'int',
      deleted: 'int',
      failed: 'int'
    }),
    def('library.batch_delete_failed', 'error', 'renderer/library/ResourceLibraryPage.tsx', {
      count: 'int',
      deleted: 'int',
      failed: 'int'
    }),
    def('library.transfer.started', 'info', 'main/ipc/library.ipc.ts', { operation: 'short' }),
    def('library.transfer.completed', 'info', 'main/ipc/library.ipc.ts', { operation: 'short' }),
    def('library.transfer.cancelled', 'info', 'main/ipc/library.ipc.ts', {
      operation: 'short',
      phase: 'short'
    }),
    def('library.transfer.failed', 'error', 'main/ipc/library.ipc.ts', {
      operation: 'short',
      phase: 'short',
      code: 'short'
    }),
    def('library.category.started', 'info', 'main/ipc/library.ipc.ts', { operation: 'short' }),
    def('library.category.completed', 'info', 'main/ipc/library.ipc.ts', { operation: 'short' }),
    def('library.category.failed', 'error', 'main/ipc/library.ipc.ts', {
      operation: 'short',
      phase: 'short',
      code: 'short'
    }),
    def('library.favorite.started', 'info', 'main/ipc/library.ipc.ts', { favorite: 'flag' }),
    def('library.favorite.completed', 'info', 'main/ipc/library.ipc.ts', { favorite: 'flag' }),
    def('library.favorite.failed', 'error', 'main/ipc/library.ipc.ts', {
      favorite: 'flag',
      phase: 'short',
      code: 'short'
    }),
    def('library.revision_published', 'info', 'main/ipc/library.ipc.ts'),
    def('library.materialization_completed', 'info', 'main/ipc/library.ipc.ts'),
    def('library.materialization_failed', 'error', 'main/ipc/library.ipc.ts'),
    def('library.mutation_failed', 'error', 'main/ipc/library.ipc.ts'),
    // configuration.*：模型连接/能力验证/迁移
    def('configuration.changed', 'info', 'main/ipc/models.ipc.ts', { connectionId: 'id' }),
    def('configuration.provider_list_started', 'info', 'main/ipc/gateway.ipc.ts'),
    def('configuration.provider_list_completed', 'info', 'main/ipc/gateway.ipc.ts'),
    def('configuration.validation_started', 'info', 'main/ipc/models.ipc.ts', {
      connectionId: 'id',
      modelId: 'id'
    }),
    def('configuration.validation_completed', 'info', 'main/ipc/models.ipc.ts', {
      connectionId: 'id',
      modelId: 'id'
    }),
    def('configuration.validation_failed', 'warn', 'main/ipc/models.ipc.ts', {
      connectionId: 'id',
      modelId: 'id'
    }),
    def('configuration.migration_completed', 'info', 'main/ipc/models.ipc.ts', {
      migratedCount: 'int'
    }),
    def('configuration.migration_failed', 'error', 'main/ipc/models.ipc.ts', {
      migratedCount: 'int'
    }),
    // diagnostics.*：日志底座自诊断
    def('diagnostics.queue_dropped', 'warn', 'main/diagnostics/*', {
      droppedCount: 'int',
      reason: 'short'
    }),
    def('diagnostics.write_failed', 'error', 'main/diagnostics/*'),
    def('diagnostics.recovered', 'info', 'main/diagnostics/*'),
    def('diagnostics.export_completed', 'info', 'main/diagnostics/*', {
      byteSize: 'int',
      itemCount: 'int'
    }),
    def('diagnostics.export_failed', 'error', 'main/diagnostics/*')
  ].map((event) => [event.name, event])
)

export function isRegisteredEvent(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(DIAGNOSTICS_EVENTS, name)
}
