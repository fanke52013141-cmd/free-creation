// 用户 2026-09-18 第二轮截图反馈的落地门禁（docs/NODE_UI_SPEC.md §16 v1.2）。
//
// 这一轮的决定大多是「删掉某个覆盖」「去掉某个材质」「某个按钮不许再消失」——
// 都是**容易在后续改动里被悄悄改回去**的那类规则。这里把它们固化成源码断言：
// 不依赖浏览器、不依赖快照，改坏了立刻失败。
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PROVIDER_SPECS } from '@shared/types'
import { TEXT_MERGE_SEPARATOR, mergedPrompt } from '@shared/engine/helpers'
import { speechPorts } from '@shared/engine/speech-ports'

const root = resolve(__dirname, '..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')
/** 断言「文案不再出现」时必须先剥掉注释：注释里说明历史文案是正常的。 */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const foundation = read('src/renderer/src/assets/ui-foundation.css')
const surfaces = read('src/renderer/src/assets/ui-surfaces.css')
const app = read('src/renderer/src/assets/app.css')
const nodeInteractionRefinement = read('src/renderer/src/canvas/node-interaction-refinement.css')
const nodeCardView = read('src/renderer/src/canvas/NodeCardView.tsx')
const nodePortLayout = read('src/renderer/src/canvas/node-port-layout.ts')
const graph = read('src/renderer/src/canvas/graph.ts')
const inputPreview = read('src/renderer/src/canvas/ConnectedInputPreview.tsx')
const dataEdgeLayer = read('src/renderer/src/canvas/DataEdgeLayer.tsx') +
  read('src/renderer/src/canvas/data-edge-projection.ts')
const specs = read('src/renderer/src/nodes/specs/index.tsx')
const canvasEditor = read('src/renderer/src/canvas/CanvasEditor.tsx')
const sharedBodies = read('src/renderer/src/nodes/specs/bodies/shared.tsx')
const structured = read('src/renderer/src/nodes/specs/bodies/structured.tsx')
const processor = read('src/renderer/src/nodes/specs/bodies/processor.tsx')
const processorExecutor = read('src/shared/engine/executors/processor.ts')
const aiProcess = read('src/renderer/src/nodes/specs/bodies/aiProcess.tsx')
const chat = read('src/renderer/src/nodes/specs/bodies/chat.tsx')
const contractPanel = read('src/renderer/src/canvas/NodeContractPanel.tsx')
const chatPanel = read('src/renderer/src/canvas/ChatSidePanel.tsx')
const iterate = read('src/renderer/src/nodes/specs/bodies/iterate.tsx')
const imageBody = read('src/renderer/src/nodes/specs/bodies/image.tsx')
const audioBody = read('src/renderer/src/nodes/specs/bodies/audio.tsx')
const videoBody = read('src/renderer/src/nodes/specs/bodies/video.tsx')
const fileBody = read('src/renderer/src/nodes/specs/bodies/file.tsx')
const nodeUiTokens = read('src/renderer/src/canvas/node-ui-tokens.ts')
const imageGenAdaptive = read('src/renderer/src/canvas/image-gen-adaptive.css')

describe('节点与画布滚轮路由', () => {
  it('画布捕获滚轮并交给统一路由，节点正文不自行注册竞争监听器', () => {
    expect(canvasEditor).toContain(
      "el.addEventListener('wheel', onWheel, { capture: true, passive: false })"
    )
    expect(canvasEditor).toContain('routeCanvasWheel(e, editor)')
    expect(nodeCardView).not.toContain("addEventListener('wheel'")
    expect(sharedBodies).not.toContain('useWheelScroll')
  })
})

