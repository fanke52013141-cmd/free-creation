import { expect, it } from 'vitest'
import { processPolicy } from '@renderer/canvas/ai-process-readiness'
import { deriveNodeReadiness } from '@renderer/canvas/node-readiness'

const pinned = {
  mode: 'json',
  jsonSchema: { id: 'storyboard.shots', version: 2 },
  featureKey: 'studio.process',
  flowJsonModel: {
    featureKey: 'studio.process',
    expectedModelKey: 'studio::text',
    requestBudgetBytes: 4096
  }
}

it('跟随流程编译的固定模型；无效标记或附加授权不能退化为可编辑任务', () => {
  expect(processPolicy(pinned)).toEqual({
    locked: true,
    retryLocked: true,
    expectedModelKey: 'studio::text'
  })
  for (const patch of [
    { flowJsonModel: null },
    { mode: 'markdown' },
    { modelKey: 'other::text' },
    { featureKey: 'other.process' },
    { jsonSchema: { id: 'missing', version: 9 } },
    { agent: { skills: 'invalid' } },
    { piCapabilities: { tools: 'invalid' } }
  ]) {
    const policy = processPolicy({ ...pinned, ...patch })
    expect(policy).toMatchObject({ locked: true, retryLocked: true })
    expect(policy.issue).toContain('Agent Flow')
  }
})

it('无效 JSON 配置不能通过临时输入绕过，普通任务仍可修正格式', () => {
  const policy = processPolicy({ mode: 'json', jsonSchema: 'wrong' })
  expect(policy.locked).toBe(false)
  expect(policy.issue).toMatch(/JSON/)
  expect(
    deriveNodeReadiness({
      nodeType: 'ai-process',
      executionMode: 'auto',
      exec: 'idle',
      inputs: [],
      incomingCounts: new Map(),
      outputs: {},
      executionIssue: policy.issue
    })
  ).toMatchObject({ kind: 'blocked', reason: 'config-invalid' })
  expect(processPolicy({ mode: 'json' })).toEqual({ locked: false, retryLocked: false })
  expect(processPolicy({ mode: 'text', jsonSchema: 'wrong' }).issue).toBeUndefined()
  expect(processPolicy(null)).toMatchObject({ locked: true, retryLocked: true })
})
