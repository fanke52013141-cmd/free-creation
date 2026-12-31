// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import { useSaveCoordinator } from '@renderer/stores/save-coordinator'
const editor={} as Editor
const deferred=()=>{let resolve!:()=>void,reject!:()=>void;const p=new Promise<void>((yes,no)=>{resolve=yes;reject=()=>no(Error('disk refused'))});return {resolve,reject,p}}
it.each(['success','failed','switch','unbatched-edit','reset','paused','pause-resume'] as const)('projection uses exact normal save slot / %s',async mode=>{
 const s=useSaveCoordinator.getState();let version=1,dirty=false,alive=true
 const save=vi.fn(async()=>{dirty=false;version++;return {graphVersion:version}}),onFailure=vi.fn()
 s.bind({projectId:'fixture',ownsReadyEditor:e=>alive&&e===editor,getGraphVersion:()=>version,hasUncommittedDocument:()=>dirty,save,onFailure,onConflict:vi.fn()});s.reset(1)
 const gate=deferred(),work=useSaveCoordinator.getState().commitProjection(editor,version,async stillOwns=>{expect(stillOwns()).toBe(true);await gate.p;expect(stillOwns()).toBe(mode!=='switch'&&mode!=='reset'&&mode!=='paused'&&mode!=='pause-resume');if(mode!=='switch'&&mode!=='reset'&&mode!=='paused'&&mode!=='pause-resume')version++;return {graphVersion:version,result:'ok'}})
 const completion=work.then(x=>({ok:true,x}),e=>({ok:false,error:e}))
 expect(useSaveCoordinator.getState().inFlight).toBe(true)
 dirty=true;if(mode!=='unbatched-edit')useSaveCoordinator.getState().markDirty()
 await useSaveCoordinator.getState().flush();expect(save).not.toHaveBeenCalled()
 if(mode==='switch'){
  alive=false;useSaveCoordinator.getState().bind({projectId:'other',save,onFailure,onConflict:vi.fn()});useSaveCoordinator.getState().reset(12)
 }
 if(mode==='paused'||mode==='pause-resume')useSaveCoordinator.getState().setPaused(true)
 if(mode==='pause-resume')useSaveCoordinator.getState().setPaused(false)
 if(mode==='reset')useSaveCoordinator.getState().reset(9)
 if(mode==='failed')gate.reject();else gate.resolve()
 const result=await completion
 if(mode==='success'||mode==='unbatched-edit'){
  expect(result).toEqual({ok:true,x:'ok'});await vi.waitFor(()=>expect(useSaveCoordinator.getState().phase).toBe('saved'))
  expect(save).toHaveBeenCalledTimes(1);expect(version).toBe(3);expect(useSaveCoordinator.getState().dirtyVersion).toBe(useSaveCoordinator.getState().persistedVersion)
 }else if(mode==='failed'){
  expect(result.ok).toBe(false);expect(useSaveCoordinator.getState().phase).toBe('failed');expect(save).not.toHaveBeenCalled();expect(onFailure).toHaveBeenCalledTimes(1)
 }else if(mode==='switch'){
  expect(result.ok).toBe(false);expect(useSaveCoordinator.getState().deps?.projectId).toBe('other');expect(useSaveCoordinator.getState().persistedVersion).toBe(12);expect(save).not.toHaveBeenCalled()
 }else{
  expect(result.ok).toBe(false);expect(useSaveCoordinator.getState().inFlight).toBe(false);expect(useSaveCoordinator.getState().phase).toBe(mode==='paused'?'paused':mode==='pause-resume'?'dirty':'saved');expect(save).not.toHaveBeenCalled()
 }
})

import { CanvasSaveSession } from '@renderer/canvas/canvas-save-session'
it('late projected owner cannot clear new reservation after reload or new save',()=>{
 const session=new CanvasSaveSession(),a={store:{}},b={store:{'shape:b':{}}}
 session.beginProjection(a);expect(session.projectionPending).toBe(true)
 session.pending=undefined;expect(session.projectionPending).toBe(false)
 session.beginProjection(b);session.finishProjection(a)
 expect(session.projectionPending).toBe(true);expect(session.pending).toBe(b)
 session.finishProjection(b);expect(session.projectionPending).toBe(false);expect(session.pending).toBeUndefined()
 session.beginProjection(a);session.pending=b;session.finishProjection(a)
 expect(session.pending).toBe(b);expect(session.projectionPending).toBe(false)
})