describe('v1.3 §16.1 端口圆点统一使用节点色、类型色环与柔光', () => {
  it('空闲态使用节点色；类型色通过描边和柔光表达，不使用磨砂材质', () => {
    expect(foundation).toMatch(
      /\.port-dot::after\s*\{[^}]*background:\s*var\(--node-port-color, var\(--pc/
    )
    expect(foundation).toMatch(/\.port-dot\.connected::after\s*\{[^}]*background:\s*var\(--pc/)
    expect(foundation).toMatch(/\.port-dot\.ok::after\s*\{[^}]*background:\s*var\(--pc/)
    expect(foundation).not.toMatch(/\.port-dot::after\s*\{[^}]*backdrop-filter/)
    expect(foundation).toMatch(/\.port-dot::after\s*\{[^}]*border:\s*2px solid color-mix/)
    expect(foundation).toMatch(/\.port-dot::after\s*\{[^}]*box-shadow:[^}]*color-mix/)
    // 端口继续使用一套圆点结构，不另外叠加拖线玻璃珠。
    expect(foundation).not.toContain('.port-dot-inner')
    expect(foundation).not.toContain('.conn-cursor-glass')
  })

  it('连接点跟随节点/来源颜色，正式连线也沿用来源节点颜色', () => {
    expect(nodeCardView).toContain("const nodePortColor = spec?.color ?? '#42b9f5'")
    expect(nodeCardView).toContain("['--pc' as string]: inputColor")
    expect(nodeCardView).toContain("['--node-port-color' as string]: inputColor")
    expect(nodeCardView).toContain("['--pc' as string]: nodePortColor")
    // 连线颜色链的第一优先级仍是来源节点色；断言跟随实现换行后的表达式片段。
    expect(dataEdgeLayer).toContain('getNodeType(source.props.nodeType)?.color ??')
  })

  it('默认每个方向显示一个点，同类型合并而不同类型分别均分节点高度', () => {
    // Folded stack members and iteration snapshot cards hide their ports; ordinary cards retain the shared layout.
    expect(nodeCardView).toContain(
      'const visibleInPorts = stackMember || iterationSnapshot ? [] : inLayout.ports'
    )
    expect(nodeCardView).toContain(
      'const visibleOutPorts = stackMember || iterationSnapshot ? [] : outLayout.ports'
    )
    expect(nodePortLayout).toContain(
      'const groupTypes = [...new Set(grouped.map((port) => port.type))]'
    )
    expect(nodePortLayout).toContain(
      'if (activeTypes.size === 0 && groupTypes.length > 0) activeTypes.add(groupTypes[0])'
    )
    expect(nodePortLayout).toContain(
      'const visibleTypes = groupTypes.filter((type) => activeTypes.has(type))'
    )
    expect(nodePortLayout).toContain('portOffsets(anchorTypes.length + forced.length, cardHeight)')
    expect(nodePortLayout).toContain(
      'const sameType = grouped.filter((port) => port.type === type)'
    )
    expect(nodeCardView).toContain('!isSource && canAttachPort(draft.from, p)')
    expect(nodeCardView).toContain("canAttachPort(draftIn, p, 'in')")
  })

  it('用户声明的动态端口不并入同类型共享锚点，各自独立且始终渲染', () => {
    // 代码参数/输出字段等 resolvePorts 动态端口必须始终可见并可单独落线，
    // 否则同类型第二个端口会被代表端口挡住，用户无法连到它（2026-10 节点矩阵发现的缺陷）。
    expect(nodePortLayout).toContain(
      'const forced = ports.filter((port) => forcedPortIds.has(port.id))'
    )
    expect(nodePortLayout).toContain('forced.forEach((port, index) =>')
    expect(graph).toContain('export function dynamicPortIdsForShape')
    expect(nodeCardView).toContain('dynamicPortIdsForShape(shape)')
    expect(dataEdgeLayer).toMatch(/canvasNodePortLayout\(\s*shape,\s*direction/)
    expect(nodePortLayout).toContain('const declaration = resolveNodeCanvasPorts(shape)')
    expect(nodePortLayout).toContain('const forced = declaration.forced[direction]')
    expect(nodePortLayout).toContain('createNodePortLayout(ports, connected, cardHeight, candidates, forced)')
  })

  it('可见圆点和透明命中区都扩大，锚点元素尺寸仍由 edge-geometry 统一', () => {
    expect(foundation).toMatch(/\.port-dot::after\s*\{[^}]*width:\s*12px;[^}]*height:\s*12px;/)
    expect(foundation).toMatch(/\.port-dot::before\s*\{[^}]*inset:\s*-14px;/)
    expect(nodeCardView).toContain('visibleInY.get(p.id)')
    expect(nodeCardView).toContain('visibleOutY.get(p.id)')
    // 2026-11-20 DOM 实测校准：端口核心终值 12px 由 node-interaction-refinement.css
    // 终裁（压住 node-visual-system.css:283 的旧 8px 覆盖，核心可见边缘净距 18px）。
    // 此断言钉住"终裁层必须是 12px"，防止未来把净距改回 20px。
    expect(nodeInteractionRefinement).toMatch(
      /\.canvas-page \.node-card-wrap \.port-core\s*\{[^}]*width:\s*12px;[^}]*height:\s*12px;/
    )
  })
})

describe('画布连线宽度与流动段比例', () => {
  it('正式连线使用渐隐光束，拖线预览保留 1/6 路径长度流动段', () => {
    expect(surfaces).toMatch(
      /\.data-edge-visible\s*\{[^}]*stroke-width:\s*3;[\s\S]*?\.data-edge-flow\s*\{[^}]*stroke-width:\s*4\.5;/
    )
    expect(foundation).toMatch(/\.conn-water-path\s*\{[^}]*stroke-dasharray:\s*166\.667 833\.333;/)
    expect(dataEdgeLayer).toContain('attributeName="gradientTransform"')
    expect(dataEdgeLayer).toContain('gradientUnits="userSpaceOnUse"')
    // 2026-11-02 起连线层改为页面坐标 + 镜像 tldraw 相机 transform：线宽在 CSS 中按页面单位
    // 声明，缩放由 transform 一次性缩放，组件内不得再乘 zoom 逐帧改写 style。
    expect(dataEdgeLayer).toContain("querySelector<HTMLElement>('.tl-shapes')")
    expect(dataEdgeLayer).not.toMatch(/strokeWidth:\s*[\d.]+\s*\*\s*zoom/)
  })
})

describe('v1.2 §16.2 媒体预览一律白底 + 可见边框', () => {
  it('.node-media 材质只在 ui-foundation.css 权威声明为白底 + 边框', () => {
    expect(foundation).toMatch(/\.node-media\s*\{[^}]*background:\s*#ffffff;/)
    expect(foundation).toMatch(/\.node-media\s*\{[^}]*border:\s*1px solid var\(--line\);/)
    // 旧的深色渐变面必须彻底消失，否则会再次压过白底。
    expect(foundation).not.toMatch(/\.node-media\s*\{[^}]*#15191f/)
    expect(foundation).not.toMatch(/\.node-media\s*\{[^}]*radial-gradient/)
  })

  it('app.css 只保留 .node-media 布局，不再重复声明背景（防止层叠打架）', () => {
    const block = app.match(/\.node-media\s*\{[^}]*\}/)?.[0] ?? ''
    expect(block).not.toBe('')
    expect(block).not.toContain('background')
    expect(block).not.toContain('border:')
  })

  it('结果缩略图、拆图预览、全屏图片预览都是白底', () => {
    expect(surfaces).toMatch(/\.media-result-tile[\s\S]{0,200}?background:\s*#ffffff;/)
    expect(surfaces).toMatch(
      /\.media-preview-image \.media-preview-stage\s*\{[^}]*background:\s*#ffffff;/
    )
    expect(app).toMatch(/\.media-result-tile\s*\{[^}]*background:\s*#ffffff;/)
    expect(app).toMatch(/\.image-split-quick-grid\s*\{[^}]*background:\s*#ffffff;/)
    expect(app).toMatch(/\.image-split-preview\s*\{[^}]*background:\s*#ffffff;/)
    expect(app).toMatch(/\.reference-thumb\s*\{[^}]*background:\s*#ffffff;/)
    expect(app).toMatch(/\.reference-fullview\s*\{[^}]*background:\s*var\(--bg\);/)
  })
})

describe('v1.2 §16.3 运行按钮常驻，不可用时置灰', () => {
  it('运行按钮不再被 selected 门控', () => {
    expect(nodeCardView).toContain('runBlockedReason')
    expect(nodeCardView).not.toContain('{selected && spec?.executor &&')
    expect(nodeCardView).toContain('disabled={Boolean(runBlockedReason)}')
  })

  it('置灰有明确的视觉态，且原因来自契约 readiness', () => {
    expect(surfaces).toMatch(/\.node-run-btn:disabled[\s\S]{0,160}?color:/)
    expect(nodeCardView).toContain("readiness.kind === 'blocked'")
  })
})

describe('v1.2 §16.4 无必要提示语', () => {
  it('已连线但无值的输入整条不渲染，画布上不再有「等待上游输出」', () => {
    expect(inputPreview).toContain('input.value !== null')
    expect(stripComments(inputPreview)).not.toContain('等待上游输出')
    expect(stripComments(inputPreview)).not.toContain('connected-input-empty')
    expect(stripComments(app)).not.toContain('.connected-input-empty')
  })

  it('音频资产节点的说明段与视频节点的「AI 生成」小字已删除', () => {
    expect(read('src/renderer/src/nodes/specs/bodies/audio.tsx')).not.toContain('这是音频资产节点')
    expect(read('src/renderer/src/nodes/specs/bodies/video.tsx')).not.toContain(
      'MediaSourceSummary'
    )
  })
})

describe('v1.2 §16.5 媒体后续动作按钮只放文字', () => {
  it('图片节点后续按钮无图标且包含 P图', () => {
    const actions = read('src/renderer/src/nodes/specs/bodies/shared.tsx')
    const block = actions.match(/const actions: Array<\{[\s\S]*?\n {2}\]/)?.[0] ?? ''
    expect(block).not.toBe('')
    expect(block).not.toContain('icon:')
    expect(block).toContain("label: 'P图'")
  })

  it('视频节点操作只保留抽帧 / 视频截取，人声提取由视频操作处理', () => {
    const video = read('src/renderer/src/nodes/specs/bodies/video.tsx')
    const block =
      video.match(
        /className="node-media-next-actions media-action-toolbar"[\s\S]*?<\/NodeFooterActions>/
      )?.[0] ?? ''
    expect(block).not.toBe('')
    for (const label of ['抽帧', '视频截取']) {
      expect(block).toContain(label)
    }
    // 2026-11-02 用户裁决：视频操作条撤掉私有浮层底/描边/模糊，改用图片节点的公共样式。
    expect(block).toContain('media-action-toolbar')
    expect(block).toContain('media-action-button')
    expect(block).not.toContain('name="target"')
    expect(video).toContain('<MediaFileActions shape={shape} />')
    expect(block).not.toContain('截人声')
    // 截音频已并入「视频截取」，视频节点不再单独提供该入口
    expect(block).not.toContain('截音频')
    // 操作可带图标，但始终保留可读文字；底部操作不再依赖图标才可识别。
    expect(block).toContain('替换')
    expect(block).toContain('视频截取')
    expect(block).toContain('抽帧')
    expect(block).not.toContain('复制节点')
    expect(video).not.toContain('一键提取人声')
  })

  it('视频节点不再保留私有操作条材质，图片与视频共用同一条公共样式', () => {
    // 样式只留一份：app.css 里的视频私有浮层底、app.css 的私有按钮尺寸都必须消失。
    expect(stripComments(app)).not.toContain('node-video-action-group')
    expect(stripComments(app)).not.toContain('node-video-icon-action')
    expect(stripComments(app)).not.toContain('node-video-action-divider')
    expect(stripComments(videoBody)).not.toContain('node-video-action-group')
    // 公共操作条不再按节点类型分流，图片与视频取到同一组规则。
    expect(surfaces).toContain('.node-card .node-media-next-actions.media-action-toolbar')
    expect(surfaces).toContain('.node-card .media-action-toolbar .media-action-button')
    expect(surfaces).not.toContain('image-node-action-toolbar')
  })
})

describe('视频生成卡片：两种入口、真实素材角色、分组框不套外框', () => {
  it('只展示多参考和首尾帧；能力错误不占据触发器，未就绪与超限可见且禁止提交', () => {
    const video = stripComments(videoBody)
    expect(video).toContain("reference: '多参考'")
    expect(video).toContain("'first-last-frame': '首尾帧'")
    expect(video).not.toContain("'first-frame': '首帧生视频'")
    expect(video).not.toContain("text: '文生视频'")
    expect(video).not.toContain('gen-capability-note capability-error')
    expect(video).not.toContain('视频模式自动调整为')
    expect(video).toContain('resolveVideoNodeMode(')
    expect(video).toContain('aria-label="使用尾帧"')
    expect(video).toContain('value={nodeMode}')
    expect(video).toContain('data-issue="true" role="status"')
    expect(video).toContain('disabled={submitting || engineBusy || Boolean(blocked)}')
    expect(video).toContain('if (blocked) return toast(blocked)')
  })

  it('生成面板不再套外框，提示词分组吃掉剩余高度、与主按钮保持规范 8px', () => {
    // 视频生成节点只保留「生成配置 / 视频描述 / 输出参数」三个分组框。
    expect(surfaces).toMatch(
      /\.node-card\.type-video \.gen-panel\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/
    )
    // 面板、正文与滚动区一起填满卡片，提示词分组吃掉剩余高度。
    expect(surfaces).toContain(
      '.node-card.type-video:not(:has(.video-thumbnail-wrap)) .node-standard-scroll'
    )
    expect(surfaces).toContain('.node-card.type-video .video-prompt-section {')
    expect(surfaces).toContain('.node-card.type-video .video-gen-panel .video-gen-prompt {')
    // 孤儿选择器会把整条规则吞掉（2026-11-02 的回归就是外层框消失没生效）。
    expect(surfaces).not.toMatch(/^\s*\.\s*$/m)
  })
})

describe('v1.2 §16.6 悬浮全貌统一在上方', () => {
  it('浮层向上展开，空间不足压缩高度而不是翻到下方', () => {
    // 2026-11-02 用户裁决：浮层固定向上展开（不再向下遮挡节点正文）；上方放不下时用
    // --ref-fullview-max 钳制高度，仅当上方空间小到无法阅读（< REFERENCE_FALLBACK_BELOW_SPACE）才回退下方。
    expect(inputPreview).toContain('anchor.top - 8')
    expect(inputPreview).toContain('bottom: window.innerHeight - bottomEdge')
    expect(inputPreview).toContain('--ref-fullview-max')
    expect(app).toContain('--ref-fullview-max')
    expect(inputPreview).not.toContain('reference-fullview-caption')
    expect(app).not.toContain('.reference-fullview-caption')
  })
})

describe('v1.2 §16.7 命名统一', () => {
  it('左侧面板与节点同名：不再维护第二份名字表', () => {
    // 用户规则「节点叫什么，左侧就得叫什么」。曾经 paletteLabels 与 spec.label 各写一份，
    // 于是同一节点在左侧叫「克隆」、卡片默认标题却叫「语音克隆」。删除覆盖表后二者同源。
    expect(stripComments(canvasEditor)).not.toContain('paletteLabels')
    expect(canvasEditor).toContain('label={`添加${t.label}节点`}')
    expect(canvasEditor).toContain('aria-label={`添加${t.label}节点`}')
    expect(canvasEditor).toContain('<span className="palette-label">{meta.label}</span>')
    expect(canvasEditor).toContain('<span className="palette-label">{t.label}</span>')
    expect(canvasEditor).toContain('className="palette-node-flyout-list"')
  })

  it('spec label 使用新名字', () => {
    for (const label of [
      "label: 'P图'",
      "label: '视频生成'",
      "label: '视频素材'",
      "label: '抽帧'",
      "label: '视频截取'",
      "label: '截音频'",
      "label: '拆分'",
      "label: '文件'"
    ]) {
      expect(specs).toContain(label)
    }
    expect(specs).not.toContain("label: '修改'")
    expect(specs).not.toContain("label: '图片生成视频'")
    expect(specs).not.toContain("label: '拆图'")
  })

  it('图片资产节点不再显示格式/来源徽标', () => {
    expect(imageBody).not.toContain('node-media-badge-overlay')
  })

  it('资产空态只保留资产名称和导入操作，不复述导入后无需运行', () => {
    for (const body of [imageBody, audioBody, videoBody, fileBody]) {
      expect(stripComments(body)).not.toContain('导入后下游即可取用')
      expect(stripComments(body)).not.toContain('不需要运行本节点')
    }
    expect(imageBody).toContain('导入图片')
    expect(audioBody).toContain('选择音频文件')
    expect(videoBody).toContain('导入视频')
    expect(fileBody).toContain('导入文件')
  })
})

describe('v1.2 §16.8 拆图节点布局与追溯线颜色', () => {
  it('行/列/面积是一行 flex，序号圆点行高归零', () => {
    expect(app).toMatch(/\.image-split-quick-controls\s*\{[^}]*display:\s*flex;/)
    expect(app).toMatch(/\.image-split-preview-tile em\s*\{[^}]*line-height:\s*1;/)
  })

  it('追溯线颜色跟随被产出资产类型，而不是集合端口的 json 紫', () => {
    expect(dataEdgeLayer).toContain('assetPorts.out[0]?.type')
  })
})

describe('v1.2 §16.11 代码/JSON 节点：契约因果可见，教学句清零', () => {
  const code = read('src/renderer/src/nodes/specs/bodies/code.tsx')
  const json = read('src/renderer/src/nodes/specs/bodies/json.tsx')

  it('代码节点不再解释"AI 不在这里生成代码"这类非功能说明', () => {
    const body = stripComments(code)
    expect(body).not.toContain('AI 代码生成')
    expect(body).not.toContain('隐式执行')
    expect(body).not.toContain('每个参数生成一个独立输入端口')
    // 空态也只陈述事实，主操作交给按钮，不再要求用户"双击"
    expect(body).not.toContain('双击编写代码')
    expect(body).toContain('编写代码')
  })

  it('代码节点只保留输入参数/输出参数两段，不再出现顶部 input 变量行', () => {
    expect(code).toContain('添加输入参数')
    expect(code).toContain('添加输出参数')
    expect(code).toContain('code-params-section')
    expect(code).not.toContain('variable-row input')
    expect(code).not.toContain('inputExpr')
    expect(app).not.toMatch(/\.variable-expr\s*\{/)
  })

  it('JSON 节点空态不渲染状态徽标，合法时给出结构规模', () => {
    // 2026-11-02：状态徽标与格式化/复制同属「有正文才出现」的工具栏，空态整条不渲染。
    expect(json).toMatch(/\{text && \(\s*<div className="code-toolbar">/)
    expect(json).not.toContain('等待输入')
    expect(json).toContain('structSummary')
  })

  it('JSON 报错必须定位到行列，完整原因留给 tooltip 而不是笼统"格式有误"', () => {
    // 定位逻辑抽到 bodies/shared.tsx，结构数据节点共用同一份读法
    expect(sharedBodies).toContain('export function jsonErrorLocation')
    expect(json).toContain("jsonErrorLocation(text, parseError ?? '')")
    expect(json).not.toContain("'JSON 格式有误'")
    expect(structured).toContain('jsonErrorLocation(raw, parseError)')
    expect(structured).not.toContain("'JSON 格式有误'")
  })
})

describe('2026-11-02 JSON 节点：空态无空横线，编辑态改成暗色字段', () => {
  const json = read('src/renderer/src/nodes/specs/bodies/json.tsx')

  it('空态不再渲染只有描边的空工具栏（主按钮上方那道横线）', () => {
    // 工具栏只在有正文时出现；主按钮经 portal 落到底部操作条，不依赖工具栏存在。
    expect(json).toContain("{text ? '编辑数据' : '粘贴 JSON'}")
    expect(json).toMatch(/\{text && \(\s*<div className="code-toolbar">/)
    // 工具栏关闭标记（</div>）之后紧接主按钮，说明「粘贴 JSON」不在工具栏容器里。
    const toolbarEnd = json.indexOf('</div>\n      )}\n      <NodePrimaryButton')
    expect(toolbarEnd).toBeGreaterThan(-1)
  })

  it('编辑态与文本节点同构（双击进入、填满正文、底部保存），但用暗色字段而不是白底', () => {
    expect(json).toContain('data-node-interactive="json-editor"')
    expect(json).toContain('保存 JSON')
    expect(json).toContain('onPointerDown={(event) => event.preventDefault()}')
    // 白底只属于文本节点；JSON 编辑框用深色字段 + 8px 圆角，描边交给公共白色描边规则。
    expect(surfaces).toMatch(
      /\.node-textarea\[data-node-interactive='json-editor'\]\s*\{[^}]*border-radius:\s*8px;[^}]*color:\s*#e5ebf2;/
    )
    expect(surfaces).toContain(
      ".node-standard-scroll:has(.node-textarea[data-node-interactive='json-editor'])"
    )
    // 自动高度不能把 flex 填满的高度反算成内容需求，否则编辑时逐档膨胀。
    expect(nodeCardView).toContain('.node-textarea[data-node-interactive="json-editor"]')
  })
})

describe('v1.2 §16.12 处理/结构数据节点：只留真会改变行为的控件', () => {
  it('处理节点删掉了不起作用的变量名输入：端口即变量，改名不改连线', () => {
    const body = stripComments(processor)
    expect(body).not.toContain('输入变量名')
    expect(body).not.toContain('输出变量名')
    expect(body).not.toContain('aria-label="变量类型"')
    expect(body).toContain('aria-label="数据类型"')
    // 执行器同步删除死字段，界面上不会再长出名字框
    expect(stripComments(processorExecutor)).not.toContain('variableName')
    expect(processorExecutor).not.toContain('inputName')
  })

  it('处理节点按输入类型约束字段提取，并呈现真实输出', () => {
    expect(processor).toContain('disabled={!supportsPick}')
    expect(processor).toContain('projectNodeOutputs(shape)')
    expect(processor).not.toContain('未连线')
    expect(processor).toContain('输出结果')
  })

  it('结构数据节点不再堆提示卡片，只保留 Schema 与正文', () => {
    expect(structured).not.toContain('countIncomingConnections')
    expect(structured).not.toContain('PlaceholderTokens')
    expect(structured).not.toContain('文本上下文 ×')
    expect(structured).toContain('<NodeIdentity />')
    // 解析失败必须回显用户原文，而不是 JSON.stringify(null)
    expect(structured).toMatch(
      /parseError\s*\?\s*\(\s*raw\s*\)\s*:\s*\(\s*JSON\.stringify\(parsed, null, 2\)/
    )
    expect(structured).not.toContain('双击输入 JSON')
    expect(structured).not.toContain('等待映射')
    expect(app).not.toMatch(/\.structured-token\.ready\s*\{/)
    expect(app).toMatch(/\.json-status\.pending\s*\{/)
  })
})

describe('v1.2 §16.10 端口可发现性：可落点有环、有名称，且校验不放宽', () => {
  it('节点颜色呼吸扩散效果挂载到实际端口，保留无障碍名称且不弹悬浮提示', () => {
    expect(nodeCardView).toContain('function portHint(port: PortDecl): string')
    expect(nodeCardView.match(/className="port-radar"/g)).toHaveLength(3)
    expect(nodeCardView.match(/className="port-core"/g)).toHaveLength(3)
    expect(nodeCardView).toContain('aria-label={portHint(p)}')
    expect(nodeCardView).not.toContain('<Tooltip key={p.id} label={portHint(p)} placement="top">')
    expect(surfaces).toContain('animation: node-port-pulse-glow 3s ease-in-out infinite;')
    expect(surfaces).toContain('var(--node-port-color, var(--pc, #42b9f5))')
  })

  it('可落点用类型色区分于普通 hover；不兼容端口另给禁止光标', () => {
    expect(foundation).toMatch(/\.port-dot\.ok::after\s*\{[^}]*background:\s*var\(--pc/)
    expect(foundation).toMatch(/\.port-dot\.dim\s*\{[^}]*cursor:\s*not-allowed;/)
  })

  it('端口无障碍名称走 portHint 单一入口，类型不再输出英文裸串', () => {
    expect(nodeCardView).toContain('function portHint(port: PortDecl): string')
    expect(nodeCardView).toContain('aria-label={portHint(p)}')
    expect(nodeCardView).not.toContain('<Tooltip key={p.id} label={portHint(p)} placement="top">')
    expect(nodeCardView).not.toContain('`${p.name} · ${p.type}`')
  })

  it('可发现性不替换校验：拒绝连线仍然给出原因', () => {
    expect(canvasEditor).toContain('未连线：')
    expect(canvasEditor).toContain('tryConnect(')
  })
})

describe('v1.2 文本拼接分隔符是 $$$ 且不插入空行', () => {
  it('共享层是唯一真值，渲染层不再自带第二份实现', () => {
    expect(TEXT_MERGE_SEPARATOR).toBe('\n$$$\n')
    expect(mergedPrompt('节点', '上游')).toBe('上游\n$$$\n节点')
    const contracts = read('src/renderer/src/engine/contracts.ts')
    expect(contracts).toContain("from '@shared/engine/inputs'")
    expect(contracts).not.toContain('---')
    expect(read('src/shared/engine/inputs.ts')).not.toContain('---')
    expect(read('src/shared/engine/executors/chat.ts')).not.toContain('\\n\\n---\\n\\n')
    expect(read('src/renderer/src/canvas/ChatSidePanel.tsx')).not.toContain('\\n\\n---\\n\\n')
    expect(read('src/renderer/src/canvas/graph.ts')).not.toContain("join('\\n\\n---\\n\\n')")
  })
})

describe('v1.2 §16.13 AI 处理 / 对话：把执行器分支映射成端口与连线状态', () => {
  it('输出模式各自绑定唯一真实输出端口，卡片只保留端口状态', () => {
    expect(aiProcess).toContain("portId: 'out-text'")
    expect(aiProcess).toContain("portId: 'out-markdown'")
    expect(aiProcess).toContain("portId: 'out-json'")
    expect(aiProcess).toContain('{mode.downstream}')
    expect(aiProcess).toContain('<code>{mode.portId}</code>')
    expect(stripComments(aiProcess)).not.toContain('· {data.mode}')
    // 模型与 Schema 是固定配置，只能由右侧设置页编辑，不能继续留在卡片正文。
    expect(aiProcess).toContain('export function AiProcessSettings')
    const card = aiProcess.slice(0, aiProcess.indexOf('export function AiProcessSettings'))
    expect(card).not.toContain('<select')
    // 已有结果通过只读控件完整呈现；不能把历史结果阅读误认成配置输入。
    expect(card).toContain('aria-label="完整处理结果"')
    expect(card).toContain('aria-readonly="true"')
    expect(card).toContain('{resultText}')
  })

  it('输入/输出状态由端口与契约呈现，卡片不重复打印计数或等待提示', () => {
    expect(aiProcess).not.toContain('countIncomingConnections')
    expect(aiProcess).not.toContain('等待文本或 JSON 输入')
    expect(aiProcess).toContain('ai-process-result-frame')
    expect(aiProcess).toContain('配置处理设置')
    expect(aiProcess).not.toContain('查看已有结果')
    expect(aiProcess).not.toContain('parseStoredAiResult')
  })

  it('对话节点卡片不展示底部统计说明、端口提示或跳过条件', () => {
    expect(chat).not.toContain('chat-compact-model')
    expect(chat).not.toContain('chat-compact-stats')
    expect(chat).not.toContain('chat-compact-hint')
    expect(chat).not.toContain('chat-compact-run')
    expect(chat).not.toContain("' · 温度 '")
    expect(chat).not.toContain('选中此节点')
    const chatCard = chat.slice(0, chat.indexOf('export function ChatSettings'))
    expect(chatCard).not.toContain('out-markdown</code>')
    expect(chatCard).not.toContain('运行会跳过')
    // 旧的 `T0.7 · 4096 tok` 缩写没人读得懂。
    expect(stripComments(chat)).not.toContain(' tok')
  })

  it('循环节点只保留配置与运行按钮，不再打印数据流教学句', () => {
    expect(iterate).toContain('运行循环')
    expect(iterate).not.toContain('尚未运行')
    expect(iterate).not.toContain('按顺序逐项交给')
    expect(app).toContain('.iterate-progress-wrap {')
    expect(app).toMatch(/\.ai-process-wiring\.warn\s*\{\s*color:\s*#fbbf24;/)
    expect(app).not.toContain('.chat-compact-run')
  })
})

describe('v1.3 §16.32 AI 节点详情与可关闭浮层', () => {
  it('AI 处理和对话均向通用详情注册设置页，端口契约仍是唯一输出解释', () => {
    expect(specs).toContain('SettingsPanel: AiProcessSettings')
    expect(specs).toContain('SettingsPanel: ChatSettings')
    expect(aiProcess).toContain('本节点只处理数据；成功后由')
    expect(chat).toContain('本节点的上游文本经')
    expect(chat).toContain('out-markdown')
  })

  it('详情侧栏、聊天弹窗均可通过面板外区域或关闭按钮收起', () => {
    expect(contractPanel).toContain("window.addEventListener('pointerdown', onPointerDown, true)")
    expect(contractPanel).toContain('panelRef.current?.contains')
    expect(chatPanel).toContain('className="chat-dialog-overlay"')
    expect(chatPanel).toContain('onPointerDown={(event) => {')
    expect(chatPanel).toContain('aria-label="关闭对话"')
  })
})

describe('v1.2 §16.15 语音节点：控件只在所选后端真会发送该字段时才呈现', () => {
  const tts = read('src/renderer/src/nodes/specs/bodies/tts.tsx')
  const speech = read('src/renderer/src/nodes/specs/bodies/speech.tsx')
  const speechContracts = read('src/shared/engine/speech-ports.ts')
  const speechConfig = read('src/shared/speech.ts')

  it('音色克隆只呈现 MiniMax 参数', () => {
    expect(tts).not.toMatch(/backend === 'comfyui' && \(\s*<>\s*<label className="opt-label">语言/)
    expect(tts).not.toMatch(/backend === 'comfyui' && \(\s*<div className="tts-sliders">/)
    expect(tts).not.toContain("config.backend === 'comfyui'")
    expect(tts).toContain('MINIMAX_VOICE_CLONE_MODELS')
    expect(tts).not.toContain('TTS_FORMATS_BY_BACKEND.minimax.map')
    expect(tts).toContain('MiniMax 音色克隆')
  })

  it('格式的取值域只有一份真值，新建节点默认走云端', () => {
    // UI 和网关共用 MiniMax 异步 T2A 文档支持的格式域。
    expect(tts).not.toContain("TTS_FORMATS.filter((f) => f !== 'wav')")
    const shared = read('src/shared/tts.ts')
    expect(shared).toMatch(
      /TTS_FORMATS_BY_BACKEND: Record<TtsBackend, ReadonlyArray<TtsFormat>> = \{\s*minimax: \['mp3', 'wav', 'pcm', 'flac', 'pcmu_raw', 'pcmu_wav', 'opus'\]/
    )
    // 云端优先（用户决定：先做云端合成，本地链路留到后面）：空配置新节点是 MiniMax。
    expect(shared).toMatch(/DEFAULT_TTS_CONFIG: TtsConfig = \{\s*version: 1,\s*backend: 'minimax'/)
    expect(shared).toContain("const backend: TtsBackend = 'minimax'")
  })

  it('音色设计按 MiniMax 供应商选择，试听文本是必填字段', () => {
    const voiceDesign = read('src/renderer/src/nodes/specs/bodies/voice-design.tsx')
    expect(voiceDesign).toContain('voice-design-provider-select')
    expect(voiceDesign).toContain('MiniMax 供应商')
    expect(voiceDesign).toContain('Boolean(config.previewText.trim())')
    expect(voiceDesign).not.toContain('voice-design-model-select')
    expect(voiceDesign).not.toContain('音色设计模型')
  })

  it('语音合成控件完整；供应商说明移入输入输出，读音规则示例保留在默认配置', () => {
    const settings = speech.slice(speech.indexOf('export function SpeechSettings'))
    const gate = settings.indexOf("config.backend === 'minimax'")
    expect(gate).toBeGreaterThan(-1)
    expect(settings.indexOf('码率')).toBeGreaterThan(gate)
    expect(settings.indexOf('audioChannel')).toBeGreaterThan(gate)
    const body = speech.slice(0, speech.indexOf('export function SpeechSettings'))
    expect(body).toContain('value={config.pitch}')
    for (const parameter of ['语速', '音量', '音调']) {
      expect(body).toContain(`aria-label="${parameter}"`)
    }
    expect(body).not.toContain('音效')
    expect(body).not.toContain('语言增强')
    expect(body).toContain('读音纠正（可选）')
    expect(body).not.toContain('t2a_async_v2')
    expect(body).not.toContain('连接上游 MiniMax')
    expect(body).not.toContain('读音纠正每行一条')
    expect(body).toContain('WAV / MP3 / PCM / OGG OPUS · ≤10 MB')
    expect(body).not.toContain('可由文本节点提供')
    expect(speechContracts).not.toContain('每行一条')
    expect(speechContracts).toContain('读音纠正格式为')
    expect(speechContracts).toContain('连接上游 MiniMax 音色设计或语音克隆')
    expect(speechContracts).toContain('支持语气词标签、音色 ID、情绪、语速、音量和音调')
    expect(speechContracts).toContain('重庆/(chong2)(qing4)')
    expect(speechConfig).toContain('重庆/(chong2)(qing4)')
    expect(body).not.toContain('aria-label="格式"')
    expect(body).not.toContain('aria-label="采样率"')
  })
})

describe('v1.2 §16.16 媒体 / 剧本节点：判据是真实连线，不是卡片自己的历史结果', () => {
  const videoBody = read('src/renderer/src/nodes/specs/bodies/video-transforms.tsx')
  const vocal = read('src/renderer/src/nodes/specs/bodies/vocal-separate.tsx')
  const tts = read('src/renderer/src/nodes/specs/bodies/tts.tsx')
  const script = read('src/renderer/src/nodes/specs/bodies/script.tsx')
  const imageGen = read('src/renderer/src/nodes/specs/bodies/image-gen.tsx')

  it('抽帧/视频截取/截音频把 in-video 连线数当运行判据，两种视图都印', () => {
    expect(videoBody).toContain("countIncomingConnections(editor, shape.id, 'in-video')")
    expect(videoBody).toContain('源视频（in-video）未连线，运行会跳过')
    // 空态与已有结果态各一次：mediaPath 只是历史结果，不能当成会不会跳过的依据。
    expect(videoBody.split('{sourceWiring}').length - 1).toBe(2)
  })

  it('视频操作在同一节点内提取人声，不再创建独立人声分离节点', () => {
    expect(videoBody).toContain('提取人声')
    expect(videoBody).not.toContain('createVocalSeparationContinuation')
    expect(read('src/renderer/src/nodes/specs/bodies/shared.tsx')).not.toContain(
      'createVocalSeparationContinuation'
    )
    expect(videoBody).not.toContain('音频后续操作')
    expect(videoBody).not.toContain('createAudioContinuation')
    expect(read('src/renderer/src/canvas/palette-categories.ts')).not.toContain("'vocal-separate'")
  })

  it('人声分离空态改成陈述事实，不再命令用户去连线', () => {
    expect(stripComments(vocal)).not.toContain('请将音频连线到')
    expect(vocal).toContain('源音频（in-audio）未连线，运行会跳过')
  })

  it('语音复刻只要求参考语音，不要求朗读文本', () => {
    expect(tts).toContain("countIncomingConnections(editor, shape.id, 'in-audio')")
    expect(tts).not.toContain("countIncomingConnections(editor, shape.id, 'in-text')")
    expect(tts).toContain('(incomingRef === 0 && !config.refMediaId)')
  })

  it('剧本节点说明执行器的两个分支，不再否认自己能做 AI 拆解', () => {
    expect(script).toContain("countIncomingConnections(editor, shape.id, 'in-text')")
    expect(script).toContain('分镜为空：运行会调用对话模型拆解剧本')
    expect(stripComments(script)).not.toContain('AI 拆解请使用')
  })

  it('@图片 不截断已连素材，超限按模型显式拦截，不写死 4 张', () => {
    expect(imageGen).not.toContain('.slice(0, capabilities.maxReferenceImages)')
    expect(imageGen).toContain('imageGenerationIssues(capabilities, data,')
    expect(imageGen).toContain('referenceImageCount: references.length')
    expect(imageGen).toContain('if (blocked) return toast(blocked)')
    expect(imageGen).toContain('references={references}')
    expect(stripComments(imageGen)).not.toContain('slice(0, 4)')
  })

  it('导入素材的每种落空都要留下提示，取消选择除外', () => {
    const audio = read('src/renderer/src/nodes/specs/bodies/audio.tsx')
    expect(audio).toContain('pickImportedAsset({')
    expect(audio).toContain("mismatch: '请选择一个音频文件'")
    expect(audio).toContain('catch (error)')
    for (const path of [
      'src/renderer/src/nodes/specs/bodies/image.tsx',
      'src/renderer/src/nodes/specs/bodies/file.tsx'
    ]) {
      expect(read(path)).toContain("if (!project) return toast('项目未就绪')")
    }
    // 卡片里的选择器取消是正常路径：判据收在共享出口里，assets 为空一律静默。
    expect(read('src/renderer/src/nodes/specs/bodies/shared.tsx')).toContain(
      'if (result.assets.length > 0) toast(mismatch)'
    )
  })

  it('媒体 / 语音连线状态配色是通用类，不再各节点族复制一份', () => {
    expect(app).toMatch(/\.node-wiring\.ok\s*\{\s*color:\s*#34d399;/)
    expect(app).toMatch(/\.node-wiring\.warn\s*\{\s*color:\s*#fbbf24;/)
  })
})

describe('v1.2 §16.17 火山语音合成 1.0：表单按同步接口请求体呈现参数', () => {
  const speech = read('src/renderer/src/nodes/specs/bodies/speech.tsx')
  const speechContracts = read('src/shared/engine/speech-ports.ts')
  const gateway = read('src/main/gateway/audio.ts')
  const executor = read('src/shared/engine/executors/speech.ts')

  it('格式与采样率隐藏并固定为供应商默认值，火山的其他 1.0 参数仍显示', () => {
    const body = speech.slice(0, speech.indexOf('export function SpeechSettings'))
    expect(body).not.toContain('aria-label="格式"')
    expect(body).not.toContain('aria-label="采样率"')
    expect(body).toContain('const format = defaultSpeechFormat(backend)')
    expect(body).toContain('defaultSpeechSampleRate(backend, format)')
  })

  it('显示可选参考音频与 1.0 参数，不要求旧版 AppID / 集群', () => {
    expect(speech).toContain('参考音频（可选）')
    expect(speechContracts).toContain('speaker ID 可与参考音频同时使用')
    expect(speechContracts).toContain('参考音频可选')
    expect(speech).toContain('loudnessRate')
    expect(speech).toContain('speechRate')
    expect(speech).toContain('enableSubtitle')
    expect(speech).not.toContain('volcAppId')
    expect(speech).not.toContain('volcCluster')
    const switchBackend = speech.slice(
      speech.indexOf('const switchBackend'),
      speech.indexOf('const togglePlay')
    )
    expect(switchBackend).toContain("voiceId: ''")
  })

  it('火山端口接文本和参考音频，MiniMax 音色档案只接到 MiniMax', () => {
    expect(specs).toContain('resolvePorts: (shape) => speechPorts(')
    expect(speechContracts).toContain('return { in: [inText, inAudio], out: [outAudio, outSubtitle] }')
    expect(speechContracts).toContain('return { in: [inText, inVoice], out: [outAudio] }')
    expect(speechPorts('volc').in.map((port) => port.id)).toEqual(['in-text', 'in-audio'])
    expect(speechPorts('volc').out.map((port) => port.id)).toEqual(['out-audio', 'out-subtitle'])
    expect(speechPorts('minimax').in.map((port) => port.id)).toEqual(['in-text', 'in-voice'])
    expect(speechPorts('minimax').out.map((port) => port.id)).toEqual(['out-audio'])
  })

  it('网关使用 /api/v3/tts/create、X-Api-Key 和文档字段', () => {
    expect(executor).toContain('referenceAudioIds')
    expect(gateway).toContain("'X-Api-Key': p.apiKey")
    expect(gateway).toContain('${base}/api/v3/tts/create')
    const volcBody = gateway.slice(
      gateway.indexOf('export function buildVolcSpeechBody'),
      gateway.indexOf('MiniMax 异步语音合成：创建任务')
    )
    expect(volcBody.length).toBeGreaterThan(100)
    expect(volcBody).toContain('text_prompt')
    expect(volcBody).toContain('references:')
    expect(volcBody).toContain('audio_config:')
    expect(volcBody).toContain('loudness_rate')
    expect(volcBody).toContain('speaker:')
    expect(volcBody).not.toContain('appid:')
    expect(volcBody).not.toContain('cluster:')
  })
})

describe('v1.2 §16.20 文档解析：PDF 交给 pdf.js，可解析格式只有一份清单', () => {
  const mime = read('src/shared/mime.ts')
  const repo = read('src/main/store/media.repo.ts')
  const extractor = read('src/main/media/document-text.ts')
  const fileBody = read('src/renderer/src/nodes/specs/bodies/file.tsx')

  it('导入判定与节点展示共用 BINARY_DOC_EXTS，不再各写一份扩展名', () => {
    expect(mime).toContain(
      'export const BINARY_DOC_EXTS: readonly string[] = [...OOXML_DOC_EXTS, ...PDF_DOC_EXTS]'
    )
    expect(repo).toContain('BINARY_DOC_EXTS.includes(ext)')
    expect(fileBody).toContain('const PARSABLE_EXTS = [...INLINE_TEXT_EXTS, ...BINARY_DOC_EXTS]')
    // 渲染层一旦重新直接引用 OOXML 清单，PDF 抽出的正文就会被显示成"不解析"。
    expect(fileBody).not.toContain('OOXML_DOC_EXTS')
  })

  it('旧版二进制格式仍不解析，"不解析"分支保持可达', () => {
    expect(mime).toContain(
      "export const OOXML_DOC_EXTS: readonly string[] = ['.docx', '.xlsx', '.pptx']"
    )
    expect(extractor).toContain("if (!OOXML_DOC_EXTS.includes(ext)) return ''")
  })

  it('PDF 抽取不读系统字体，抽完即释放 loadingTask', () => {
    expect(extractor).toMatch(
      /getDocumentProxy\(new Uint8Array\(buf\), \{\s*useSystemFonts: false,\s*verbosity: 0\s*\}\)/
    )
    expect(extractor).toContain('await doc.loadingTask.destroy()')
    expect(extractor).toContain('const MAX_PDF_PAGES = 300')
  })

  it('多页 PDF 与 PPT 同构：页码按原始页序标注，空页不顶错位', () => {
    expect(extractor).toContain('.map((page, index) => ({ index, body:')
    expect(extractor).toContain('第 ${page.index + 1} 页')
  })
})

describe('v1.2 §16.22 文本节点空态可发现，分镜保留取数来源', () => {
  const textBody = read('src/renderer/src/nodes/specs/bodies/text.tsx')
  const storyboardBody = read('src/renderer/src/nodes/specs/bodies/storyboard.tsx')

  it('文本节点呈现用户正文或空态编辑入口，不显示连线或批量视角提示', () => {
    const body = stripComments(textBody)
    for (const removed of ['node-hint', 'node-wiring', 'slash-cmd', '批量视角']) {
      expect(body).not.toContain(removed)
    }
    expect(body).toContain('输入文本')
    expect(body).toContain('shape.props.text ? (')
    expect(stripComments(app)).not.toContain('.slash-cmd-')
  })

  it('分镜板按真实连线给出取数来源（in-json / in-text）', () => {
    expect(storyboardBody).toMatch(/countIncomingConnections\(editor, shape\.id, 'in-json'\)/)
    expect(storyboardBody).toMatch(/countIncomingConnections\(editor, shape\.id, 'in-text'\)/)
    // 必须响应式读取，否则连上上游后事实行会停在旧值。
    expect(storyboardBody).toMatch(/useValue\(\s*\n?\s*'storyboard in-json inputs'/)
    expect(storyboardBody).toContain('node-wiring')
  })

  it('覆盖用户手改镜头这件事写在卡片上，旧的空态指令文案清零', () => {
    expect(storyboardBody).toContain('运行会用它覆盖本卡片的')
    expect(storyboardBody).toContain('运行会跳过')
    expect(stripComments(storyboardBody)).not.toContain('将脚本节点连入此节点')
  })
})

describe('v1.2 §16.23 图片族：遮罩与画幅按网关真实发送字段呈现，缺输入结论按真实连线', () => {
  const caps = read('src/shared/image-capabilities.ts')
  const editShared = read('src/shared/image-edit.ts')
  const editBody = read('src/renderer/src/nodes/specs/bodies/image-edit.tsx')
  const cropBody = read('src/renderer/src/nodes/specs/bodies/image-crop.tsx')
  const splitBody = read('src/renderer/src/nodes/specs/bodies/image-split.tsx')
  const editExecutor = read('src/shared/engine/executors/imageEdit.ts')
  const gateway = read('src/main/gateway/image.ts')
  const sidePanel = read('src/renderer/src/canvas/CanvasSidePanel.tsx')

  it('P 图的两个控件各由一条「网关会不会发」的判定决定', () => {
    expect(caps).toContain(
      'export function imageEditSendsMask(capabilities: ImageCapabilities): boolean'
    )
    expect(caps).toContain("return capabilities.driver !== 'toapis-task'")
    expect(caps).toContain(
      "return capabilities.driver === 'toapis-task' || capabilities.forwardsAspectRatio"
    )
    expect(editBody).toContain(
      'const sendsMask = capabilities ? imageEditSendsMask(capabilities) : false'
    )
    expect(editBody).toContain('const visibleTools = sendsMask ? TOOLS : TOOLS.filter(')
    expect(editBody).toContain('{sendsMask && (')
    expect(editBody).toContain('{sendsRatio && !gif && (')
    expect(editBody).toContain('{capabilities && !gif && capabilities.resolutions.length > 0 && (')
    expect(editBody).toContain('<GenerationImageOptions')
    // 隐藏控件不能把用户已经画好的遮罩变成静默失效。
    expect(editBody).toContain('当前模型通道不接收遮罩字段')
  })

  it('执行器里那句「仅修改遮罩区域」的提示词只在遮罩真的发送时出现', () => {
    expect(editExecutor).toContain('const sendsMask = imageEditSendsMask(')
    expect(editExecutor).toContain("config.mask?.enabled && sendsMask ? '请仅修改遮罩指定区域")
    // 无条件拼接该句会让模型以为收到了一个并不存在的输入。
    expect(stripComments(editExecutor)).not.toMatch(/^\s*config\.mask\?\.enabled \? '请仅修改遮罩/m)
  })

  it('画幅只有一份来源：选项取能力表，比例不再镜像进 size', () => {
    expect(editBody).toContain('const ratioOptions: ImageEditAspectRatio[] = capabilities?.ratios')
    expect(stripComments(editShared)).not.toContain('IMAGE_EDIT_ASPECT_RATIOS')
    expect(editShared).toContain('isImageAspectRatio(typeof raw.size ===')
    // 网关两条通道各自把画幅写进自己的字段：TOAPIS 用 size，兼容网关用 aspectRatio。
    expect(gateway).toContain("if (capabilities.driver === 'toapis-task')")
    expect(gateway).toContain('providerOptions.aspectRatio = input.config.aspectRatio')
    // 同步接口只接受像素尺寸：比例串绝不能当 size 发出去。
    expect(gateway).toContain("/^\\d+x\\d+$/.test(input.size ?? '')")
  })

  it('缺输入结论只有一处实现，并按真实连线区分「未连线」与「无产出」', () => {
    expect(sharedBodies).toContain('export function useSourceWiringNotice(')
    expect(sharedBodies).toContain('countIncomingConnections(editor, shapeId as TLShapeId, portId)')
    expect(sharedBodies).toContain('未连线，运行会跳过')
    expect(sharedBodies).toContain('但上游还没有产出')
    for (const [name, source] of [
      ['image-edit', editBody],
      ['image-crop', cropBody],
      ['image-split', splitBody]
    ] as const) {
      expect(source, name).toContain("useSourceWiringNotice(editor, shape.id, 'in-image', '原图')")
      // 教学式指令文案不能留在任何一处空态里。
      expect(stripComments(source), name).not.toContain('请从图片或生图节点连线')
    }
  })

  it('续跑的下游节点标题统一为「视频生成」', () => {
    expect(stripComments(sharedBodies)).not.toContain('图片生成视频')
    expect(stripComments(sidePanel)).not.toContain('图片生成视频')
    expect(sharedBodies).toContain("{ type: 'video', label: '视频生成'")
  })
})

describe('v1.2 §16.24 本地媒体产物只写人话：内部 ID、mime 与枚举不进文案', () => {
  const values = read('src/shared/engine/values.ts')
  const cropExecutor = read('src/shared/engine/executors/imageCrop.ts')
  const splitExecutor = read('src/shared/engine/executors/imageSplit.ts')
  const videoExecutor = read('src/shared/engine/executors/videoTransforms.ts')
  const cropBody = read('src/renderer/src/nodes/specs/bodies/image-crop.tsx')
  const contractPanel = read('src/renderer/src/canvas/NodeContractPanel.tsx')
  const localExecutors = [
    ['imageCrop', cropExecutor],
    ['imageSplit', splitExecutor],
    ['videoTransforms', videoExecutor]
  ] as const

  it('产物命名只有一个来源：mediaDisplayName + 各执行器的动作前缀', () => {
    expect(values).toContain('export function mediaDisplayName(')
    for (const [name, source] of localExecutors) {
      expect(source, name).toContain('mediaDisplayName(')
    }
    // 标题必须落在源节点名上，固定资产名会让每张结果卡长得一模一样。
    expect(cropExecutor).toContain('（裁')
    expect(videoExecutor).toContain('（帧）')
    expect(videoExecutor).toContain('（截）')
    expect(videoExecutor).toContain('（音）')
    expect(stripComments(videoExecutor)).not.toContain("'视频帧'")
  })

  it('执行器里的每个 local: 引擎 ID 都在 UI 侧登记了人话标签', () => {
    const ids = new Set<string>()
    for (const file of readdirSync(resolve(root, 'src/shared/engine/executors'))) {
      if (!file.endsWith('.ts')) continue
      for (const match of read(`src/shared/engine/executors/${file}`).matchAll(/'local:[a-z-]+'/g))
        ids.add(match[0].slice(1, -1))
    }
    expect(ids.size).toBeGreaterThan(0)
    for (const id of [...ids].sort()) expect(sharedBodies, id).toContain(`'${id}':`)
  })

  it('来源标签只有一个出口，未登记的 local ID 也不外泄', () => {
    expect(sharedBodies).toContain('export function mediaSourceLabel(')
    expect(sharedBodies).toContain("modelKey.startsWith('local:')")
    expect(sharedBodies).toContain('LOCAL_ENGINE_SOURCE_LABELS[modelKey] ?? fallback')
    // 徽章与来源摘要都不能再把原始 modelKey 当文案打印。
    expect(stripComments(sharedBodies)).not.toContain('{source?.modelKey}')
  })

  it('本地执行器的提示词里没有 mediaId 与内部枚举', () => {
    for (const [name, source] of localExecutors) {
      expect(source, name).not.toMatch(/\$\{source\.mediaId\}/)
      expect(stripComments(source), name).not.toContain('mode=')
    }
  })

  it('裁剪工作台显示原图名，重新裁剪入口指向「设置」而不是「运行」', () => {
    expect(cropBody).toContain("输入：{source.name?.trim() || '未命名图片'}")
    expect(stripComments(cropBody)).not.toContain('输入：{source.mime}')
    expect(cropBody).toContain('在右侧「设置」中重新裁剪')
    for (const file of readdirSync(resolve(root, 'src/renderer/src/nodes/specs/bodies'))) {
      // 「在右侧「运行」里改配置」是错的：节点工作台在「设置」页，「运行」只有历史。
      expect(stripComments(read(`src/renderer/src/nodes/specs/bodies/${file}`)), file).not.toMatch(
        /「运行」中/
      )
    }
  })

  it('试运行结果同样只写类型与来源名，不打印 mediaId', () => {
    expect(contractPanel).toContain('PORT_TYPE_LABELS[value.kind]')
    expect(stripComments(contractPanel)).not.toContain('${value.mediaId}')
  })
})

describe('v1.2 §16.25 卡片与设置面板共享文档真值，禁止挂载时快照', () => {
  const bodiesDir = 'src/renderer/src/nodes/specs/bodies'
  const cropBody = read(`${bodiesDir}/image-crop.tsx`)
  const editBody = read(`${bodiesDir}/image-edit.tsx`)
  const splitBody = read(`${bodiesDir}/image-split.tsx`)
  const panels = [
    ['image-crop.tsx', cropBody],
    ['image-edit.tsx', editBody],
    ['image-split.tsx', splitBody]
  ] as const
  const browserGate = read('scripts/test-browser-panel-sync.cjs')

  it('配置读取只有一个响应式出口 useStoredNodeConfig', () => {
    expect(sharedBodies).toContain('export function useStoredNodeConfig(')
    // 必须走 useValue（文档变化要重算），而不是挂载时 getShape 一次。
    expect(sharedBodies).toContain('readNodeConfig(current)')
    for (const [file, source] of panels) {
      expect(source, file).toContain('useStoredNodeConfig(editor, shape.id)')
    }
  })

  it('任何节点面板都不许把 config 拷进只在挂载时取一次的 useState', () => {
    for (const file of readdirSync(resolve(root, bodiesDir))) {
      if (!file.endsWith('.tsx')) continue
      const source = stripComments(read(`${bodiesDir}/${file}`))
      expect(source, file).not.toMatch(/useState\(\s*\(\)\s*=>\s*parse[A-Za-z]*Config\(/)
      expect(source, file).not.toMatch(/useState\([^)]*readNodeConfig/)
    }
  })

  it('手势预览用可清除的 overlay，落库和抬手都必须交还文档', () => {
    // 覆盖值只活在一次拖拽里：save() 落库后必须清空，否则残影会变成新的过期快照。
    expect(cropBody).toContain('const config = dragConfig ?? docConfig')
    expect(cropBody).toContain('setDragConfig(null)')
    expect(editBody).toContain('const config = overlay ?? docConfig')
    expect(stripComments(editBody)).toMatch(/const save = [\s\S]{0,120}setOverlay\(null\)/)
    // 抬手但不落库的分支（起笔即松手）同样要清掉预览。
    expect(editBody).toContain('setOverlay(null)')
  })

  it('真实浏览器门禁存在：卡片写入必须反映到面板，面板写入不得回退卡片', () => {
    expect(read('package.json')).toContain('"test:browser-panel-sync"')
    expect(browserGate).toContain('label:has-text("行数")')
    expect(browserGate).toContain('卡片改行数后面板必须跟随（过期快照缺陷）')
    expect(browserGate).toContain('面板写面积不得回退卡片行数')
  })
})

describe('v1.2 §16.26 导入落空要有去向说明，输入上限等于引擎上限', () => {
  const bodies = 'src/renderer/src/nodes/specs/bodies'

  it('单资产导入只剩一个出口，不再各自取第一个匹配项', () => {
    for (const file of ['image.tsx', 'video.tsx', 'audio.tsx', 'file.tsx', 'tts.tsx']) {
      const source = stripComments(read(`${bodies}/${file}`))
      expect(source, file).toContain('pickImportedAsset({')
      // .find() 会静默丢掉多选的其余文件，正是本轮修掉的缺陷形状。
      expect(source, file).not.toMatch(/assets\.find\(/)
    }
    // 文件导入只经过同一个筛选出口。
    // 2026-11-02 用户裁决：克隆节点去掉「辅助提示音」入口，只剩参考语音一个上传口；
    // uploadAudio 的 prompt 参数保留给旧配置与网关协议，但 UI 不再调用 uploadAudio(true)。
    const tts = read(`${bodies}/tts.tsx`)
    expect(tts.match(/pickImportedAsset\(\{/g)).toHaveLength(1)
    expect(tts).toContain('uploadAudio(false)')
    expect(tts).not.toContain('uploadAudio(true)')
  })

  it('多出的文件说明去向并真的刷进素材库，取消选择保持静默', () => {
    expect(sharedBodies).toContain('已导入项目素材库')
    expect(sharedBodies).toContain('useMediaStore.getState().refresh(projectId)')
    expect(sharedBodies).toContain('导入失败：')
    // assets 为空 = 用户点了取消，这时报「请选对文件」是错的。
    expect(sharedBodies).toContain('if (result.assets.length > 0) toast(mismatch)')
  })

  it('拆分列数上限取自解析用的同一个函数', () => {
    const parser = read('src/shared/image-split.ts')
    expect(parser).toContain('export function maxImageSplitColumns(')
    expect(parser).toContain('Math.min(requestedColumns, maxImageSplitColumns(rows))')
    const splitBody = stripComments(read(`${bodies}/image-split.tsx`))
    expect(splitBody).toContain('max={maxImageSplitColumns(config.rows)}')
    expect(splitBody).toContain('const columnCap = maxImageSplitColumns(config.rows)')
    expect(splitBody).toContain('max={columnCap}')
    // 「列数」写死 64 就是漂移源头：解析会按行数下调，界面不许先答应下来。
    expect(splitBody).not.toMatch(/列数\s*<input[\s\S]{0,120}max="64"/)
    // 2026-11-07：上限由控件约束，侧栏不再铺重复解释。
    expect(splitBody).not.toContain('行时列数最多')
  })

  it('真实浏览器门禁存在：多选导入的其余文件必须被交代', () => {
    const gate = read('scripts/test-browser-media-import.cjs')
    expect(read('package.json')).toContain('"test:browser-media-import"')
    expect(gate).toContain('一次只用一张图片：另外 1 个已导入项目素材库')
    expect(gate).toContain('canvas-studio.browser-demo.media.v1')
  })
})

describe('v1.2 §16.27 分镜板：解析只有一份，空态与非分镜正文分开说', () => {
  const boardBody = stripComments(read('src/renderer/src/nodes/specs/bodies/storyboard.tsx'))
  const boardExecutor = stripComments(read('src/shared/engine/executors/storyboard.ts'))
  const boardEditor = stripComments(read('src/renderer/src/nodes/storyboard-editor.ts'))

  it('卡片、执行器、编辑模型共用共享层解析，不再各写一份', () => {
    // 卡片自己写一份字段白名单，就是一次逐镜编辑把 sound/camera 静默写丢的根源。
    expect(boardBody).toContain('readStoryboardText')
    expect(boardBody).toContain('parseStoryboardData')
    expect(boardBody).not.toMatch(/function parseStoryboard\(/)
    expect(boardExecutor).not.toMatch(/function parseStoryboard\(/)
    expect(boardExecutor).toContain("from '../helpers'")
    expect(boardEditor).toContain('export type StoryboardShot = ShotShape')
    expect(boardEditor).not.toContain('imageMediaId')
  })

  it('空卡片与「有正文但不是分镜」分开提示，执行器同样分路给原因', () => {
    expect(boardBody).toContain('本卡片为空，运行会跳过')
    expect(boardBody).toContain('正文不是分镜数据（需要 shots 数组），运行会失败')
    expect(boardExecutor).toContain('本卡片正文不是分镜 JSON')
    expect(boardExecutor).toContain('in-json 输入不是分镜数据')
    // 一句「无分镜数据」让用户去猜是没连线还是 JSON 写错，正是本轮修掉的假提示形状。
    expect(boardExecutor).not.toContain('无分镜数据')
  })

  it('永久为空的镜头缩略图连同假提示一起删除', () => {
    expect(boardBody).not.toContain('storyboard-thumb')
    expect(boardBody).not.toContain('请通过分镜批量生图工作流生成媒体')
    expect(app).not.toContain('.storyboard-thumb')
    expect(app).not.toContain('sb-pulse')
  })

  it('分镜工具条只保留直接操作，端口语义交给卡片端口与详情面板', () => {
    // 「分镜→批量生图」模板里没有分镜板节点，指它是误导。
    expect(boardBody).not.toContain('分镜→批量生图')
    expect(boardBody).not.toContain('编辑结果通过右侧「分镜数据」端口输出给下游节点')
    expect(boardBody).toContain('编辑 JSON')
    expect(boardBody).not.toMatch(/>\s*JSON\s*</)
    // 不写 JSON 也要能开工：空态必须给「新增镜头」出口。
    expect(
      stripComments(boardBody.match(/if \(shotCount === 0\)[\s\S]*?\n {2}\}/)?.[0] ?? '')
    ).toContain('新增镜头')
  })
})

describe('v1.2 §16.27 浏览器门禁存在：逐镜编辑必须保住镜头额外字段', () => {
  const gate = read('scripts/test-browser-storyboard.cjs')

  it('门禁已注册并断言 sound/camera 活过编辑与空态出口', () => {
    expect(read('package.json')).toContain('"test:browser-storyboard"')
    expect(gate).toContain('编辑第 1 镜不得写丢第 1 镜的 sound')
    expect(gate).toContain('未编辑的镜头必须原样保留 camera')
    expect(gate).toContain('空分镜板必须给出「新增镜头」出口')
    expect(gate).toContain('请通过分镜批量生图工作流生成媒体')
  })
})

describe('v1.2 §16.28 3D 预演台：读文档真值、连线数上按钮、只摆画面在变的控件', () => {
  const studio = stripComments(read('src/renderer/src/canvas/DirectorStudioPanel.tsx'))
  const directorFrame = stripComments(read('src/renderer/src/canvas/director-frame.ts'))
  const viewport3d = stripComments(read('src/renderer/src/canvas/Director3DViewport.tsx'))
  const dataLayer = read('src/shared/director-data.ts')
  const studioExecutor = stripComments(read('src/shared/engine/executors/director.ts'))
  const studioCard = stripComments(read('src/renderer/src/nodes/specs/bodies/director.tsx'))
  // 「构图与参考」整组：从组名到组内最后一句提示，是门控是否成立的最小现场。
  const guidesGroup = studio.match(/构图与参考[\s\S]*?参考图仅供构图对照/)?.[0] ?? ''

  it('面板不持有挂载快照，工程、发布记录与连线数都从文档响应式读取', () => {
    expect(studio).toContain('const project = useValue(')
    expect(studio).toContain('const published = useValue<DirectorPublishRecord | null>(')
    expect(studio).toContain('const inputCounts = useValue(')
    // 换 shapeId 时必须整块重建，否则面板带着上一个节点的工程去保存当前节点。
    expect(canvasEditor).toMatch(/<DirectorStudioPanel\s*\n\s*key=\{nodePanelShapeId\}/)
    expect(studio).not.toMatch(/const \[project, setProject\]/)
    expect(studio).not.toMatch(/const \[published, setPublished\]/)
  })

  it('同步按钮上写的是三个端口的真实连线数，没连线不给点', () => {
    expect(studio).toContain("countIncomingConnections(editor, shapeId, 'in-storyboard')")
    expect(studio).toContain("countIncomingConnections(editor, shapeId, 'in-reference-images')")
    expect(studio).toContain("countIncomingConnections(editor, shapeId, 'in-camera-preset')")
    expect(studio).toContain('disabled={wiredInputCount === 0}')
    expect(studio).toContain('同步连线输入（分镜 {inputCounts.storyboard}')
    expect(studio).toContain('分镜、场景参考图、机位参数三个输入端口都没有连线，连上之后才能同步')
  })

  it('执行器按原因分路说清楚，不再把「连了线没同步」讲成读不到', () => {
    expect(studioExecutor).toContain('inputPackets(ctx.inputs, port)')
    expect(studioExecutor).toContain('连线不会自动变成镜头，请在预演台点「同步连线输入」后发布')
    expect(studioExecutor).not.toContain('请打开导演台后重新发布')
    // 端口说明也必须写明要手动同步，否则连线看起来和数据节点完全一样。
    expect(specs).toContain('连线后需在 3D 预演台点「同步连线输入」才会成为镜头')
  })

  it('只有画面真的会变的控件才摆出来：2D 专属项在 3D 只留一句去向', () => {
    expect(guidesGroup).toContain("viewportMode === '3d' ? (")
    expect(guidesGroup).toContain('三分线、安全框、视线高度与参考图透明度只在 2D 取景器绘制')
    // 开关必须排在 3D 分支之后（3D 那一支只有提示文字）。
    expect(guidesGroup.indexOf("viewportMode === '3d' ? (")).toBeLessThan(
      guidesGroup.indexOf('director-guide-toggles')
    )
    expect(studio).toMatch(/viewportMode === '2d' && \(\s*<AppSelect[\s\S]{0,200}姿态/)
    // 3D 视口压根不消费这些字段——上面所有门控的事实来源。
    expect(viewport3d).not.toMatch(/\.pose\b/)
    expect(viewport3d).not.toContain('referenceOpacity')
    expect(viewport3d).not.toContain('guides')
  })

  it('焦距与时长只有一个真值，切片时长由镜头时长夹出来', () => {
    // 2026-11-02：两行改成统一 NumberStepper 后不再有 event.target，
    // 但「上限取自同一常量 + 空值回退默认」这两条语义必须保留。
    expect(studio).toContain('max={DIRECTOR_FOCAL_RANGE_MM[1]}')
    expect(studio).toMatch(/Math\.min\(\s*DIRECTOR_FOCAL_RANGE_MM\[1\],\s*raw \|\| 35\s*\)/)
    expect(studio).toContain('max={DIRECTOR_DURATION_RANGE_SEC[1]}')
    expect(studio).toMatch(/Math\.min\(\s*DIRECTOR_DURATION_RANGE_SEC\[1\],\s*raw \|\| 5\s*\)/)
    // WebM 导出与界面同一上限：曾经界面 10 秒、告警 12 秒、导出又截成 10 秒。
    // 2026-11-08：画面绘制与预演录制抽到 director-frame.ts（GUI 与外部授权发布共用同一实现），
    // 因此这条断言改查真正拥有该表达式的模块；面板里不得再出现第二份上限换算。
    expect(directorFrame).toContain('DIRECTOR_DURATION_RANGE_SEC[1] * 1000')
    expect(studio).not.toContain('DIRECTOR_DURATION_RANGE_SEC[1] * 1000')
    expect(studio).not.toMatch(/焦距[\s\S]{0,200}max="200"/)
    expect(dataLayer).toContain('durationSec: directorCutDurationSec(shot)')
    // 切片沿用自己的旧秒数，就是「时长」和「导出整段」分叉的现场。
    expect(dataLayer).not.toContain('cut?.durationSec ?? shot.camera.durationSec')
    expect(dataLayer).toContain('directorShotWarnings')
  })

  it('发布状态一句人话只有一份，卡片与面板共用', () => {
    expect(dataLayer).toContain('export function directorPublishDrift(')
    expect(dataLayer).toContain('export function directorPublishStateText(')
    expect(studio).toContain('directorPublishStateText(project, published, shot.id)')
    expect(studioCard).toContain('directorPublishStateText(project, publish, active.id)')
    // 卡片自己写死「已发布」时，另一个镜头的发布会冒充当前镜头。
    expect(studioCard).not.toContain('已发布，可供下游使用')
  })

  it('图标进契约、工作区进按钮，名字只有一个来源', () => {
    // info 图标曾把导演台跳去工作区，7 个端口的契约就没有任何入口了。
    // 2026-10-05：面板默认页从「概览」改为「设置」——参数配置是高频操作。
    expect(nodeCardView).toContain(".open('contract', shape.id, 'settings')")
    expect(nodeCardView).not.toMatch(/nodeType === 'director'/)
    // 标题与 openNodePanel 的去向必须一致，否则 tooltip 是假提示。
    expect(nodeCardView).toContain('title="查看节点详情与设置"')
    expect(nodeCardView).toContain('aria-label="打开节点说明"')
    for (const source of [studio, studioCard, studioExecutor, stripComments(nodeCardView)]) {
      expect(source).not.toContain('导演台')
    }
    expect(read('src/shared/structured-data.ts')).not.toContain('导演台')
    expect(studio).toContain('aria-label="关闭 3D 预演台"')
    expect(studio).toContain("toast('3D 预演台至少保留一个镜头')")
  })
})

describe('v1.2 §16.28 浏览器门禁存在：预演台必须跟随文档、夹住区间、按视角摆控件', () => {
  const gate = read('scripts/test-browser-director-studio.cjs')

  it('门禁已注册并断言撤销跟随、区间夹取与 2D 专属门控', () => {
    expect(read('package.json')).toContain('"test:browser-director-studio"')
    expect(gate).toContain('const FOCAL_MAX =')
    expect(gate).toContain('const DURATION_MAX =')
    expect(gate).toContain('同步连线输入（分镜0·参考图0·机位0）')
    expect(gate).toContain('3D 视口不得摆出只有 2D 消费的三分线开关')
    expect(gate).toContain('撤销后面板必须跟随文档焦距')
    expect(gate).toContain('卡片必须跟随面板写进文档的焦距（过期快照缺陷的形状）')
    expect(gate).toContain('尚未发布输出')
  })
})

describe('v1.2 §16.30 文档真值节点：跳过运行不得静音输出，卡片要说清正文与连线的关系', () => {
  const nodeValues = read('src/renderer/src/nodes/nodeValues.ts')
  const registry = read('src/renderer/src/nodes/registry.tsx')
  const textBody = read('src/renderer/src/nodes/specs/bodies/text.tsx')
  const lf = (source: string): string => source.replace(/\r\n/g, '\n')

  it('契约声明 outputSource，缺省仍是 run：旧的「失败运行不暴露产物」语义一字未动', () => {
    expect(registry).toMatch(/outputSource\?:\s*'run'\s*\|\s*'document'/)
    expect(nodeValues).toMatch(/if \(spec\?\.outputSource !== 'document'\) \{/)
    // 静音闸门仍在，只是不再作用在 document 型上。
    expect(nodeValues).toContain("if (lastRun && lastRun.status !== 'success') return {}")
  })

  it('只有投影完全只读 props 的文本 / 资产节点才声明 document', () => {
    const source = lf(specs)
    for (const projection of [
      'projectTextOutputs',
      'projectImageOutputs',
      'projectVideoAssetOutputs',
      'projectAudioOutputs',
      'projectFileOutputs'
    ]) {
      expect(source).toContain(`projectOutputs: ${projection},\n    outputSource: 'document',`)
    }
    // 操作节点（产物来自运行结果）不得被顺手改成 document。
    expect(source).not.toContain('projectOutputs: projectImageCropOutputs,\n    outputSource:')
    expect(source).not.toContain('projectOutputs: projectVideoOutputs,\n    outputSource:')
  })

  it('文本卡片空态提供可发现的编辑入口，连线语义仍由契约处理', () => {
    const body = stripComments(textBody)
    expect(body).not.toContain('countIncomingConnections')
    expect(body).not.toContain('node-wiring')
    expect(body).toContain('输入文本')
    expect(specs).toContain('上游文本在运行时并入正文，再经 out-text 输出。')
  })

  it('资产节点的导入即生效由契约保障，空态不再重复说明，运行遮罩不承诺生成', () => {
    for (const body of ['video', 'image', 'file', 'audio']) {
      const source = stripComments(read(`src/renderer/src/nodes/specs/bodies/${body}.tsx`))
      expect(source).not.toContain('导入后下游即可取用')
      expect(source).not.toContain('不需要运行本节点')
    }
    expect(stripComments(nodeCardView)).not.toContain('正在处理输入和生成输出')
    expect(nodeCardView).toContain('<GenerationLoadingOverlay')
    expect(nodeCardView).toContain('title={executionTitle}')
  })
})

describe('2026-11-02 空模型引导统一身份块', () => {
  const bodySource = (name: string): string =>
    read(`src/renderer/src/nodes/specs/bodies/${name}.tsx`)

  // 现行 §6 的直接打开行为由 no-model-hint.test.tsx 和浏览器验收覆盖。

  it('各节点调用点不再传 presetIds', () => {
    for (const name of ['video', 'image-gen', 'image-edit', 'chat', 'aiProcess']) {
      expect(bodySource(name).replace(/\s/g, ''), name).not.toContain('presetIds=')
    }
    expect(app).not.toContain('.gen-empty-presets')
  })
})

describe('模型目录：已有连接可直接管理模型', () => {
  const catalog = read('src/renderer/src/gateway/ModelCatalogPanel.tsx')
  const modelHost = read('src/main/model-host/sqlite-model-host.ts')
  const modelIpc = read('src/main/ipc/models.ipc.ts')
  const contracts = read('src/shared/contracts/index.ts')

  it('不再把连接、模型和验证伪装成固定三步，已有连接直接显示模型操作', () => {
    expect(catalog).not.toContain('添加模型步骤')
    expect(catalog).toContain("{ value: 'text', label: '文本模型'")
    expect(catalog).toContain("{ value: 'design', label: '音色设计'")
    expect(catalog).toContain('编辑连接')
    expect(catalog).toContain('拉取可用模型')
    expect(catalog).toContain('export function ModelCatalogEditor')
    expect(catalog).toContain('if (!close) return editor')
  })

  it('删除模型会同时清除所有功能绑定与验证记录', () => {
    expect(contracts).toContain("deleteDefinitions: 'models:definitions:delete-many'")
    expect(modelIpc).toContain('IPC.models.deleteDefinitions')
    expect(modelHost).toContain('deleteModel(modelDefinitionId: string): boolean')
    expect(modelHost).toContain('DELETE FROM model_feature_bindings WHERE model_definition_id = ?')
    expect(modelHost).toContain('DELETE FROM model_validations WHERE model_definition_id = ?')
    expect(modelHost).toContain('DELETE FROM model_definitions WHERE id = ?')
    expect(catalog).toContain('删除所选（{selected.size}）')
    expect(catalog).toContain('window.api.models.deleteDefinitions')
  })
})

describe('v1.3 底部操作区持有 8px 留白', () => {
  it('token、变量注入与 CSS 消费三层齐全，中间容器不得再叠加内边距', () => {
    expect(nodeUiTokens).toContain('bottomInset: 8')
    expect(nodeCardView).toContain(
      "['--node-action-bottom-inset' as string]: `${NODE_UI.actionBar.bottomInset}px`"
    )
    expect(imageGenAdaptive).toMatch(/\.gen-panel\s*\{[^}]*padding:\s*0/)
    // v1.5 卡片有 1px 外框：内容留白 7px + 外框 1px = 距卡体外沿 8px。
    expect(read('src/renderer/src/canvas/node-presentation.css')).toContain(
      'padding: 8px var(--node-standard-padding) 7px'
    )
    // 操作经 portal 进入独立底栏，表单不再重复留底边距。
    expect(app).toMatch(/\.gen-go\s*\{[^}]*margin-bottom:\s*0/)
    // 这两层容器一旦出现 padding-bottom，实际留白就不再是 8px，规格即被破坏。
    expect(foundation).not.toMatch(/\.node-body\s*\{[^}]*padding-bottom/)
    expect(foundation).not.toMatch(/\.node-body-content\s*\{[^}]*padding-bottom/)
  })
})

// 循环扇出呈现裁决（用户 2026-11-16）：循环居中、分支上下对称均分；每条分支以产出节点
// 身份呈现「AI 处理 → 生图 → 预览」只读运行快照；定义链抬到扇出上方；溯源箭头不是数据边。
describe('循环扇出对称分支与只读运行快照', () => {
  const lanes = read('src/renderer/src/canvas/iteration-lanes.ts')
  const snapshotBody = read('src/renderer/src/canvas/IterationSnapshotBody.tsx')

  it('分支以循环中心为轴对称均分，奇数项中间分支对齐循环', () => {
    expect(lanes).toContain('const centerY = base.y + base.h / 2')
    expect(lanes).toContain('const fanTop = centerY - total / 2')
    expect(lanes).toContain(
      'const tops = Array.from({ length: n }, (_, index) => fanTop + index * pitch)'
    )
  })

  it('快照卡内核仍是文本节点，按产出身份覆盖且固定默认档高度', () => {
    expect(lanes).toContain("nodeType: 'text'")
    expect(lanes).toContain('iterationLaneRole: role')
    expect(lanes).toContain("nodeHeightMode: 'manual'")
    expect(lanes).toContain('h: ITERATION_LANE_BRANCH_H')
    expect(nodeCardView).toContain('const iterationSnapshot = readIterationSnapshot(shape)')
    expect(nodeCardView).toContain(
      'const identitySpec = iterationSnapshot ? getNodeType(iterationSnapshot.role) : spec'
    )
    expect(nodeCardView).toContain('const titleEditable = !iterationSnapshot')
    expect(nodeCardView).toContain('<IterationSnapshotBody shape={shape} />')
    expect(snapshotBody).toContain('iteration-snapshot-badge')
  })

  it('循环→分支溯源箭头只有绑定没有端口 meta，不进语义图且可随项目保存', () => {
    expect(lanes).toContain('iterationProvenance: loopId')
    expect(lanes).not.toContain('fromPort:')
    expect(graph).toContain("if (typeof shape.meta?.iterationProvenance === 'string') continue")
    expect(canvasEditor).toContain(
      "if (shape.type === 'arrow' && typeof shape.meta?.iterationProvenance === 'string') return true"
    )
  })

  it('分支连线是串行链：快照卡隐藏自动溯源线，循环→AI处理→生图，生图→预览走产物溯源', () => {
    // 快照卡不得再触发「循环→快照」的自动溯源线（重复且语义错误）
    expect(lanes).toContain('artifactLinkHidden: true')
    // 每分支两条显式箭头：循环→AI 处理、AI 处理→生图
    expect(lanes).toContain('createLaneArrow(editor, loop, aiCardId, loop.id, index)')
    expect(lanes).toContain('createLaneArrow(editor, aiShape, genCardId, loop.id, index)')
    // 生图→预览的溯源线颜色按快照身份取，不用内核文本节点色
    const edgeLayer = read('src/renderer/src/canvas/data-edge-projection.ts')
    expect(edgeLayer).toContain('const producerSnapshot = readIterationSnapshot(producer)')
    expect(edgeLayer).toContain('? getNodeType(producerSnapshot.role)')
    // tldraw 箭头本体是隐藏载体：泳道箭头必须由 DataEdgeLayer 绘制才可见
    expect(edgeLayer).toContain(
      "typeof arrow.meta?.iterationProvenance === 'string' && start && end"
    )
  })

  it('定义链抬到扇出上方让出中心行，重跑清理快照与溯源箭头', () => {
    expect(lanes).toContain('export function liftIterationBodyDefinition')
    expect(lanes).toContain('const targetY = fanTop - maxH - 60')
    expect(lanes).toContain("(shape.type === 'node-card' || shape.type === 'arrow')")
  })
})

// 2026-11-19 用户裁决：连线不得夺走节点原有的编辑能力。生图节点的提示词框是
// 本节点自己的输入，连了上游也必须可编辑（上游输入走顶部引用）；AI 处理
// 卡片必须同时呈现输入（只读）与输出，不能运行一次就折损成单一结果投影。
describe('2026-11-19 用户裁决：连线不得改变节点原有的能力', () => {
  const imageGen = read('src/renderer/src/nodes/specs/bodies/image-gen.tsx')
  it('生图提示词框始终可编辑：不因连接上游而只读，上游输入走顶部引用', () => {
    const src = stripComments(imageGen)
    expect(src).not.toContain('readOnly={!!autoPrompt}')
    expect(src).toContain('value={draft}')
    expect(src).not.toContain('<UpstreamInputPreview')
    expect(src).not.toContain('gen-prompt-merge-hint')
  })
  it('AI 处理通过公共栏显示引用，输出正文可原生选择', () => {
    expect(stripComments(aiProcess)).not.toContain('<UpstreamInputPreview')
    expect(stripComments(aiProcess)).toContain('ai-process-result-frame')
    expect(stripComments(aiProcess)).toContain('data-node-selectable-text="true"')
    expect(stripComments(sharedBodies)).not.toContain('upstream-input-preview')
  })
})
