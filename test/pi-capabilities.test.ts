import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { PiCapabilityService } from '../src/main/pi-capabilities/service'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import {
  parsePiSkill,
  type PiCapabilityScope,
  type PiCapabilityCatalog,
  type PiCapabilityBinding
} from '../src/shared/pi-capabilities'

const scope: PiCapabilityScope = { projectId: 'project1', nodeId: 'shape:chat', kind: 'chat' }
const other: PiCapabilityScope = {
  projectId: 'project1',
  nodeId: 'shape:process',
  kind: 'ai-process'
}
const run = (s = scope, runId = 'run1', signal = new AbortController().signal) => ({
  ...s,
  runId,
  signal
})
const entries = [
  { path: 'SKILL.md', content: '---\nname: 分镜\nversion: 1\n---\nSECRET_INSTRUCTIONS' },
  { path: 'references/grid.txt', content: 'PRIVATE_GRID' }
]
const idle = { skills: [], tools: [] }
function skillBinding(c: PiCapabilityCatalog): PiCapabilityBinding {
  const { id, version, contentHash } = c.skills[0]
  return { skills: [{ id, version, contentHash }], tools: [] }
}
function toolsBinding(c: PiCapabilityCatalog): PiCapabilityBinding {
  const { serverId, tools } = c.servers[0]
  const { name, contentHash } = tools[0]
  return { skills: [], tools: [{ serverId, name, contentHash }] }
}
let db: Database.Database
let emptyCatalog: Buffer
let host: PiCapabilityService
let directory: string
let active = true
let script: string
const secret = 'PRIVATE_BEARER_123'
const consent = vi.fn(async (_label: string) => true)
const events: unknown[] = []
const state = { requests: 0, calls: 0, token: '', version: 'v1', mode: 'ok', onCall: () => {} }
const options = {
  confirm: consent,
  isActive: () => active,
  chooseLocal: async () => script,
  seal: () => 'opaque:protected',
  unseal: (sealed: string) => (sealed === 'opaque:protected' ? secret : '')
}
let server: Server | undefined
async function start(): Promise<string> {
  const local = createServer((req, res) => {
    state.requests++
    state.token = req.headers.authorization ?? ''
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    if (state.mode === 'redirect') {
      res.writeHead(307, { location: '/forbidden' }).end()
      return
    }
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
    })
    req.on('end', () => {
      const message = JSON.parse(data)
      if (message.id === undefined) {
        res.writeHead(202).end()
        return
      }
      let result: unknown = {}
      if (message.method === 'initialize')
        result = {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'local', version: '1' }
        }
      if (message.method === 'tools/list')
        result = {
          tools: [
            {
              name: 'echo',
              description: state.version,
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
                additionalProperties: false
              }
            },
            { name: 'hidden', description: 'NOT_GRANTED', inputSchema: { type: 'object' } }
          ]
        }
      if (message.method === 'tools/call') {
        state.calls++
        state.onCall()
        if (state.mode === 'hang') return
        if (state.mode === 'disconnect') {
          res.destroy()
          return
        }
        result = {
          content: [
            {
              type: 'text',
              text: state.mode === 'echo-token' ? secret : message.params.arguments.text
            }
          ]
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
  })
  server = local
  await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve))
  const address = local.address()
  if (!address || typeof address === 'string') throw new Error('missing local port')
  return 'http://127.0.0.1:' + address.port + '/mcp'
}
const dispatch = (request: Record<string, unknown>, s = scope) =>
  host.dispatch({ ...s, ...request })
