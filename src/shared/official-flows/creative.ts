// Built-in graphs are editable blueprints. The anchor is always a real, user-bound media input.
// No account, private reference, generated result, fee approval or paid model is embedded.
import type { OfficialFlowDefinition } from './types'

type GraphNode = OfficialFlowDefinition['nodes'][number]
type GraphEdge = OfficialFlowDefinition['edges'][number]
type Shot = readonly [title: string, prompt: string]
const pitch = 430

const node = (
  nodeType: string,
  title: string,
  dx: number,
  dy: number,
  text = '',
  config = ''
): GraphNode => ({
  nodeType,
  title,
  dx,
  dy,
  w: 340,
  h: nodeType === 'image' ? 300 : 420,
  text,
  config
})
const refEdge = (fromIdx: number, toIdx: number): GraphEdge => ({
  fromIdx,
  toIdx,
  fromPort: 'out-image',
  toPort: 'in-images',
  connectOrder: 1
})

function generate(
  title: string,
  x: number,
  y: number,
  prompt: string,
  aspectRatio: '1:1' | '16:9' = '1:1'
): GraphNode {
  // One request per branch; don't force a particular connection or a reference-unsupported relay.
  return node(
    'image-gen',
    title,
    x,
    y,
    prompt,
    JSON.stringify({ requireReference: true, aspectRatio, count: 1 })
  )
}

function variation(
  slug: string,
  name: string,
  input: string,
  common: string,
  shots: readonly Shot[],
  aspectRatio: '1:1' | '16:9' = '1:1'
): OfficialFlowDefinition {
  const nodes: GraphNode[] = [node('image', input, -pitch / 2, 0)]
  const edges: GraphEdge[] = []
  shots.forEach(([title, instruction], i) => {
    nodes.push(
      generate(
        title,
        pitch / 2,
        (i - (shots.length - 1) / 2) * 500,
        [common, instruction, '只出这一张，不拼图，不加标题、边框或水印。'].join('\n'),
        aspectRatio
      )
    )
    edges.push(refEdge(0, i + 1))
  })
  return { id: 'official-' + slug + '-v1', name, category: 'creative', version: 1, nodes, edges }
}

const figure =
  '以@图片 1 为唯一人物母版，保留脸型五官、发型、肤色、体型、衣着纹理与不对称配饰的所在侧。'
const turn = figure + '中性站姿，全身入画，同一脚底基线与头身比例，平视镜头、均匀棚光、浅灰背景。'
const face = figure + '头肩近景，保持同一机位、镜头高度、头部朝向与光照。只改表情，五官比例不变。'
const action = figure + '保持同一风格、平视全身机位、脚下地平面及素色背景；只改指定的一项。'
const product =
  '以@图片 1 的同一件实物为依据，保留外轮廓、长宽比、材质、表面开孔和已有标识的位置。无依据的细节不要冒充实物；不添加文字、标签或第二件商品。'
const set =
  '以@图片 1 的同一场景为依据，锁定门窗、墙面、主要物件的相对位置、材质、时段和光向。只换机位，不镜像布景，不把不可见的区域当作实测几何。'

export const creativeFlows: OfficialFlowDefinition[] = [
  {
    id: 'official-character-master-v1',
    name: '人物标准设定',
    category: 'creative',
    version: 1,
    nodes: [
      node('image', '导入人物参考图', -pitch, 0),
      node(
        'ai-process',
        '提取可见的人物特征',
        0,
        -165,
        '',
        JSON.stringify({
          mode: 'text',
          system:
            '你是角色连续性记录员。只从实际输入图提取可见的脸型、发型、服装材质、主色、配件和位置，保留左右差异。用简短中文纯文本输出，不猜身份、年龄、人物经历或被挡住的细节；看不清项写未见。不输出绘图以外的说明。',
          temperature: 0.2,
          maxTokens: 400
        })
      ),
      generate(
        '中性全身母版',
        pitch,
        0,
        '参照@图片 1 的真实人物特征及上游可见特征记录，生成一张可作为后续各角度参考的完整人物设定图。平视正面，中性站姿，双手自然、不遮挡主要服装，头脚留边，柔光浅灰背景。保留原图的绘制风格、脸部与不对称配饰；未见处做低干扰的临时设计。不排版，不写字。'
      )
    ],
    edges: [
      refEdge(0, 1),
      refEdge(0, 2),
      { fromIdx: 1, toIdx: 2, fromPort: 'out-text', toPort: 'in-text' }
    ]
  },
  variation('character-turnaround', '人物三视图', '导入已确认人物母版', turn, [
    ['正视图', '镜头正对胸口，人物双肩正对镜头，双脚自然分开。'],
    [
      '左侧视图',
      '镜头位于人物左侧，严格九十度侧视，左颊和左耳朝镜头；头颈与衣摆的前后轮廓可辨，不镜像人物。'
    ],
    ['背视图（设计提案）', '从正后方观察，不回头、不露正脸。背部不可见细节仅作克制的设计提案。']
  ]),
  variation('character-expressions', '人物表情组', '导入已确认人物母版', face, [
    ['平静', '双眉舒展，目光安定，嘴唇自然合拢。'],
    ['开心', '眼角轻弯，面颊提起，嘴角上扬，喜悦而不夸张变形。'],
    ['生气', '眉头收紧，下颌略绷，目光集中，不改变头部姿势。'],
    ['惊讶', '眉毛抬高，双眼略睁，嘴微张，保留脸部辨识度。']
  ]),
  variation('character-action-wardrobe', '动作与服装设定', '导入已确认人物母版', action, [
    ['动作：伸手', '只变动作：左臂自然向前伸出，重心略前移，手部结构清晰；服装保持原样。'],
    ['动作：转身', '只变动作：身体转向自身右侧，视线跟随转身；服装保持原样。'],
    [
      '服装：外套变体',
      '只变服装：在原服装外加一件无标识、与原色调协调的短外套。沿用输入图的站姿与朝向，不改变动作。'
    ]
  ]),
  variation('product-reference', '道具与商品设定', '导入道具或商品原图', product, [
    ['正面棚拍', '正面产品照，白色背景，完整边缘与适度接触阴影。'],
    [
      '结构侧视（设计提案）',
      '从侧方拍摄，突出可证实的轮廓、厚度与连接关系；未见的侧面设计保持朴素。'
    ],
    ['使用场景', '商品主体完整置于符合用途的简洁环境，尺寸与支撑面可信，不添加人物或遮挡商品。']
  ]),
  variation(
    'scene-camera-coverage',
    '场景多机位',
    '导入已确认场景母版',
    set,
    [
      ['全景建立', '用平视广角全景建立空间关系，原图里的主要物件均有可辨位置。'],
      ['同轴中景', '从母版机位的同一轴侧向主要物件推近至中景，前后层级与光源方向不变。'],
      [
        '反向机位（设计提案）',
        '移至主物件另一侧回望原机位，前后景按实际空间交换；保留可辨空间锚点，不用简单水平翻转模拟。'
      ]
    ],
    '16:9'
  )
]
