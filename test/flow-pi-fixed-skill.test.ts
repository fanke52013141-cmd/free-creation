import Database from 'better-sqlite3'
import { generateText } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FlowPiSkillMethodSchema } from '../src/shared/agent-flow/flow-pi-skill'
import { AgentRuntimeError, type SkillPackage } from '../src/shared/agent-flow/runtime-contracts'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import { FlowPiSkillGrantStore, type SavedFlowPiSkillScope } from '../src/main/agent-flow/flow-pi-skills'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import { guardFlowPiRecipientFetch, readFlowPiRecipient } from '../src/main/model-host/flow-pi-recipient'
import { mergeProfessionalMethodInstructions } from '../src/main/agent-flow/professional-skills'
import { createCatalogScopedAgentChatTransport } from '../src/main/agent-flow/catalog-agent-transport'

const packageFacts: SkillPackage = {
  schemaVersion: 1,
  id: 'method', version: '1', name: '固定写作方法', description: '写作',
  instructions: '核心方法', resources: { 'references/a.md': '经过选择的参考', 'references/b.md': '不应进入模型的参考' },
  requiredTools: []
}
const scope = { projectId: 'project-a', coordinatorNodeId: 'shape:owner', nodeId: 'shape:expert' }
const dbs: Database.Database[] = []
afterEach(() => { dbs.splice(0).forEach((db) => db.close()) })
const fixture = (pkg = packageFacts) => {
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  db.exec(`
    INSERT INTO model_connections (id,name,protocol,base_url,created_at,updated_at)
    VALUES ('connection-x','Fixture receiver','openai-compatible','http://127.0.0.1:12712/v1','c1','c1');
    INSERT INTO model_definitions (id,connection_id,model_id,name,capabilities_json,created_at,updated_at)
    VALUES ('model-x','connection-x','upstream-x','Fixture upstream','[]','m1','m1');
    INSERT INTO agent_tool_calling_validations
    (connection_id,model_definition_id,status,checked_at,connection_revision,model_revision)
    SELECT c.id,m.id,'verified','proof',c.agent_tool_calling_revision,m.agent_tool_calling_revision
    FROM model_definitions m JOIN model_connections c ON m.connection_id=c.id;
  `)
  const pi = new PiCapabilityStore(db)
  const grants = new FlowPiSkillGrantStore(db)
  pi.install(scope.projectId, pkg, false)
  pi.changeSkill(scope.projectId, pkg, true)
  const installed = pi.skill(scope.projectId, pkg)
  const saved: SavedFlowPiSkillScope = {
    scope, title: '写作专家', modelDefinitionId: 'model-x', definitionHash: 'sha256:' + 'a'.repeat(64),
    method: { protocol: 'pi-fixed-content-v1', bindings: [
      { pin: { source: 'pi', id: pkg.id, version: pkg.version, contentHash: installed.contentHash } }
    ] }
  }
  return { db, pi, grants, saved }
}
const reason = (action: () => unknown, code: string) => {
  try { action() } catch (error) { expect(error).toMatchObject({ code }); return }
  throw new Error('Expected refusal: ' + code)
}

