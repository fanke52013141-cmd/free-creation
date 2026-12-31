import { describe, expect, it } from 'vitest'
import {
  CUSTOM_HTTP_PROTOCOL,
  CustomHttpDeclarationSchema,
  customHttpConfigIssues,
  customHttpDeclarationSummary,
  customHttpHeadersIssue,
  customHttpLiteralUrlIssue,
  parseCustomHttpDeclaration,
  readJsonPath,
  renderCustomHttpBody,
  renderCustomHttpPollPath
} from '../src/shared/custom-http'
import {
  CustomHttpCurlError,
  importCustomHttpCurl,
  importedCurlForAccess
} from '../src/shared/custom-http-curl'
import { CUSTOM_HTTP_OUTPUTS } from '../src/shared/agent-access/ops/custom-http'
import { runCustomHttpOperation } from '../src/main/agent-access/custom-http-ops'

const syncDeclaration = {
  protocol: CUSTOM_HTTP_PROTOCOL,
  mode: 'sync',
  auth: { type: 'bearer' },
  request: {
    method: 'POST',
    path: '/v1/images/generations',
    body: { model: '{{model}}', prompt: '{{prompt}}', size: '{{size}}', n: 1 }
  },
  response: { image: { path: 'data[0].url', encoding: 'auto' } }
}

const asyncDeclaration = {
  protocol: CUSTOM_HTTP_PROTOCOL,
  mode: 'async',
  auth: { type: 'header', name: 'X-API-Key' },
  request: {
    method: 'POST',
    path: '/draw',
    body: { prompt: 'draw {{prompt}}', size: '{{size}}' }
  },
  response: { taskId: 'task.id' },
  poll: {
    path: '/draw/{{taskId}}',
    intervalMs: 250,
    timeoutMs: 30_000,
    status: { path: 'state', done: ['done'], failed: ['failed'] },
    image: { path: 'result.images[0]', encoding: 'base64' }
  }
}

describe('custom-http@1 declaration', () => {
  it('accepts synchronous and asynchronous text-to-image mappings and applies safe defaults', () => {
    const sync = parseCustomHttpDeclaration(syncDeclaration)
    expect(sync.mode).toBe('sync')
    if (sync.mode === 'sync') expect(sync.requestTimeoutMs).toBe(120_000)
    const asyncParsed = parseCustomHttpDeclaration(asyncDeclaration)
    expect(asyncParsed.mode).toBe('async')
    if (asyncParsed.mode === 'async') {
      expect(asyncParsed.poll.intervalMs).toBe(250)
      expect(asyncParsed.poll.image.encoding).toBe('base64')
    }
    const summary = customHttpDeclarationSummary(asyncParsed)
    expect(summary).toMatchObject({
      protocol: 'custom-http@1',
      mode: 'async',
      auth: 'header:X-API-Key',
      requestPath: '/draw',
      responseImagePath: 'result.images[0]'
    })
    expect(JSON.stringify(summary)).not.toContain('draw {{prompt}}')
  })

  it('rejects unknown placeholders, JavaScript-like templates and missing prompt mapping', () => {
    for (const body of [
      { prompt: '{{prompt}}', key: '{{process.env.SECRET}}' },
      { prompt: '{{constructor.constructor("return 1")()}}' },
      { prompt: 'literal only' }
    ]) {
      const issues = customHttpConfigIssues({
        ...syncDeclaration,
        request: { ...syncDeclaration.request, body }
      })
      expect(issues.length).toBeGreaterThan(0)
      expect(issues[0]!.code).toBe('UNSUPPORTED_PROTOCOL_FEATURE')
    }
  })

  it('rejects multipart, script, expression, signing and WebSocket features with a stable code', () => {
    for (const extra of [
      { signing: { script: 'hmac' } },
      { request: { ...syncDeclaration.request, multipart: true } },
      { websocket: true },
      { expression: 'prompt.length > 10' },
      { request: { ...syncDeclaration.request, headers: { 'Content-Type': 'multipart/form-data' } } }
    ]) {
      const issues = customHttpConfigIssues({ ...syncDeclaration, ...extra })
      expect(issues[0]?.code).toBe('UNSUPPORTED_PROTOCOL_FEATURE')
    }
  })

  it('rejects duplicate terminal statuses, unsupported paths and protocol versions', () => {
    expect(
      customHttpConfigIssues({
        ...asyncDeclaration,
        poll: { ...asyncDeclaration.poll, status: { path: 'state', done: ['done'], failed: ['done'] } }
      }).some((issue) => issue.code === 'INVALID_CUSTOM_HTTP_CONFIG')
    ).toBe(true)
    expect(
      customHttpConfigIssues({ ...syncDeclaration, request: { ...syncDeclaration.request, path: 'https://evil.test/x' } }).length
    ).toBeGreaterThan(0)
    expect(customHttpConfigIssues({ ...syncDeclaration, protocol: 'custom-http@2' }).length).toBeGreaterThan(0)
  })

  it('renders only registered placeholders and reads structured response paths', () => {
    const rendered = renderCustomHttpBody(syncDeclaration.request.body, {
      prompt: '一只猫',
      model: 'img-v1',
      size: '1024x1024',
      aspectRatio: '1:1'
    })
    expect(rendered).toEqual({ model: 'img-v1', prompt: '一只猫', size: '1024x1024', n: 1 })
    expect(renderCustomHttpBody('{{unknown}}-{{prompt}}', { prompt: 'x' })).toBe('{{unknown}}-x')
    expect(renderCustomHttpPollPath('/tasks/{{taskId}}/result', 'a/b c')).toBe('/tasks/a%2Fb%20c/result')
    expect(readJsonPath({ data: [{ url: 'https://cdn.test/x.png' }] }, 'data[0].url')).toBe('https://cdn.test/x.png')
    expect(readJsonPath({ 'error-code': { value: 3 } }, 'error-code.value')).toBe(3)
    expect(readJsonPath({ data: [] }, 'data[0].url')).toBeUndefined()
  })

  it('blocks literal local, private, metadata and insecure base URLs offline', () => {
    for (const bad of [
      'http://api.example.com',
      'https://localhost',
      'https://127.0.0.1',
      'https://10.0.0.8',
      'https://172.16.0.1',
      'https://192.168.1.1',
      'https://169.254.169.254',
      'https://[::1]',
      'https://metadata.google.internal',
      'https://user:pass@api.example.com'
    ]) {
      expect(customHttpLiteralUrlIssue(bad), bad).toBeTruthy()
    }
    expect(customHttpLiteralUrlIssue('https://api.example.com')).toBeNull()
    expect(customHttpLiteralUrlIssue('https://fc-api.example.com')).toBeNull()
  })

  it('rejects connection headers that would override auth or transport-managed headers', () => {
    const declaration = parseCustomHttpDeclaration(asyncDeclaration)
    expect(customHttpHeadersIssue({ Authorization: 'Bearer x' }, declaration)).toBeTruthy()
    expect(customHttpHeadersIssue({ 'X-API-Key': 'x' }, declaration)).toBeTruthy()
    expect(customHttpHeadersIssue({ Host: 'evil' }, declaration)).toBeTruthy()
    expect(customHttpHeadersIssue({ 'X-Tenant': 'ok' }, declaration)).toBeNull()
  })
})

