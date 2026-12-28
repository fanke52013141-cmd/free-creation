#!/usr/bin/env node
/**
 * 将开源项目 yang0/handraw-style 转换为 Canvas Studio 标准资产包（.canvaslib，v2 格式）。
 *
 * 上游许可：MIT License (with Attribution Requirement)
 * Copyright (c) 2026 yang0 — https://github.com/yang0/handraw-style
 * 本脚本生成的资源卡详情、文档与描述中均保留作者 yang0 及原仓库地址署名。
 *
 * 用法：
 *   node scripts/build-handraw-library-pack.mjs --source <handraw-style仓库路径> [--out outputs/handraw-library] [--only styles,layouts,colors]
 *
 * 生成的 .canvaslib 通过应用既有「导入资产包」链路（GUI / CLI / MCP 同源 importResourcePackage）导入，
 * 不直接读写用户数据库，导入时由系统重映射全部资源、版本、组件与分类 ID。
 */
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const AdmZip = require('adm-zip')

const SOURCE_CREDIT = 'yang0/handraw-style（MIT License）https://github.com/yang0/handraw-style'
const GRAPHIC_TEXT_SUFFIX = '【图片必须有文字。 如果主题直白包含画面元素那就按主题出图，文案由你来升华，但是不要直接描述画面。 如果主题比较概念化，那么文案和主题尽量保持一致，如果文案较长由你提炼，由你先设计画面隐喻（人类和非人类都行）再出图   。    文字参与构图，图文一体】'
const LOGO_DESIGN_INSTRUCTION = '【高级logo设计，极具设计感】'
const REFERENCE_ISOLATION_ZH = '所附图片仅用于参考画风。只提取参考图的风格特征，例如线条、笔触、媒介、材质、色彩倾向和整体视觉语言；不要使用、复制或延续参考图中的任何主体、人物、动物、服装、道具、动作、姿态、场景、背景、构图、布局、文字或故事。最终画面内容完全以用户提供的主题为准。'
const REFERENCE_ISOLATION_EN = "Use the attached image only as a style reference. Extract only its stylistic qualities, such as linework, brushwork, medium, material texture, color tendencies, and overall visual language. Do not use, copy, or carry over any subject, person, animal, clothing, prop, action, pose, setting, background, composition, layout, text, or story from the reference image. The user's written theme is the sole source for the image content."
const KEEP_RAW_TRAITS = new Set(['FE-048', 'FE-049', 'FE-051', 'FH-050', 'FD-042', '240', '242', '257', '259', '260'])

function parseArgs(argv) {
  const out = { out: 'outputs/handraw-library', only: 'styles,layouts,colors' }
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!key.startsWith('--')) throw new Error(`无法识别的参数：${key}`)
    if (key === '--source') { out.source = value; i += 1 }
    else if (key === '--out') { out.out = value; i += 1 }
    else if (key === '--only') { out.only = value; i += 1 }
    else throw new Error(`未知参数：${key}`)
  }
  out.source = out.source || process.env.HANDRAW_STYLE_SOURCE
  if (!out.source || !fs.existsSync(out.source)) {
    throw new Error('请通过 --source 指定 yang0/handraw-style 本地仓库目录（或设置 HANDRAW_STYLE_SOURCE）')
  }
  out.onlySet = new Set(out.only.split(',').map((item) => item.trim()).filter(Boolean))
  return out
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function positiveTraits(traits) {
  if (!traits) return ''
  return traits
    .split(/[；;。\n]+/)
    .map((part) => part.trim().replace(/^[ ，,、：:。；;\t]+|[ ，,、：:。；;\t]+$/g, ''))
    .filter((part) => {
      if (!part) return false
      if (['避免', '不要', '不准', '禁止'].some((word) => part.includes(word))) return false
      return !/无(?:写实纹理|精细材质|真实纹理)/.test(part)
    })
    .join('；')
}

