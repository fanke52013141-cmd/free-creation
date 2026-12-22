import { firstFrameLoopBody } from './first-frame-steps'
import type { OfficialFlowDefinition } from './types'

const shotBrief = [
  '把用户的原始剧本拆成可编辑的分镜单。忠于人物、事件先后与台词，不添加未要求的情节；每镜只描述一个可拍摄的动作。',
  '只返回一个 JSON 对象 {"shots":[...]}。每镜填写稳定且唯一的 id（S01、S02…）、scene（画面）、camera（机位与景别）、duration（如 3s）、dialogue、sound、firstFramePrompt、assetIds。无台词用空字符串，assetIds 为逻辑资产名数组，不填路径、链接或媒体编号。',
  'firstFramePrompt 只写本镜起始瞬间：角色站位、朝向和视线、镜头相对位置、主体和物体当时可见的面。沿用已建立的空间关系。剧本没要求展示的文字不要让道具主动朝向观众。',
  '例如人物正面对镜低头看手机，画面只能看见手机背壳；必须让观众读到屏幕或试卷时，另设过肩或插入镜头，物体不倒转。首帧不画之后才发生的动作、对白字幕、分格拼图。'
].join('\n')

const node = (
  nodeType: string,
  title: string,
  dx: number,
  dy = 0,
  config?: object,
  w = 340,
  h = 300
): OfficialFlowDefinition['nodes'][number] => ({
  nodeType,
  title,
  dx,
  dy,
  w,
  h,
  ...(config ? { config: JSON.stringify(config) } : {})
})
const edge = (
  fromIdx: number,
  toIdx: number,
  fromPort: string,
  toPort: string
): OfficialFlowDefinition['edges'][number] => ({
  fromIdx,
  toIdx,
  fromPort,
  toPort
})
const frameSteps = firstFrameLoopBody(true)

/** These are ordinary, editable nodes. No model identity, media binding or paid output is bundled. */
export const complementaryFlows: OfficialFlowDefinition[] = [
  {
    id: 'official-script-storyboard-v1',
    version: 1,
    category: 'storyboard',
    name: '剧本转可编辑分镜单',
    nodes: [
      node('text', '输入剧本', -470),
      node('ai-process', '拆分镜头', 0, 0, {
        featureKey: 'text.process',
        mode: 'json',
        jsonSchema: { id: 'storyboard.shots', version: 1 },
        system: shotBrief,
        temperature: 0.3
      }),
      node('storyboard', '分镜单', 470, 0, undefined, 560, 360)
    ],
    edges: [edge(0, 1, 'out-text', 'in-text'), edge(1, 2, 'out-json', 'in-json')]
  },
  {
    id: 'official-shot-first-frames-v1',
    version: 1,
    category: 'storyboard',
    name: '逐镜参考图生成独立首帧',
    nodes: [
      node('storyboard', '分镜与每镜参考图', -540, 0, undefined, 530, 360),
      ...frameSteps.nodes.map((n) => ({ ...n, dx: n.dx + 80 }))
    ],
    edges: [
      edge(0, 1, 'out-items', 'in-list'),
      ...frameSteps.edges.map((e) => ({ ...e, fromIdx: e.fromIdx + 1, toIdx: e.toIdx + 1 }))
    ]
  },
  {
    id: 'official-video-clip-cover-v1',
    version: 1,
    category: 'media',
    name: '从片段取封面',
    nodes: [
      node('video-asset', '放入原视频（至少 6 秒）', -470),
      node('video-clip', '截取原片 3–6 秒', 0, 0, {
        version: 3,
        startMs: 3000,
        endMs: 6000,
        keepVideo: true,
        keepAudio: false,
        includeAudio: true,
        quality: 'balanced'
      }),
      node('video-frame', '片内第 1 秒取 PNG', 500, 0, {
        version: 2,
        mode: 'custom',
        timeMs: 1000,
        format: 'png'
      })
    ],
    edges: [edge(0, 1, 'out-video', 'in-video'), edge(1, 2, 'out-video', 'in-video')]
  },
  {
    id: 'official-speech-trim-v1',
    version: 1,
    category: 'media',
    name: '截取口播并去长停顿',
    nodes: [
      node('video-asset', '放入有声原片（至少 8 秒）', -470),
      node('video-clip', '只提取原片 2–8 秒音频', 0, 0, {
        version: 3,
        startMs: 2000,
        endMs: 8000,
        keepVideo: false,
        keepAudio: true,
        includeAudio: false,
        quality: 'balanced',
        audioFormat: 'wav',
        audioSampleRate: 48000
      }),
      node('silence-trim', '缩短口播长静音', 500)
    ],
    edges: [edge(0, 1, 'out-video', 'in-video'), edge(1, 2, 'out-audio', 'in-audio')]
  },
  {
    id: 'official-burn-subtitles-v1',
    version: 1,
    category: 'media',
    name: '本地识别并烧录字幕',
    nodes: [
      node('video-asset', '放入一条含人声的视频', -660, 90),
      node('asr-subtitle', '本地识别中文字幕', -135, -180, { backend: 'local', language: 'zh' }),
      node(
        'timeline',
        '原片与同源字幕合成',
        360,
        90,
        { assembleMode: 'auto', render: { width: 1920, height: 1080 } },
        880,
        291
      )
    ],
    edges: [
      edge(0, 1, 'out-video', 'in-video'),
      edge(0, 2, 'out-video', 'in-video'),
      edge(1, 2, 'out-subtitle', 'in-subtitle')
    ]
  }
]