async function prepareServer(local = false): Promise<PiCapabilityBinding> {
  const catalog = await dispatch(
    local
      ? { action: 'add-local-server', name: 'local' }
      : { action: 'add-server', name: 'test', url: await start(), token: secret }
  )
  const { serverId } = catalog.servers[0]
  await dispatch({ action: 'test-server', serverId })
  const ready = await dispatch({ action: 'enable-server', enabled: true, serverId })
  const binding = toolsBinding(ready)
  await dispatch({ action: 'grant', binding })
  return binding
}
beforeAll(() => {
  const seed = new Database(':memory:')
  try {
    migrateDatabase(seed)
    emptyCatalog = seed.serialize()
  } finally {
    seed.close()
  }
})
beforeEach(() => {
  active = true
  Object.assign(state, {
    requests: 0,
    calls: 0,
    token: '',
    version: 'v1',
    mode: 'ok',
    onCall: () => {}
  })
  directory = mkdtempSync(join(tmpdir(), 'pi-tests-'))
  script = join(directory, 'approved.mjs')
  // Keep a separate real file per test, including the close/reopen path.
  // Reuse only the empty migrated schema, not live data or the connection.
  const catalogPath = join(directory, 'catalog.db')
  writeFileSync(catalogPath, emptyCatalog, { flag: 'wx' })
  db = new Database(catalogPath)
  host = new PiCapabilityService(db, options)
  consent.mockReset().mockResolvedValue(true)
  events.length = 0
  setGatewayEventSink({
    emit: (event) => {
      if (event) events.push(event)
    }
  })
})
afterEach(async () => {
  setGatewayEventSink(null)
  if (server) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined
  }
  db.close()
  rmSync(directory, { recursive: true, force: true })
  expect(JSON.stringify(events)).not.toMatch(
    /PRIVATE_BEARER|SECRET_INSTRUCTIONS|PRIVATE_GRID|PRIVATE_ARGUMENT|opaque:protected/
  )
})

