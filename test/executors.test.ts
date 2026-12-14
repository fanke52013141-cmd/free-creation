// 执行器纯函数测试（路线图 R2 / 契约规范 P3）
//
// 覆盖 json / processor / storyboard 三个不依赖 Electron/tldraw/window.api 的
// 纯函数执行器。它们是「节点执行器解耦（R1）」后最易覆盖运行时分支的部分：
// 缺失输入、错误类型、错误结构、固定值兜底、any 实际类型恢复等。
import { describe, it, expect } from 'vitest'
import { jsonExecutor } from '@renderer/engine/executors/json'
import { structuredExecutor } from '@renderer/engine/executors/structured'
import { processorExecutor } from '@renderer/engine/executors/processor'
import { storyboardExecutor } from '@renderer/engine/executors/storyboard'
import { directorExecutor } from '@renderer/engine/executors/director'
import { createDirectorProject } from '@renderer/nodes/director-data'
import type { NodeExecutionContext, NodeExecutionResult } from '@renderer/engine/executor-types'
import type { GatewayClient } from '@shared/engine/gateway-client'
import type { NodeValue } from '@renderer/nodes/nodeValues'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'

/** 构造测试用 NodeExecutionContext，记录 updateProps / updateResult 调用。
 *  返回一个 holder，其 props 与 result 字段在执行器写入后会被原地更新，
 *  避免 let 基本类型值拷贝导致测试拿不到更新。 */
function makeCtx(over: {
  nodeType?: string
  text?: string
  config?: string
  inputs?: NodeExecutionContext['inputs']
  meta?: Record<string, unknown>
}): {
  ctx: NodeExecutionContext
  props: Partial<NodeCardShape['props']>
  result: { value: string | null }
} {
  const props: Partial<NodeCardShape['props']> = {}
  const result = { value: null as string | null }
  const baseShape = {
    id: 'shape:1' as never,
    type: 'node-card' as const,
    x: 0,
    y: 0,
    rotation: 0,
    index: 'a1' as never,
    isLocked: false,
    props: {
      w: 340,
      h: 260,
      nodeType: over.nodeType ?? 'json',
      title: 'n',
      config: over.config ?? '',
      text: over.text ?? '',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle'
    },
    meta: over.meta ?? {}
  } as NodeCardShape

  const ctx: NodeExecutionContext = {
    node: {
      id: 'shape:1',
      type: over.nodeType ?? 'json',
      contractVersion: 1,
      title: 'n',
      x: 0,
      y: 0,
      w: 340,
      h: 260,
      ports: [],
      params: {},
      content: { kind: 'empty' },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    },
    shape: baseShape,
    inputs: over.inputs ?? new Map(),
    projectId: 'p1',
    providers: [],
    signal: { cancelled: false },
    gateway: {} as GatewayClient,
    updateProps: (patch) => Object.assign(props, patch),
    updateResult: (r) => {
      result.value = r
    }
  }
  return { ctx, props, result }
}

function packet(type: string, value: NodeValue): NodeExecutionContext['inputs'] {
  return new Map([
    [
      'in-json',
      [
        {
          type,
          value,
          source: { nodeId: 'u', portId: 'out-json', runId: 'r1' },
          createdAt: 0
        }
      ]
    ]
  ])
}

function textPacket(portId: string, text: string): NodeExecutionContext['inputs'] {
  return new Map([
    [
      portId,
      [
        {
          type: 'text',
          value: { kind: 'text', text },
          source: { nodeId: 'u', portId: 'out-text', runId: 'r1' },
          createdAt: 0
        }
      ]
    ]
  ])
}