describe('cURL importer', () => {
  const secret = 'sk-local-secret-123456'

  it('strips bearer credentials and secret-looking body fields while building a valid draft', () => {
    const curl = `curl 'https://api.vendor.test/v1/draw?api_key=query-secret&mode=fast' \\
      -H 'Authorization: Bearer ${secret}' \\
      -H 'Content-Type: application/json' \\
      -H 'Accept: application/json' \\
      -H 'X-Tenant: team-a' \\
      --data-raw '{"model":"paint-2","prompt":"a quiet lake","size":"1024x1024","api_key":"body-secret","options":{"token":"nested-secret"}}'`
    const imported = importCustomHttpCurl(curl)
    expect(imported.baseUrl).toBe('https://api.vendor.test')
    expect(imported.declaration.protocol).toBe('custom-http@1')
    expect(imported.declaration.mode).toBe('sync')
    expect(imported.declaration.auth).toEqual({ type: 'bearer' })
    expect(imported.secret).toBe(secret)
    expect(imported.secretDetected).toBe(true)
    expect(imported.declaration.request.path).toBe('/v1/draw?mode=fast')
    expect(imported.declaration.request.body).toEqual({
      model: '{{model}}',
      prompt: '{{prompt}}',
      size: '{{size}}',
      options: {}
    })
    const requestHeaders = imported.declaration.request.headers ?? {}
    expect(requestHeaders['Accept']).toBe('application/json')
    expect(requestHeaders['X-Tenant']).toBe('team-a')
    expect(JSON.stringify(imported.declaration)).not.toContain(secret)
    expect(JSON.stringify(imported.declaration)).not.toContain('query-secret')
    expect(JSON.stringify(imported.declaration)).not.toContain('body-secret')
    expect(JSON.stringify(imported.declaration)).not.toContain('nested-secret')
    expect(imported.strippedSecretHeaders).toEqual(
      expect.arrayContaining(['query:api_key', 'Authorization', 'api_key', 'token'])
    )
    expect(customHttpConfigIssues(imported.declaration)).toEqual([])
    expect(JSON.stringify(importedCurlForAccess(imported))).not.toContain(secret)
    expect('secret' in importedCurlForAccess(imported)).toBe(false)
  })

  it('supports a named API-key header and never echoes its value', () => {
    const imported = importCustomHttpCurl(
      `curl -X POST https://api.vendor.test/draw -H 'X-API-Key: ${secret}' -H 'Cookie: a=b' -d '{"prompt":"cat"}'`
    )
    expect(imported.declaration.auth).toEqual({ type: 'header', name: 'X-API-Key' })
    expect(imported.authHeaderName).toBe('X-API-Key')
    expect(imported.declaration.request.body).toEqual({ prompt: '{{prompt}}' })
    expect(JSON.stringify(imported.declaration)).not.toContain(secret)
    expect(imported.strippedSecretHeaders).toContain('Cookie')
    expect(imported.warnings.some((w) => w.includes('{{model}}'))).toBe(true)
  })

  it('rejects unsupported protocol features without executing shell syntax', () => {
    const cases: Array<[string, string]> = [
      [`curl -X POST https://api.vendor.test/draw -F 'image=@a.png' -F 'prompt=x'`, 'UNSUPPORTED_PROTOCOL_FEATURE'],
      [`curl -X POST https://api.vendor.test/draw -H 'Content-Type: multipart/form-data' -d '{}'`, 'UNSUPPORTED_PROTOCOL_FEATURE'],
      [`curl -X POST wss://api.vendor.test/draw -d '{"prompt":"x"}'`, 'UNSUPPORTED_PROTOCOL_FEATURE'],
      [`curl -X POST https://api.vendor.test/draw -H 'X-Signature: abc' -d '{"prompt":"x"}'`, 'UNSUPPORTED_PROTOCOL_FEATURE'],
      [`curl -X POST https://api.vendor.test/draw -d '{"prompt":"x"}' -H "Authorization: Bearer $(cat ~/.key)"`, 'UNSUPPORTED_PROTOCOL_FEATURE'],
      [`curl -X POST https://api.vendor.test/draw -d 'prompt=x&model=y'`, 'INVALID_CURL'],
      [`curl -X GET https://api.vendor.test/draw`, 'UNSUPPORTED_PROTOCOL_FEATURE'],
      [`curl -X POST http://api.vendor.test/draw -d '{"prompt":"x"}'`, 'UNSUPPORTED_PROTOCOL_FEATURE']
    ]
    for (const [curl, code] of cases) {
      try {
        importCustomHttpCurl(curl)
        throw new Error('expected importer failure')
      } catch (error) {
        expect(error, curl).toBeInstanceOf(CustomHttpCurlError)
        expect((error as CustomHttpCurlError).code, curl).toBe(code)
      }
    }
  })
})

