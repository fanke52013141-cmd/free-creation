import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')

const crop = read('src/renderer/src/nodes/specs/bodies/image-crop.tsx')
const imageGen = read('src/renderer/src/nodes/specs/bodies/image-gen.tsx')
const imageEdit = read('src/renderer/src/nodes/specs/bodies/image-edit.tsx')
const video = read('src/renderer/src/nodes/specs/bodies/video-transforms.tsx')
const styles = read('src/renderer/src/nodes/specs/bodies/node-workbench.css')
const imageCapabilities = read('src/shared/image-capabilities.ts')

describe('处理工作台交互', () => {
  it('裁剪预览填满可用区域，且指针和选区都映射回原图归一化坐标', () => {
    expect(crop).toContain('const cropPreviewMapping')
    expect(crop).toContain('cropPreviewMapping.offsetX')
    expect(crop).toContain('cropPreviewMapping.scaleX')
    expect(crop).not.toContain('height: `${containerSize.h}px`')
    expect(styles).toContain('.crop-inline-preview .crop-inline-canvas')
    expect(styles).toContain('width: 100%;')
    expect(styles).toContain('height: 100%;')
    expect(styles).toContain('overflow: hidden;')
  })

  it('生图画幅默认优先展示 16:9，随后排列其他常用比例', () => {
    const priority = imageCapabilities.indexOf('IMAGE_GENERATION_ASPECT_RATIOS')
    expect(priority).toBeGreaterThan(-1)
    expect(imageCapabilities.indexOf("'16:9'", priority)).toBeLessThan(
      imageCapabilities.indexOf("'9:16'", priority)
    )
    expect(imageCapabilities.indexOf("'9:16'", priority)).toBeLessThan(
      imageCapabilities.indexOf("'1:1'", priority)
    )
    expect(imageGen).toContain('function orderedImageRatios')
    expect(imageGen).toContain('IMAGE_GENERATION_ASPECT_RATIOS.includes')
    expect(imageGen).toContain('orderedRatios.map')
  })

  it('P 图提交后关闭工作台，视频工作台先保存配置再交给统一运行器', () => {
    expect(imageEdit).toContain('if (workbench) onRunSubmitted?.()')
    expect(imageEdit).toContain('onRunSubmitted={onClose}')
    expect(video).toContain('const submitAndRun')
    expect(video).toContain('commit()')
    expect(video).toContain('window.setTimeout(() =>')
    expect(video).toContain('void runNodeManually(')
    expect(video).toContain('guiWorkflowInputOptions')
    expect(video).toContain('onRunSubmitted={onClose}')
    expect(video).toContain("isFrame ? '开始抽帧' : isClip ? '截取视频'")
  })

  it('两个工作台均允许点击遮罩背景关闭', () => {
    // 2026-11-21 弹窗统一：遮罩关闭语义收敛到 ModalShell（closeOnOverlay 默认开启，
    // onPointerDown 拦截子控件冒泡但不 preventDefault，tab 点击不被吞）。
    expect(imageEdit).toContain('<ModalShell')
    expect(imageEdit).toContain('className="image-edit-workbench"')
    expect(imageEdit).toContain('onClose={onClose}')
    expect(video).toContain('<ModalShell')
    expect(video).toContain('className="video-operations-dialog"')
    expect(video).toContain('hideHeader')
    // Rendering the actual shell (including close guards) is covered by modal-shell-dismissal.test.tsx.
    for (const [source, name] of [
      [imageEdit, 'image-edit-workbench'],
      [video, 'video-operations-dialog']
    ]) {
      const props = [...source.matchAll(/<ModalShell\b[^>]*>/g)].find((tag) =>
        tag[0].includes('className="' + name + '"')
      )?.[0]
      expect(props).toContain('onClose={onClose}')
      expect(props).not.toContain('closeOnOverlay')
    }
  })
})
