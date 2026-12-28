import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const panelSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/NodeContractPanel.tsx'),
  'utf8'
)
const surfaceSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/assets/ui-surfaces.css'),
  'utf8'
)

describe('节点详情面板', () => {
  it('对话节点不再被排除，所有有 Spec 的节点都可查看真实输入输出', () => {
    const io = panelSource.indexOf("{activeTab === 'io' &&")
    expect(io).toBeGreaterThan(0)
    expect(panelSource.slice(0, io)).not.toContain("shape.props.nodeType === 'chat'")
    expect(panelSource.slice(io)).toMatch(/<ChatSkillAgentSettings[^>]+\/>\s*<\/section>\s*\)}\s*<PortRows/)
    expect(panelSource).toContain('const ports = getNodePorts(spec, shape)')
  })

  it('在输入输出页提供未连线测试，而不是把测试入口藏在运行页', () => {
    const ioStart = panelSource.indexOf("{activeTab === 'io' &&")
    const runStart = panelSource.indexOf("{activeTab === 'run' &&")
    expect(ioStart).toBeGreaterThan(-1)
    expect(runStart).toBeGreaterThan(ioStart)
    expect(panelSource.slice(ioStart, runStart)).toContain('<TestHarness')
    expect(panelSource.slice(runStart)).not.toContain('<TestHarness')
  })

  it('tab 固定为概览→输入输出→设置→运行，协作 tab 覆盖全部 Agent 系节点', () => {
    const overview = panelSource.indexOf("{ id: 'overview', label: '概览' }")
    const io = panelSource.indexOf("{ id: 'io', label: '输入输出' }")
    const settings = panelSource.indexOf("{ id: 'settings', label: '设置' }")
    const run = panelSource.indexOf("{ id: 'run', label: '运行' }")
    expect(overview).toBeGreaterThan(-1)
    expect(io).toBeGreaterThan(overview)
    expect(settings).toBeGreaterThan(io)
    expect(run).toBeGreaterThan(settings)
    expect(panelSource).toContain("new Set(['agent', 'ai-review', 'state-machine'])")
  })

  it('文本测试输入失焦后会回写文本节点，面板本身可延伸至画布底部滚动', () => {
    expect(panelSource).toContain('onTextInputCommit?.(port, type, event.target.value)')
    expect(panelSource).toContain("markUndoPoint(editor, 'contract-text-input')")
    expect(surfaceSource).toContain('bottom: 0')
    expect(surfaceSource).toContain('flex: 1 1 auto')
  })

  it('详情侧栏在点击面板外时关闭，而不会拦截侧栏内控件', () => {
    expect(panelSource).toContain('panelRef.current?.contains(event.target as Node)')
    expect(panelSource).toContain("window.addEventListener('pointerdown', onPointerDown, true)")
  })
})