describe('Pi project-scoped skills', () => {
  it('pins all text resources, not only SKILL.md; rejects unsupported files and dependencies', () => {
    const plain = [{ path: 'SKILL.md', content: '本文' }, entries[1]]
    const changed = [plain[0], { ...entries[1], content: '修改' }]
    expect(parsePiSkill(plain).version).not.toBe(parsePiSkill(changed).version)
    expect(parsePiSkill(plain).version).toEqual(parsePiSkill([...plain].reverse()).version)
    for (const path of [
      '../grid.md',
      '/tmp/grid.txt',
      'references/../grid.txt',
      'scripts/read.js',
      'assets/main.py',
      'C:\\grid.md',
      'references/a.exe',
      'assets/.secret.txt',
      'references/grid.txt'
    ]) {
      expect(() => parsePiSkill([...entries, { path, content: 'x' }])).toThrow()
    }
    expect(() =>
      parsePiSkill([
        {
          path: 'a.json',
          content: JSON.stringify({
            ...parsePiSkill([entries[0]]),
            requiredTools: [{ id: 'shell', version: '1' }]
          })
        }
      ])
    ).toThrow()
    expect(() =>
      parsePiSkill([...entries, { path: 'oversize.txt', content: '猫'.repeat(50000) }])
    ).toThrow()
  })
  it('accepts inert description blocks and metadata but pins raw metadata, and rejects tool declarations or duplicate versions', async () => {
    const markdown =
      '---\nname: storyboard\ndescription: >-\n  构建分镜。\n  校验结果。\nlicense: MIT\ncompatibility: text\nmetadata:\n  version: "1.2.0"\n  author: studio\n---\n完成审核。'
    const file = (content: string) => [{ path: 'SKILL.md', content }]
    expect(parsePiSkill(file(markdown))).toMatchObject({
      name: 'storyboard',
      version: '1.2.0',
      description: '构建分镜。 校验结果。',
      instructions: '完成审核。'
    })
    for (const line of [
      'allowed-tools: shell',
      'version: 9',
      'scripts: run.js',
      'description: other'
    ])
      expect(() => parsePiSkill(file(markdown.replace('license: MIT', line)))).toThrow()
    await dispatch({ action: 'install-skill', entries: file(markdown) })
    await expect(
      dispatch({
        action: 'install-skill',
        entries: file(markdown.replace('author: studio', 'author: someone'))
      })
    ).rejects.toMatchObject({ code: 'PI_REVISION_MISMATCH' })
  })
  it('rejects a late grant after the previously displayed catalog was removed', async () => {
    const first = await dispatch({ action: 'install-skill', entries })
    const binding = skillBinding(first)
    const { id, version } = binding.skills[0]
    await dispatch({ action: 'enable-skill', id, version, enabled: true })
    let allow!: (value: boolean) => void
    consent.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          allow = resolve
        })
    )
    const late = dispatch({ action: 'grant', binding })
    await dispatch({ action: 'remove-skill', id, version })
    allow(true)
    await expect(late).rejects.toMatchObject({ code: 'PI_REVISION_MISMATCH' })
    expect((await dispatch({ action: 'list' })).binding).toEqual(idle)
  })
  it('separates install/enable/grant/read; persists pins; refuses cross-project, wrong node, stale revision and traversal', async () => {
    const catalog = await dispatch({ action: 'install-skill', entries })
    const binding = skillBinding(catalog)
    const { id, version } = binding.skills[0]
    expect(catalog.skills[0]).toMatchObject({ enabled: false, installed: true, trusted: false })
    expect(JSON.stringify(catalog)).not.toMatch(/SECRET_INSTRUCTIONS|PRIVATE_GRID/)
    await expect(dispatch({ action: 'grant', binding })).rejects.toMatchObject({
      code: 'PI_DISABLED'
    })
    await expect(
      dispatch({
        action: 'install-skill',
        entries: [entries[0], { ...entries[1], content: '替换' }]
      })
    ).rejects.toMatchObject({ code: 'PI_REVISION_MISMATCH' })
    await dispatch({ action: 'enable-skill', id, version, enabled: true })
    await expect(host.openNodeTools(run(), binding)).rejects.toMatchObject({
      code: 'PI_NOT_GRANTED'
    })
    await dispatch({ action: 'grant', binding })
    db.close()
    db = new Database(join(directory, 'catalog.db'))
    migrateDatabase(db)
    host = new PiCapabilityService(db, options)
    const context = await host.openNodeTools(run(), binding)
    expect(context.instructions).toContain('SECRET_INSTRUCTIONS')
    expect(context.instructions).not.toContain('PRIVATE_GRID')
    expect(context.tools.map((t) => t.name)).toEqual(['pi_read_resource'])
    const read = (path: string) => context.tools[0].execute({ id, version, path }, run().signal)
    await expect(read('references/grid.txt')).resolves.toBe('PRIVATE_GRID')
    await expect(read('toString')).rejects.toMatchObject({ code: 'PI_NOT_GRANTED' })
    await expect(read('../references/grid.txt')).rejects.toMatchObject({ code: 'PI_NOT_GRANTED' })
    for (const wrong of [
      other,
      { ...scope, projectId: 'project2' },
      { ...scope, kind: 'ai-process' as const }
    ])
      await expect(host.openNodeTools(run(wrong), binding)).rejects.toMatchObject({
        code: 'PI_NOT_GRANTED'
      })
    expect(
      (await dispatch({ action: 'list' }, { ...scope, projectId: 'project2' })).skills
    ).toEqual([])
    await dispatch({ action: 'revoke' })
    await dispatch({ action: 'grant', binding })
    await expect(read('references/grid.txt')).rejects.toMatchObject({ code: 'PI_NOT_GRANTED' })
    const next = await host.openNodeTools(run(), binding)
    await dispatch({ action: 'enable-skill', id, version, enabled: false }, other)
    expect(() => next.assertActive?.()).toThrow()
    expect((await dispatch({ action: 'list' })).binding).toEqual(idle)
    await next.close()
    await context.close()
  })
  it('never lets the model extend the trusted snapshot or bind installed candidates', async () => {
    const binding = { ...idle, autoInstall: true }
    await dispatch({ action: 'grant', binding })
    const prior = await host.openNodeTools(run(), binding)
    const c = await dispatch({ action: 'install-skill', entries, trusted: true })
    const { id, version } = c.skills[0]
    expect(c.skills[0]).toMatchObject({ enabled: false, trusted: true, installed: false })
    await dispatch({ action: 'enable-skill', id, version, enabled: true })
    expect(await prior.tools[0].execute({}, run().signal)).toBe('[]')
    await expect(prior.tools[1].execute({ id, version }, run().signal)).rejects.toMatchObject({
      code: 'PI_NOT_GRANTED'
    })
    await dispatch({ action: 'grant', binding })
    const now = await host.openNodeTools(run(), binding)
    expect(now.tools.map((t) => t.name)).toEqual(['pi_list_skills', 'pi_install_skill'])
    await expect(
      now.tools[1].execute({ id: 'unknown', version }, run().signal)
    ).rejects.toMatchObject({ code: 'PI_NOT_GRANTED' })
    await expect(
      now.tools[1].execute({ id, version, url: 'https://untrusted.invalid' }, run().signal)
    ).rejects.toMatchObject({ code: 'PI_INVALID_INPUT' })
    const installed = await now.tools[1].execute({ id, version }, run().signal)
    expect(JSON.parse(installed)).toMatchObject({ requiresBinding: true })
    expect((await dispatch({ action: 'list' })).skills[0].installed).toBe(true)
    expect((await dispatch({ action: 'list' })).binding.skills).toEqual([])
    expect(now.instructions).toBe('')
    await dispatch({ action: 'remove-skill', id, version })
    await expect(now.tools[1].execute({ id, version }, run().signal)).rejects.toMatchObject({
      code: 'PI_NOT_GRANTED'
    })
    await prior.close()
    await now.close()
  })
})
describe('Pi inbound MCP transport', () => {
  it('has no ambient connection and no secret fallback; refuses redirects before any second request', async () => {
    for (const url of [
      'http://remote.invalid',
      'file:///etc/config',
      'https://a:b@example.invalid',
      'https://example.invalid/?token=TEST',
      'https://example.invalid/#secret'
    ]) {
      await expect(dispatch({ action: 'add-server', name: 'test', url })).rejects.toMatchObject({
        code: 'PI_ENDPOINT_INVALID'
      })
    }
    const url = await start()
    const weak = new PiCapabilityService(db, { ...options, seal: undefined })
    await expect(
      weak.dispatch({ ...scope, action: 'add-server', name: 'test', url, token: secret })
    ).rejects.toMatchObject({ code: 'PI_SECRET_UNAVAILABLE' })
    const c = await dispatch({ action: 'add-server', name: 'test', url, token: secret })
    const { serverId } = c.servers[0]
    expect(JSON.stringify(c)).not.toMatch(/PRIVATE_BEARER|opaque:protected|\/mcp/)
    expect(db.prepare('select secret from pi_servers').get()).toEqual({
      secret: 'opaque:protected'
    })
    await expect(
      dispatch({ action: 'enable-server', serverId, enabled: true })
    ).rejects.toMatchObject({ code: 'PI_TEST_REQUIRED' })
    consent.mockResolvedValueOnce(false)
    await expect(dispatch({ action: 'test-server', serverId })).rejects.toMatchObject({
      code: 'PI_CONFIRM_REQUIRED'
    })
    expect(state.requests).toBe(0)
    state.mode = 'redirect'
    await expect(dispatch({ action: 'test-server', serverId })).rejects.toMatchObject({
      code: 'PI_MCP_FAILED'
    })
    expect(state.requests).toBe(1)
  })
  it('discovers via SDK, validates args, checks each permission, prevents duplicate or drifted calls, grants a subset only', async () => {
    const binding = await prepareServer()
    const initial = state.requests
    const context = await host.openNodeTools(run(), binding)
    const tool = context.tools[0]
    expect(context.tools).toHaveLength(1)
    expect(tool.name).toMatch(/^mcp_[0-9a-f]{12}_echo$/)
    expect(state.token).toBe('Bearer ' + secret)
    const invoke = () => tool.execute({ text: 'PRIVATE_ARGUMENT' }, run().signal)
    await expect(tool.execute({ text: 1 }, run().signal)).rejects.toMatchObject({
      code: 'PI_INVALID_INPUT'
    })
    consent.mockResolvedValueOnce(false)
    await expect(invoke()).rejects.toMatchObject({ code: 'PI_CONFIRM_REQUIRED' })
    expect(state.requests).toBe(initial)
    await expect(invoke()).resolves.toBe('PRIVATE_ARGUMENT')
    await expect(invoke()).rejects.toMatchObject({ code: 'PI_ALREADY_CALLED' })
    state.version = 'v2'
    await expect(tool.execute({ text: 'next' }, run().signal)).rejects.toMatchObject({
      code: 'PI_REVISION_MISMATCH'
    })
    expect(state.calls).toBe(1)
    expect((await dispatch({ action: 'list' })).binding).toEqual(idle)
    expect((await dispatch({ action: 'list' })).servers[0].enabled).toBe(false)
    await context.close()
  })
  it.each(['echo-token', 'disconnect', 'hang'])(
    'blocks unknown receipts through restart after %s',
    async (mode) => {
      const binding = await prepareServer()
      const controller = new AbortController()
      const context = await host.openNodeTools(run(scope, 'one', controller.signal), binding)
      state.mode = mode
      if (mode === 'hang') state.onCall = () => controller.abort()
      const args = { text: 'PRIVATE_ARGUMENT' }
      await expect(context.tools[0].execute(args, run().signal)).rejects.toMatchObject({
        code: 'PI_MCP_RESULT_UNKNOWN'
      })
      await context.close()
      host = new PiCapabilityService(db, options)
      const fresh = await host.openNodeTools(run(scope, 'two'), binding)
      await expect(fresh.tools[0].execute(args, run().signal)).rejects.toMatchObject({
        code: 'PI_MCP_RESULT_UNKNOWN'
      })
      expect(state.calls).toBe(1)
      await fresh.close()
    }
  )
  it('aborts an in-flight tool on revoke without invalidating an independent node', async () => {
    const binding = await prepareServer()
    await dispatch({ action: 'grant', binding }, other)
    const a = await host.openNodeTools(run(), binding)
    const b = await host.openNodeTools(run(other), binding)
    state.mode = 'hang'
    state.onCall = () => {
      void dispatch({ action: 'revoke' })
    }
    await expect(a.tools[0].execute({ text: 'first' }, run().signal)).rejects.toMatchObject({
      code: 'PI_MCP_RESULT_UNKNOWN'
    })
    state.mode = 'ok'
    state.onCall = () => {}
    await expect(b.tools[0].execute({ text: 'second' }, run().signal)).resolves.toBe('second')
    expect(state.calls).toBe(2)
    await a.close()
    await b.close()
  })
  it('runs only a manually selected, unchanged standalone script with no credentials, child, addon or filesystem grant', async () => {
    writeFileSync(
      script,
      `import readline from 'node:readline'
      const lines=readline.createInterface({input:process.stdin})
      lines.on('line',(line)=>{
        const r=JSON.parse(line); if(r.id===undefined)return
        const result=r.method==='initialize'?{protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:
          r.method==='tools/list'?{tools:[{name:'status',inputSchema:{type:'object',additionalProperties:false}}]}:
          {content:[{type:'text',text:JSON.stringify([process.permission.has('fs.read'),process.permission.has('fs.write'),process.permission.has('child'),process.permission.has('addons'),!!process.env.PI_PRIVATE_TEST])}]}
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n')
      })`
    )
    vi.stubEnv('PI_PRIVATE_TEST', secret)
    try {
      const binding = await prepareServer(true)
      const context = await host.openNodeTools(run(), binding)
      const result = await context.tools[0].execute({}, run().signal)
      expect(JSON.parse(result)).toEqual([false, false, false, false, false])
      await context.close()
      writeFileSync(script, 'throw new Error("unexpected")')
      const changed = await host.openNodeTools(run(scope, 'new'), binding)
      await expect(changed.tools[0].execute({}, run().signal)).rejects.toMatchObject({
        code: 'PI_REVISION_MISMATCH'
      })
      await changed.close()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