describe('jsonExecutor · 运行时分支', () => {
  it('上游 JSON 输入 → 格式化写回并成功', () => {
    const inputs = packet('json', { kind: 'json', data: { b: 2 } })
    const { ctx, props } = makeCtx({ nodeType: 'json', inputs })
    const r = jsonExecutor(ctx)
    expect(r.status).toBe('done')
    expect(props.text).toBe(JSON.stringify({ b: 2 }, null, 2))
  })

  it('多个上游 JSON → 以数组形式保留', () => {
    const multi = new Map([
      [
        'in-json',
        [
          {
            type: 'json',
            value: { kind: 'json', data: 1 },
            source: { nodeId: 'u1', portId: 'o', runId: 'r' },
            createdAt: 0
          },
          {
            type: 'json',
            value: { kind: 'json', data: 2 },
            source: { nodeId: 'u2', portId: 'o', runId: 'r' },
            createdAt: 0
          }
        ]
      ]
    ])
    const { ctx, props } = makeCtx({ nodeType: 'json', inputs: multi })
    expect(jsonExecutor(ctx).status).toBe('done')
    expect(JSON.parse(props.text as string)).toEqual([1, 2])
  })

  it('无 JSON 时退回上游文本（可 JSON.parse）', () => {
    const { ctx, props } = makeCtx({
      nodeType: 'json',
      inputs: textPacket('in-text', '{"k":"v"}')
    })
    expect(jsonExecutor(ctx).status).toBe('done')
    expect(props.text).toBe(JSON.stringify({ k: 'v' }, null, 2))
  })

  it('无任何上游时用节点内置文本', () => {
    const { ctx, props } = makeCtx({ nodeType: 'json', text: '[1,2,3]' })
    expect(jsonExecutor(ctx).status).toBe('done')
    expect(JSON.parse(props.text as string)).toEqual([1, 2, 3])
  })

  it('文本无法解析为 JSON → failed（不把普通文本伪装成 JSON）', () => {
    const { ctx } = makeCtx({
      nodeType: 'json',
      inputs: textPacket('in-text', '不是 json')
    })
    const r = jsonExecutor(ctx)
    expect(r.status).toBe('failed')
    expect(r.reason).toContain('JSON')
  })

  it('数字字面量解析后与原文不一致（1e3 → 1000）→ failed，提示加引号保留（R-17）', () => {
    const { ctx } = makeCtx({
      nodeType: 'json',
      inputs: textPacket('in-text', '1e3')
    })
    const r = jsonExecutor(ctx)
    expect(r.status).toBe('failed')
    expect(r.reason).toContain('数字文本解析后会改写原文')
    expect(r.reason).not.toContain('1e3') // Failure advice stays useful without leaking input text.
    expect(r.reason).toContain('引号')
  })

  it('可精确往返的数字 / 布尔 / null 不受影响', () => {
    for (const text of ['12', '-3', '1.5', '0', 'true', 'null']) {
      const { ctx } = makeCtx({ nodeType: 'json', inputs: textPacket('in-text', text) })
      expect(jsonExecutor(ctx).status).toBe('done')
    }
  })
})

