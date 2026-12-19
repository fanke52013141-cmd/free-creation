import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const indexHtml = readFileSync(resolve(process.cwd(), 'src/renderer/index.html'), 'utf8')

describe('渲染进程 CSP', () => {
  it('模型请求不从渲染进程直连网络，代码 Worker 只允许本地 blob 来源', () => {
    const policy = indexHtml.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1]
    expect(policy).toBeTruthy()
    const directives = (policy ?? '').split(';').map((directive) => directive.trim().split(/\s+/))
    const sources = (name: string): string[] => {
      const declarations = directives.filter(([key]) => key === name)
      expect(declarations).toHaveLength(1)
      return declarations[0].slice(1).sort()
    }
    expect(sources('worker-src')).toEqual(["'self'", 'blob:'].sort())
    expect(sources('script-src')).toEqual(["'self'", 'blob:', "'unsafe-eval'"].sort())
    // Local object/media references and the loopback dev server only. Never allow a remote model origin.
    expect(sources('connect-src')).toEqual(["'self'", 'media:', 'data:', 'blob:', 'ws://localhost:*', 'ws://127.0.0.1:*'].sort())
  })
})
