// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ResourceQueuePanel } from '@renderer/engine/ResourceQueuePanel'
import { acquireNodeResource } from '@renderer/engine/resource-queue'
import { bindProjectQueuePolicy } from '@renderer/engine/project-queue-policy'

it('real queue panel writes only the active project, reacts to external updates, and reopens with the saved cap', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('React', React)
  const saved = new Map([['A',3],['B',1]])
  const listeners = new Set<(id:string,n:number)=>void>()
  const api = {
    getProjectConcurrency: async (id:string) => ({ok:true as const,data:saved.get(id) ?? 4}),
    setProjectConcurrency: vi.fn(async ({projectId,limit}:{projectId:string;limit:number}) => {
      saved.set(projectId,limit); for(const callback of listeners) callback(projectId,limit)
      return {ok:true as const, data:limit}
    }),
    onProjectConcurrencyChanged: (listener:(id:string,n:number)=>void) => {
      listeners.add(listener); return ()=> { listeners.delete(listener) }
    }
  }
  const previous = Object.getOwnPropertyDescriptor(window, 'api')
  Object.defineProperty(window,'api',{configurable:true,value:api})
  const host=document.createElement('div');document.body.append(host)
  const root=createRoot(host)
  let binding=bindProjectQueuePolicy('A',api)
  const input=()=>host.querySelector<HTMLInputElement>('[aria-label="项目生成并发上限"]')!
  try {
    await binding.ready
    await act(async()=>root.render(<ResourceQueuePanel projectId="A"/>))
    expect(input().value).toBe('3')
    await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-label="项目生成并发上限增加"]')!.click())
    expect(api.setProjectConcurrency).toHaveBeenCalledWith({projectId:'A',limit:4})
    expect(input().value).toBe('4')
    await act(async()=>{await api.setProjectConcurrency({projectId:'A',limit:6})})
    expect(input().value).toBe('6')
    expect(saved.get('B')).toBe(1)
    binding.dispose()
    await act(async()=>{binding=bindProjectQueuePolicy('B',api);await binding.ready;root.render(<ResourceQueuePanel projectId="B"/>)})
    expect(input().value).toBe('1')
    binding.dispose()
    await act(async()=>{binding=bindProjectQueuePolicy('A',api);await binding.ready;root.render(<ResourceQueuePanel projectId="A"/>)})
    expect(input().value).toBe('6')
    const details=host.querySelector('details')!
    details.open=true
    act(()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
    expect(details.open).toBe(false)
  } finally {
    binding.dispose();act(()=>root.unmount());host.remove()
    if(previous)Object.defineProperty(window,'api',previous);else Reflect.deleteProperty(window,'api')
    vi.unstubAllGlobals()
  }
})

it('names the scope of each queue action without changing its handler', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('React', React)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const spies = [vi.fn(), vi.fn(), vi.fn()]
  const releases = await Promise.all(
    ['provider', 'local', 'video-recovery:shot'].map((resource, i) =>
      acquireNodeResource({
        projectId: 'ui-cancel-scope',
        nodeId: String(i),
        label: String(i),
        resource,
        stopsWorkflow: i === 0,
        cancel: spies[i]
      })
    )
  )
  try {
    await act(async () => root.render(<ResourceQueuePanel projectId="ui-cancel-scope" />))
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.resource-queue-list button'))
    expect(buttons.map((button) => button.textContent)).toEqual(['停止本次流程', '取消', '停止等待'])
    act(() => buttons[0].click())
    expect(spies.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0])
  } finally {
    act(() => root.unmount())
    host.remove()
    releases.forEach((release) => release?.())
    vi.unstubAllGlobals()
  }
})