describe('structuredExecutor · 字段映射与 Schema 校验', () => {
  it('只使用 in-context 显式输入替换占位符，并把已验证结果写入运行态', () => {
    const inputs: NodeExecutionContext['inputs'] = new Map([
      [
        'in-context',
        [
          {
            type: 'json',
            value: { kind: 'json', data: { name: '主角' } },
            source: { nodeId: 'character', portId: 'out-json', runId: 'r1' },
            createdAt: 0
          }
        ]
      ]
    ])
    const template = JSON.stringify({
      id: 'scene-1',
      name: '雨巷',
      description: '{{input[0].name}} 穿过雨夜街头'
    })
    const { ctx, props, result } = makeCtx({
      nodeType: 'structured',
      config: JSON.stringify({ schema: { id: 'scene.definition', version: 1 } }),
      text: template,
      inputs
    })
    expect(structuredExecutor(ctx)).toEqual({ status: 'done' })
    expect(props.text).toBeUndefined()
    expect(ctx.shape.props.text).toBe(template)
    expect(JSON.parse(result.value ?? '{}')).toMatchObject({
      kind: 'structured-result',
      data: { description: '主角 穿过雨夜街头' }
    })
  })

  it('字段校验失败时不写出下游可用结果', () => {
    const { ctx, props } = makeCtx({
      nodeType: 'structured',
      config: JSON.stringify({ schema: { id: 'prompt.bundle', version: 1 } }),
      text: JSON.stringify({ prompt: '', seed: 'bad' })
    })
    expect(structuredExecutor(ctx)).toMatchObject({ status: 'failed' })
    expect(props.text).toBeUndefined()
  })

  it('占位符路径缺失 → failed 并列出缺失路径，不得静默假成功（R-15）', () => {
    const inputs: NodeExecutionContext['inputs'] = new Map([
      [
        'in-context',
        [
          {
            type: 'json',
            value: { kind: 'json', data: { name: '主角' } },
            source: { nodeId: 'character', portId: 'out-json', runId: 'r1' },
            createdAt: 0
          }
        ]
      ]
    ])
    const { ctx, result } = makeCtx({
      nodeType: 'structured',
      config: JSON.stringify({ schema: { id: 'json.any', version: 1 } }),
      text: JSON.stringify({
        whole: '{{input[0].missing}}',
        embedded: '前缀 {{input[1].name}} 后缀'
      }),
      inputs
    })
    const r = structuredExecutor(ctx)
    expect(r.status).toBe('failed')
    expect(r.reason).toContain('input[0].missing')
    expect(r.reason).toContain('input[1].name')
    // 失败路径不写运行结果，下游不得消费半成品。
    expect(result.value).toBeNull()
  })

  it('非占位符字段与命中占位符不受缺失检测影响', () => {
    const inputs: NodeExecutionContext['inputs'] = new Map([
      [
        'in-context',
        [
          {
            type: 'json',
            value: { kind: 'json', data: { name: '主角' } },
            source: { nodeId: 'character', portId: 'out-json', runId: 'r1' },
            createdAt: 0
          }
        ]
      ]
    ])
    const { ctx, result } = makeCtx({
      nodeType: 'structured',
      config: JSON.stringify({ schema: { id: 'json.any', version: 1 } }),
      text: JSON.stringify({ literal: '{{不是占位符}}', name: '{{input[0].name}}' }),
      inputs
    })
    expect(structuredExecutor(ctx).status).toBe('done')
    expect(JSON.parse(result.value ?? '{}').data).toEqual({
      literal: '{{不是占位符}}',
      name: '主角'
    })
  })
})