function createStyleResolver(styles, policy, aliasMap) {
  const legacyToNew = aliasMap.legacy_to_new ?? {}
  const newToLegacy = aliasMap.new_to_legacy ?? {}
  const byNumber = new Map(styles.map((item) => [item.number, item]))

  return function resolveStyle(styleId, model = 'gpt-image-2') {
    const record = byNumber.get(styleId)
    if (!record) throw new Error(`未知画风编号：${styleId}`)
    const legacyNumber = newToLegacy[styleId] ?? ''
    const fallback = policy.default ?? {}
    const profile = policy.models?.[model]
    const entry = { ...fallback }
    if (profile) {
      for (const [key, value] of Object.entries(profile)) if (key !== 'styles') entry[key] = value
      const styleEntry = profile.styles?.[styleId] ?? profile.styles?.[legacyNumber] ?? {}
      Object.assign(entry, styleEntry)
    }
    const nameActivation = entry.name_activation ?? 'unknown'
    const traitsActivation = entry.traits_activation ?? 'unknown'
    const rawTraits = KEEP_RAW_TRAITS.has(styleId) || KEEP_RAW_TRAITS.has(legacyNumber)
      ? (record.traits ?? '')
      : positiveTraits(record.traits ?? '')

    let activationSource
    let useReferenceImage = false
    let promptTraits = ''
    if (nameActivation === 'strong') {
      activationSource = 'name+style'
    } else if (traitsActivation === 'strong' && rawTraits) {
      activationSource = 'name+style+traits'
      promptTraits = rawTraits
    } else {
      useReferenceImage = true
      promptTraits = rawTraits
      activationSource = promptTraits ? 'name+style+traits+reference-image' : 'name+style+reference-image'
    }
    void legacyToNew
    return { record, legacyNumber, nameActivation, traitsActivation, activationSource, useReferenceImage, promptTraits }
  }
}

function makeSlot(id, label, nodeType, required, multiple) {
  return {
    id,
    label,
    nodeType,
    contractVersion: 3,
    required,
    multiple,
    titleTemplate: '{resource} · {slot}'
  }
}

function makeCategory(id, name, description, slots, coverSlotId = 'cover') {
  return {
    id,
    version: 1,
    name,
    description,
    presentation: 'gallery',
    ...(coverSlotId ? { coverSlotId } : {}),
    blueprint: {
      protocolVersion: 1,
      layout: 'grid',
      slots
    }
  }
}

function textComponent(id, order, role, valueType, text, slotId, extraMetadata = {}) {
  return {
    id: `${id}-c${order}`,
    role,
    valueType,
    text,
    metadata: { ...extraMetadata, librarySlotId: slotId },
    order
  }
}

function recipeComponent(id, order, role, text, slotId, { labels = {}, placeholders = {}, modelParameters = {}, referenceRoles = [] } = {}) {
  const found = [...text.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g)].map((match) => match[1])
  const variables = [...new Set(found)]
  return {
    id: `${id}-c${order}`,
    role,
    valueType: 'recipe',
    text,
    metadata: {
      librarySlotId: slotId,
      variables,
      variableLabels: { subject: '画面主题', ...labels },
      variablePlaceholders: { ...placeholders },
      ...(Object.keys(modelParameters).length ? { modelParameters } : {}),
      ...(referenceRoles.length ? { referenceRoles } : {})
    },
    order
  }
}