describe('Flow Pi fixed content approval (separate from standalone grants)', () => {
  it('no approval, wrong owner, and another project all fail before selecting package contents', () => {
    const { db, grants, saved } = fixture()
    const prepare = vi.spyOn(db, 'prepare')
    reason(() => grants.resolve(saved), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
    expect(prepare.mock.calls.map(([sql]) => sql).join(';')).not.toContain('SELECT * FROM pi_skills')
    grants.saveConfirmed(saved)
    prepare.mockClear()
    reason(() => grants.resolve({ ...saved, scope: { ...scope, coordinatorNodeId: 'shape:other' } }), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
    reason(() => grants.resolve({ ...saved, scope: { ...scope, projectId: 'project-b' } }), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
    expect(prepare.mock.calls.map(([sql]) => sql).join(';')).not.toContain('SELECT * FROM pi_skills')
  })
  it('sends core only by default, then adds only an explicitly chosen exact text resource', () => {
    const { grants, saved } = fixture()
    const old = grants.saveConfirmed(saved)
    expect(grants.resolve(saved, old).instructions).toContain('核心方法')
    expect(grants.resolve(saved, old).instructions).not.toContain('经过选择的参考')
    const selected: SavedFlowPiSkillScope = {
      ...saved, method: { ...saved.method!, bindings: [
        { ...saved.method!.bindings[0], resources: ['references/a.md'] }
      ] }
    }
    reason(() => grants.resolve(selected), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
    const replaced = grants.saveConfirmed(selected, old.grantRevision)
    const actual = grants.resolve(selected, replaced).instructions
    expect(actual).toContain('经过选择的参考')
    expect(actual).not.toContain('不应进入模型的参考')
    reason(() => grants.resolve(selected, old), 'FLOW_PI_SKILL_SCOPE_CHANGED')
    reason(() => grants.resolve({ ...selected, definitionHash: 'sha256:' + 'b'.repeat(64) }), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
    reason(() => grants.resolve({ ...selected, modelDefinitionId: 'model-y' }), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
  })
  it('rejects unavailable pins or resources, and never borrows an identically named Flow package', () => {
    const { db, pi, grants, saved } = fixture()
    const flow = new FlowSkillStore(db)
    flow.import({ ...packageFacts, instructions: '错误的 Flow 来源正文', resources: {} })
    const missing: SavedFlowPiSkillScope = {
      ...saved, method: { ...saved.method!, bindings: [
        { ...saved.method!.bindings[0], resources: ['references/not-installed.md'] }
      ] }
    }
    reason(() => grants.saveConfirmed(missing), 'FLOW_PI_SKILL_RESOURCE_MISSING')
    expect(grants.revision(scope)).toBeUndefined()
    pi.changeSkill(scope.projectId, packageFacts, 'remove')
    reason(() => grants.saveConfirmed(saved), 'FLOW_PI_SKILL_NOT_AVAILABLE')
  })
  it('revoking, disabling, or re-enabling does not revive a frozen authorization stamp', () => {
    const { grants, pi, saved } = fixture()
    const old = grants.saveConfirmed(saved)
    grants.revoke(scope)
    reason(() => grants.resolve(saved, old), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
    const current = grants.saveConfirmed(saved)
    reason(() => grants.resolve(saved, old), 'FLOW_PI_SKILL_SCOPE_CHANGED')
    pi.changeSkill(scope.projectId, packageFacts, false)
    reason(() => grants.resolve(saved, current), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
    pi.changeSkill(scope.projectId, packageFacts, true)
    reason(() => grants.resolve(saved, current), 'FLOW_PI_SKILL_NOT_AUTHORIZED')
  })
  it('rejects a package requiring a runtime tool; explicit methods share the old finite UTF-8 budget', () => {
    const { grants, saved } = fixture({ ...packageFacts, requiredTools: [{ id: 'skill.read-resource', version: '1' }] })
    reason(() => grants.saveConfirmed(saved), 'FLOW_PI_SKILL_UNSUPPORTED')
    expect(grants.revision(saved.scope)).toBeUndefined()
    expect(mergeProfessionalMethodInstructions('旧 Flow 方法', '新固定方法')).toBe('旧 Flow 方法\n\n新固定方法')
    expect(() => mergeProfessionalMethodInstructions('汉'.repeat(2730), '界')).toThrow('PROFESSIONAL_METHOD_TOO_LARGE')
  })
  it.each([
    "UPDATE model_connections SET base_url='http://127.0.0.1:12713/v1',agent_tool_calling_revision=1",
    "UPDATE model_definitions SET model_id='upstream-y',agent_tool_calling_revision=1",
    "UPDATE model_connections SET headers_json='{}',agent_tool_calling_revision=1"
  ])('same friendly definition id and fresh proof cannot move the approved recipient: %s', (change) => {
    const { db, grants, saved } = fixture()
    const approved = grants.saveConfirmed(saved)
    db.exec(change)
    db.exec(`UPDATE agent_tool_calling_validations SET
      connection_revision=(SELECT agent_tool_calling_revision FROM model_connections WHERE id='connection-x'),
      model_revision=(SELECT agent_tool_calling_revision FROM model_definitions WHERE id='model-x')`)
    const sender = vi.spyOn(db, 'prepare')
    reason(() => grants.resolve(saved, approved), 'FLOW_PI_SKILL_RECIPIENT_CHANGED')
    expect(sender.mock.calls.map(([sql]) => sql).join(';')).not.toContain('SELECT * FROM pi_skills')
    const current = readFlowPiRecipient(db, 'model-x')
    expect(current.fingerprint).not.toBe(approved.recipientFingerprint)
    const fresh = grants.saveConfirmed(saved, approved.grantRevision, current.fingerprint)
    expect(grants.resolve(saved, fresh).instructions).toContain('核心方法')
    reason(() => grants.resolve(saved, approved), 'FLOW_PI_SKILL_RECIPIENT_CHANGED')
  })
  it('final fetch refuses a different URL/model and late route change before calling the sender', async () => {
    const { db, grants, saved } = fixture()
    const approved = grants.saveConfirmed(saved)
    const transport = vi.fn(async () => new Response('ok'))
    const send = guardFlowPiRecipientFetch(db, 'model-x', approved.recipientFingerprint, transport)
    const current = readFlowPiRecipient(db, 'model-x')
    for (const [url, model] of [
      ['http://127.0.0.1:12713/v1/chat/completions', current.modelId],
      [current.requestUrl, 'wrong-upstream']
    ]) {
      await expect(send(url, { body: JSON.stringify({ model }) })).rejects.toMatchObject({ code: 'FLOW_PI_SKILL_RECIPIENT_CHANGED' })
    }
    expect(transport).not.toHaveBeenCalled()
    await send(current.requestUrl, { body: JSON.stringify({ model: current.modelId }) })
    expect(transport).toHaveBeenCalledTimes(1)
    db.exec("UPDATE model_connections SET agent_tool_calling_revision=1")
    await expect(send(current.requestUrl, { body: JSON.stringify({ model: current.modelId }) }))
      .rejects.toMatchObject({ code: 'FLOW_PI_SKILL_RECIPIENT_CHANGED' })
    expect(transport).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['revoke', 'FLOW_PI_SKILL_NOT_AUTHORIZED'],
    ['disable', 'FLOW_PI_SKILL_NOT_AUTHORIZED'],
    ['replace', 'FLOW_PI_SKILL_SCOPE_CHANGED']
  ])('preserves refusal on the real SDK boundary if an already-built request meets %s', async (action, code) => {
    const { db, grants, pi, saved } = fixture()
    const pin = grants.saveConfirmed(saved)
    const recipient = readFlowPiRecipient(db, 'model-x')
    // This sender stands in for network I/O, but the installed SDK actually serializes
    // the body and dispatches through the production scoped/final fetch wrappers.
    const sender = vi.fn(async () => new Response('unexpected dispatch'))
    const assertGrant = vi.fn(() => {
      const current = grants.authorized(saved)
      if (!current) throw new AgentRuntimeError('FLOW_PI_SKILL_NOT_AUTHORIZED', 'test-live-grant')
      if (current.grantRevision !== pin.grantRevision)
        throw new AgentRuntimeError('FLOW_PI_SKILL_SCOPE_CHANGED', 'test-live-grant')
      grants.assertMetadataReady(saved)
    })
    const guard = guardFlowPiRecipientFetch(db, 'model-x', pin.recipientFingerprint, sender, assertGrant)
    const transport = createCatalogScopedAgentChatTransport({
      connectionId: recipient.connectionId, baseURL: recipient.baseUrl,
      modelId: recipient.modelId, apiKey: 'isolated-fixture'
    }, (input, init) => {
      // Change authorization only after SDK serialization, just before the guard.
      if (action === 'revoke') grants.revoke(saved.scope)
      if (action === 'disable') pi.changeSkill(scope.projectId, packageFacts, false)
      if (action === 'replace') grants.saveConfirmed(saved, pin.grantRevision)
      return guard(input, init)
    })
    await expect(transport.withBudget(8192, () => generateText({
      model: transport.model, prompt: 'fixed test instruction', maxRetries: 0
    }))).rejects.toMatchObject({ code })
    expect(assertGrant).toHaveBeenCalledOnce()
    expect(sender).not.toHaveBeenCalled()
  })

  it('the opt-in is strict: no foreign source, path traversal, aliases, tools, or auto-install', () => {
    const { saved } = fixture()
    const method = saved.method!
    for (const bad of [
      { ...method, autoInstall: true },
      { ...method, tools: [] },
      { ...method, bindings: [{ ...method.bindings[0], pin: { ...method.bindings[0].pin, source: 'flow' } }] },
      { ...method, bindings: [{ ...method.bindings[0], resources: ['references/../outside.txt'] }] },
      { ...method, bindings: [{ ...method.bindings[0], resources: ['references/a.md', 'references/a.md'] }] }
    ]) expect(FlowPiSkillMethodSchema.safeParse(bad).success).toBe(false)
  })
})
