import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativeWorkspaceConfirmation } from './workspace-native-confirm'
import type { BrowserWindow } from 'electron'
import type { ProjectFile } from '../../shared/types'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { FlowAssetStore } from './asset-store'
import { agentThread, FlowTaskStore } from './task-store'
import type { WorkspaceBinding } from './stage-workspace-store'
import { WorkspaceSendGrants, type RecipientScope } from './workspace-send-grants'
import { StageWorkspaceDiscussionHost, type DiscussionResolver } from './workspace-discussion-host'
import { StageWorkspaceHost } from './stage-workspace-host'
import {
  readFlowPiRecipient,
  requireFlowPiRecipient,
  guardFlowPiRecipientFetch
} from '../model-host/flow-pi-recipient'
import {
  resolveFlowToolModelBinding,
  readFlowToolModelCredential
} from '../model-host/flow-model-binding'
import { SqliteModelHost } from '../model-host/sqlite-model-host'
import { generationAdmission } from '../gateway/generation-admission'
import { providerNetworkFetch } from '../gateway/glm-request'
import { createCatalogScopedAgentChatTransport } from './catalog-agent-transport'
import { WorkspaceDiscussionModel } from './workspace-discussion-model'
import { businessOperationAllowed } from '../security/license/business-ipc'
const fail = (code: string): never => {
  throw new AgentRuntimeError(code, 'workspace-discussion')
}
type Snapshot = ReturnType<FlowTaskStore['read']>['snapshot']
type Fact = {
  s: Snapshot
  recipient: ReturnType<typeof readFlowPiRecipient>
  plan: NonNullable<Snapshot['effectiveInputPlan']>
  limit: number
}
/** Read the exact accepted child, verified model route, frozen inputs and task owner. Exclusively
 * read-only. A live graph cannot backfill a missing plan, candidate, or output. */
