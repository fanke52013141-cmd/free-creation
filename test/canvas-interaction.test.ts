import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const canvasEditorSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/CanvasEditor.tsx'),
  'utf8'
)
const dataEdgeLayerSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/DataEdgeLayer.tsx'),
  'utf8'
) + readFileSync(resolve(process.cwd(), 'src/renderer/src/canvas/data-edge-projection.ts'), 'utf8')
const edgeSurfaceSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/assets/ui-surfaces.css'),
  'utf8'
)
const imageSplitBodySource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/nodes/specs/bodies/image-split.tsx'),
  'utf8'
)
const imageGenBodySource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/nodes/specs/bodies/image-gen.tsx'),
  'utf8'
)
const nodeBodiesSharedSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/nodes/specs/bodies/shared.tsx'),
  'utf8'
)
const portCompatibilitySource = readFileSync(
  resolve(process.cwd(), 'src/shared/port-compatibility.ts'),
  'utf8'
)
const nodeCardViewSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/NodeCardView.tsx'),
  'utf8'
)
const groupOutlineSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/GroupOutlineLayer.tsx'),
  'utf8'
)
const graphSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/canvas/graph.ts'), 'utf8')
const canvasSidePanelSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/CanvasSidePanel.tsx'),
  'utf8'
)
const nodeCreateOptionsSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/canvas/node-create-options.ts'),
  'utf8'
)
const canvasSurfaceSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/src/assets/app.css'),
  'utf8'
)

