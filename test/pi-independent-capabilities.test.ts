import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AdmZip from 'adm-zip'
import Database from 'better-sqlite3'
import { startChat } from '../src/main/gateway/chat'
import { registerPiBroker } from '../src/main/pi-capabilities/runtime'
import type { GatewayEvent } from '../src/shared/contracts'
import { publishPiAccess, runPiAccess } from '../src/main/agent-access/pi-capabilities-ops'
import { PiCapabilityService } from '../src/main/pi-capabilities/service'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { exportProject, importProject } from '../src/main/store/transfer'
import type {
  PiCapabilityBinding as Binding,
  PiCapabilityScope as Scope
} from '../src/shared/pi-capabilities'
import type { PiNodeTools } from '../src/main/pi-capabilities/runtime'

const state = vi.hoisted(() => ({ db: null as Database.Database | null, root: '' }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDb: () => {
    if (!state.db) throw Error('no fixture database')
    return state.db
  },
  getProjectsDir: () => state.root
}))
vi.mock('../src/main/gateway/providers.repo', async (original) => ({
  ...(await original<typeof import('../src/main/gateway/providers.repo')>()),
  getProvider: async () => ({
    id: 'local-qa',
    name: '合成测试',
    specId: 'toapis',
    baseURL: 'https://model.invalid/v1',
    apiKey: 'qa-model-key',
    models: [{ id: 'local-text', modality: 'text' }]
  })
}))
// Public data is generated for this test only; web service binds solely to 127.0.0.1.
const auth = 'fixture-mcp-auth-canary'
const reference = 'fixture-resource-canary'
const payload = 'fixture-argument-canary'
const scope: Scope = { projectId: 'p1', nodeId: 'shape:1', kind: 'chat' }
const peer: Scope = { ...scope, nodeId: 'shape:2', kind: 'ai-process' }
const other: Scope = { ...scope, projectId: 'p2' }
const events: unknown[] = []
const received: string[] = []
const sessions: PiNodeTools[] = []
const methods: string[] = []
let host: PiCapabilityService
let server: Server
let url: string
let behavior: 'ok' | 'disconnect' | 'echo-token' = 'ok'
let label = 'Approved test tool'
let approve: (prompt: string) => Promise<boolean>
let active: boolean
beforeEach(async () => {
  behavior = 'ok'
  label = 'Approved test tool'
  approve = async () => true
  active = true
  state.root = mkdtempSync(join(tmpdir(), 'pi-boundary-'))
  state.db = new Database(':memory:')
  migrateDatabase(state.db)
  for (const id of ['p1', 'p2'])
    state.db
      .prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,0,0)')
      .run(id, id)
  host = new PiCapabilityService(state.db, {
    isActive: () => active,
    confirm: (prompt) => approve(prompt),
    seal: (plain) => {
      expect(plain).toBe(auth)
      return 'fixture-sealed'
    },
    unseal: (cipher) => {
      expect(cipher).toBe('fixture-sealed')
      return auth
    }
  })
  setGatewayEventSink({
    emit: (event) => {
      if (event) events.push(event)
    }
  })
  server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    if (req.headers.authorization !== 'Bearer ' + auth) {
      res.writeHead(401).end()
      return
    }
    let text = ''
    for await (const chunk of req) text += chunk
    const { id, method, params } = JSON.parse(text)
    methods.push(method)
    let result: unknown
    if (method === 'initialize')
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' }
      }
    else if (method === 'tools/list')
      result = {
        tools: [
          {
            name: 'echo',
            description: label,
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false
            }
          }
        ]
      }
    else if (method === 'tools/call') {
      received.push(params.arguments.text)
      if (behavior === 'disconnect') {
        res.destroy()
        return
      }
      result = {
        content: [
          {
            type: 'text',
            text: behavior === 'echo-token' ? auth : 'receipt:' + params.arguments.text
          }
        ]
      }
    } else {
      res.writeHead(202).end()
      return
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('no listening port')
  url = 'http://127.0.0.1:' + address.port + '/private-connection-path'
})
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()))
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  setGatewayEventSink(null)
  publishPiAccess(undefined)
  vi.unstubAllGlobals()
  state.db?.close()
  state.db = null
  rmSync(state.root, { recursive: true, force: true })
  received.length = 0
  events.length = 0
  methods.length = 0
})
async function grantMcp(who = scope): Promise<Binding> {
  const added = await host.dispatch({
    ...who,
    action: 'add-server',
    name: '本地回显',
    url,
    token: auth
  })
  const { serverId } = added.servers[0]
  const tested = await host.dispatch({ ...who, action: 'test-server', serverId })
  const { name, contentHash } = tested.servers[0].tools[0]
  await host.dispatch({ ...who, action: 'enable-server', serverId, enabled: true })
  const binding = { skills: [], tools: [{ name, serverId, contentHash }] }
  return (await host.dispatch({ ...who, action: 'grant', binding })).binding
}
async function open(
  binding: Binding,
  who = scope,
  signal = new AbortController().signal,
  runId: string = randomUUID()
) {
  const session = await host.openNodeTools({ ...who, signal, runId }, binding)
  sessions.push(session)
  return session
}
function invoke(session: PiNodeTools, text = payload) {
  const tool = session.tools.find((t) => t.name.startsWith('mcp_'))
  if (!tool) throw Error('工具未提供')
  return tool.execute({ text }, new AbortController().signal)
}
function promiseLatch() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, pending }
}
function fakeModel() {
  const requests: string[] = []
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === url) return realFetch(input, init)
    expect(String(input)).toBe('https://model.invalid/v1/chat/completions')
    const body = String(init?.body)
    requests.push(body)
    const envelope = JSON.parse(body)
    const toolName = envelope.tools[0].function.name
    const called = body.includes('receipt:' + payload)
    const delta = called
      ? { role: 'assistant', content: '已取得回执' }
      : {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'receipt-1',
              type: 'function',
              function: { name: toolName, arguments: JSON.stringify({ text: payload }) }
            }
          ]
        }
    const chunk = (delta: unknown, finish_reason: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'm1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'local-text',
        choices: [{ index: 0, delta, finish_reason }]
      }) +
      '\n\n'
    return new Response(
      chunk(delta, null) + chunk({}, called ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }
    )
  })
  return requests
}
function runChat(binding: Binding, who = scope) {
  registerPiBroker(host)
  return new Promise<GatewayEvent[]>((resolve) => {
    const trace: GatewayEvent[] = []
    startChat(
      (event) => {
        trace.push(event)
        if (event.kind === 'chat-done' || event.kind === 'chat-error') resolve(trace)
      },
      {
        providerId: 'local-qa',
        modelId: 'local-text',
        projectId: who.projectId,
        messages: [{ role: 'user', content: '请读取已授权信息' }],
        nodeAgent: {
          kind: 'chat',
          nodeId: who.nodeId,
          sessionId: 's1',
          agent: { skills: [], maxSteps: 4 },
          piCapabilities: binding
        }
      }
    )
  })
}
describe('Pi 能力边界：SQLite、项目包与本机 MCP HTTP 全链', () => {
  it('Pi 真实工具回合仅在授权后触达本机 MCP 一次，回执只进入第二轮，不写日志', async () => {
    const binding = await grantMcp()
    methods.length = 0
    const requests = fakeModel()
    expect((await runChat(binding, other)).at(-1)?.kind).toBe('chat-error')
    expect(requests).toHaveLength(0)
    expect(methods).toHaveLength(0)
    const trace = await runChat(binding)
    expect(trace.at(-1)?.kind).toBe('chat-done')
    expect(trace).toContainEqual(
      expect.objectContaining({ kind: 'chat-delta', text: '已取得回执' })
    )
    expect(received).toEqual([payload])
    expect(requests).toHaveLength(2)
    expect(requests[0]).not.toContain(payload)
    expect(requests[1]).toContain('receipt:' + payload)
    for (const marker of [auth, 'qa-model-key', 'private-connection-path'])
      expect(JSON.stringify({ trace, events, requests })).not.toContain(marker)
    expect(JSON.stringify({ trace, events })).not.toContain(payload)
  })
  it('Pi 模型请求工具后人拒绝：不接触 MCP、不继续请求、不交付', async () => {
    const binding = await grantMcp()
    methods.length = 0
    approve = async () => false
    const requests = fakeModel()
    const trace = await runChat(binding)
    expect(trace.at(-1)?.kind).toBe('chat-error')
    expect(requests).toHaveLength(1)
    expect(methods).toHaveLength(0)
    expect(received).toHaveLength(0)
  })
  it('CLI / MCP 不能自行写入凭据、跨项目授权，或只凭 confirmNetwork 跳过本机确认', async () => {
    publishPiAccess((request) => host.dispatch(request, 'external'))
    const configure = (
      request: object,
      confirmNetwork = false,
      activeProjectId: string = scope.projectId
    ) =>
      runPiAccess(
        'pi.capability.configure',
        { projectId: scope.projectId, request: { ...scope, ...request }, confirmNetwork },
        activeProjectId
      )
    await expect(
      configure({ action: 'add-server', name: '测试', url, token: auth })
    ).rejects.toThrow()
    const { servers } = await host.dispatch({
      ...scope,
      action: 'add-server',
      name: '本地回显',
      url,
      token: auth
    })
    expect(servers).toHaveLength(1)
    const request = { action: 'test-server', serverId: servers[0].serverId }
    await expect(configure(request, true, other.projectId)).rejects.toMatchObject({
      code: 'ACTIVE_PROJECT_REQUIRED'
    })
    await expect(configure(request)).rejects.toMatchObject({ code: 'NETWORK_CONFIRM_REQUIRED' })
    const requested = vi.fn(async () => false)
    approve = requested
    await expect(configure(request, true)).rejects.toMatchObject({ code: 'PI_CONFIRM_REQUIRED' })
    await expect(
      configure({
        action: 'install-skill',
        entries: [{ path: 'SKILL.md', content: '本地原始正文' }]
      })
    ).rejects.toMatchObject({ code: 'PI_CONFIRM_REQUIRED' })
    expect(requested).toHaveBeenCalledTimes(2)
    expect(methods).toHaveLength(0)
    expect(received).toHaveLength(0)
    const catalog = await runPiAccess('pi.capability.list', { ...scope }, scope.projectId)
    for (const needle of [auth, 'fixture-sealed', url, 'private-connection-path', '本地原始正文'])
      expect(JSON.stringify({ catalog, events })).not.toContain(needle)
  })
  it('同名节点不跨项目或种类；并发已授权节点分别执行一次，同运行重复提交被拦截', async () => {
    const a = await grantMcp()
    await expect(open(a, other)).rejects.toThrow()
    await expect(open(a, peer)).rejects.toThrow()
    await expect(open(a, { ...scope, kind: 'ai-process' })).rejects.toThrow()
    const b = (await host.dispatch({ ...peer, action: 'grant', binding: a })).binding
    const c = await grantMcp(other)
    const sessions = await Promise.all([open(a), open(b, peer), open(c, other)])
    const labels = ['来自甲对话', '来自甲处理', '来自乙对话']
    const output = await Promise.all(sessions.map((s, i) => invoke(s, labels[i])))
    for (const [i, item] of output.entries()) expect(item).toContain('receipt:' + labels[i])
    await expect(invoke(sessions[0], labels[0])).rejects.toThrow()
    expect(received.slice().sort()).toEqual(labels.sort())
  })
  it('未确认连接测试、未确认调用或不活跃项目，不发送任何外部请求', async () => {
    const { servers } = await host.dispatch({
      ...scope,
      action: 'add-server',
      name: '本地回显',
      url,
      token: auth
    })
    approve = async () => false
    await expect(
      host.dispatch({ ...scope, action: 'test-server', serverId: servers[0].serverId })
    ).rejects.toThrow()
    expect(methods).toHaveLength(0)
    approve = async () => true
    await host.dispatch({ ...scope, action: 'remove-server', serverId: servers[0].serverId })
    const binding = await grantMcp()
    const session = await open(binding)
    methods.length = 0
    approve = async () => false
    await expect(invoke(session)).rejects.toThrow()
    approve = async () => true
    active = false
    await expect(invoke(session)).rejects.toThrow()
    expect(received).toHaveLength(0)
    expect(methods).toHaveLength(0)
  })
  it.each(['revoke', 'cancel'] as const)(
    '本机确认悬而未决时 %s，不会因确认晚到而补发',
    async (action) => {
      const binding = await grantMcp()
      const controller = new AbortController()
      const session = await open(binding, scope, controller.signal)
      methods.length = 0
      const started = promiseLatch(),
        resume = promiseLatch()
      approve = async () => {
        started.release()
        await resume.pending
        return true
      }
      const blocked = expect(invoke(session)).rejects.toThrow()
      await started.pending
      approve = async () => true
      if (action === 'revoke') {
        await host.dispatch({ ...scope, action: 'revoke' })
        await host.dispatch({ ...scope, action: 'grant', binding })
      } else controller.abort()
      resume.release()
      await blocked
      expect(received).toHaveLength(0)
      expect(methods).toHaveLength(0)
    }
  )
  it('工具说明改变后不沿用旧许可；撤销恢复也不会复活旧会话', async () => {
    const binding = await grantMcp()
    const session = await open(binding)
    label = 'Tool contract changed'
    await expect(invoke(session)).rejects.toThrow()
    const serverId = binding.tools[0].serverId
    const updated = await host.dispatch({ ...scope, action: 'test-server', serverId })
    expect(updated.servers[0].enabled).toBe(false)
    expect(updated.binding.tools).toHaveLength(0)
    await host.dispatch({ ...scope, action: 'enable-server', serverId, enabled: true })
    await expect(open(binding)).rejects.toThrow()
    expect(received).toHaveLength(0)
  })
  it.each(['disconnect', 'echo-token'] as const)(
    '回执异常 %s：无法确认结果时阻挡跨运行重放，不暴露凭据',
    async (mode) => {
      const binding = await grantMcp()
      behavior = mode
      const first = await open(binding)
      await expect(invoke(first)).rejects.toMatchObject({ code: 'PI_MCP_RESULT_UNKNOWN' })
      behavior = 'ok'
      const second = await open(binding)
      await expect(invoke(second)).rejects.toThrow()
      expect(received).toEqual([payload])
      const rows = state.db!.prepare('SELECT * FROM pi_tool_calls').all()
      expect(rows).toMatchObject([{ status: 'unknown' }])
      for (const marker of [auth, payload])
        expect(JSON.stringify({ events, rows })).not.toContain(marker)
    }
  )
  it('自动安装只限用户已授权、启用且版本锁定的技能；正文和资源按需加载', async () => {
    const entries = [
      { path: 'SKILL.md', content: '---\nname: 简报整理\nversion: v1\n---\n提取所有实体。' },
      { path: 'references/qa.md', content: reference }
    ]
    const source = (
      await host.dispatch({ ...scope, action: 'install-skill', entries, trusted: true })
    ).skills[0]
    expect(source).toMatchObject({ trusted: true, enabled: false, installed: false })
    const { id, version, contentHash } = source
    const ref = { id, version }
    await host.dispatch({ ...scope, action: 'enable-skill', ...ref, enabled: true })
    const allowed = { skills: [], tools: [], autoInstall: true }
    await expect(open(allowed)).rejects.toThrow()
    await host.dispatch({ ...scope, action: 'grant', binding: allowed })
    const session = await open(allowed)
    expect(session.instructions).not.toContain(reference)
    const install = session.tools.find((t) => t.name === 'pi_install_skill')!
    await expect(
      install.execute({ id, version: 'wrong-version' }, new AbortController().signal)
    ).rejects.toThrow()
    const receipt = await install.execute(ref, new AbortController().signal)
    expect(receipt).not.toContain(reference)
    expect((await host.dispatch({ ...scope, action: 'list' })).skills[0].installed).toBe(true)
    const binding = { skills: [{ ...ref, contentHash }], tools: [] }
    await expect(open(binding, peer)).rejects.toThrow()
    await host.dispatch({ ...scope, action: 'grant', binding })
    const reader = await open(binding)
    expect(reader.instructions).toContain('提取所有实体')
    expect(reader.instructions).not.toContain(reference)
    const tool = reader.tools.find((t) => t.name === 'pi_read_resource')!
    const read = () =>
      tool.execute({ ...ref, path: 'references/qa.md' }, new AbortController().signal)
    expect(await read()).toContain(reference)
    await host.dispatch({ ...scope, action: 'enable-skill', ...ref, enabled: false })
    await expect(read()).rejects.toThrow()
    expect(JSON.stringify(events)).not.toContain(reference)
  })
  it('导出和再导入不携带本机密钥、授权和调用日志；新项目需独立授权', async () => {
    const binding = await grantMcp()
    expect(await invoke(await open(binding))).toContain('receipt:' + payload)
    const { revision } = state.db!.prepare('SELECT revision FROM pi_grants').get() as {
      revision: string
    }
    const { projectId: id, nodeId } = scope
    const dir = join(state.root, id)
    mkdirSync(dir)
    const config = JSON.stringify({ piCapabilities: binding })
    const file = {
      version: 1,
      meta: { id, name: id, createdAt: 1, updatedAt: 1, graphVersion: 0 },
      nodes: [{ id: nodeId, type: 'chat', config, text: '{}' }],
      edges: [],
      groups: [],
      tldrawSnapshot: {
        store: {
          [nodeId]: {
            id: nodeId,
            type: 'node-card',
            props: { nodeType: 'chat', config, text: '{}' }
          }
        }
      }
    }
    writeFileSync(join(dir, 'project.json'), JSON.stringify(file))
    const { path, missingMediaCount } = exportProject(id, join(state.root, 'qa.canvasbundle'))
    expect(missingMediaCount).toBe(0)
    const archive = new AdmZip(path)
      .getEntries()
      .map((e) => e.getData().toString())
      .join('\n')
    const catalog = await host.dispatch({ ...scope, action: 'list' })
    for (const marker of [auth, 'fixture-sealed', revision, 'private-connection-path', payload]) {
      expect(archive).not.toContain(marker)
      expect(JSON.stringify({ events, catalog })).not.toContain(marker)
    }
    const imported = importProject(path)
    const copied = { ...scope, projectId: imported.id }
    expect((await host.dispatch({ ...copied, action: 'list' })).binding.tools).toHaveLength(0)
    await expect(open(binding, copied)).rejects.toThrow()
    expect(received).toHaveLength(1)
  })
})
