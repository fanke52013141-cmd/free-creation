// 主页顶栏「重载界面」工具（2026-11-21 用户裁决：只要重载，不做重启；
// 2026-11-30 用户裁决：打包版同样显示，本地单用户工具不再区分开发会话）。
// 源码级门禁：preload 门控、保存冲刷、开发会话健康探测、失败诚实提示、诊断事件缺一不可。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const pageSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/pages/ProjectListPage.tsx'),
  'utf8'
)
const cssSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/pages/project-list-page.css'),
  'utf8'
)

describe('主页工具「重载界面」', () => {
  it('在 Electron 会话显示（含打包版）；浏览器验收页没有 preload 时不渲染', () => {
    // 2026-11-30：不再按 import.meta.env.DEV 门控，只看 preload 是否存在。
    expect(pageSource).toContain('const devReloadAvailable = Boolean(window.api)')
    expect(pageSource).not.toContain('import.meta.env.DEV && Boolean(window.api)')
    // 2026-11-28 用户裁决：按钮固定放「新建项目」左侧，纯图标样式与左侧 Agent 按钮一致。
    expect(pageSource.indexOf('project-home-dev-reload')).toBeLessThan(
      pageSource.indexOf('project-home-button-primary')
    )
    expect(pageSource).toContain('project-home-tool-btn project-home-dev-reload')
    expect(pageSource).toContain("aria-label={devReloading ? '重载中…' : '重载界面'}")
  })

  it('重载前冲刷保存协调器，防止未落盘内容丢失', () => {
    expect(pageSource).toContain('useSaveCoordinator.getState().flush()')
  })

  it('先探测开发服务健康：不可达时诚实提示而不是白屏刷新', () => {
    expect(pageSource).toContain(".fetch(window.location.href, { method: 'HEAD'")
    expect(pageSource).toContain('开发服务不可达')
    expect(pageSource).toContain('开发会话已结束，请重新运行 npm run dev 后再试')
  })

  it('重载前冲刷缓冲中的诊断事件（带超时上限，不因 transport 死亡而卡住）', () => {
    expect(pageSource).toContain("event: 'dev.renderer_reload'")
    expect(pageSource).toContain('await Promise.race([')
    expect(pageSource).toContain('drainDiagnosticsEvents()')
    expect(pageSource).toContain("window.setTimeout(() => resolve('timeout'), 1500)")
    expect(pageSource).toContain('window.location.reload()')
  })

  it('样式复用顶栏纯图标工具按钮，与左侧 Agent 按钮一致', () => {
    expect(cssSource).toContain('.project-home-dev-reload:disabled')
    expect(cssSource).not.toContain('.project-home-dev-tools')
  })
})