describe('offline external operations', () => {
  it('validates a declaration without echoing request body or secrets', () => {
    const input = {
      declaration: {
        ...syncDeclaration,
        request: { ...syncDeclaration.request, body: { prompt: '{{prompt}}', model: '{{model}}', note: 'private-body-marker' } }
      }
    }
    const result = runCustomHttpOperation('model.customHttp.validateConfig', input) as Record<string, unknown>
    expect(result).toMatchObject({
      valid: true,
      protocol: 'custom-http@1',
      mode: 'sync',
      auth: 'bearer',
      requestPath: '/v1/images/generations',
      responseImagePath: 'data[0].url',
      issues: []
    })
    expect(JSON.stringify(result)).not.toContain('private-body-marker')
    expect(CUSTOM_HTTP_OUTPUTS['model.customHttp.validateConfig'].safeParse(result).success).toBe(true)
  })

  it('returns structured issues for invalid declarations', () => {
    const result = runCustomHttpOperation('model.customHttp.validateConfig', {
      declaration: { ...syncDeclaration, script: 'fetch("x")' }
    }) as { valid: boolean; issues: Array<{ code: string }> }
    expect(result.valid).toBe(false)
    expect(result.issues[0]!.code).toBe('UNSUPPORTED_PROTOCOL_FEATURE')
    expect(CUSTOM_HTTP_OUTPUTS['model.customHttp.validateConfig'].safeParse(result).success).toBe(true)
  })

  it('imports cURL for external agents with the secret fully removed', () => {
    const secret = 'sk-agent-secret-987654'
    const result = runCustomHttpOperation('model.customHttp.importCurl', {
      curl: `curl -X POST https://api.vendor.test/draw -H 'Authorization: Bearer ${secret}' -H 'Content-Type: application/json' -d '{"prompt":"hello","model":"m1"}'`
    }) as Record<string, unknown>
    expect(result.secretDetected).toBe(true)
    expect(JSON.stringify(result)).not.toContain(secret)
    expect('secret' in result).toBe(false)
    expect(CUSTOM_HTTP_OUTPUTS['model.customHttp.importCurl'].safeParse(result).success).toBe(true)
  })

  it('maps importer errors to stable desktop error codes', () => {
    expect(() =>
      runCustomHttpOperation('model.customHttp.importCurl', {
        curl: `curl -X POST https://api.vendor.test/draw -F 'file=@a.png'`
      })
    ).toThrow(/UNSUPPORTED_PROTOCOL_FEATURE/)
    try {
      runCustomHttpOperation('model.customHttp.importCurl', { curl: 'curl -X POST https://api.vendor.test/draw -d not-json' })
    } catch (error) {
      expect((error as { code?: string }).code).toBe('INVALID_CURL')
    }
  })
})
