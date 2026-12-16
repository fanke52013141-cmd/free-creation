import { createServer } from 'node:http'
import Database from 'better-sqlite3'
import { it, expect, vi } from 'vitest'
import { startChat } from '../src/main/gateway/chat'
import { registerPiBroker } from '../src/main/pi-capabilities/runtime'
import { PiCapabilityService } from '../src/main/pi-capabilities/service'
import { migrateDatabase } from '../src/main/store/db-migrations'
import type { GatewayEvent } from '../src/shared/contracts'
import type { PiCapabilityBinding } from '../src/shared/pi-capabilities'

const provider = vi.hoisted(() => ({
  id: 'fixture',
  name: 'fixture',
  specId: 'toapis',
  apiKey: 'local-only',
  baseURL: '',
  models: []
}))
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: async () => provider }))
vi.mock('../src/main/gateway/image', () => ({ generateImageToAsset: vi.fn() }))
vi.mock('../src/main/gateway/generation-timing', () => ({ recordChatImageTiming: vi.fn() }))

function stream(delta: unknown, finish: string): string {
  const chunk = (item: unknown, reason: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'loopback',
      choices: [{ index: 0, delta: item, finish_reason: reason }]
    }) +
    '\n\n'
  return chunk(delta, null) + chunk({}, finish) + 'data: [DONE]\n\n'
}
interface Request {
  tools?: Array<{ function: { name: string } }>
  messages: Array<{ role: string; content: string }>
}

/** Production gateway + Pi Agent + broker + SQLite. Only the model's SSE replies are scripted. */
it.each(['chat', 'ai-process'] as const)(
  'lets a %s model discover and install a trusted Skill, but not read it until manually bound',
  async (kind) => {
    const db = new Database(':memory:')
    migrateDatabase(db)
    const scope = { projectId: 'project', nodeId: 'shape:demo', kind }
    const confirm = vi.fn(async () => true)
    const host = new PiCapabilityService(db, { isActive: () => true, confirm })
    registerPiBroker(host)
    const requests: Request[] = []
    const events: GatewayEvent[] = []
    const local = createServer(async (req, res) => {
      let data = ''
      for await (const chunk of req) data += chunk
      const request: Request = JSON.parse(data)
      requests.push(request)
      const available = request.tools?.map((t) => t.function.name)
      const respond = (body: string): void => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(body)
      }
      const ask = (name: string, args: object): void =>
        respond(
          stream(
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'step-' + requests.length,
                  type: 'function',
                  function: { name, arguments: JSON.stringify(args) }
                }
              ]
            },
            'tool_calls'
          )
        )
      if (requests.length === 1 && available?.includes('pi_list_skills'))
        return ask('pi_list_skills', {})
      if (requests.length === 2 && available?.includes('pi_install_skill')) {
        // Derive the requested package solely from the actual preceding Pi result.
        const last = request.messages.at(-1)
        if (last?.role === 'tool') {
          const [target] = JSON.parse(last.content)
          if (target) return ask('pi_install_skill', { id: target.id, version: target.version })
        }
      }
      respond(stream({ role: 'assistant', content: '任务完成' }, 'stop'))
    })
    const invoke = (binding: PiCapabilityBinding): Promise<void> =>
      new Promise((resolve, reject) => {
        const agent = { skills: [], maxSteps: 4 }
        startChat(
          (event) => {
            events.push(event)
            if (event.kind === 'chat-error') reject(new Error(event.error))
            if (event.kind === 'chat-done') resolve()
          },
          {
            projectId: scope.projectId,
            providerId: 'fixture',
            modelId: 'loopback',
            messages: [{ role: 'user', content: '查找并安装已获批准的技能' }],
            nodeAgent:
              kind === 'chat'
                ? {
                    kind,
                    nodeId: scope.nodeId,
                    sessionId: 'session',
                    agent,
                    piCapabilities: binding
                  }
                : { kind, nodeId: scope.nodeId, mode: 'text', agent, piCapabilities: binding }
          }
        )
      })
    try {
      await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve))
      const address = local.address()
      if (!address || typeof address === 'string') throw new Error('missing loopback port')
      provider.baseURL = 'http://127.0.0.1:' + address.port + '/v1'
      const added = await host.dispatch({
        ...scope,
        action: 'install-skill',
        trusted: true,
        entries: [
          { path: 'SKILL.md', content: '---\nname: 分镜核对\nversion: 2\n---\nPINNED_CORE_ONLY' },
          { path: 'references/file.txt', content: 'REFERENCE_UNUSED' }
        ]
      })
      const { id, version, contentHash } = added.skills[0]
      await host.dispatch({ ...scope, action: 'enable-skill', id, version, enabled: true })
      const grant = await host.dispatch({
        ...scope,
        action: 'grant',
        binding: { skills: [], tools: [], autoInstall: true }
      })
      expect(grant.skills[0].installed).toBe(false)
      confirm.mockClear()
      await invoke(grant.binding)
      expect(confirm).not.toHaveBeenCalled()
      expect(requests).toHaveLength(3)
      expect(JSON.stringify(requests[0])).not.toContain('分镜核对')
      expect(requests[1].messages.at(-1)?.content).toContain('分镜核对')
      expect(requests[2].messages.at(-1)?.content).toContain('"requiresBinding":true')
      expect(JSON.stringify(requests)).not.toMatch(
        /PINNED_CORE_ONLY|REFERENCE_UNUSED|pi_read_resource/
      )
      expect(events.filter((e) => e.kind === 'chat-tool' && e.status === 'done')).toMatchObject([
        { name: 'pi_list_skills' },
        { name: 'pi_install_skill' }
      ])
      const status = await host.dispatch({ ...scope, action: 'list' })
      expect(status.skills[0]).toMatchObject({ id, version, contentHash, installed: true })
      expect(status.binding.skills).toEqual([])
      const use = { skills: [{ id, version, contentHash }], tools: [] }
      await expect(invoke(use)).rejects.toThrow()
      expect(requests).toHaveLength(3)
      await host.dispatch({ ...scope, action: 'grant', binding: use })
      expect(confirm).toHaveBeenCalledTimes(1)
      await invoke(use)
      expect(requests).toHaveLength(4)
      expect(JSON.stringify(requests[3])).toContain('PINNED_CORE_ONLY')
      expect(JSON.stringify(requests[3])).not.toContain('REFERENCE_UNUSED')
    } finally {
      local.closeAllConnections()
      await new Promise<void>((resolve) => local.close(() => resolve()))
      db.close()
    }
  }
)