function imageComponent(blobs, id, order, role, slotId, filePath, fileName) {
  const bytes = fs.readFileSync(filePath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const blobKey = `blobs/${sha256}`
  if (!blobs.has(blobKey)) blobs.set(blobKey, bytes)
  return {
    id: `${id}-c${order}`,
    role,
    valueType: 'image',
    text: null,
    metadata: { librarySlotId: slotId },
    order,
    blobKey,
    mime: 'image/webp',
    fileName: fileName || path.basename(filePath),
    sizeBytes: bytes.byteLength
  }
}

function cleanTagList(values) {
  return [...new Set(values
    .map((tag) => String(tag ?? '').trim().replace(/\s+/g, ' ').slice(0, 48))
    .filter(Boolean))].slice(0, 40)
}

function makeResource({ id, formPreset, title, description, tags, category, components, now }) {
  const revisionId = `${id}-rev1`
  return {
    id,
    formPreset,
    title: title.slice(0, 170),
    description: description.slice(0, 19000),
    latestRevisionId: revisionId,
    archived: false,
    tags: cleanTagList(tags),
    collections: [],
    folders: [],
    revisions: [{
      id: revisionId,
      category,
      revisionNumber: 1,
      baseRevisionId: null,
      title: title.slice(0, 170),
      description: description.slice(0, 19000),
      changeNote: `整理自 yang0/handraw-style 开源图鉴（MIT）。${SOURCE_CREDIT}`,
      createdAt: now,
      components
    }]
  }
}

function readLayoutPrompts(refDir, promptFile) {
  const raw = fs.readFileSync(path.join(refDir, promptFile), 'utf8').trim()
  const parts = raw.split(/<!--\s*(zh|en)\s*-->/)
  const prompts = {}
  for (let i = 1; i < parts.length; i += 2) prompts[parts[i]] = parts[i + 1].trim()
  if (!prompts.zh || !prompts.en) throw new Error(`排版图提示词缺少中英字段：${promptFile}`)
  return prompts
}

function shortStyleLabel(reference, generationName) {
  const clean = String(reference || '').trim()
  if (/[\u3400-\u9fff]/.test(clean)) {
    const zhPart = clean.split('/')[0].replace(/（.*?）/g, '').trim()
    if (zhPart.length >= 2 && zhPart.length <= 22) return zhPart
  }
  if (clean && clean.length <= 26) return clean
  return generationName.length <= 26 ? generationName : generationName.slice(0, 26).trim()
}

function activationBadge(decision) {
  if (decision.activationSource === 'name+style') return '纯名称激活'
  if (decision.activationSource === 'name+style+traits') return '名称+特征激活'
  return '需附参考垫图'
}

function buildStylesPack(sourceRoot, refDir, now) {
  const styles = readJson(path.join(refDir, 'styles.json'))
  const policy = readJson(path.join(refDir, 'model_capabilities.json'))
  const aliasMap = readJson(path.join(refDir, 'style_alias_map.json'))
  const resolveStyle = createStyleResolver(styles, policy, aliasMap)

  const category = makeCategory(
    'handraw-style-gallery',
    '手绘风格库',
    `整理自开源项目 yang0/handraw-style 的 396 种手绘、插画、绘本、平面、国风、3D、动漫赛璐璐、综合媒介与摄影风格。资源说明即中文提示词，节点区仅保留一张参考图。来源与许可：${SOURCE_CREDIT}`,
    [
      makeSlot('cover', '参考图', 'image', true, false)
    ],
    'cover'
  )

  const blobs = new Map()
  const resources = []
  for (const style of styles) {
    const decision = resolveStyle(style.number, 'gpt-image-2')
    const id = `hd-style-${style.number}`
    const shortLabel = shortStyleLabel(style.reference, style.generation_name)
    const title = shortLabel
    const groupCode = style.number.split('-')[0]
    const groupDir = path.join(sourceRoot, 'images', 'individual', groupCode)
    const singleImagePath = path.join(groupDir, `${style.number}.webp`)
    if (!fs.existsSync(singleImagePath)) throw new Error(`缺少画风单图：${singleImagePath}`)

    const traitSource = decision.promptTraits || positiveTraits(style.traits ?? '') || (style.traits ?? '')
    const traitText = traitSource ? `${traitSource.replace(/[。\s]+$/, '')}。` : ''
    const styleNames = [...new Set([title, style.generation_name].filter(Boolean))]
    const nameText = styleNames.length > 1 ? `${styleNames[0]}（${styleNames[1]}）` : styleNames[0]
    const promptZh = `${nameText}画风。${traitText}`
    const components = [
      imageComponent(blobs, id, 0, '参考图', 'cover', singleImagePath, '参考图.webp')
    ]

    resources.push(makeResource({
      id,
      formPreset: 'image',
      title,
      description: promptZh,
      tags: [],
      category,
      components,
      now
    }))
  }

  return {
    fileName: 'handraw-手绘风格库-396.canvaslib',
    manifest: { format: 'canvas-studio-resource-library', version: 2, exportedAt: now, resources, folders: [], categories: [category] },
    blobs
  }
}

function buildLayoutsPack(sourceRoot, refDir, now) {
  const allLayouts = readJson(path.join(refDir, 'layouts.json'))
  const categoryLabels = {
    'social-card': '社媒卡',
    infographic: '信息图',
    'comic-storyboard': '漫画分镜',
    'ip-character': 'IP设计',
    ecommerce: '电商图型',
    logo: 'Logo设计'
  }
  // 用户明确不想要漫画类排版：整类剔除 comic-storyboard（SB），并剔除漫画形态的社媒模板；
  // 仅在关键词里出现“轻漫画叙事”等手法描述的知识/信息图保留（其本体不是漫画分镜）。
  const excludedCategories = new Set(['comic-storyboard'])
  const excludedIds = new Set(['SC-025'])
  const comicFormName = /漫画|条漫|短漫|漫剧|分镜/
  const categoryOrder = {
    'social-card': 0,
    infographic: 1,
    ecommerce: 2,
    logo: 3,
    'ip-character': 4
  }
  const layouts = allLayouts
    .filter((item) =>
      !excludedCategories.has(item.category) &&
      !excludedIds.has(item.id) &&
      !comicFormName.test(String(item.name ?? '')))
    .sort((a, b) => {
      const order = (categoryOrder[a.category] ?? 99) - (categoryOrder[b.category] ?? 99)
      if (order !== 0) return order
      return String(a.id).localeCompare(String(b.id), 'zh-Hans-CN', { numeric: true })
    })
  const countByCategory = layouts.reduce((acc, item) => {
    acc[item.category] = (acc[item.category] ?? 0) + 1
    return acc
  }, {})
  const countSummary = Object.entries(categoryLabels)
    .filter(([key]) => key !== 'comic-storyboard' && countByCategory[key])
    .map(([key, label]) => `${label} ${countByCategory[key]}`)
    .join('、')
  const category = makeCategory(
    'handraw-layout-gallery',
    '排版图鉴',
    `收录 ${layouts.length} 种非漫画排版与构图图型：${countSummary}（已按需求移除漫画分镜 SB 类与漫画型模板）。每张卡附排版配方与纯排版结构要求，可单独使用，也可与「画风图鉴」画风、「色彩与色调」主题色自由拼接。来源与许可：${SOURCE_CREDIT}`,
    [
      makeSlot('recipe', '排版配方', 'text', true, false),
      makeSlot('layoutPrompt', '排版结构要求', 'text', false, false),
      makeSlot('cover', '排版图', 'image', true, false),
      makeSlot('promptEn', '英文提示词', 'text', false, false),
      makeSlot('meta', '图型与来源', 'text', false, false)
    ],
    'cover'
  )

  const blobs = new Map()
  const resources = []
  for (const layout of layouts) {
    const id = `hd-layout-${layout.id}`
    const prompts = readLayoutPrompts(refDir, layout.prompt_file)
    const title = `${layout.id} ${layout.name}`
    const isLogo = layout.category === 'logo'
    const isEcommerce = layout.category === 'ecommerce'
    const useGraphicText = !isLogo && !isEcommerce
    const tail = isLogo ? LOGO_DESIGN_INSTRUCTION : useGraphicText ? GRAPHIC_TEXT_SUFFIX : ''
    const recipeZh = `图型：${layout.name}。主题：{{subject}}。排版要求：${prompts.zh}${tail}`
    const enLayoutName = layout.name_en || layout.name
    const promptEn = `Layout: ${enLayoutName}. Theme: [Enter theme here]. Layout instructions: ${prompts.en}${isLogo ? LOGO_DESIGN_INSTRUCTION : ''}`

    const imagePath = path.join(refDir, layout.image)
    if (!fs.existsSync(imagePath)) throw new Error(`缺少排版图：${imagePath}`)
    const catZh = categoryLabels[layout.category] ?? layout.category

    const components = [
      recipeComponent(id, 0, isLogo ? 'Logo 排版提示词配方' : isEcommerce ? '电商排版提示词配方' : '图文排版提示词配方', recipeZh, 'recipe', {
        labels: { subject: isLogo ? '品牌名或标识主题' : '主题或画面文案' },
        placeholders: { subject: isLogo ? '如：山间茶事' : '输入想表现的主题或金句文案' }
      }),
      textComponent(id, 1, '纯排版结构要求（可拼接到任意画风）', 'text', prompts.zh, 'layoutPrompt'),
      imageComponent(blobs, id, 2, '排版图参考', 'cover', imagePath, `${layout.id}.webp`),
      textComponent(id, 3, '英文排版提示词', 'text', promptEn, 'promptEn'),
      textComponent(id, 4, '图型参数与来源说明', 'text', [
        `图型编号：${layout.id}`,
        `图型分类：${catZh}（${layout.category}）`,
        `中文名称：${layout.name}`,
        `英文名称：${enLayoutName}`,
        `模式说明：${isLogo ? 'Logo 设计纯图模式（已附高级 logo 设计指令）' : isEcommerce ? '电商专用模板（自带图文规则，不强制拼接画风）' : '自动使用图文一体模式，文字参与构图'}`,
        `组合玩法：把「纯排版结构要求」拼到「画风图鉴」任意画风的提示词之后，并加上「主题：你的内容」即可实现画风 × 排版组合。`,
        `关键词：${(layout.keywords ?? []).join('、')}`,
        `来源与许可：${SOURCE_CREDIT}`
      ].join('\n'), 'meta')
    ]

    resources.push(makeResource({
      id,
      formPreset: 'prompt',
      title,
      description: `${catZh}｜${prompts.zh.slice(0, 110)}`,
      tags: [layout.id, catZh, layout.category, '排版图鉴', '排版构图', '构图', '版式', 'handraw-style', ...(layout.keywords ?? [])],
      category,
      components,
      now
    }))
  }

  return {
    fileName: `handraw-排版图鉴-${layouts.length}.canvaslib`,
    manifest: { format: 'canvas-studio-resource-library', version: 2, exportedAt: now, resources, folders: [], categories: [category] },
    blobs
  }
}

function buildColorsPack(sourceRoot, refDir, now) {
  const colors = readJson(path.join(refDir, 'colors.json'))
  const tones = readJson(path.join(refDir, 'tones.json'))
  const category = makeCategory(
    'handraw-color-tone-gallery',
    '色彩与色调',
    `收录 36 种经典单色主题色（克莱因蓝、柿子橙、马若雷勒蓝等，配艺术色卡）与 16 种经典影调（高调、中间调、低调等）。复制「主题色语句 / 影调语句」可直接叠加到任意画风提示词中。来源与许可：${SOURCE_CREDIT}`,
    [
      makeSlot('recipe', '配色或影调配方', 'text', true, false),
      makeSlot('phrase', '叠加语句', 'text', false, false),
      makeSlot('cover', '色卡或参考图', 'image', true, false),
      makeSlot('meta', '色彩参数与来源', 'text', false, false)
    ],
    'cover'
  )

  const blobs = new Map()
  const resources = []

  for (const color of colors) {
    const id = `hd-color-${color.id}`
    const imagePath = path.join(refDir, color.image)
    if (!fs.existsSync(imagePath)) throw new Error(`缺少色卡：${imagePath}`)
    const recipeZh = `${color.prompt_zh}主题：{{subject}}。`
    const components = [
      recipeComponent(id, 0, '主题色提示词配方', recipeZh, 'recipe', {
        placeholders: { subject: '填入画面主题，自动带上该主题色' }
      }),
      textComponent(id, 1, '主题色语句（复制后拼到任意提示词）', 'text', color.prompt_zh, 'phrase'),
      imageComponent(blobs, id, 2, '主题色卡海报', 'cover', imagePath, `${color.id}.webp`),
      textComponent(id, 3, '色彩参数与来源说明', 'text', [
        `色彩编号：${color.id}`,
        `色系分类：${color.category_zh}（${color.category_en}）`,
        `中文色名：${color.name_zh}`,
        `英文色名：${color.name_en}`,
        `主题文案：${color.quote_zh} / ${color.quote_en}`,
        `英文配色语句：${color.prompt_en}`,
        `用法：单独用上方配方出图，或复制「主题色语句」粘贴到任意画风提示词的「主题」前面。`,
        `来源与许可：${SOURCE_CREDIT}`
      ].join('\n'), 'meta')
    ]
    resources.push(makeResource({
      id,
      formPreset: 'style',
      title: `${color.id} ${color.name_zh}`,
      description: `${color.category_zh}｜${color.name_zh}（${color.name_en}）· ${color.quote_zh}`,
      tags: [color.id, color.name_zh, color.name_en, color.category_zh, '主题色', '配色', '色彩与色调', '色彩与影调', 'handraw-style'],
      category,
      components,
      now
    }))
  }

  for (const tone of tones) {
    const id = `hd-tone-${tone.id}`
    const imagePath = path.join(refDir, tone.image)
    if (!fs.existsSync(imagePath)) throw new Error(`缺少影调图：${imagePath}`)
    const phraseZh = `影调：${tone.name_zh}（${tone.name_en}），${tone.desc_zh}。`
    const phraseEn = `Tone: ${tone.name_en}, ${tone.desc_en}.`
    const components = [
      recipeComponent(id, 0, '影调提示词配方', `${phraseZh}主题：{{subject}}。`, 'recipe', {
        placeholders: { subject: '填入画面主题，自动带上该影调特征' }
      }),
      textComponent(id, 1, '影调语句（复制后拼到任意提示词）', 'text', `${phraseZh}\n${phraseEn}`, 'phrase'),
      imageComponent(blobs, id, 2, '影调参考图', 'cover', imagePath, `${tone.id}.webp`),
      textComponent(id, 3, '影调参数与来源说明', 'text', [
        `影调编号：${tone.id}`,
        `影调分类：${tone.category_zh}（${tone.category_en}）`,
        `中文名称：${tone.name_zh}（${tone.name_en}）`,
        `特征说明：${tone.desc_zh}`,
        `来源与许可：${SOURCE_CREDIT}`
      ].join('\n'), 'meta')
    ]
    resources.push(makeResource({
      id,
      formPreset: 'style',
      title: `${tone.id} ${tone.name_zh}`,
      description: `${tone.category_zh}｜${tone.name_zh} · ${tone.desc_zh}`,
      tags: [tone.id, tone.name_zh, tone.name_en, tone.category_zh, '影调', '明暗', '色彩与色调', '色彩与影调', 'handraw-style'],
      category,
      components,
      now
    }))
  }

  return {
    fileName: 'handraw-色彩与色调-52.canvaslib',
    manifest: { format: 'canvas-studio-resource-library', version: 2, exportedAt: now, resources, folders: [], categories: [category] },
    blobs
  }
}

function writePack(pack, outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  const destination = path.join(outDir, pack.fileName)
  const zip = new AdmZip()
  // 导入时主进程按顺序为每条资源写入递增的 updated_at（Date.now()），列表查询按 updated_at DESC 排列；
  // 因此包内倒序存放，使导入后默认视图按编号正序展示（FA-001 → FI-037、C-01 → C-36 → T-01 → T-16）。
  pack.manifest.resources = [...pack.manifest.resources].reverse()
  const manifestBytes = Buffer.from(JSON.stringify(pack.manifest), 'utf8')
  let blobBytes = 0
  zip.addFile('manifest.json', manifestBytes)
  for (const [key, bytes] of pack.blobs) {
    blobBytes += bytes.byteLength
    zip.addFile(key, bytes)
  }
  if (blobBytes + manifestBytes.byteLength > 512 * 1024 * 1024) {
    throw new Error(`资源包超过 512 MB 上限：${pack.fileName}`)
  }
  zip.writeZip(destination)
  return { file: destination, resources: pack.manifest.resources.length, blobs: pack.blobs.size, sizeMB: Number(((blobBytes + manifestBytes.byteLength) / 1024 / 1024).toFixed(2)) }
}

function main() {
  const args = parseArgs(process.argv)
  const sourceRoot = path.resolve(args.source)
  const refDir = path.join(sourceRoot, 'skills', 'handdraw-style-prompter', 'references')
  if (!fs.existsSync(refDir)) throw new Error(`未找到 handraw-style 索引目录：${refDir}`)
  const outDir = path.resolve(args.out)
  const now = Date.now()
  const results = []

  if (args.onlySet.has('styles')) results.push(writePack(buildStylesPack(sourceRoot, refDir, now), outDir))
  if (args.onlySet.has('layouts')) results.push(writePack(buildLayoutsPack(sourceRoot, refDir, now), outDir))
  if (args.onlySet.has('colors')) results.push(writePack(buildColorsPack(sourceRoot, refDir, now), outDir))

  process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`)
}

main()
