import { protocol } from 'electron'
import { extname } from 'node:path'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { businessMediaAllowed } from '../security/license/business-ipc'
import { getMediaAbsPath } from '../store/media.repo'
import { getOrCreateThumb } from './thumb-cache'
import { mimeForExtension } from '../../shared/mime'

// media:// 协议：渲染进程加载本地媒体（stream 支持 <video> 播放）
export function declareMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'media',
      // <video> 需要的不只是 stream：标准/安全来源和 Fetch 支持让 Chromium 能建立
      // Range 请求、读取元数据并在预览浮层里播放本地 MP4/WebM。
      privileges: {
        standard: true,
        secure: true,
        stream: true,
        supportFetchAPI: true,
        corsEnabled: true
      }
    }
  ])
}

export function registerMediaProtocol(): void {
  protocol.handle('media', async (request) => {
    if (!businessMediaAllowed()) return new Response(null, { status: 403 })
    const url = new URL(request.url)
    // privileges.standard=true 时 Chromium 按标准 URL 解析 media:///a/b/c：
    // 首段路径会被当作主机名（host='a'，pathname='/b/c'）。因此 relPath 必须
    // 由 host + pathname 拼接还原，否则 `projects/` 前缀丢失，所有媒体 404 破图。
    // 约定：所有媒体相对路径都以字面量 `projects/` 开头（全小写，见 media.repo），
    // 它成为 host 时不会被 Chromium 的小写化破坏；plain 模式下 host 为空，拼接同样成立。
    const relPath = decodeURIComponent(`${url.host}${url.pathname}`).replace(/^\/+/, '')
    const abs = getMediaAbsPath(relPath)
    if (!abs) {
      return new Response(null, { status: 403 })
    }

    const ext = extname(abs).toLowerCase()
    const contentType = mimeForExtension(ext)

    // 可选 2x Retina 缩略图参数 ?w=128|680|1024（大画布 Tier 1+ 卡片渲染用，未命中或非栅格图自动回退原图）。
    const wParam = url.searchParams.get('w')
    if (wParam) {
      const requestedWidth = Number.parseInt(wParam, 10)
      const thumb = await getOrCreateThumb(abs, requestedWidth)
      if (thumb) {
        return new Response(new Uint8Array(thumb), {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(thumb.byteLength),
            'Cache-Control': 'public, max-age=31536000, immutable'
          }
        })
      }
    }

    // 异步 stat：避免在主进程事件循环同步阻塞（慢盘 / 网络盘会卡住整个主进程）。
    let fileSize: number
    try {
      fileSize = (await stat(abs)).size
    } catch {
      // 文件不存在或不可读：返回 404，不抛错（协议处理器抛错会被吞）
      return new Response(null, { status: 404 })
    }

    // 解析 Range 头（<video> 拖进度条时浏览器发送）
    const range = request.headers.get('range') ?? request.headers.get('Range')
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0
        let end = m[2] ? parseInt(m[2], 10) : fileSize - 1
        // 边界钳制：畸形 Range 不能产生错误的 Content-Range / Content-Length
        if (start < 0) start = 0
        if (end > fileSize - 1) end = fileSize - 1
        if (start >= fileSize) {
          // 起点越过文件尾：标准要求 416 + Content-Range: bytes */<size>
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` }
          })
        }
        if (end < start) end = start
        const chunkSize = end - start + 1
        const stream = createReadStream(abs, { start, end })
        return new Response(Readable.toWeb(stream) as ReadableStream, {
          status: 206,
          headers: {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(chunkSize),
            'Content-Type': contentType
          }
        })
      }
    }

    // 无 Range 或格式异常 → 返回完整文件
    const stream = createReadStream(abs)
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: {
        'Content-Length': String(fileSize),
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': 'null',
        'Accept-Ranges': 'bytes'
      }
    })
  })
}
