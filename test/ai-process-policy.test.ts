import { describe, expect, it, vi } from 'vitest'
import { aiProcessPolicy, parseAiProcess } from '../src/shared/engine/ai-process-policy'
import { aiProcessExecutor } from '../src/shared/engine/executors/aiProcess'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import { BUILTIN_CONTENT_SKILLS } from '../src/shared/skill-agent'

const contentHash = 'sha256:' + 'a'.repeat(64)
const piCapabilities = { skills: [{ id: 'local-skill', version: '1', contentHash }], tools: [] }
const pin = {
  featureKey: 'text.process',
  expectedModelKey: 'profile::model',
  requestBudgetBytes: 4096
}
const pinned = {
  mode: 'json',
  featureKey: pin.featureKey,
  jsonSchema: { id: 'json.any', version: 1 },
  flowJsonModel: pin
}

describe('AI processing shared admission', () => {
  it.each([
    piCapabilities,
    { skills: [], tools: [{ serverId: 'server', name: 'reference', contentHash }] },
    { skills: [], tools: [], autoInstall: true }
  ])('distinguishes an active Pi binding from permission to execute in Flow', (binding) => {
    const config = { mode: 'markdown', piCapabilities: binding }
    expect(aiProcessPolicy(config)).toMatchObject({
      ok: true, locked: false, assisted: true, retryLocked: true, outputPort: 'out-markdown'
    })
    expect(aiProcessPolicy(JSON.stringify(config), 'flow')).toMatchObject({
      ok: false, code: 'FLOW_PI_CAPABILITY_FORBIDDEN'
    })
  })

  it('preserves old Skill-only, inert Pi and ordinary JSON defaults', () => {
    const agent = { skills: [BUILTIN_CONTENT_SKILLS[0]], maxSteps: 2 }
    expect(aiProcessPolicy({ agent }, 'flow')).toMatchObject({
      ok: true, assisted: true, retryLocked: true, settings: { agent }
    })
    expect(
      aiProcessPolicy({ piCapabilities: { skills: [], tools: [], autoInstall: false } }, 'flow')
    ).toMatchObject({ ok: true, assisted: false, retryLocked: false, outputPort: 'out-text' })
    expect(aiProcessPolicy({ mode: 'json' }, 'flow')).toMatchObject({
      ok: true, outputPort: 'out-json', config: { jsonSchema: { id: 'json.any', version: 1 } }
    })
  })

  it('separates tolerant stored output normalization from malformed execution configuration', () => {
    expect(parseAiProcess('not-json').mode).toBe('text')
    for (const config of ['not-json', null, '[1]', { mode: 'json', jsonSchema: 'bad' }])
      expect(aiProcessPolicy(config, 'flow')).toMatchObject({
        ok: false, code: 'AI_PROCESS_CONFIG_INVALID'
      })
    expect(aiProcessPolicy({ piCapabilities: null }, 'flow')).toMatchObject({
      ok: false, code: 'AI_PROCESS_CAPABILITY_INVALID'
    })
  })

  it('rejects a missing or unregistered professional Schema instead of defaulting to json.any', () => {
    expect(aiProcessPolicy(pinned, 'flow')).toMatchObject({
      ok: true, locked: true, retryLocked: true, outputPort: 'out-json', pin
    })
    for (const config of [
      { ...pinned, flowJsonModel: null },
      { ...pinned, featureKey: 'other' },
      { ...pinned, modelKey: 'unbound::model' },
      { ...pinned, jsonSchema: undefined },
      { ...pinned, jsonSchema: { id: 'unknown', version: 1 } },
      { ...pinned, piCapabilities }
    ]) {
      expect(aiProcessPolicy(config)).toMatchObject({
        ok: false, locked: true, retryLocked: true, code: 'FLOW_JSON_MODEL_POLICY_INVALID'
      })
    }
  })

  it('refuses controlled Pi before querying a model or starting a request', async () => {
    const resolveModelFeature = vi.fn()
    const startChat = vi.fn()
    const result = await aiProcessExecutor({
      shape: { props: { config: JSON.stringify({ piCapabilities }) } },
      gateway: { resolveModelFeature, startChat },
      flowCommand: {}
    } as unknown as NodeExecutionContext)
    expect(result).toEqual({
      status: 'failed', reason: '受控流程不允许额外授权', diagnosticPhase: 'capability'
    })
    expect(resolveModelFeature).not.toHaveBeenCalled()
    expect(startChat).not.toHaveBeenCalled()
  })
})
