import { afterEach, describe, expect, it } from 'vitest'
import {
  CUSTOM_HTTP_PROTOCOL,
  parseCustomHttpDeclaration,
  type CustomHttpDeclaration
} from '../src/shared/custom-http'
import {
  executeCustomHttpImage,
  setCustomHttpTransportForTest,
  type CustomHttpTransport,
  type CustomHttpTransportRequest,
  type CustomHttpTransportResponse
} from '../src/main/gateway/custom-http'
import { GatewayError } from '../src/main/gateway/gateway-error'
import { CustomHttpValidationAdapter } from '../src/main/model-host/custom-http-validation-adapter'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg==',
  'base64'
)
const SECRET = 'sk-custom-secret-771234'
const BASE = 'https://api.example.com'

const syncDeclaration = parseCustomHttpDeclaration({
  protocol: CUSTOM_HTTP_PROTOCOL,
  mode: 'sync',
  auth: { type: 'bearer' },
  request: {
    method: 'POST',
    path: '/v1/images/generations',
    headers: { 'X-Tenant': 'team-a' },
    body: { model: '{{model}}', prompt: '{{prompt}}', size: '{{size}}' }
  },
  response: { image: { path: 'data[0].url', encoding: 'auto' } }
})

const asyncDeclaration = parseCustomHttpDeclaration({
  protocol: CUSTOM_HTTP_PROTOCOL,
  mode: 'async',
  auth: { type: 'header', name: 'X-API-Key' },
  request: {
    method: 'POST',
    path: '/draw',
    body: { prompt: 'paint: {{prompt}}', size: '{{size}}', aspect_ratio: '{{aspectRatio}}' }
  },
  response: { taskId: 'task.id' },
  poll: {
    path: '/draw/{{taskId}}',
    intervalMs: 250,
    timeoutMs: 30_000,
    status: { path: 'state', done: ['done'], failed: ['failed'] },
    image: { path: 'result.images[0]', encoding: 'base64' }
  }
})

function jsonResponse(value: unknown, status = 200): CustomHttpTransportResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(value))
  }
}

function pngResponse(): CustomHttpTransportResponse {
  return { status: 200, headers: { 'content-type': 'image/png' }, body: PNG }
}

function fakeTransport(
  handler: (input: CustomHttpTransportRequest) => CustomHttpTransportResponse | Promise<CustomHttpTransportResponse>
): { transport: CustomHttpTransport; requests: CustomHttpTransportRequest[] } {
  const requests: CustomHttpTransportRequest[] = []
  return {
    requests,
    transport: {
      request: async (input) => {
        requests.push(input)
        return handler(input)
      }
    }
  }
}

async function expectGatewayError(promise: Promise<unknown>, code: string): Promise<GatewayError> {
  try {
    await promise
    throw new Error('expected gateway failure')
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError)
    expect((error as GatewayError).code).toBe(code)
    return error as GatewayError
  }
}

afterEach(() => setCustomHttpTransportForTest(undefined))

