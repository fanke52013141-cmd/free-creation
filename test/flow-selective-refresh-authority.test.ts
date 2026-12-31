import { describe, expect, it, vi } from 'vitest'
import { authorizeSelectiveRefresh } from '../src/main/agent-flow/selective-refresh-authority'
import type { RefreshAuthority } from '../src/main/agent-flow/selective-refresh-host-contract'

const op={projectId:'project',coordinatorId:'coordinator',runId:'run',operationId:'refresh'}
const selected=['target'],scope=['required','target']
function adapter(){
  const authorize=vi.fn<RefreshAuthority['authorize']>((principal,input,approved)=>{
    if(input.projectId!=='project'||!approved.includes('required')||!approved.includes('target')) return null
    if(principal.id==='expired')return null
    return {stablePrincipalScope:principal.id==='other-owner'?'owner-b':'owner-a',authorizationRevision:'permission-7'}
  })
  const authority:RefreshAuthority={readSavedProject:()=>null,authorize,quote:()=>({kind:'unknown'}),confirm:async()=>false}
  return {authority,authorize}
}
describe('D5 stable authenticated exact-scope authorization',()=>{
  it('same authenticated owner after reopening can identify the original receipt without reusing the connection ID',()=>{
    const {authority}=adapter()
    const before=authorizeSelectiveRefresh(authority,{id:'session-1',source:'desktop'},op,scope,'apply')
    const after=authorizeSelectiveRefresh(authority,{id:'session-2',source:'desktop'},op,scope,'inspect')
    expect(after).toEqual(before)
    expect(authorizeSelectiveRefresh(authority,{id:'other-owner',source:'desktop'},op,scope,'recover').actorDigest).not.toBe(before.actorDigest)
    expect(authorizeSelectiveRefresh(authority,{id:'session-1',source:'cli'},op,scope,'apply').actorDigest).not.toBe(before.actorDigest)
  })
  it('denies missing predecessor, duplicate scope and expired authorization; scope/epoch changes invalidate the permission digest',()=>{
    const {authority,authorize}=adapter()
    const p={id:'session-1',source:'desktop'} as const
    expect(()=>authorizeSelectiveRefresh(authority,p,op,selected,'apply')).toThrow('WORKSPACE_FORBIDDEN')
    expect(()=>authorizeSelectiveRefresh(authority,p,op,['target','target'],'apply')).toThrow('WORKSPACE_FORBIDDEN')
    expect(()=>authorizeSelectiveRefresh(authority,{...p,id:'expired'},op,scope,'recover')).toThrow('WORKSPACE_FORBIDDEN')
    const initial=authorizeSelectiveRefresh(authority,p,op,scope,'apply')
    authorize.mockReturnValue({stablePrincipalScope:'owner-a',authorizationRevision:'permission-8'})
    expect(authorizeSelectiveRefresh(authority,p,op,scope,'apply')).not.toEqual(initial)
    expect(authorizeSelectiveRefresh(authority,p,op,[...scope,'another'],'apply').permission)
      .not.toBe(authorizeSelectiveRefresh(authority,p,op,scope,'apply').permission)
  })
  it('trusted adapter cannot mutate the caller’s reviewed operation/scope by holding callback arguments',()=>{
    const {authority,authorize}=adapter()
    const ids=[...scope], input={...op}
    authorize.mockImplementation((principal,request,exact)=>{
      principal.id='tampered';request.projectId='tampered';(exact as string[]).push('tampered')
      return {stablePrincipalScope:'owner-a',authorizationRevision:'permission-7'}
    })
    const p={id:'session-1',source:'desktop'} as const
    authorizeSelectiveRefresh(authority,p,input,ids,'apply')
    expect(input).toEqual(op);expect(ids).toEqual(scope);expect(p.id).toEqual('session-1')
  })
})
