import { app, BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { z } from 'zod'
import { IPC, type IpcEnvelope } from '../../shared/contracts'
import {
  StageInputs,
  StageOutputs,
  isRevisionAction,
  type StageAction
} from '../../shared/agent-flow/workspace-transport'
import {
  WorkspaceTargetSchema,
  WorkspaceInputs,
  WorkspaceViewSchema
} from '../../shared/agent-flow/stage-workspace'
import { businessOperationAllowed, ipcMain } from '../security/license/business-ipc'
import { hasSavedProjectSnapshot, openProject, readStageRevisionProject } from '../store/projects.repo'
import { getDb } from '../store/db'
import type { FlowCoordinatorHost } from '../agent-flow/coordinator-host'
import { createSelectiveRefreshServices } from '../agent-flow/selective-refresh-services'
import { isRefreshAction } from '../../shared/agent-flow/selective-refresh-transport'
import { StageRevisionHost } from '../agent-flow/stage-revision-host'
import { stageRevisionTransport } from '../agent-flow/stage-revision-transport'
import {
  confirmNativeStageRevision,
  confirmNativeHistoryCopy
} from '../agent-flow/stage-revision-native-confirm'
import { WorkspaceTransportAccess } from '../agent-flow/workspace-transport-access'
import { StageWorkspaceHost, isStageWorkspaceEnabled } from '../agent-flow/stage-workspace-host'
import { createWorkspaceDiscussionServices } from '../agent-flow/workspace-discussion-services'
import {
  publishStageTransportPort,
  type StageTransportPort
} from '../agent-access/stage-workspace-bridge'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { flowAgentFailureMessage } from '../../shared/agent-flow/failure-messages'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { workspaceFailure } from '../../shared/agent-flow/workspace-errors'
import { nativeWorkspaceConfirmation } from '../agent-flow/workspace-native-confirm'
import { revokeStageAccessOnce } from '../agent-flow/workspace-revoke-receipt'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import { randomUUID } from 'node:crypto'
const fail = (code: string): never => {
  throw new Error(code)
}
const display = (s: string): string =>
  s.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').slice(0, 110)
function trustedPages(): string[] {
  const pages = [pathToFileURL(join(__dirname, '../renderer/index.html')).href]
  const dev = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && dev)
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
      /* No trusted dev entry */
    }
  return pages
}
function trustedEntry(raw: string): boolean {
  try {
    const u = new URL(raw)
    u.hash = ''
    return trustedPages().includes(u.href)
  } catch {
    return false
  }
}
export function isTrustedFlowBusinessSender(w: BrowserWindow | null, e: IpcMainInvokeEvent): boolean {
  return (
    !!w &&
    !w.isDestroyed() &&
    e.sender === w.webContents &&
    !!e.senderFrame &&
    e.senderFrame === w.webContents.mainFrame &&
    trustedEntry(e.senderFrame.url)
  )
}
export function registerStageWorkspacesIpc(
  window: () => BrowserWindow | null,
  isActive: (id: string) => boolean,
  coordinator?: FlowCoordinatorHost,
  attachmentEpoch?: (id:string)=>number|null
): void {
  const db = getDb()
  const entry = (): BrowserWindow | null => {
    const w = window()
    return w && !w.isDestroyed() && trustedEntry(w.webContents.getURL()) ? w : null
  }
  const rights = new WorkspaceTransportAccess(() => entry()?.webContents.mainFrame ?? null)
  const host = new StageWorkspaceHost(db, {
    readProject: openProject,
    readRevisionProject: readStageRevisionProject,
    isActive: (id) =>
      businessOperationAllowed() && !!entry() && isActive(id) && hasSavedProjectSnapshot(id),
    authorize: (p, b, _action, branch) => rights.rights(p, b, branch)
  })
  const revision = coordinator
    ? new StageRevisionHost(db, {
        workspace: host,
        coordinator,
        readProject: readStageRevisionProject,
        confirmHistory: (prompt) =>
          confirmNativeHistoryCopy(entry, trustedPages(), prompt, (w, opts) =>
            dialog.showMessageBox(w, opts)
          ),
        confirm: (prompt) =>
          confirmNativeStageRevision(entry, trustedPages(), prompt, (w, opts) =>
            dialog.showMessageBox(w, opts)
          )
      })
    : undefined
  const refresh=coordinator?createSelectiveRefreshServices(db,{
    coordinator,readProject:readStageRevisionProject,attachmentEpoch:attachmentEpoch??(()=>null),
    active:id=>businessOperationAllowed()&&isActive(id)&&hasSavedProjectSnapshot(id)&&isStageWorkspaceEnabled(db,id),
    getWindow:entry,trustedPages,trustedEntry,show:(w,opts)=>dialog.showMessageBox(w,opts)
  }):undefined
  const { discussion, grants } = createWorkspaceDiscussionServices(host, openProject, entry)
  const handlers = {
    list: host.list.bind(host),
    get: host.get.bind(host),
    open: host.open.bind(host),
    save: host.save.bind(host),
    archive: host.archive.bind(host),
    fork: host.fork.bind(host),
    context: discussion.context.bind(discussion),
    discuss: discussion.discuss.bind(discussion),
    discussionScope: grants.scope.bind(grants),
    authorizeDiscussion: grants.authorize.bind(grants),
    revokeDiscussion: grants.revoke.bind(grants)
  }
  const invoke: StageTransportPort = async (action, raw, p, flags) => {
    const parsed = StageInputs[action].safeParse(raw)
    if (!parsed.success) fail('INVALID_INPUT')
    const input = parsed.data!
    if (
      !businessOperationAllowed() ||
      !entry() ||
      !isActive(input.projectId) ||
      !hasSavedProjectSnapshot(input.projectId)
    )
      fail('FLOW_PROJECT_INACTIVE')
    if(isRefreshAction(action)){
      if(!isStageWorkspaceEnabled(db,input.projectId))fail('WORKSPACE_DISABLED')
      if(!refresh)throw Error('WORKSPACE_DESKTOP_REQUIRED')
      return refresh.dispatch(action,input,p,!!flags?.replay)
    }
    if (isRevisionAction(action)) {
      if (!isStageWorkspaceEnabled(db, input.projectId)) fail('WORKSPACE_DISABLED')
      if (!revision) throw Error('WORKSPACE_DESKTOP_REQUIRED')
      return stageRevisionTransport(action, input, p, flags, host, revision)
    }
    if (action === 'feature') return { enabled: isStageWorkspaceEnabled(db, input.projectId) }
    if (action === 'requestAccess' || action === 'revokeAccess') {
      const t = StageInputs.revokeAccess.parse(
        Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'access'))
      )
      const { branchId, expectedRevision, operationId, ...target } = t
      const binding = (): ReturnType<StageWorkspaceHost['resolve']>['binding'] =>
        host.resolve(WorkspaceTargetSchema.parse(target), p, 'get', branchId).binding
      const original = binding(),
        stamp = canonicalFlowJson(original)
      const verify = (): boolean =>
        canonicalFlowJson(binding()) === stamp &&
        host.open({ ...target, branchId }, p).revision === expectedRevision
      if (action === 'revokeAccess') {
        if (flags?.replay) return StageOutputs.revokeAccess.parse(flags.receipt) // never revoke a subsequently granted session
        const revoke = (): { revoked: true } => {
          if (!verify()) fail('WORKSPACE_REVISION_CONFLICT')
          return rights.revoke(p, original, branchId)
        }
        return p.source === 'desktop'
          ? revokeStageAccessOnce(db, p, original, branchId, expectedRevision, operationId, revoke)
          : revoke()
      }
      const { access } = StageInputs.requestAccess.parse(input)
      return rights.request(
        p,
        original,
        branchId,
        access,
        operationId,
        !!flags?.replay,
        async () => {
          return nativeWorkspaceConfirmation(
            entry,
            trustedPages(),
            {
              title: '临时授权外部 Agent 使用试稿',
              message: '仅授权这个外部客户端访问当前分支 10 分钟？',
              detail: [
                `请求者：${p.source} · ${display(p.id.slice(0, 12))}`,
                `项目：${display(target.projectId)} · 环节：${display(target.stageKey)}`,
                `分支：${display(branchId)} · 修订 ${expectedRevision}`,
                access === 'edit'
                  ? '可读取工作稿和完成的本分支问答、保存或另存、归档。'
                  : '仅可读取工作稿和完成的本分支问答。',
                '私人笔记、未发输入不随读取返回。本许可不允许向模型发送，不会采用或运行下游。'
              ].join('\n')
            },
            (w, opts) => dialog.showMessageBox(w, opts)
          )
        },
        verify
      )
    }
    if (
      p.source !== 'desktop' &&
      ['save', 'fork', 'archive', 'authorizeDiscussion', 'revokeDiscussion', 'discuss'].includes(
        action
      )
    ) {
      const { projectId, nodeId, coordinatorId, stageKey, identity, branchId } =
        WorkspaceInputs.get.parse(
          Object.fromEntries(
            Object.entries(input).filter(([k]) =>
              ['projectId', 'nodeId', 'coordinatorId', 'stageKey', 'identity', 'branchId'].includes(
                k
              )
            )
          )
        )
      const t = { projectId, nodeId, coordinatorId, stageKey, identity }
      const auth = host.resolve(t, p, 'get', branchId).access
      if (!auth.readBody || !auth.write || !auth.authorizationRevision) fail('WORKSPACE_FORBIDDEN')
      if (flags?.replay && flags.receiptEpoch !== auth.authorizationRevision)
        fail('WORKSPACE_FORBIDDEN')
      flags?.bindEpoch?.(auth.authorizationRevision!)
      if (flags?.replay) {
        // Confirm the same branch is still present in THIS binding, even if its revision or
        // archive state subsequently changed. No mutating service is ever invoked on replay.
        host.open({ ...t, branchId }, p)
        if (action === 'authorizeDiscussion') return grants.scope({ ...t, branchId }, p)
        return StageOutputs[action].parse(flags.receipt)
      }
    }
    if ((action === 'open' || action === 'get') && p.source !== 'desktop') {
      const t = WorkspaceInputs.open.parse(input),
        { branchId, ...target } = t
      if (
        flags?.includeBody &&
        (!branchId || !host.resolve(target, p, 'get', branchId).access.readBody)
      )
        fail('WORKSPACE_FORBIDDEN')
      const view = WorkspaceViewSchema.parse(handlers[action](input, p))
      if (!flags?.includeBody) return { ...view, name: '', input: '', draft: '', turns: [] }
      return {
        ...view,
        input: '',
        turns: view.turns.filter(
          (v) => v.role !== 'note' && v.state === 'complete' && v.originBranchId === branchId
        )
      }
    }
    const result = await handlers[action](input, p)
    return StageOutputs[action].parse(result)
  }
  const dispatch: StageTransportPort = async (action, raw, p, flags) => {
    const refreshing=isRefreshAction(action),adoption = isRevisionAction(action),
      history = action === 'listRevisionHistory' || action === 'cloneRevisionHistory',
      startedAt = performance.now()
    if (!refreshing && !adoption && action !== 'requestAccess' && action !== 'revokeAccess')
      return invoke(action, raw, p, flags)
    const context = {
      traceId: randomUUID().replaceAll('-', ''),
      spanId: randomUUID().replaceAll('-', '').slice(0, 16)
    }
    const log = (phase: 'started' | 'completed' | 'failed', code?: string): void => {
      try {
        emitDomainEvent(
          (refreshing?'workspace.selective_refresh.':history
            ? 'workspace.revision_history.'
            : adoption
              ? 'workspace.adoption.'
              : 'workspace.access.') + phase,
          refreshing?'选择性刷新':history ? '历史正式稿' : adoption ? '采用试稿' : '外部试稿权限',
          {
            context,
            attributes: refreshing||adoption
              ? {
                  operation: action,
                  source: p.source,
                  phase,
                  elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
                  ...(code ? { code } : {})
                }
              : { operation: action },
            ...(phase === 'started' ? {} : { status: phase === 'completed' ? 'success' : 'failed' })
          }
        )
      } catch {
        /* Diagnostics must never change or repeat a permission decision. */
      }
    }
    log('started')
    try {
      const out = await invoke(action, raw, p, flags)
      log('completed')
      return out
    } catch (error) {
      log(
        'failed',
        workspaceFailure(
          error instanceof AgentRuntimeError
            ? error.code
            : error instanceof Error
              ? error.message
              : ''
        )
      )
      throw error
    }
  }
  publishStageTransportPort(dispatch)
  for (const action of Object.keys(IPC.flowStage) as StageAction[]) {
    ipcMain.handle(
      IPC.flowStage[action],
      async (event, raw: unknown): Promise<IpcEnvelope<unknown>> => {
        try {
          if (!isTrustedFlowBusinessSender(window(), event)) fail('WORKSPACE_FORBIDDEN')
          const data = await dispatch(action, raw, { source: 'desktop', id: 'local-owner' })
          if (!isTrustedFlowBusinessSender(window(), event)) fail('WORKSPACE_FORBIDDEN')
          return { ok: true, data }
        } catch (error) {
          const code = workspaceFailure(
            error instanceof AgentRuntimeError
              ? error.code
              : error instanceof z.ZodError
                ? 'INVALID_INPUT'
                : error instanceof Error
                  ? error.message
                  : ''
          )
          return { ok: false, error: { code, message: flowAgentFailureMessage(code) } }
        }
      }
    )
  }
}
