import type { IncomingMessage, ClientRequest, RequestOptions } from 'node:http'
import type { get } from 'node:https'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  downloadRelayImage,
  relayIsPublicAddress,
  type RelayDownloadNet
} from '../src/main/gateway/relay-image-download'
const key = 'synthetic-private-provider-token'
const publicAddress = '93.184.216.34'
function fixture({
  status = 200,
  body = Buffer.from('fixture'),
  addresses = [publicAddress],
  headers = {}
}: {
  status?: number
  body?: Buffer
  addresses?: string[]
  headers?: Record<string, string>
} = {}) {
  const resolve = vi.fn(async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  )
  const req = vi.fn((options: RequestOptions, onResponse: (r: IncomingMessage) => void) => {
    const res = Object.assign(Readable.from([body]), {
      statusCode: status,
      headers: { 'content-type': 'image/png', ...headers }
    })
    queueMicrotask(() => onResponse(res as IncomingMessage))
    return new EventEmitter() as ClientRequest
  })
  const net: RelayDownloadNet = { resolve, get: req as unknown as typeof get }
  return { resolve, req, net }
}
describe('public relay artifact GET (no generation mock)', () => {
  it('pins to a numeric public address and authenticates the original TLS origin; no ambient headers', async () => {
    const { resolve, req, net } = fixture()
    const out = await downloadRelayImage(
      'https://cdn.example.test/i.png?sig=example',
      'mock-image-key',
      new AbortController().signal,
      net
    )
    expect(out.toString()).toBe('fixture')
    expect(resolve).toHaveBeenCalledExactlyOnceWith('cdn.example.test')
    expect(req.mock.calls[0][0]).toMatchObject({
      hostname: publicAddress,
      port: 443,
      agent: false,
      servername: 'cdn.example.test',
      rejectUnauthorized: true,
      path: '/i.png?sig=example',
      headers: { Host: 'cdn.example.test', Accept: 'image/png', 'Accept-Encoding': 'identity' }
    })
    expect(Object.keys(req.mock.calls[0][0].headers ?? {})).toHaveLength(3)
    expect(req.mock.calls[0][0]).not.toHaveProperty('lookup')
    expect(JSON.stringify(req.mock.calls[0][0])).not.toContain('mock-image-key')
  })
  it('refuses non-public addresses and mixed answers before any GET', async () => {
    const denied = [
      '10.1.2.3',
      '100.64.1.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.1.1',
      '192.168.1.1',
      '198.19.1.1',
      '168.63.129.16',
      '192.0.2.1',
      '239.1.1.1',
      '255.255.255.255',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
      '2001:db8::1',
      '2002::1',
      '3fff::2'
    ]
    expect(denied.every((ip) => !relayIsPublicAddress(ip))).toBe(true)
    expect(relayIsPublicAddress('2606:4700:4700::1111')).toBe(true)
    for (const addresses of [[], ['10.1.2.3'], [publicAddress, '::1']]) {
      const { net, req } = fixture({ addresses })
      await expect(
        downloadRelayImage(
          'https://assets.example.test/img',
          key,
          new AbortController().signal,
          net
        )
      ).rejects.toThrow('非公网')
      expect(req).not.toHaveBeenCalled()
    }
  })
  it('rejects unsafe syntax, auth, echoed key, nonstandard port and redirects without a second fetch', async () => {
    for (const u of [
      'http://example.com/x',
      'https://user:pwd@example.com/a',
      'https://example.com:444/x',
      'https://localhost/img',
      'https://2130706433/a',
      'https://[::ffff:127.0.0.1]/x',
      'https://example.com/x#frag',
      'https://example.com/' + key,
      'https://example.com/%73ynthetic-private-provider-token'
    ]) {
      const { net, req } = fixture()
      await expect(downloadRelayImage(u, key, new AbortController().signal, net)).rejects.toThrow(
        '图片下载失败'
      )
      expect(req).not.toHaveBeenCalled()
    }
    const { net, req } = fixture({
      status: 302,
      headers: { location: 'https://example.invalid/' + key }
    })
    const err = await downloadRelayImage(
      'https://img.example.test/x',
      key,
      new AbortController().signal,
      net
    ).catch((e) => String(e))
    expect(err).toContain('拒绝重定向')
    expect(err).not.toContain(key)
    expect(req).toHaveBeenCalledTimes(1)
  })
  it('caps declared length, checks stream length and rejects unexpected formats and encoding', async () => {
    for (const headers of [
      { 'content-length': '9999999999' },
      { 'content-length': '3' },
      { 'content-encoding': 'gzip' },
      { 'content-type': 'text/html' }
    ]) {
      const { net } = fixture({ headers: headers as Record<string, string> })
      await expect(
        downloadRelayImage('https://img.example.test/x', key, new AbortController().signal, net)
      ).rejects.toThrow('图片下载失败')
    }
  })
})