describe('画布创建节点交互', () => {
  it('只允许右键打开新建节点菜单，双击绝不承担创建职责', () => {
    expect(canvasEditorSource).toContain('onContextMenu={handleContextMenu}')
    expect(canvasEditorSource).not.toContain('双击空白画布弹节点菜单')
    expect(canvasEditorSource).toContain("new CustomEvent('canvas:edit-text-node')")
  })

  it('画布只保留工作流节点、真实数据连线和分组，默认绘制形状会被清理', () => {
    expect(canvasEditorSource).toContain('function isWorkflowCanvasShape')
    expect(canvasEditorSource).toContain('function removeUnsupportedCanvasShapes')
    expect(canvasEditorSource).toContain("editor.setCurrentTool('select')")
    expect(canvasEditorSource).toContain("registerAfterCreateHandler('shape'")
  })

  it('节点拖近时只通过统一契约校验自动连接，不绕过端口规则', () => {
    expect(canvasEditorSource).toContain('tryAutoConnectNearby')
    expect(canvasEditorSource).toContain('已按兼容端口自动连接两个节点')
  })

  it('双节点框选后，连线可在目标附近吸附，缩放不会改变屏幕吸附范围', () => {
    expect(canvasEditorSource).toContain('selected.length === 2')
    expect(canvasEditorSource).toContain('56 / zoom')
    expect(canvasEditorSource).toContain('已吸附连接到已选节点')
  })

  it('批量删除节点时优先删除节点及关联连线，不要求先执行一次删线', () => {
    expect(canvasEditorSource).toContain(".filter((shape) => shape.type === 'node-card' || shape.type === 'group')")
    expect(canvasEditorSource).toContain("getBindingsFromShape(shape.id, 'arrow')")
    expect(canvasEditorSource).toContain('editor.run(() => editor.deleteShapes([...selected, ...linkedArrows]))')
  })

  it('媒体导入与调色板建节点共用避让网格，反复导入不再堆叠', () => {
    expect(canvasEditorSource).toContain(
      'const placement = findNodePlacement(editor, point, spec.defaultSize)'
    )
  })

  it('画布挂载前的建节点请求必须排队补建，不得静默丢弃', () => {
    expect(canvasEditorSource).toContain('pendingCreationRef.current.push')
    expect(canvasEditorSource).toContain('画布就绪，已补建')
  })

  it('外部修改重载必须保留未落盘的新增内容与相机视角', () => {
    expect(canvasEditorSource).toContain('mergeUnsavedLocalRecords')
    expect(canvasEditorSource).toContain('editor.setCamera(camera)')
    expect(canvasEditorSource).toContain('未保存的新增内容')
  })

  it('数据线在节点卡片范围内被遮罩，不遮挡正文，节点外仍保持实线', () => {
    expect(dataEdgeLayerSource).toContain('function collectNodeRects')
    expect(dataEdgeLayerSource).toContain('mask={`url(#${overlapMaskId})`}')
    expect(dataEdgeLayerSource).toContain('<rect key={index} {...rect} fill="black" />')
    expect(dataEdgeLayerSource).toContain('className="data-edge-visible"')
    // 追溯线（artifact:）自 2026-11-06 起可悬浮、可在剪刀处隐藏，但仍不可点击选中。
    // 因此新不变量是：所有边（含追溯线）都注册 .data-edge-hit，命中只服务悬浮与剪刀；
    // window 捕获阶段的 pointerdown / contextmenu 必须继续显式跳过 artifact:。
    expect(dataEdgeLayerSource).toContain('className="data-edge-hit"')
    expect(dataEdgeLayerSource.match(/hit\.startsWith\('artifact:'\)/g)).toHaveLength(2)
    expect(dataEdgeLayerSource).not.toContain('.filter((edge) => !edge.provenance)')
    expect(edgeSurfaceSource).not.toMatch(/\.data-edge-visible\s*\{[^}]*stroke-dasharray/m)
  })

  it('图片拆分的高频参数与执行入口必须直接放在节点内', () => {
    expect(imageSplitBodySource).toContain('image-split-quick-controls')
    expect(imageSplitBodySource).toContain('image-split-quick-grid')
    expect(imageSplitBodySource).toContain("'快速拆分'")
    expect(imageSplitBodySource).toContain(
      "gatherUpstreamMedia(editor, shape.id, 'in-image', 'image')"
    )
    expect(imageSplitBodySource).not.toContain('配置拆分')
  })

  it('继续生图节点只在卡片中展示模型与画幅，不再暴露自动尺寸下拉', () => {
    expect(imageGenBodySource).toContain('<ModelSelect')
    expect(imageGenBodySource).toContain('value={config.aspectRatio}')
    expect(imageGenBodySource).not.toContain('value={config.size}')
  })

  it('图片快捷续接的下游端口必须按 spec 声明解析，不得写死 in-image', () => {
    // image-gen 与 video 的图片输入是多值端口 in-images；写死 'in-image' 会让
    // createEdge 失败并静默删除新节点，表现为“继续生图/生成视频”按钮点了没反应。
    expect(nodeBodiesSharedSource).toContain(
      "spec.ports.in.find((port) => port.type === 'image')?.id"
    )
    expect(nodeBodiesSharedSource).not.toContain("const targetPort = 'in-image'")
  })

  it('多选节点可以从任一输出口或选框外公共端口进行真实批量连接', () => {
    expect(nodeCardViewSource).toContain(
      'batchConnectionFromSelection(editor, selectedNodeIds, p.id)'
    )
    expect(groupOutlineSource).toContain('canvas-selection-batch-port')
    expect(groupOutlineSource).toContain('beginConnectionDrag(selection.batchSource!')
    expect(graphSource).toContain('export function tryConnectBatch')
    expect(graphSource).toContain("port.cardinality === 'many'")
    expect(graphSource).toContain('批量连接会形成循环，未创建任何连线')
    expect(nodeCreateOptionsSource).toContain("port.cardinality === 'many'")
  })

  it('连线可以从输入端口反向拖出：方向由 ConnectionFrom.direction 声明，建边仍保持 out→in', () => {
    // 输入端口也具备 pointerdown 手势，拖出的草稿带 direction: 'in'。
    expect(nodeCardViewSource).toContain("direction: 'in'")
    // 操作教学不再随 tooltip 重复（呈现规范 §11）；能力由手势本身承担。
    expect(nodeCardViewSource).not.toContain('按住圆点')
    // 松手与“拉线到空白新建节点”都按方向分派；反向建立的上游边仍是正向数据流。
    expect(canvasEditorSource).toContain('tryConnectFromInput')
    expect(canvasEditorSource).toContain("r.from.direction === 'in'")
    expect(canvasEditorSource).toContain("pending.direction === 'in'")
    expect(graphSource).toContain('export function tryConnectFromInput')
    expect(graphSource).toContain('不存在反向数据流')
    // 反向拖到空白时创建菜单提供的是“可作上游”的节点（按输出端口匹配）。
    expect(nodeCreateOptionsSource).toContain('export function compatibleUpstreamCreateChoices')
    expect(nodeCreateOptionsSource).toContain('portPairCompatible(port, asPort)')
  })

  it('端口兼容判断统一走 portPairCompatible(out, in)，不再出现参数顺序写反', () => {
    // 回归门禁：resolveTargetInputPort 曾把参数写成 (in, out)，导致 iteration→json
    // 高亮允许但建线拒绝。统一谓词后，任何新增判断点都必须复用同一函数。
    expect(portCompatibilitySource).toContain('export function portPairCompatible')
    expect(portCompatibilitySource).toContain('方向固定为 (out, in)')
    expect(graphSource).toContain('export { portPairCompatible }')
    // 旧的直接调用点应全部消失（改经 portPairCompatible）。
    expect(graphSource).not.toMatch(/portCompatible\(port\.type, sourcePort\.type\)/)
    expect(graphSource).not.toMatch(/portCompatible\(aimed\.type, sourcePort\.type\)/)
    expect(nodeCardViewSource).not.toContain('portCompatible(source.portType, target.type)')
    expect(canvasSidePanelSource).not.toContain('portCompatible(port.type, fromPort.type)')
  })

  it('导入图片保留资产名称作为图片节点名称，并将过长标题限制在固定操作区前', () => {
    expect(canvasEditorSource).toContain('title: asset.name ?? spec.label')
    expect(canvasSurfaceSource).toContain('flex: 1 1 0;')
    expect(canvasSurfaceSource).toContain('text-overflow: ellipsis;')
  })

  it('外部视频、图片或文件拖入时只在落点显示投放提示，不给整张画布加虚线边框', () => {
    expect(canvasEditorSource).toContain('const [dropPoint, setDropPoint]')
    expect(canvasEditorSource).toContain('松开以添加资产')
    expect(canvasSurfaceSource).toContain('.drop-hint-icon')
    expect(canvasSurfaceSource).not.toContain('.canvas-host.drag-over::after')
    expect(canvasEditorSource).toContain("window.addEventListener('dragend', clearDropFeedback")
    expect(canvasEditorSource).toContain('onDropCapture={(e) => void handleDrop(e)}')
    expect(canvasEditorSource).toContain('const dropImportInFlightRef = useRef(false)')
    expect(canvasEditorSource).toContain('e.stopPropagation()')
    expect(canvasEditorSource).toContain('paths.every(Boolean)')
    expect(canvasEditorSource).toContain('await file.arrayBuffer()')
  })

  it('媒体封面保持普通鼠标，所有视频预览使用大尺寸原生播放器', () => {
    expect(canvasSurfaceSource).toContain('cursor: default;')
    expect(nodeCardViewSource).toContain('media-preview-${preview.kind}')
    expect(nodeCardViewSource).toContain('playsInline')
    expect(nodeCardViewSource).toContain('preload="auto"')
    expect(edgeSurfaceSource).toContain('.media-preview-box.media-preview-video')
    expect(edgeSurfaceSource).toContain('width: min(94vw, 1280px);')
    expect(edgeSurfaceSource).toContain('.media-preview-video .media-preview-stage video')
  })

  it('节点标题稳定支持双击重命名，且不与画布指针捕获冲突', () => {
    expect(nodeCardViewSource).toContain('data-node-interactive="node-title"')
    expect(nodeCardViewSource).toContain('canvas:edit-node-title')
    expect(nodeCardViewSource).toContain('beginTitleEditing')
    expect(canvasEditorSource).toContain('dispatchEditNodeTitle')
    expect(canvasEditorSource).toContain('[data-node-interactive="node-title"]')
  })
})
