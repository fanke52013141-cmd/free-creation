// 节点流编辑页外壳契约：真·全屏、纯黑顶栏和右下角的三个编辑动作。
// 背景：2026-11-11 起编辑页是铺满窗口的全屏页；11-21「弹窗统一」把它并进了 XL 弹窗档
//（96vw×92vh、圆角、统一标题栏），覆盖掉了 11-11「全屏编辑」与 11-16「纯黑顶栏」两条裁决。
// 源码级门禁：防再次被并回弹窗壳；「确实铺满窗口」由 scripts/acceptance/nf-user-walkthrough.cjs 真机断言。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const editorSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/composite/CompositeCanvasEditor.tsx'),
  'utf8'
)
const editorCssSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/composite/composite-editor.css'),
  'utf8'
)
const shellSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/components/ModalShell.tsx'),
  'utf8'
)
const shellCssSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/assets/modal-shell.css'),
  'utf8'
)
const walkthroughSource = readFileSync(
  resolve(process.cwd(), 'scripts/acceptance/nf-user-walkthrough.cjs'),
  'utf8'
)

describe('节点流编辑页外壳：真·全屏 + 纯黑顶栏', () => {
  it('编辑页走统一壳的全屏档，铺满窗口，而不是 XL 弹窗', () => {
    expect(editorSource).toContain('size="fullscreen"')
    expect(editorSource).not.toContain('size="xl"')
    expect(shellSource).toContain("'s' | 'm' | 'l' | 'xl' | 'fullscreen'")
    expect(shellCssSource).toMatch(
      /\.modal-shell\[data-size='fullscreen'\] \{\s*width: 100vw;\s*height: 100vh;\s*max-width: none;\s*max-height: none;/
    )
  })

  it('全屏档不保留遮罩与模糊（遮罩被完全盖住，留着只会白耗性能）', () => {
    expect(shellSource).toContain("'modal-shell-overlay modal-shell-overlay--fullscreen'")
    expect(shellCssSource).toMatch(
      /\.modal-shell-overlay--fullscreen \{[^}]*padding: 0;[^}]*backdrop-filter: none;/
    )
  })

  it('自有纯黑顶栏，不显示统一标题栏与右上角 X', () => {
    expect(editorSource).toContain('hideHeader')
    expect(editorSource).toContain('<header className="composite-canvas-topbar">')
    expect(editorSource).toContain('id="composite-canvas-title"')
    // 11-16 用户裁决：整条顶栏纯黑，与窗口右上角按钮同色——样式必须还在。
    expect(editorCssSource).toMatch(/\.composite-canvas-topbar \{[^}]*用户裁决 2026-11-16/)
  })

  it('历史版本、保存和取消在右下角，保存面板区分草稿和发布', () => {
    const topbar = editorSource.slice(editorSource.indexOf('<header className="composite-canvas-topbar">'), editorSource.indexOf('</header>'))
    const actionsStart = editorSource.indexOf('<div className="nf-action-bar"')
    const actions = editorSource.slice(actionsStart, editorSource.indexOf('</div>', actionsStart))
    expect(topbar).not.toContain('<button')
    expect(actions.match(/<button\b/g)).toHaveLength(3)
    for (const label of ['历史版本', '保存', '取消']) expect(actions).toContain(label)
    expect(editorSource).toContain('>保存草稿</button>')
    expect(editorSource).toContain('发布新版本')
    expect(editorCssSource).toMatch(/\.nf-action-bar \{[^}]*position: absolute;[^}]*right: 16px;[^}]*bottom: 14px;/)
  })

  it('真机走查断言「确实铺满窗口」与自有顶栏（再被并回弹窗壳会直接失败）', () => {
    expect(walkthroughSource).toContain('EDITOR_NOT_FULLSCREEN')
    expect(walkthroughSource).toContain('EDITOR_TOPBAR_MISSING')
    expect(walkthroughSource).toContain("page.locator('#composite-canvas-title')")
  })
})
