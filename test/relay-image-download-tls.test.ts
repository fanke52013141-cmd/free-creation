// Exercises real TLS and stream bytes against a local fixture: NEVER opens a connection
// to the public IP. Only the test socket destination/trust anchor are substituted.
// No providers, account, globally disabled verification, secret or static key fixture.
import { describe, expect, it } from 'vitest'
import { createServer, get as httpsGet } from 'node:https'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { IncomingHttpHeaders, IncomingMessage, RequestOptions } from 'node:http'
import { downloadRelayImage, type RelayDownloadNet } from '../src/main/gateway/relay-image-download'

const canCreateCertificate = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0
describe('isolated native HTTPS transport', () => {
  it.skipIf(!canCreateCertificate)(
    'streams a fixture through real certificate verification and rejects a mismatched origin',
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'fc-relay-tls-'))
      const certPath = join(tmp, 'cert.pem'),
        keyPath = join(tmp, 'key.pem')
      try {
        execFileSync(
          'openssl',
          [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-nodes',
            '-days',
            '1',
            '-subj',
            '/CN=asset.example.test',
            '-addext',
            'subjectAltName=DNS:asset.example.test',
            '-keyout',
            keyPath,
            '-out',
            certPath
          ],
          { stdio: 'ignore' }
        )
        const ca = readFileSync(certPath),
          seen: IncomingHttpHeaders[] = []
        const server = createServer({ key: readFileSync(keyPath), cert: ca }, (req, res) => {
          seen.push(req.headers)
          res.writeHead(200, { 'content-type': 'image/png' })
          res.write('local-')
          res.end('bytes')
        })
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', resolve)
        })
        try {
          const port = (server.address() as { port: number }).port
          const net: RelayDownloadNet = {
            resolve: async () => [{ address: '93.184.216.34', family: 4 }],
            get: ((opts: RequestOptions, cb: (response: IncomingMessage) => void) => {
              expect(opts.hostname).toBe('93.184.216.34')
              // Substitute socket address to local test server after validating production transport options.
              return httpsGet({ ...opts, hostname: '127.0.0.1', port, ca }, cb)
            }) as typeof httpsGet
          }
          const signal = new AbortController().signal
          await expect(
            downloadRelayImage(
              'https://asset.example.test/a',
              'fixture-provider-token',
              signal,
              net
            )
          ).resolves.toEqual(Buffer.from('local-bytes'))
          const error = await downloadRelayImage(
            'https://wrong.example.test/a',
            'fixture-provider-token',
            signal,
            net
          ).catch((e) => String(e))
          expect(error).toContain('证书')
          expect(seen).toHaveLength(1)
          expect(seen[0].host).toBe('asset.example.test')
          expect(seen[0]).not.toHaveProperty('authorization')
          expect(seen[0]).not.toHaveProperty('cookie')
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()))
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    }
  )
})