describe('processorExecutor · 固定值兜底与透传', () => {
  it('字段提取支持数组下标，空路径明确失败', () => {
    const picked = makeCtx({
      nodeType: 'processor',
      config: JSON.stringify({
        operation: 'pick',
        valueType: 'array',
        fallback: '[{"description":"书房"}]',
        path: '0.description'
      })
    })
    expect(processorExecutor(picked.ctx).status).toBe('done')
    expect(JSON.parse(picked.result.value as string)).toEqual({ kind: 'text', text: '书房' })
    const missing = makeCtx({
      nodeType: 'processor',
      config: JSON.stringify({ operation: 'pick', fallback: '{"description":"书房"}', path: '' })
    })
    expect(processorExecutor(missing.ctx)).toMatchObject({
      status: 'failed',
      reason: '请填写字段路径'
    })
  })
  it('有上游值时原样透传到 meta.nodeResult', () => {
    const inputs = new Map([
      [
        'in-value',
        [
          {
            type: 'json',
            value: { kind: 'json', data: { x: 1 } },
            source: { nodeId: 'u', portId: 'o', runId: 'r' },
            createdAt: 0
          }
        ]
      ]
    ])
    const { ctx, result } = makeCtx({
      nodeType: 'processor',
      inputs,
      config: JSON.stringify({ operation: 'pass' })
    })
    expect(processorExecutor(ctx).status).toBe('done')
    expect(result.value).not.toBeNull()
    const parsed = JSON.parse(result.value as string)
    expect(parsed.kind).toBe('json')
    expect(parsed.data).toEqual({ x: 1 })
    // 结果里不再写 variableName：端口固定为 out-value，名字不参与任何连线解析。
    expect(parsed.variableName).toBeUndefined()
  })

  it('处理节点支持提取字段和字符串模板', () => {
    const picked = makeCtx({
      nodeType: 'processor',
      config: JSON.stringify({ operation: 'pick', path: 'scene.name' }),
      inputs: new Map([
        [
          'in-value',
          [
            {
              value: { kind: 'json', data: { scene: { name: '雨巷' } } },
              source: { nodeId: 'source', portId: 'out-json', runId: 'r1' }
            }
          ]
        ]
      ])
    })
    processorExecutor(picked.ctx)
    expect(JSON.parse(picked.result.value as string)).toMatchObject({ kind: 'text', text: '雨巷' })

    const templated = makeCtx({
      nodeType: 'processor',
      config: JSON.stringify({ operation: 'template', template: '镜头：{{value}}' }),
      inputs: new Map([
        [
          'in-value',
          [
            {
              value: { kind: 'text', text: '主角回头' },
              source: { nodeId: 'source', portId: 'out-text', runId: 'r1' }
            }
          ]
        ]
      ])
    })
    processorExecutor(templated.ctx)
    expect(JSON.parse(templated.result.value as string)).toMatchObject({
      kind: 'text',
      text: '镜头：主角回头'
    })
  })

  it('无上游但有 string 类型固定值兜底', () => {
    const config = JSON.stringify({ operation: 'pass', valueType: 'string', fallback: '默认值' })
    const { ctx, result } = makeCtx({ nodeType: 'processor', config })
    expect(processorExecutor(ctx).status).toBe('done')
    expect(JSON.parse(result.value as string).kind).toBe('text')
    expect(JSON.parse(result.value as string).text).toBe('默认值')
  })

  it('无上游但有 JSON 固定值兜底（按 valueType 推断）', () => {
    const config = JSON.stringify({ operation: 'pass', valueType: 'object', fallback: '{"a":1}' })
    const { ctx, result } = makeCtx({ nodeType: 'processor', config })
    expect(processorExecutor(ctx).status).toBe('done')
    expect(JSON.parse(result.value as string).kind).toBe('json')
  })

  it('无上游也无固定值 → skipped', () => {
    const { ctx } = makeCtx({ nodeType: 'processor', text: '' })
    const r = processorExecutor(ctx)
    expect(r.status).toBe('skipped')
    expect(r.reason).toContain('固定值')
  })
})

describe('storyboardExecutor · 分镜解析分支', () => {
  const validShots = { kind: 'json', data: { shots: [{ id: 's1', scene: '街道' }] } }

  it('上游分镜 JSON → 标准化写回并成功', () => {
    const inputs = packet('json', validShots)
    const { ctx, props } = makeCtx({ nodeType: 'storyboard', inputs })
    expect(storyboardExecutor(ctx).status).toBe('done')
    const written = JSON.parse(props.text as string)
    expect(written.shots[0].scene).toBe('街道')
    expect(written.shots[0].id).toBe('s1')
  })

  it('无 JSON 但有可解析文本输入 → 成功', () => {
    const { ctx, props } = makeCtx({
      nodeType: 'storyboard',
      inputs: textPacket('in-text', JSON.stringify({ shots: [{ scene: '夜' }] }))
    })
    expect(storyboardExecutor(ctx).status).toBe('done')
    const written = JSON.parse(props.text as string)
    expect(written.shots[0].scene).toBe('夜')
    expect(typeof written.shots[0].id).toBe('string')
  })

  it('文本输入无法解析为分镜 → failed', () => {
    const { ctx } = makeCtx({
      nodeType: 'storyboard',
      inputs: textPacket('in-text', '不是 json')
    })
    const r = storyboardExecutor(ctx)
    expect(r.status).toBe('failed')
    expect(r.reason).toContain('分镜')
  })

  it('无上游时回退到节点内置存量', () => {
    const stored = JSON.stringify({ shots: [{ id: 's0', scene: '存量' }] })
    const { ctx, props } = makeCtx({ nodeType: 'storyboard', text: stored })
    expect(storyboardExecutor(ctx).status).toBe('done')
    expect(JSON.parse(props.text as string).shots[0].scene).toBe('存量')
  })

  it('无任何分镜来源 → skipped', () => {
    const { ctx } = makeCtx({ nodeType: 'storyboard', text: '' })
    const r = storyboardExecutor(ctx)
    expect(r.status).toBe('skipped')
  })
})

