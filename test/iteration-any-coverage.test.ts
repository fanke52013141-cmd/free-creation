// 连线契约覆盖：循环当前项（iteration 非对称规则）与 any 口。
// 对应审计「剩余端口」里风险最高的两组：iteration 注入边与 processing 透传边。
// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { allNodeTypes, getNodeType } from '@renderer/nodes/registry'
import { portPairCompatible } from '@renderer/canvas/graph'

beforeAll(() => {
  registerAllNodeTypes()
})

describe('循环当前项注入与 any 口的契约覆盖', () => {
  it('iteration 只作为输出；47 条注入边的来源、端口与目标输入类型固定', () => {
    const targets = new Set<string>()
    let count = 0
    for (const fromSpec of allNodeTypes()) {
      for (const out of fromSpec.ports.out.filter((port) => port.type === 'iteration')) {
        for (const toSpec of allNodeTypes()) {
          for (const inp of toSpec.ports.in) {
            if (!portPairCompatible(out, inp)) continue
            count += 1
            expect(fromSpec.type).toBe('iterate')
            expect(out.id).toBe('out-item')
            targets.add(`${toSpec.type}.${inp.id}:${inp.type}`)
          }
        }
      }
    }
    // 48 - 导演台的分镜/参考图/机位 3 口 + 视频截取的音频口 + 时间线片段列表口 = 47。
    expect([...targets]).not.toContainEqual(expect.stringMatching(/^director\./))
    expect(targets).toContain('video-clip.in-video:video')
    expect(targets).toContain('video-clip.in-audio:audio')
    expect(targets).toContain('timeline.in-items:json')
    expect(targets.has('ai-process.in-images:image')).toBe(true)
    expect(count).toBe(47)
    const inputTypes = [...new Set([...targets].map((entry) => entry.split(':')[1]))].sort()
    expect(inputTypes).toEqual(['any', 'audio', 'file', 'image', 'json', 'video'])
    // 方向规则：iteration 不可能出现在输入端（历史 bug 就是把参数写反）。
    for (const spec of allNodeTypes()) {
      expect(spec.ports.in.some((port) => port.type === 'iteration')).toBe(false)
    }
  })

  it('any 口唯一：只有数据处理 in-value 接受任意类型（53 条可创建节点透传边）', () => {
    const anyInputs = allNodeTypes().flatMap((spec) =>
      spec.ports.in.filter((port) => port.type === 'any').map((port) => `${spec.type}.${port.id}`)
    )
    expect(anyInputs).toEqual(['processor.in-value'])
    const anyPort = getNodeType('processor')?.ports.in.find((port) => port.type === 'any')
    expect(anyPort).toBeTruthy()
    const sources = new Set<string>()
    for (const spec of allNodeTypes()) {
      for (const out of spec.ports.out) {
        if (portPairCompatible(out, anyPort!)) sources.add(`${spec.type}.${out.id}`)
      }
    }
    // 55 - 导演台的帧/预览视频/机位/项目 4 口 + 视频截取与分镜板的有序列表口 = 53。
    expect([...sources]).not.toContainEqual(expect.stringMatching(/^director\./))
    expect(sources).toContain('storyboard.out-items')
    expect(sources).toContain('video-clip.out-items')
    expect(sources).toContain('video-clip.out-video')
    expect(sources).toContain('video-clip.out-audio')
    expect(sources.size).toBe(53)
  })
})