it('close disposition never writes the provisional old graph into the committed projection',()=>{
 const session=new CanvasSaveSession(),a={store:{'shape:a':{title:'original'}}},b={store:{'shape:a':{title:'user edited'}}}
 session.ready=true;session.baseline=a;let current=a as typeof a
 const owner={store:{getStoreSnapshot:()=>current}} as unknown as Editor
 expect(session.closeDisposition(owner)).toBe('none')
 session.beginProjection(a);expect(session.closeDisposition(owner)).toBe('none')
 current=b;expect(session.closeDisposition(owner)).toBe('recovery-only')
 session.pending=undefined;expect(session.closeDisposition(owner)).toBe('normal')
 session.beginProjection(b);session.finishProjection(a);expect(session.closeDisposition(owner)).toBe('none')
 session.finishProjection(b);expect(session.closeDisposition(owner)).toBe('normal')
 session.baseline=b;expect(session.closeDisposition(owner)).toBe('none')
})

it.each(['committed', 'pending-only', 'missing-observer', 'uncommitted'] as const)(
  'projection only consumes delivered dirty events with an acknowledged document baseline / %s', async mode => {
    const session = new CanvasSaveSession(), original = { store: { 'shape:a': { title:'original' } } }
    const projected = { store: { 'shape:a': { title:'new binding' } } }
    let document = original, version = 1
    const owner = { store:{ getStoreSnapshot: () => document } } as unknown as Editor
    session.ready = true;session.baseline = original
    const save = vi.fn(async () => {
      session.pending=undefined;session.baseline=document
      return { graphVersion: ++version }
    })
    const s=useSaveCoordinator.getState()
    s.bind({ projectId:'fixture', ownsReadyEditor:e=>e===owner, getGraphVersion:()=>version,
      hasUncommittedDocument:()=>session.hasUncommittedDocument(owner),
      ...(mode==='missing-observer'?{}:{hasCommittedDocument:()=>session.hasCommittedDocument(owner)}),
      save,onFailure:vi.fn(),onConflict:vi.fn() });s.reset(1)
    const result=await useSaveCoordinator.getState().commitProjection(owner,version,async stillOwns=>{
      expect(stillOwns()).toBe(true)
      document=projected;s.markDirty();version++
      if(mode==='pending-only') session.pending=projected
      else if(mode==='uncommitted') session.baseline=original
      else session.baseline=projected
      return { graphVersion:version,result:'ok' }
    })
    expect(result).toBe('ok')
    await vi.waitFor(()=>expect(useSaveCoordinator.getState().phase).toBe('saved'))
    expect(save).toHaveBeenCalledTimes(mode==='committed'?0:1)
    expect(version).toBe(mode==='committed'?2:3)
    expect(useSaveCoordinator.getState().dirtyVersion).toBe(useSaveCoordinator.getState().persistedVersion)
    expect(session.hasCommittedDocument(owner)).toBe(true)
  })

it('a late projection receipt cannot consume a newly bound owner dirty watermark', async()=>{
  const s=useSaveCoordinator.getState(), gate=deferred()
  let version=1
  const oldSave=vi.fn(async()=>({graphVersion:++version})), newSave=vi.fn(async()=>({graphVersion:11}))
  s.bind({projectId:'old',ownsReadyEditor:e=>e===editor,getGraphVersion:()=>version,
    hasCommittedDocument:()=>true,hasUncommittedDocument:()=>false,save:oldSave,onFailure:vi.fn(),onConflict:vi.fn()})
  s.reset(1)
  const pending=useSaveCoordinator.getState().commitProjection(editor,1,async()=>{
    await gate.p;version++
    return {graphVersion:version,result:'late'}
  }).then(()=>false,()=>true)
  s.bind({projectId:'new',ownsReadyEditor:()=>false,getGraphVersion:()=>10,
    hasCommittedDocument:()=>false,hasUncommittedDocument:()=>true,save:newSave,onFailure:vi.fn(),onConflict:vi.fn()})
  s.reset(10);s.markDirty();gate.resolve()
  expect(await pending).toBe(true)
  const after=useSaveCoordinator.getState()
  expect(after.deps?.projectId).toBe('new');expect(after.dirtyVersion).toBe(11);expect(after.persistedVersion).toBe(10)
  expect(oldSave).not.toHaveBeenCalled();expect(newSave).not.toHaveBeenCalled()
  await after.flush();expect(newSave).toHaveBeenCalledTimes(1)
  expect(useSaveCoordinator.getState().persistedVersion).toBe(11)
})
