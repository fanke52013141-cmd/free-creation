import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createCatalogScopedAgentChatTransport } from '../src/main/agent-flow/catalog-agent-transport'
import { WorkspaceDiscussionModel } from '../src/main/agent-flow/workspace-discussion-model'
import type { WorkspaceModelInput } from '../src/shared/agent-flow/workspace-discussion'

const digest = 'sha256:' + 'a'.repeat(64)
const input: WorkspaceModelInput = {
  protocol: 'workspace-v1',
  projectId: 'P',
  taskId: 'T',
  goal: '本幕的衣饰',
  message: '建议一个选项🌙',
  inputs: [],
  history: []
}
const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    await new Promise<void>((ok) => s.close(() => ok()))
  }
})
async function fixture(glm = false) {
  const bodies: string[] = []
  let status = 200
  const s = createServer(async (req, res) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of req) chunks.push(chunk)
    bodies.push(Buffer.concat(chunks).toString())
    res.writeHead(status, {
      'content-type': status === 200 ? 'text/event-stream' : 'application/json'
    })
    if (status !== 200) {
      res.end('{"error":{"message":"unavailable"}}')
      return
    }
    const emit = (delta: object, finish_reason: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'offline',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }]
      }) +
      '\n\n'
    res.end(
      emit({ role: 'assistant', content: '第一款纸风车；第二款月亮。' }, null) +
        emit({}, 'stop') +
        'data: [DONE]\n\n'
    )
  })
  await new Promise<void>((ok, err) => {
    s.once('error', err)
    s.listen(0, '127.0.0.1', ok)
  })
  servers.push(s)
  const endpoint = 'http://127.0.0.1:' + (s.address() as AddressInfo).port + '/v1'
  const transport = createCatalogScopedAgentChatTransport(
    {
      connectionId: 'fixture',
      baseURL: glm ? 'https://open.bigmodel.cn/api/paas/v4' : endpoint,
      modelId: glm ? 'glm-5.3-flash' : 'fixture'
    },
    (url, init) => {
      // The real production GLM serializer sees its bound endpoint. This test's only actual
      // network destination is the newly bound local capture server, never the provider.
      expect(String(url)).toBe(
        glm
          ? 'https://open.bigmodel.cn/api/paas/v4/chat/completions'
          : endpoint + '/chat/completions'
      )
      return fetch(endpoint + '/chat/completions', init)
    }
  )
  const model = new WorkspaceDiscussionModel(transport, { projectId: 'P', taskId: 'T' })
  return {
    model,
    bodies,
    fail: () => {
      status = 503
    }
  }
}
describe('workspace discussion at final serialized provider boundary', () => {
  it('measures without network and sends only the exact provider envelope at N−1/N/N+1', async () => {
    const f = await fixture(),
      signal = AbortSignal.timeout(10000)
    const p = await f.model.measure(input, signal)
    expect(f.bodies).toHaveLength(0)
    for (const max of [p.bytes + 1, p.bytes]) {
      await expect(
        f.model.send(input, { limit: max, wireDigest: p.digest, authorize: () => {} }, signal)
      ).resolves.toMatch(/月亮/)
    }
    expect(f.bodies.map((b) => Buffer.byteLength(b))).toEqual([p.bytes, p.bytes])
    await expect(
      f.model.send(input, { limit: p.bytes - 1, wireDigest: p.digest, authorize: () => {} }, signal)
    ).rejects.toMatchObject({ code: 'AGENT_CONTEXT_TOO_LARGE' })
    expect(f.bodies).toHaveLength(2)
    expect(JSON.parse(f.bodies[0]).tools).toBeUndefined()
    expect(f.bodies[0]).not.toContain('taskId')
  })
  it('charges the real GLM rewrite in the final UTF-8 envelope, not just the device draft', async () => {
    const f = await fixture(true),
      signal = AbortSignal.timeout(10000),
      wire = await f.model.measure(input, signal)
    expect(f.bodies).toHaveLength(0)
    const invoke = (limit: number) =>
      f.model.send(input, { limit, wireDigest: wire.digest, authorize: () => {} }, signal)
    await expect(invoke(wire.bytes - 1)).rejects.toMatchObject({ code: 'AGENT_CONTEXT_TOO_LARGE' })
    for (const cap of [wire.bytes, wire.bytes + 1])
      await expect(invoke(cap)).resolves.toMatch(/月亮/)
    expect(f.bodies).toHaveLength(2)
    for (const raw of f.bodies) {
      expect(Buffer.byteLength(raw, 'utf8')).toBe(wire.bytes)
      const body = JSON.parse(raw)
      expect(body).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'low' })
      delete body.thinking
      delete body.reasoning_effort
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(wire.bytes)
    }
  })
  it('compares preview and rechecks permission at the last fetch boundary, never retrying', async () => {
    const f = await fixture(),
      signal = AbortSignal.timeout(10000),
      p = await f.model.measure(input, signal)
    for (const [wireDigest, authorize] of [
      [digest, () => {}],
      [
        p.digest,
        () => {
          throw Error('revoked')
        }
      ]
    ] as const) {
      await expect(
        f.model.send(input, { limit: 8192, wireDigest, authorize }, signal)
      ).rejects.toBeTruthy()
    }
    expect(f.bodies).toHaveLength(0)
    f.fail()
    await expect(
      f.model.send(input, { limit: 8192, wireDigest: p.digest, authorize: () => {} }, signal)
    ).rejects.toBeTruthy()
    expect(f.bodies).toHaveLength(1)
  })
})
