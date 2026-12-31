import { describe, expect, it } from 'vitest'
import {
  ACCESS_OPERATIONS,
  operationSpec,
  type AccessOperationId
} from '../src/shared/agent-access/registry'
import { IPC } from '../src/shared/contracts'
import { createMcpOperationCaller } from '../src/local-agent/client'
const target = {
  projectId: 'p',
  coordinatorId: 'shape:c',
  nodeId: 'shape:s',
  stageKey: 'shape:s',
  identity: { kind: 'run', runId: 'r' }
}
const data = { ...target, branchId: 'b', expectedRevision: 0, patch: { draft: 'private fixture' } }
const actions = [
  'list',
  'open',
  'get',
  'save',
  'fork',
  'archive',
  'context',
  'discuss',
  'discussionScope',
  'authorizeDiscussion',
  'revokeDiscussion',
  'requestAccess',
  'revokeAccess',
  'feature',
  'previewAdoption',
  'applyAdoption',
  'inspectAdoption',
  'recoverAdoption',
  'cancelAdoption',
  'listRevisionHistory',
  'cloneRevisionHistory','refreshPreview','refreshApply','refreshInspect','refreshRecover','refreshDiscover','refreshResume'
] as const
describe('Stage workspace public transport registration on the same runtime registry as CLI and MCP', () => {
  it.each(actions)('publishes flowStage.%s as an explicit strict operation', (name) => {
    const id = (
      name === 'listRevisionHistory'
        ? 'flowStage.revisionHistory.list'
        : name === 'cloneRevisionHistory'
          ? 'flowStage.revisionHistory.clone'
          : name.startsWith('refresh')?'flowStage.refresh.'+name.slice('refresh'.length).toLowerCase():'flowStage.' + name
    ) as AccessOperationId
    expect(Object.hasOwn(ACCESS_OPERATIONS, id)).toBe(true)
    expect(operationSpec(id).input.safeParse({ ...target, humanConfirmed: true }).success).toBe(
      false
    )
  })
  it('does not revoke or rename old operations', () => {
    expect(operationSpec('flowStage.context.preview').effect).toBe('read')
    expect(operationSpec('flowAgent.cooperate').effect).toBe('write')
  })
  it('takes mutation identity from the operation envelope only', () => {
    const schema = operationSpec('flowStage.save' as AccessOperationId).input
    expect(schema.safeParse(data).success).toBe(true)
    expect(schema.safeParse({ ...data, operationId: 'fake' }).success).toBe(false)
    expect(schema.safeParse({ ...data, expectedRevision: undefined }).success).toBe(false)
    expect(schema.safeParse({ ...data, actor: 'desktop' }).success).toBe(false)
  })
  it('requires possible text cost, specific preview, and independent request consent', () => {
    const spec = operationSpec('flowStage.discuss' as AccessOperationId)
    const d = {
      ...target,
      branchId: 'b',
      expectedRevision: 0,
      message: 'hi',
      previewId: 'sha256:' + 'a'.repeat(64)
    }
    expect(spec.effect).toBe('execute')
    expect(spec.cost).toBe('possible')
    expect(spec.input.safeParse(d).success).toBe(false)
    expect(spec.input.safeParse({ ...d, confirmCost: true }).success).toBe(true)
  })
  it('defines an explicit IPC channel per action, not an arbitrary dispatcher', () => {
    expect(Object.keys((IPC as Record<string, object>).flowStage).sort()).toEqual(
      [...actions].sort()
    )
  })
})

it('one SDK connection keeps its own authority; equal client names on two connections do not share grants', async () => {
  const principals: (string | undefined)[] = []
  const listen = async (...args: Parameters<ReturnType<typeof createMcpOperationCaller>>) => {
    principals.push(args[4])
    return {
      apiVersion: 1 as const,
      requestId: 'fixture',
      operationId: 'flowStage.feature',
      traceId: 'fixture',
      status: 'completed' as const,
      data: { enabled: false }
    }
  }
  const a = createMcpOperationCaller(listen),
    b = createMcpOperationCaller(listen)
  for (const c of [a, b, a])
    await c('flowStage.feature', { input: { projectId: 'p' } }, undefined, 'same-name')
  expect(principals[0]).toMatch(/^[a-f0-9]{64}$/)
  expect(principals[0]).toBe(principals[2])
  expect(principals[1]).not.toBe(principals[0])
})

it('selective refresh has exact distinct reviewed-intent and generic envelope IDs; no forged fee/approval',()=>{
 const base={projectId:'p',coordinatorId:'c',runId:'r',operationId:'intent'}
 for(const [suffix,effect,interactive] of [['preview','read',false],['apply','execute',true],['inspect','read',false],['recover','write',false]] as const){
   const spec=operationSpec(('flowStage.refresh.'+suffix) as AccessOperationId)
   const input=suffix==='preview'?{...base,selectedNodeIds:['target']}:base
   expect(spec.effect).toBe(effect)
   expect(spec.interactive===true).toBe(interactive)
   expect(spec.input.safeParse(input).success).toBe(true)
   for(const extra of [{humanConfirmed:true},{confirmCost:true},{quote:{kind:'bounded',maxMinorUnits:0}},{actor:'local-owner'},{cost:0}])
     expect(spec.input.safeParse({...input,...extra}).success).toBe(false)
 }
})
