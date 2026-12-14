import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const socketState = vi.hoisted(() => ({
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  timeoutMs: 0,
  written: '',
  handlers: new Map<string, (arg?: unknown) => void>(),
  destroy: vi.fn()
}))

vi.mock('node:net', () => ({
  createConnection: () => ({
    setTimeout: (ms: number, onTimeout: () => void) => {
      socketState.timeoutMs = ms
      if (vi.isFakeTimers()) socketState.timer = setTimeout(onTimeout, ms)
    },
    on: (event: string, handler: (arg?: unknown) => void) => {
      socketState.handlers.set(event, handler)
    },
    write: (payload: string) => { socketState.written = payload },
    destroy: () => {
      clearTimeout(socketState.timer)
      socketState.destroy()
    }
  })
}))

import { callLocalOperation } from '../src/local-agent/client'

let directory = ''
beforeEach(() => {
  socketState.timeoutMs = 0
  socketState.written = ''
  socketState.handlers.clear()
  socketState.destroy.mockClear()
  directory = mkdtempSync(join(tmpdir(), 'canvas-composite-socket-'))
  mkdirSync(join(directory, 'agent-access'), { recursive: true })
  writeFileSync(join(directory, 'agent-access', 'connection.json'), JSON.stringify({
    apiVersion: 1,
    instanceId: randomUUID(),
    dataStoreId: randomUUID(),
    token: 'a'.repeat(64),
    endpoint: 'isolated-test-socket',
    appVersion: 'test',
    pid: 1
  }), { mode: 0o600 })
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

describe('composite.execute.wait socket 超时', () => {
  it('使用请求的 timeoutMs+30s，不走 15s 默认超时', async () => {
    const pending = callLocalOperation('composite.execute.wait', {
      input: { runId: 'run-1', timeoutMs: 200_000 }
    }, directory)
    expect(socketState.timeoutMs).toBe(230_000)

    socketState.handlers.get('connect')?.()
    const request = JSON.parse(socketState.written).request
    socketState.handlers.get('data')?.(Buffer.from(JSON.stringify({
      apiVersion: 1,
      requestId: request.requestId,
      operationId: 'composite.execute.wait',
      traceId: 'trace',
      status: 'completed',
      data: { runId: 'run-1', status: 'running' }
    }) + '\n'))
    await expect(pending).resolves.toMatchObject({
      status: 'completed',
      data: { status: 'running' }
    })
  })
})

it('A-16: the encoded client request stays alive while approval and execution share one budget', async () => {
  vi.useFakeTimers()
  try {
    const pending = callLocalOperation(
      'flowAgent.run',
      {
        input: { projectId: 'p', nodeId: 'shape:agent', action: 'start' }
      },
      directory
    )
    expect(socketState.timeoutMs).toBe(3_930_000)
    socketState.handlers.get('connect')?.()
    const request = JSON.parse(socketState.written).request
    for (const elapsed of [329_000, 2_000, 300_000]) {
      vi.advanceTimersByTime(elapsed)
      expect(socketState.destroy).not.toHaveBeenCalled()
    }
    socketState.handlers.get('data')?.(
      Buffer.from(
        JSON.stringify({
          apiVersion: 1,
          requestId: request.requestId,
          operationId: 'flowAgent.run',
          traceId: 'trace',
          status: 'completed',
          data: { task: { taskId: 't', state: 'completed' } }
        }) + '\n'
      )
    )
    await expect(pending).resolves.toMatchObject({ status: 'completed' })
  } finally {
    vi.useRealTimers()
  }
})

it('A-13: the client retains a server-provided task ID on an unknown outcome', async () => {
  const pending = callLocalOperation(
    'node.execute',
    {
      input: { projectId: 'p', expectedGraphVersion: 1, nodeIds: ['shape:a'] }
    },
    directory
  )
  socketState.handlers.get('connect')?.()
  const request = JSON.parse(socketState.written).request
  socketState.handlers.get('data')?.(
    Buffer.from(
      JSON.stringify({
        apiVersion: 1,
        requestId: request.requestId,
        operationId: 'node.execute',
        traceId: 'trace',
        status: 'unknown',
        error: { code: 'OUTCOME_UNKNOWN', phase: 'reconcile', retryable: false, taskId: 'run-1' }
      }) + '\n'
    )
  )
  await expect(pending).resolves.toMatchObject({ status: 'unknown', error: { taskId: 'run-1' } })
})
