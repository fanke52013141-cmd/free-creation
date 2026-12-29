import { describe,expect,it } from 'vitest'
import { rollbackOwnedBinding } from '../src/renderer/src/composite/rollback-binding'

describe('V07 rollback after concurrent editing',()=>{
  const before = {props:{config:'a',title:'before'},meta:{caption:'keep',result:'old'},x:1}
  const applied = {props:{config:'b',title:'before'},meta:{caption:'keep',result:null,stale:true},x:1}
  it('restores only changed binding fields, preserves later shape movement, title, metadata and deleted unrelated annotations',()=>{
    const current={props:{config:'b',title:'after'},meta:{result:null,stale:true,newNote:'mine'},x:20}
    expect(rollbackOwnedBinding<{props:object;meta:object}>(before,applied,current)).toEqual({
      props:{config:'a',title:'after'},meta:{result:'old',newNote:'mine'},x:20})
  })
  it('refuses to overwrite a replacement binding or refreshed output with stale data',()=>{
    expect(rollbackOwnedBinding<{props:object;meta:object}>(before,applied,{...applied,props:{...applied.props,config:'c'}})).toBeNull()
    expect(rollbackOwnedBinding<{props:object;meta:object}>(before,applied,{...applied,meta:{...applied.meta,result:'new'}})).toBeNull()
  })
})
