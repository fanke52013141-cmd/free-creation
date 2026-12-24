import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const canvasPage = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/pages/CanvasPage.tsx'),
  'utf8'
)
const canvasEditor = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/CanvasEditor.tsx'),
  'utf8'
)

describe('canvas theme', () => {
  it('keeps the canvas on dark mode and removes the theme-switch control', () => {
    expect(canvasPage).toContain('className="canvas-page canvas-theme-dark"')
    expect(canvasPage).not.toContain('onThemeChange')
    expect(canvasEditor).toContain('canvas-theme-dark')
    expect(canvasEditor).toContain("editor.user.updateUserPreferences({ colorScheme: 'dark' })")
    expect(canvasEditor).not.toContain('切换为浅色画布')
    expect(canvasEditor).not.toContain("const next = canvasTheme === 'dark' ? 'light' : 'dark'")
  })

  it('does not ship light-theme overrides in any renderer stylesheet', () => {
    const renderer = resolve(process.cwd(), 'src/renderer')
    const files = readdirSync(renderer, { recursive: true, encoding: 'utf8' }).filter((file) =>
      file.endsWith('.css')
    )
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const css = readFileSync(resolve(renderer, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      const lightOverride = css.match(
        /\.canvas-theme-light\b|prefers-color-scheme\s*:\s*light\b/i
      )?.[0]
      expect(lightOverride, file).toBeUndefined()
    }
  })
})
