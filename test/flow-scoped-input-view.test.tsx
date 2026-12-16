// @vitest-environment jsdom
import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { FlowAgentCollaborationView } from '../src/shared/agent-flow/desktop-tasks'
import { ScopedInputProjection } from '../src/renderer/src/canvas/ScopedInputProjection'
import { scopedInputView } from '../src/renderer/src/canvas/scoped-input-view'

vi.stubGlobal('React', React)

function ready(): FlowAgentCollaborationView {
  return {
    task: {taskId:'task-a',state:'waiting',waitKind:'human',waitRevision:2,decisions:1,tools:1},
    revision: 0, goal:'任务', inputs:[], candidates:[], messages:[],
    effectiveInputs: {
      state:'ready', taskId:'task-a', waitRevision:2, planHash:'sha256:'+'1'.repeat(64),
      budget:{limitBytes:1024,usedBytes:10,visibleBytes:10},
      entries:[{consumer:{kind:'model'},sourceStageKey:'source',sourceNodeId:'shape:source',sourcePortId:'out-json',
        path:'visible',required:true,ref:{assetId:'a',versionId:'v',sourceNodeId:'shape:source',sourcePortId:'out-json'},
        bytes:10,contentHash:'sha256:'+'2'.repeat(64),value:{kind:'text',text:'批准的材料'}}]
    }
  } as FlowAgentCollaborationView
}

describe('scoped workspace shows only authoritative task input projection', () => {
  const render = (view: FlowAgentCollaborationView | null) =>
    renderToStaticMarkup(<ScopedInputProjection view={view} scopedDeclared />)
  it('shows exact port, field and fixed version; no raw live graph values', () => {
    const view=ready()
    const html=render(view)
    expect(html).toContain('批准的材料')
    expect(html).toContain('out-json')
    expect(html).toContain('visible')
    expect(html).toContain('1024')
  })
  it('rejects stale task and revision projections and provides no source text', () => {
    for (const task of [{taskId:'new',waitRevision:2},{taskId:'task-a',waitRevision:3}]) {
      const view=ready()
      Object.assign(view.task,task)
      expect(scopedInputView(view)).toMatchObject({state:'unavailable'})
      expect(render(view)).not.toContain('批准的材料')
      expect(render(view)).toContain('无法核对')
    }
  })
  it('treats verified empty as exact, and unavailable/unrecorded as missing rather than original input', () => {
    const view=ready()
    if (view.effectiveInputs?.state==='ready') view.effectiveInputs.entries=[]
    expect(render(view)).toContain('无需模型输入')
    view.effectiveInputs={state:'unrecorded'}
    expect(render(view)).toContain('尚未记录')
    expect(render(null)).toContain('尚未记录')
    expect(renderToStaticMarkup(<ScopedInputProjection view={null} scopedDeclared={false} />)).toBe('')
  })
})
