// Only a local comparison under a scoped test authorization policy. The synthetic
// confirmation callback is never recorded as a real human acceptance.
import { expect } from 'vitest'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../src/shared/types'
import type { StageRevisionCloneInput } from '../../src/shared/agent-flow/stage-revision'
import { isRevisionAction } from '../../src/shared/agent-flow/workspace-transport'
import { StageWorkspaceHost } from '../../src/main/agent-flow/stage-workspace-host'
import type { FlowCoordinatorHost } from '../../src/main/agent-flow/coordinator-host'
import { StageRevisionHost } from '../../src/main/agent-flow/stage-revision-host'
import { stageRevisionTransport } from '../../src/main/agent-flow/stage-revision-transport'
import { LocalAccessService } from '../../src/main/agent-access/service'
import {
  publishStageTransportPort,
  stageTransportPort
} from '../../src/main/agent-access/stage-workspace-bridge'

export async function verifyD4HistoryEntries(o: {
  db: Database.Database
  directory: string
  readProject: (id: string) => ProjectFile | null
  coordinator: FlowCoordinatorHost
  query: Omit<StageRevisionCloneInput, 'operationId'>
  oldText: string
  expectedBase: string
}): Promise<void> {
  const { db, query: q, readProject, coordinator } = o
  const prior = stageTransportPort(),
    actor = '8'.repeat(64)
  let writeAllowed=false, epoch = 'source-grant-1',
    revokeAtConfirmation = true,
    count = 0
  const workspace = new StageWorkspaceHost(db, {
    readProject,
    isActive: (x) => x === q.projectId,
    authorize: (p, _b, _a, branch) => {
      const allowed =
        p.source === 'desktop' || (p.source === 'mcp' && branch === q.branchId && p.id === actor)
      return {
        principalId: p.id,
        write: allowed && (writeAllowed || p.source==='desktop'),
        readBody: allowed,
        authorizationRevision: allowed ? epoch : undefined,
        canReadTurn: () => false
      }
    }
  })
  const revision = new StageRevisionHost(db, {
    workspace,
    coordinator,
    readProject,
    confirm: async () => {
      throw Error('copy cannot ask for adoption')
    },
    confirmHistory: async (p) => {
      count++
      expect(p.versionId).toBe(q.historyVersionId)
      expect(p.branchId).toBe(q.branchId)
      expect(p.content).toEqual({ kind: 'text', text: o.oldText })
      expect(p.currentBaseVersionId).toBe(o.expectedBase)
      if (revokeAtConfirmation) epoch = 'source-grant-2'
      return true
    }
  })
  const service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'U11-fixture',
    exportDirectory: join(o.directory, 'history-entry-exports'),
    activeProjectId: () => q.projectId
  })
  const request = (
    id: string,
    input: unknown,
    key?: string,
    idActor = actor,
    clientId = 'mcp-8888888888888888'
  ) =>
    service.dispatch(
      {
        apiVersion: 1,
        operationVersion: 1,
        operationId: 'flowStage.revisionHistory.' + id,
        expectedDataStoreId: service.dataStoreId,
        clientId,
        requestId: randomUUID(),
        input,
        ...(key ? { idempotencyKey: key } : {})
      },
      idActor
    )
  const listInput = {
    projectId: q.projectId,
    nodeId: q.nodeId,
    stageKey: q.stageKey,
    coordinatorId: q.coordinatorId,
    identity: q.identity,
    branchId: q.branchId
  }
  const key = (): string => Date.now() + ':' + randomUUID()
  const queries = (): number =>
    Number(db.prepare('SELECT count(*) FROM flow_stage_branches').pluck().get())
  publishStageTransportPort(async (a, i, p, f) => {
    if (!isRevisionAction(a)) throw Error('unexpected test operation')
    return stageRevisionTransport(a, i, p, f, workspace, revision)
  })
  try {
    const before = queries()
    // The request envelope must use a real registered MCP session label.
    // Retain the previous malformed label as an explicit negative.
    expect(await request('list', listInput, undefined, actor, 'history-mcp-qa')).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_INPUT' }
    })
    expect(count).toBe(0)
    expect(queries()).toBe(before)
    const list = await request('list', listInput)
    expect(list).toMatchObject({
      status: 'completed',
      data: { versions: [{ versionId: q.historyVersionId }] }
    })
    expect(JSON.stringify(list.data)).not.toContain(o.oldText)
    expect(await request('list', listInput, undefined, '7'.repeat(64))).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    // A read lease can list the exact formal history but never create a new draft
    // or open a native approval dialog on its own.
    expect(await request('clone',q,key())).toMatchObject({status:'failed',error:{code:'WORKSPACE_FORBIDDEN'}})
    expect(count).toBe(0)
    expect(queries()).toBe(before)
    writeAllowed=true
    const first = await request('clone', q, key())
    expect(first).toMatchObject({
      status: 'failed',
      error: { code: 'WORKSPACE_REVISION_CONFLICT' }
    })
    expect(queries()).toBe(before)
    revokeAtConfirmation = false
    const k = key(),
      ok = await request('clone', q, k)
    expect(ok).toMatchObject({ status: 'completed', data: { revision: 1 } })
    const receipt = ok.data as { branchId: string }
    expect(Object.keys(receipt).sort()).toEqual(['branchId', 'revision', 'savedAt'])
    expect(receipt.branchId).not.toBe(q.branchId)
    expect(await request('clone', q, k)).toMatchObject({ status: 'completed', data: receipt })
    expect(count).toBe(2)
    expect(queries()).toBe(before + 1)
    expect(await request('list', { ...listInput, branchId: receipt.branchId })).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(
      Number(
        db
          .prepare('SELECT count(*) FROM flow_stage_send_grants WHERE branch_id=?')
          .pluck()
          .get(receipt.branchId)
      )
    ).toBe(0)
    epoch = 'source-grant-3'
    expect(await request('clone', q, k)).toMatchObject({ error: { code: 'WORKSPACE_FORBIDDEN' } })
    expect(count).toBe(2)
    expect(queries()).toBe(before + 1)
  } finally {
    publishStageTransportPort(prior)
  }
}