function workspaceFacts(
  host: StageWorkspaceHost,
  project: (id: string) => ProjectFile | null
): { read(b: WorkspaceBinding): Fact } {
  const db = host.db,
    tasks = new FlowTaskStore(db)
  return {
    read(b: WorkspaceBinding) {
      if (b.identity.kind !== 'run' || !b.identity.planId)
        return fail('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
      const { taskId, runId, round, planId } = b.identity
      const record = tasks.read(
          agentThread({ projectId: b.projectId, agentNodeId: b.nodeId, taskId })
        ),
        s = record.snapshot
      if (
        s.projectId !== b.projectId ||
        s.coordinatorTaskId !== runId ||
        s.agentNodeId !== b.nodeId ||
        s.taskId !== taskId ||
        !s.effectiveInputPlan ||
        s.effectiveInputPlan.hash !== planId ||
        s.effectiveInputPlan.receipt.scope.definitionRevision !== s.semanticRevision ||
        s.effectiveInputPlan.receipt.scope.round !== round ||
        s.effectiveInputPlan.receipt.scope.stageKey !== b.stageKey ||
        !s.scopedRequestBudgetBytes ||
        s.scopedRequestBudgetBytes > 262144
      )
        return fail('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
      if (
        record.waitKind === 'reconcile' ||
        db
          .prepare(
            "SELECT 1 FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('unknown','pending') LIMIT 1"
          )
          .get(b.projectId, taskId) ||
        db
          .prepare(
            `SELECT 1 FROM flow_mcp_command_bindings c JOIN flow_mcp_intents i
        ON c.project_id=i.project_id AND c.business_action_id=i.business_action_id
        WHERE c.project_id=? AND c.task_id=? AND i.state IN ('reserved','possibly-sent','unknown') LIMIT 1`
          )
          .get(b.projectId, taskId)
      )
        return fail('WORKSPACE_RECONCILIATION_REQUIRED')
      const file = project(b.projectId)
      const shape = (
        file?.tldrawSnapshot as
          { store?: Record<string, { props?: { config?: string } }> } | undefined
      )?.store?.[b.nodeId]
      const modelId = s.config.modelDefinitionId
      let config: unknown
      try {
        config = JSON.parse(shape?.props?.config ?? 'null')
      } catch {
        return fail('FLOW_DISCUSSION_SELECTION_STALE')
      }
      if (
        !modelId ||
        !config ||
        typeof config !== 'object' ||
        (config as { modelDefinitionId?: unknown }).modelDefinitionId !== modelId
      )
        return fail('FLOW_DISCUSSION_SELECTION_STALE')
      // Do not silently move an approved Pi role to another recipient. No Pi skills/tools enter this channel.
      const recipient = readFlowPiRecipient(db, modelId)
      if (s.piSkillTaskPin && s.piSkillTaskPin.recipientFingerprint !== recipient.fingerprint)
        return fail('FLOW_DISCUSSION_SELECTION_STALE')
      return { s, recipient, plan: s.effectiveInputPlan, limit: s.scopedRequestBudgetBytes }
    }
  }
}
function audience(f: Fact): RecipientScope {
  return {
    recipientId: f.recipient.fingerprint,
    modelLabel: f.recipient.modelId,
    recipientHost: new URL(f.recipient.baseUrl).host,
    materialFields: f.plan.receipt.entries.flatMap((e, index) =>
      e.consumer.kind === 'model'
        ? [
            {
              index,
              label: [e.sourceStageKey, e.sourcePortId, e.path].filter(Boolean).join('.'),
              required: !!(e.required || e.requiredBySlot)
            }
          ]
        : []
    )
  }
}
/** Full-profile factory, behind D1's per-project switch. All callers share one service. Native
 * confirmation is an actual visible desktop dialog; no posted humanConfirmed boolean exists. */
export function createWorkspaceDiscussionServices(
  host: StageWorkspaceHost,
  project: (projectId: string) => ProjectFile | null,
  window: () => BrowserWindow | null
): { grants: WorkspaceSendGrants; discussion: StageWorkspaceDiscussionHost } {
  const db = host.db,
    facts = workspaceFacts(host, project),
    catalog = new SqliteModelHost(db),
    assets = new FlowAssetStore(db, project)
  const grants = new WorkspaceSendGrants(
    host,
    (b) => audience(facts.read(b)),
    async (s) => {
      const { dialog, app } = await import('electron')
      const pages = [pathToFileURL(join(__dirname, '../renderer/index.html')).href]
      // Match startup's locally configured development renderer, never use an arbitrary current frame URL.
      const dev = process.env['ELECTRON_RENDERER_URL']
      if (!app.isPackaged && dev) {
        try {
          const u = new URL(dev)
          if (
            ['http:', 'https:'].includes(u.protocol) &&
            ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) &&
            !u.username &&
            !u.password
          )
            pages.push(u.href)
        } catch {
          /* no trusted development renderer */
        }
      }
      return nativeWorkspaceConfirmation(
        window,
        pages,
        {
          title: '工作区模型发送许可',
          message: '允许这个试稿分支发送到指定文本模型？',
          detail: [
            '项目：' + s.projectId,
            '阶段：' + s.stageKey,
            '分支：' + s.branchId,
            '请求者：' + s.source + ' / ' + s.principalId,
            '模型：' + s.modelLabel + '（' + s.recipientHost + '）',
            '用途：仅讨论，不采用、不运行下游。发送可能产生文本费用。',
            '可选材料：' + (s.fields.join('、') || '无'),
            '允许工作稿：' + (s.allowDraft ? '是（仍需本次选择）' : '否'),
            '允许历史：' + (s.allowHistory ? '是（需选择或开启连续模式）' : '否')
          ].join('\n')
        },
        (w, opts) => dialog.showMessageBox(w, opts)
      )
    }
  )
  const resolver: DiscussionResolver = {
    current(b, p, branchId) {
      if (!businessOperationAllowed()) return fail('LICENSE_REQUIRED')
      const { access } = host.resolve(
        {
          projectId: b.projectId,
          coordinatorId: b.coordinatorId,
          nodeId: b.nodeId,
          stageKey: b.stageKey,
          identity:
            b.identity.kind === 'run'
              ? { kind: 'run', runId: b.identity.runId }
              : { kind: 'preparation', preparationId: b.identity.preparationId }
        },
        p,
        'context',
        branchId
      )
      const f = facts.read(b),
        r = audience(f)
      return {
        grant: grants.read(b, access, branchId, r),
        taskDefinitionRevision: f.s.semanticRevision,
        modelId: r.recipientId,
        plan: f.plan,
        requestBudgetBytes: f.limit,
        goal: f.s.goal,
        resolve: (ref) => assets.resolveInputs(b.projectId, [ref])[0]!
      }
    },
    async model(b, source, signal) {
      const f = facts.read(b),
        id = f.recipient.definitionId
      if (!source.grant || source.modelId !== f.recipient.fingerprint)
        fail('FLOW_WORKSPACE_SEND_NOT_AUTHORIZED')
      signal.throwIfAborted()
      const route = await resolveFlowToolModelBinding(catalog, id, {}, 'dispatch')
      requireFlowPiRecipient(db, id, source.modelId, route)
      const key = await readFlowToolModelCredential(catalog, route)
      requireFlowPiRecipient(db, id, source.modelId, route)
      const transport = createCatalogScopedAgentChatTransport(
        {
          connectionId: route.connection.id,
          baseURL: route.connection.baseUrl,
          headers: route.connection.headers,
          apiKey: key ?? undefined,
          modelId: route.definition.modelId
        },
        guardFlowPiRecipientFetch(db, id, source.modelId, providerNetworkFetch)
      )
      const options =
        route.address.hostname === 'ark.cn-beijing.volces.com' &&
        /^doubao-seed-2-1-(turbo|pro)-\d{6}$/.test(route.definition.modelId)
          ? { [route.connection.id]: { thinking: { type: 'disabled' } } }
          : undefined
      const port = new WorkspaceDiscussionModel(
        transport,
        {
          projectId: b.projectId,
          taskId: f.s.taskId,
          nodeId: b.nodeId,
          traceId: f.s.traceId,
          spanId: f.s.spanId
        },
        options
      )
      return {
        measure: (i, s) => port.measure(i, s),
        send: (i, cap, s) =>
          generationAdmission.run(
            {
              projectId: b.projectId,
              providerId: route.connection.id,
              signal: s
            },
            () => port.send(i, cap, s)
          )
      }
    }
  }
  return { grants, discussion: new StageWorkspaceDiscussionHost(host, resolver) }
}
