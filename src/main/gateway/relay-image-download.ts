// Only used for the text-image relay's result URL. The authenticated POST and
// the credential-free GET deliberately do not share a fetcher, session or pool.
import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import { addAbortListener } from 'node:events'
import { GatewayError } from './gateway-error'
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024

const deniedV4 = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['168.63.129.16', 32]
] as const)
  deniedV4.addSubnet(address, prefix, 'ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const deniedV6 = new BlockList()
for (const [network, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20]
] as const)
  deniedV6.addSubnet(network, bits, 'ipv6')
export function relayIsPublicAddress(address: string): boolean {
  if (address.includes('%')) return false
  const family = isIP(address)
  return family === 4
    ? !deniedV4.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !deniedV6.check(address, 'ipv6')
}
const fail = (reason: string): GatewayError => new GatewayError('INVALID_IMAGE', '图片下载失败：' + reason)
export function parsePublicArtifactUrl(raw: string, apiKey: string): URL {
  if (
    raw.length > 16_384 ||
    !/^https:\/\/[^/?#]+/i.test(raw) ||
    /[\s\\]/.test(raw) ||
    raw.split('://')[1]?.split(/[/#?]/)[0]?.includes('@') ||
    raw.includes('#')
  )
    throw fail('非安全 HTTPS 地址')
  // Never forward the generation key, even if the service echoed it encoded.
  let value = raw
  for (let i = 0; i <= 3; i++) {
    if (value.includes(apiKey)) throw fail('地址包含私密信息')
    if (!/%[0-9a-f]{2}/i.test(value)) break
    try {
      const decoded = decodeURIComponent(value)
      if (decoded === value) break
      value = decoded
    } catch {
      throw fail('地址编码无效')
    }
    if (i === 3) throw fail('地址编码过深')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw fail('地址无效')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !url.hostname)
    throw fail('仅支持标准 HTTPS 端口')
  return url
}
export interface RelayDownloadNet {
  resolve: (host: string) => Promise<readonly { address: string; family: number }[]>
  get: typeof get
}
const nativeNet: RelayDownloadNet = {
  resolve: (host) => lookup(host, { all: true, verbatim: true }),
  get
}
async function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let dispose: ReturnType<typeof addAbortListener> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        dispose = addAbortListener(signal, () => reject(fail('下载已取消或超时')))
      })
    ])
  } finally {
    dispose?.[Symbol.dispose]()
  }
}
export async function downloadRelayImage(
  raw: string,
  apiKey: string,
  signal: AbortSignal,
  net = nativeNet,
  acceptedMediaTypes: readonly string[] = ['image/png']
): Promise<Buffer> {
  try {
    const url = parsePublicArtifactUrl(raw, apiKey)
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    if (
      !isIP(hostname) &&
      (!hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|onion)\.?$/i.test(hostname))
    )
      throw fail('非公网主机')
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)])
    deadline.throwIfAborted()
    const addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await withAbort(net.resolve(hostname), deadline)
    if (
      !addresses.length ||
      !addresses.every((a) => isIP(a.address) === a.family && relayIsPublicAddress(a.address))
    )
      throw fail('非公网地址')
    // Direct numeric connect: TLS still authenticates the original hostname via
    // SNI and certificate check. No second DNS lookup, pooled socket or proxy.
    const address = addresses.find((a) => a.family === 4) ?? addresses[0]
    return await new Promise<Buffer>((resolve, reject) => {
      const req = net.get(
        {
          protocol: 'https:',
          hostname: address.address,
          family: address.family,
          port: 443,
          agent: false,
          path: url.pathname + url.search,
          rejectUnauthorized: true,
          servername: isIP(hostname) ? '' : hostname,
          checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert),
          signal: deadline,
          headers: { Host: url.host, Accept: acceptedMediaTypes.join(', '), 'Accept-Encoding': 'identity' }
        },
        (res) => {
          const invalid = (why: string): void => {
            res.destroy()
            reject(fail(why))
          }
          if (res.statusCode !== 200)
            return invalid(
              res.statusCode && res.statusCode >= 300 && res.statusCode < 400
                ? '拒绝重定向'
                : '服务未返回图片'
            )
          const type = String(res.headers['content-type'] ?? '')
            .split(';')[0]
            .trim()
            .toLowerCase()
          if (type && !acceptedMediaTypes.includes(type) && type !== 'application/octet-stream')
            return invalid(acceptedMediaTypes.length === 1 ? '不是 PNG' : '不是受支持的成品图片')
          if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')
            return invalid('不接受压缩传输')
          const header = res.headers['content-length']
          if (header && (!/^\d+$/.test(header) || Number(header) > MAX_ARTIFACT_BYTES))
            return invalid('响应大小无效')
          const chunks: Buffer[] = []
          let bytes = 0
          res.on('data', (chunk: Buffer) => {
            bytes += chunk.length
            if (bytes > MAX_ARTIFACT_BYTES) return invalid('图片过大')
            chunks.push(chunk)
          })
          res.on('aborted', () => reject(fail('下载中断')))
          res.on('error', () => reject(fail('下载中断')))
          res.on('end', () => {
            if (!bytes || (header && bytes !== Number(header))) reject(fail('响应不完整'))
            else resolve(Buffer.concat(chunks, bytes))
          })
        }
      )
      req.on('error', () => reject(fail('连接或证书校验失败')))
    })
  } catch (error) {
    if (error instanceof GatewayError) throw error
    throw fail('获取失败')
  }
}