describe('custom-http@1 runtime protocol', () => {
  it('sync URL response: renders fixed JSON, authenticates once, downloads without forwarding credentials', async () => {
    const { transport, requests } = fakeTransport((input) => {
      if (input.url === `${BASE}/v1/images/generations`) {
        return jsonResponse({ data: [{ url: 'https://cdn.example.com/out.png?sig=public-signed' }] })
      }
      if (input.url === 'https://cdn.example.com/out.png?sig=public-signed') return pngResponse()
      throw new Error('unexpected url')
    })
    setCustomHttpTransportForTest(transport)
    const events: string[] = []
    const result = await executeCustomHttpImage({
      declaration: syncDeclaration,
      baseUrl: BASE,
      apiKey: SECRET,
      modelId: 'paint-v2',
      prompt: 'a quiet lake',
      size: '1024x1024',
      aspectRatio: '1:1',
      hooks: {
        reserve: () => events.push('reserve'),
        accepted: () => events.push('accepted'),
        rejected: () => events.push('rejected'),
        onDownloadStarted: () => events.push('download-start'),
        onDownloadCompleted: (bytes, mime) => events.push(`download-done:${bytes}:${mime}`)
      }
    })
    expect(requests).toHaveLength(2)
    const submit = requests[0]!
    expect(submit.url).toBe(`${BASE}/v1/images/generations`)
    expect(submit.method).toBe('POST')
    expect(submit.headers.Authorization).toBe(`Bearer ${SECRET}`)
    expect(submit.headers['X-Tenant']).toBe('team-a')
    expect(submit.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(submit.body!.toString('utf8'))).toEqual({
      model: 'paint-v2',
      prompt: 'a quiet lake',
      size: '1024x1024'
    })
    const download = requests[1]!
    expect(download.method).toBe('GET')
    expect(download.headers).toEqual({ Accept: 'image/*' })
    expect(JSON.stringify(download.headers)).not.toContain(SECRET)
    expect(result.buf.equals(PNG)).toBe(true)
    expect(result.mime).toBe('image/png')
    expect(result.source).toBe('url')
    expect(result.remoteTaskId).toBeUndefined()
    expect(events).toEqual(['reserve', 'download-start', `download-done:${PNG.length}:image/png`])
  })

  it('sync base64 response: decodes without any extra network request', async () => {
    const { transport, requests } = fakeTransport(() =>
      jsonResponse({ data: [{ b64_json: PNG.toString('base64') }] })
    )
    setCustomHttpTransportForTest(transport)
    const events: string[] = []
    const base64Declaration = parseCustomHttpDeclaration({
      protocol: CUSTOM_HTTP_PROTOCOL,
      mode: 'sync',
      auth: { type: 'bearer' },
      request: syncDeclaration.request,
      response: { image: { path: 'data[0].b64_json', encoding: 'auto' } }
    })
    const result = await executeCustomHttpImage({
      declaration: base64Declaration,
      baseUrl: BASE,
      apiKey: SECRET,
      modelId: 'paint-v2',
      prompt: 'cat',
      hooks: { reserve: () => events.push('reserve'), rejected: () => events.push('rejected') }
    })
    expect(requests).toHaveLength(1)
    expect(result.buf.equals(PNG)).toBe(true)
    expect(result.source).toBe('base64')
    expect(events).toEqual(['reserve'])
  })

  it('definite sync rejection releases the reservation; 5xx keeps outcome unknown', async () => {
    setCustomHttpTransportForTest(
      fakeTransport(() => jsonResponse({ error: { message: `bad key ${SECRET}` } }, 401)).transport
    )
    const rejected401: string[] = []
    const error401 = await expectGatewayError(
      executeCustomHttpImage({
        declaration: syncDeclaration,
        baseUrl: BASE,
        apiKey: SECRET,
        modelId: 'paint-v2',
        prompt: 'cat',
        hooks: { rejected: () => rejected401.push('rejected') }
      }),
      'CUSTOM_HTTP_AUTH_FAILED'
    )
    expect(rejected401).toEqual(['rejected'])
    expect(error401.message).not.toContain(SECRET)
    expect(error401.message).toContain('HTTP 401')

    setCustomHttpTransportForTest(fakeTransport(() => jsonResponse({ error: 'overloaded' }, 503)).transport)
    const rejected503: string[] = []
    await expectGatewayError(
      executeCustomHttpImage({
        declaration: syncDeclaration,
        baseUrl: BASE,
        apiKey: SECRET,
        modelId: 'paint-v2',
        prompt: 'cat',
        hooks: { rejected: () => rejected503.push('rejected') }
      }),
      'CUSTOM_HTTP_UPSTREAM_ERROR'
    )
    expect(rejected503).toEqual([])
  })

  it('rejects missing or invalid image payloads and private/credential-bearing download URLs', async () => {
    setCustomHttpTransportForTest(fakeTransport(() => jsonResponse({ data: [{}] })).transport)
    await expectGatewayError(
      executeCustomHttpImage({
        declaration: syncDeclaration,
        baseUrl: BASE,
        apiKey: SECRET,
        modelId: 'paint-v2',
        prompt: 'cat'
      }),
      'CUSTOM_HTTP_INVALID_RESPONSE'
    )

    for (const badUrl of [
      `https://cdn.example.com/out.png?key=${SECRET}`,
      'https://127.0.0.1/out.png',
      'http://cdn.example.com/out.png',
      'https://user:pass@cdn.example.com/out.png'
    ]) {
      const { transport, requests } = fakeTransport((input) => {
        if (input.url.includes('/v1/images/generations')) return jsonResponse({ data: [{ url: badUrl }] })
        throw new Error('must not download unsafe URL')
      })
      setCustomHttpTransportForTest(transport)
      const error = await expectGatewayError(
        executeCustomHttpImage({
          declaration: syncDeclaration,
          baseUrl: BASE,
          apiKey: SECRET,
          modelId: 'paint-v2',
          prompt: 'cat'
        }),
        badUrl.startsWith('https://127.') ? 'CUSTOM_HTTP_PRIVATE_ADDRESS' : 'CUSTOM_HTTP_INVALID_RESPONSE'
      )
      expect(error.message).not.toContain(SECRET)
      expect(requests).toHaveLength(1)
    }
  })

  it('async flow: submits once, records task id, polls with auth and returns the image', async () => {
    let polls = 0
    const { transport, requests } = fakeTransport((input) => {
      if (input.method === 'POST') return jsonResponse({ task: { id: 'task_done_1' } })
      polls += 1
      if (polls === 1) return jsonResponse({ state: 'running' })
      return jsonResponse({ state: 'done', result: { images: [PNG.toString('base64')] } })
    })
    setCustomHttpTransportForTest(transport)
    const events: string[] = []
    const result = await executeCustomHttpImage({
      declaration: asyncDeclaration,
      baseUrl: BASE,
      apiKey: SECRET,
      modelId: 'paint-v2',
      prompt: 'dog',
      size: '1024x1024',
      aspectRatio: '16:9',
      hooks: {
        reserve: () => events.push('reserve'),
        accepted: (taskId) => events.push(`accepted:${taskId}`),
        rejected: () => events.push('rejected'),
        onTaskAccepted: (taskId) => events.push(`notify:${taskId}`)
      }
    })
    expect(events).toEqual(['reserve', 'accepted:task_done_1', 'notify:task_done_1'])
    expect(requests[0]!.method).toBe('POST')
    expect(requests[0]!.headers['X-API-Key']).toBe(SECRET)
    expect(requests[0]!.headers.Authorization).toBeUndefined()
    expect(JSON.parse(requests[0]!.body!.toString('utf8'))).toEqual({
      prompt: 'paint: dog',
      size: '1024x1024',
      aspect_ratio: '16:9'
    })
    const poll = requests[1]!
    expect(poll.method).toBe('GET')
    expect(poll.url).toBe(`${BASE}/draw/task_done_1`)
    expect(poll.headers['X-API-Key']).toBe(SECRET)
    expect(poll.headers['Content-Type']).toBeUndefined()
    expect(poll.body).toBeUndefined()
    expect(requests.filter((item) => item.method === 'POST')).toHaveLength(1)
    expect(result.remoteTaskId).toBe('task_done_1')
    expect(result.source).toBe('base64')
    expect(result.buf.equals(PNG)).toBe(true)
  })

  it('async original task id: polls the existing task and never submits again', async () => {
    const { transport, requests } = fakeTransport((input) =>
      input.method === 'GET'
        ? jsonResponse({ state: 'done', result: { images: [`data:image/png;base64,${PNG.toString('base64')}`] } })
        : (() => { throw new Error('must not resubmit') })()
    )
    setCustomHttpTransportForTest(transport)
    const events: string[] = []
    const result = await executeCustomHttpImage({
      declaration: asyncDeclaration,
      baseUrl: BASE,
      apiKey: SECRET,
      modelId: 'paint-v2',
      prompt: 'dog',
      originalTaskId: 'task_original_9',
      hooks: {
        reserve: () => events.push('reserve'),
        accepted: () => events.push('accepted'),
        rejected: () => events.push('rejected')
      }
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.method).toBe('GET')
    expect(requests[0]!.url).toBe(`${BASE}/draw/task_original_9`)
    expect(events).toEqual([])
    expect(result.remoteTaskId).toBe('task_original_9')
  })

  it('async failed status releases reservation; polling timeout keeps the accepted receipt for original-task resume', async () => {
    const failedTransport = fakeTransport((input) =>
      input.method === 'POST'
        ? jsonResponse({ task: { id: 'task_fail_1' } })
        : jsonResponse({ state: 'failed' })
    )
    setCustomHttpTransportForTest(failedTransport.transport)
    const failedEvents: string[] = []
    await expectGatewayError(
      executeCustomHttpImage({
        declaration: asyncDeclaration,
        baseUrl: BASE,
        apiKey: SECRET,
        modelId: 'paint-v2',
        prompt: 'dog',
        hooks: {
          reserve: () => failedEvents.push('reserve'),
          accepted: () => failedEvents.push('accepted'),
          rejected: () => failedEvents.push('rejected')
        }
      }),
      'CUSTOM_HTTP_TASK_FAILED'
    )
    expect(failedEvents).toEqual(['reserve', 'accepted', 'rejected'])

    const slowTransport = fakeTransport((input) =>
      input.method === 'POST' ? jsonResponse({ task: { id: 'task_slow_1' } }) : jsonResponse({ state: 'running' })
    )
    setCustomHttpTransportForTest(slowTransport.transport)
    const slowEvents: string[] = []
    await expectGatewayError(
      executeCustomHttpImage({
        declaration: asyncDeclaration,
        baseUrl: BASE,
        apiKey: SECRET,
        modelId: 'paint-v2',
        prompt: 'dog',
        timeoutCapMs: 200,
        hooks: {
          reserve: () => slowEvents.push('reserve'),
          accepted: () => slowEvents.push('accepted'),
          rejected: () => slowEvents.push('rejected')
        }
      }),
      'CUSTOM_HTTP_TIMEOUT'
    )
    expect(slowEvents).toEqual(['reserve', 'accepted'])
    expect(slowTransport.requests.filter((item) => item.method === 'POST')).toHaveLength(1)
  })
})

describe('custom-http validation adapter', () => {
  const connection = {
    id: 'conn-1',
    name: 'custom',
    protocol: 'custom-http',
    baseUrl: BASE,
    headers: {},
    auth: { type: 'api-key' },
    enabled: true,
    metadata: { customHttp: syncDeclaration }
  } as never
  const imageModel = {
    id: 'def-1',
    connectionId: 'conn-1',
    modelId: 'paint-v2',
    name: 'paint-v2',
    capabilities: [
      { operation: 'image.generate', asynchronous: false, streaming: false, acceptedAssetKinds: [], producedAssetKinds: [], controls: {} }
    ]
  } as never

  it('runs the exact production mapping and returns verified without persisting media', async () => {
    const { transport, requests } = fakeTransport((input) =>
      input.url.includes('/v1/images/generations')
        ? jsonResponse({ data: [{ url: 'https://cdn.example.com/probe.png' }] })
        : pngResponse()
    )
    setCustomHttpTransportForTest(transport)
    const adapter = new CustomHttpValidationAdapter()
    const before: string[] = []
    const finding = await adapter.validate({
      connection,
      model: imageModel,
      target: { connectionId: 'conn-1', modelDefinitionId: 'def-1', modelId: 'paint-v2', operation: 'image.generate' },
      operation: 'image.generate',
      secret: SECRET,
      beforeSubmit: async () => { before.push('before') }
    } as never)
    expect(finding.status).toBe('verified')
    expect(before).toEqual(['before'])
    expect(requests).toHaveLength(2)
    expect(JSON.parse(requests[0]!.body!.toString('utf8')).prompt).toContain('blue dot')
    expect(finding.message).not.toContain(SECRET)
  })

  it('records an accepted async task id and rejects unsupported capabilities', async () => {
    const asyncConnection = {
      ...(connection as Record<string, unknown>),
      metadata: { customHttp: asyncDeclaration }
    } as never
    const asyncModel = {
      ...(imageModel as Record<string, unknown>),
      capabilities: [
        { operation: 'image.generate', asynchronous: true, streaming: false, acceptedAssetKinds: [], producedAssetKinds: [], controls: {} }
      ]
    } as never
    const accepted: string[] = []
    const { transport } = fakeTransport((input) =>
      input.method === 'POST'
        ? jsonResponse({ task: { id: 'task_validate_7' } })
        : jsonResponse({ state: 'done', result: { images: [PNG.toString('base64')] } })
    )
    setCustomHttpTransportForTest(transport)
    const adapter = new CustomHttpValidationAdapter()
    const finding = await adapter.validate({
      connection: asyncConnection,
      model: asyncModel,
      target: { connectionId: 'conn-1', modelDefinitionId: 'def-1', modelId: 'paint-v2', operation: 'image.generate' },
      operation: 'image.generate',
      secret: SECRET,
      recordAccepted: (taskId: string) => accepted.push(taskId)
    } as never)
    expect(finding.status).toBe('verified')
    expect(accepted).toEqual(['task_validate_7'])

    const editModel = {
      ...(imageModel as Record<string, unknown>),
      capabilities: [
        { operation: 'image.generate', asynchronous: false, streaming: false, acceptedAssetKinds: ['image'], producedAssetKinds: [], controls: {} }
      ]
    } as never
    const unsupported = await adapter.validate({
      connection,
      model: editModel,
      target: { connectionId: 'conn-1', modelDefinitionId: 'def-1', modelId: 'paint-v2', operation: 'image.generate' },
      operation: 'image.generate',
      secret: SECRET
    } as never)
    expect(unsupported.status).toBe('unsupported')
    expect(unsupported.message).toContain('UNSUPPORTED_PROTOCOL_FEATURE')
  })

  it('does not leak the secret in failed validation messages', async () => {
    setCustomHttpTransportForTest(fakeTransport(() => jsonResponse({ error: { message: `invalid ${SECRET}` } }, 401)).transport)
    const adapter = new CustomHttpValidationAdapter()
    const finding = await adapter.validate({
      connection,
      model: imageModel,
      target: { connectionId: 'conn-1', modelDefinitionId: 'def-1', modelId: 'paint-v2', operation: 'image.generate' },
      operation: 'image.generate',
      secret: SECRET
    } as never)
    expect(finding.status).toBe('failed')
    expect(finding.message).not.toContain(SECRET)
  })
})

// Compile-time guard: both declaration modes share the public runtime entry.
void (null as unknown as CustomHttpDeclaration)
