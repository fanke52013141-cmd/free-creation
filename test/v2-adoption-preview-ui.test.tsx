// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {ConfirmDialog} from '@renderer/components/ConfirmDialog'
import {useConfirmStore} from '@renderer/stores/confirm'
import type {AdoptionPreview} from '@shared/agent-flow/coordination'
let host:HTMLDivElement,root:ReturnType<typeof createRoot>
beforeEach(()=>{
  vi.stubGlobal('React',React);vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(()=>{act(()=>{root.unmount();useConfirmStore.setState({options:null,resolver:null,queue:[]})});host.remove();vi.unstubAllGlobals()})
function fixture():AdoptionPreview {
  return {
    digest:'a'.repeat(64),
    binding:{projectId:'p',coordinatorNodeId:'coordinator',parentTaskId:'run',waitRevision:1,
      childNodeId:'child',childTaskId:'child-task',round:1,reworkRound:0,scopeRevision:'fixture',downstream:['next'],
      candidates:[0,1].map(i=>({ref:{sourceNodeId:'child',sourcePortId:'out-'+i,assetId:'a'+i,versionId:'v'+i},digest:'fixture'}))},
    values:[{kind:'text',text:'x'.repeat(12000)+'end marker'},
      {kind:'json',data:{last:'bottom marker'}}]
  }
}
it('H09 complete candidates, exact version, Escape cancels only review',async()=>{
  const button=document.createElement('button');host.append(button);button.focus()
  const preview=fixture();let result:Promise<boolean>|undefined
  act(()=>{root.render(<><button id="outside">before</button><ConfirmDialog/></>)})
  document.querySelector<HTMLElement>('#outside')!.focus()
  act(()=>{result=useConfirmStore.getState().confirm({title:'采用',confirmText:'采用并继续',cancelText:'取消',adoptionPreview:preview})})
  const dialog=document.querySelector<HTMLElement>('[role=dialog]')!
  expect(dialog.textContent).toContain(preview.values[0].kind==='text'?preview.values[0].text:'')
  expect(dialog.textContent).toContain('bottom marker');expect(dialog.textContent).toContain('v0');expect(dialog.textContent).toContain('v1')
  act(()=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})))
  expect(await result).toBe(false)
  expect(document.activeElement?.id).toBe('outside')
})
it('H05 image load error never enables adoption',async()=>{
  const preview=fixture()
  preview.values[1]={kind:'image',mediaId:'test',mediaPath:'fixtures/image.png',mime:'image/png',contentSha256:'a'.repeat(64)}
  act(()=>{root.render(<ConfirmDialog/>);void useConfirmStore.getState().confirm({title:'采用',confirmText:'采用并继续',adoptionPreview:preview})})
  const dialog=document.querySelector<HTMLElement>('[role=dialog]')!
  const confirm=Array.from(dialog.querySelectorAll('button')).find(b=>b.textContent==='采用并继续')!
  expect(confirm.disabled).toBe(true)
  act(()=>dialog.querySelector('img')!.dispatchEvent(new Event('error',{bubbles:true})))
  expect(confirm.disabled).toBe(true)
  act(()=>useConfirmStore.getState().resolve(false))
})
