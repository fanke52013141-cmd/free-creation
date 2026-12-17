import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (relativePath: string): string =>
  readFileSync(join(__dirname, '..', relativePath), 'utf8')

describe('outbound model request secret reads', () => {
  it('binds Agent Flow capability checks and execution reads to the connection origin', () => {
    const source = read('src/main/ipc/flow-agents.ipc.ts')
    const shared = read('src/main/model-host/flow-model-binding.ts')
    // Both phases must resolve their own current binding. Neither may read a
    // secret directly, even if the other phase still uses the correct helper.
    const phases = source.split('const binding = await resolveFlowToolModelBinding(').slice(1)
    expect(phases).toHaveLength(2)
    for (const [index, phase] of ['preflight', 'dispatch'].entries()) {
      const code = phases[index]
      expect(code).toContain("'" + phase + "'")
      expect(code.match(/await readFlowToolModelCredential\(catalog, binding\)/g)).toHaveLength(1)
    }
    expect(source).not.toMatch(/\breadSecret(?:ForRequest)?\s*\(/)
    expect(shared.match(/readSecretForRequest\(connection\.id, connection\.baseUrl\)/g)).toHaveLength(1)
    expect(shared.match(/\breadSecret(?:ForRequest)?\s*\(/g)).toHaveLength(1)
  })

  it('binds the headless Agent probe read to the connection origin', () => {
    const source = read('test/harness/agent-flow/model-probe-electron.ts')

    expect(source).toContain('readSecretForRequest(connection.id, connection.baseUrl)')
    expect(source).not.toMatch(/readSecret\(connection\.id\)/)
  })
})