describe('directorExecutor · 手动发布门禁', () => {
  const camera = {
    x: 0,
    y: 1.6,
    z: 5,
    heading: 0,
    pitch: 0,
    focalLengthMm: 35,
    aspectRatio: '16:9',
    durationSec: 5,
    fps: 25
  }

  it('没有已发布的媒体资产时跳过，不伪装成工作流成功', () => {
    const { ctx } = makeCtx({
      nodeType: 'director',
      meta: {
        nodeResult: JSON.stringify({
          kind: 'director-publish',
          version: 1,
          publishedAt: 1,
          shotId: 'shot-1',
          camera
        })
      }
    })
    expect(directorExecutor(ctx)).toMatchObject({ status: 'skipped' })
  })

  it('有合法发布帧时允许工作流复用已发布输出', () => {
    const project = createDirectorProject()
    const shotId = project.activeShotId
    const { ctx } = makeCtx({
      nodeType: 'director',
      config: JSON.stringify(project),
      meta: {
        nodeResult: JSON.stringify({
          kind: 'director-publish',
          version: 1,
          publishedAt: 1,
          projectRevision: 1,
          shotId,
          camera,
          frame: { mediaId: 'asset-1', mediaPath: 'projects/p/frame.png', mime: 'image/png' }
        })
      }
    })
    expect(directorExecutor(ctx)).toEqual({ status: 'done' })
  })

  it('发布记录与当前导演工程修订不一致时必须跳过，并说明是「改过」而不是「没发布」', () => {
    const project = createDirectorProject()
    project.revision = 2
    const { ctx } = makeCtx({
      nodeType: 'director',
      config: JSON.stringify(project),
      meta: {
        nodeResult: JSON.stringify({
          kind: 'director-publish',
          version: 1,
          publishedAt: 1,
          projectRevision: 1,
          shotId: project.activeShotId,
          camera,
          frame: { mediaId: 'asset-1', mediaPath: 'projects/p/frame.png', mime: 'image/png' }
        })
      }
    })
    const result = directorExecutor(ctx)
    expect(result).toMatchObject({ status: 'skipped' })
    const reason = String((result as { reason?: string }).reason)
    expect(reason).toContain('上次发布之后工程又改过')
    expect(reason).not.toContain('尚未发布')
    // 没连任何输入时不该扯「同步连线输入」，否则原因里出现了用户没做过的动作。
    expect(reason).not.toContain('同步连线输入')
  })

  it('连了分镜但从未同步发布时，原因点名连线而不是让用户以为读不到', () => {
    const project = createDirectorProject()
    const { ctx } = makeCtx({
      nodeType: 'director',
      config: JSON.stringify(project),
      inputs: new Map([
        [
          'in-storyboard',
          [
            {
              type: 'json',
              value: { kind: 'json', data: { shots: [] } },
              source: { nodeId: 'u', portId: 'out-shots', runId: 'r1' },
              createdAt: 0
            }
          ]
        ]
      ])
    })
    const result = directorExecutor(ctx)
    const reason = String((result as { reason?: string }).reason)
    expect(result.status).toBe('skipped')
    expect(reason).toContain('尚未发布过输出')
    expect(reason).toContain('已连接 分镜')
    expect(reason).toContain('同步连线输入')
  })
})

describe('执行器返回类型完整性', () => {
  it('所有执行器返回的对象 status 限于 done/skipped/failed', () => {
    const results: NodeExecutionResult[] = []
    results.push(jsonExecutor(makeCtx({ nodeType: 'json', text: '{}' }).ctx))
    results.push(processorExecutor(makeCtx({ nodeType: 'processor', text: '' }).ctx))
    results.push(storyboardExecutor(makeCtx({ nodeType: 'storyboard', text: '' }).ctx))
    results.push(directorExecutor(makeCtx({ nodeType: 'director', text: '' }).ctx))
    for (const r of results) {
      expect(['done', 'skipped', 'failed']).toContain(r.status)
    }
  })
})
