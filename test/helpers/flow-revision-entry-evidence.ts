// Entry-level functional evidence with the real domain hosts and SQLite database.
// Renderer/native trusted-window behavior has its own suite; this scripted negative
// response is a test port and cannot count as a person's decision or native QA.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect } from 'vitest'
import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../src/shared/types'
import type { StageRevisionPreviewInput } from '../../src/shared/agent-flow/stage-revision'
import { isRevisionAction } from '../../src/shared/agent-flow/workspace-transport'
import { StageRevisionHost } from '../../src/main/agent-flow/stage-revision-host'
import { stageRevisionTransport } from '../../src/main/agent-flow/stage-revision-transport'
import { StageWorkspaceHost } from '../../src/main/agent-flow/stage-workspace-host'
import type { FlowCoordinatorHost } from '../../src/main/agent-flow/coordinator-host'
import { LocalAccessService } from '../../src/main/agent-access/service'
import {
  stageTransportPort,
  publishStageTransportPort
} from '../../src/main/agent-access/stage-workspace-bridge'

export async function verifyD4EntryAdoption(options: {
  directory: string
  db: Database.Database
  coordinator: FlowCoordinatorHost
  readProject: (id: string) => ProjectFile | null
  request: Omit<StageRevisionPreviewInput, 'operationId'>
  expectedBefore: string
  expectedAfter: string
}): Promise<void> {
  const {
    db,
    coordinator,
    readProject,
    request: q,
    expectedBefore,
    expectedAfter
  } = options
  const workspace = new StageWorkspaceHost(db,{
    readProject, isActive:id=>id===q.projectId,
    authorize:(p,_b,_action,branchId)=>{
      const allowed=p.source==='desktop'||branchId===q.branchId&&
        ((p.source==='cli'&&p.id==='c'.repeat(64))||(p.source==='mcp'&&p.id==='d'.repeat(64)))
      return {principalId:p.id,readBody:allowed,write:allowed,authorizationRevision:allowed&&p.source!=='desktop'?'qa-entry-epoch':undefined,canReadTurn:()=>false}
    }
  })
  const prior = stageTransportPort()
  const service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'D4-isolated-QA',
    exportDirectory: join(options.directory, 'revision-cli-qa'),
    activeProjectId: () => q.projectId
  })
  let prompts = 0
  const host = new StageRevisionHost(db, {
    workspace,
    coordinator,
    readProject,
    confirm: async (v) => {
      prompts++
      expect(v.before).toEqual({ kind: 'text', text: expectedBefore })
      expect(v.after).toEqual({ kind: 'text', text: expectedAfter })
      return false
    }
  })
  const key = (): string => Date.now() + ':' + randomUUID()
  const call = (action: string, input: unknown, source: 'cli' | 'mcp', k?: string) =>
    service.dispatch(
      {
        apiVersion: 1,
        operationVersion: 1,
        expectedDataStoreId: service.dataStoreId,
        operationId: 'flowStage.' + action,
        clientId: source,
        requestId: randomUUID(),
        input,
        ...(k ? { idempotencyKey: k } : {})
      },
      (source === 'cli' ? 'c' : 'd').repeat(64)
    )
  publishStageTransportPort(async (a, data, p, flags) => {
    if (!isRevisionAction(a)) throw Error('unexpected fixture entry')
    return stageRevisionTransport(a, data, p, flags, workspace, host)
  })
  try {
    const hidden = key(),
      explicit = key()
    const scope = (revisionId: string) => ({ projectId: q.projectId, revisionId })
    const m = await call('previewAdoption', q, 'cli', hidden)
    expect(m).toMatchObject({
      status: 'completed',
      data: { state: 'previewed', revisionId: hidden }
    })
    expect(m.data).not.toHaveProperty('before')
    expect(await call('inspectAdoption', scope(hidden), 'mcp')).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    const visible = await call('previewAdoption', { ...q, includeBody: true }, 'mcp', explicit)
    expect(visible).toMatchObject({
      status: 'completed',
      data: {
        state: 'previewed',
        before: { kind: 'text', text: expectedBefore },
        after: { kind: 'text', text: expectedAfter }
      }
    })
    expect(
      await call('previewAdoption', { ...q, includeBody: true }, 'mcp', explicit)
    ).toMatchObject({
      status: 'completed',
      data: { state: 'previewed', after: { text: expectedAfter } }
    })
    const rows = db
      .prepare('SELECT receipt_json FROM local_agent_operations WHERE receipt_json IS NOT NULL')
      .all() as { receipt_json: string }[]
    expect(rows.length).toBeGreaterThanOrEqual(2)
    for (const row of rows) {
      expect(row.receipt_json).not.toContain(expectedBefore)
      expect(row.receipt_json).not.toContain(expectedAfter)
    }
    const applyKey = key()
    for (let i = 0; i < 2; i++)
      expect(await call('applyAdoption', scope(explicit), 'mcp', applyKey)).toMatchObject({
        status: 'completed',
        data: { state: 'cancelled' }
      })
    expect(prompts).toBe(1)
    expect(await call('cancelAdoption', scope(hidden), 'cli', key())).toMatchObject({
      status: 'completed',
      data: { state: 'cancelled' }
    })
    expect(await call('inspectAdoption', scope(explicit), 'mcp')).toMatchObject({
      status: 'completed',
      data: { state: 'cancelled' }
    })
  } finally {
    publishStageTransportPort(prior)
  }
}
