#!/usr/bin/env node
/**
 * 通用「极简风格卡」资产包构建器（Canvas Studio .canvaslib v2）。
 *
 * 与手绘风格库收敛后的结构完全一致：
 *   - 每个分类只有一个「参考图」图片槽；
 *   - 每条资源仅含：短标题、资源说明（=可直接复制的中文提示词）、1 个图片组件；
 *   - 无标签、无变量、无配方、无画面主题、无多文本节点。
 *
 * 输入 items JSON：
 * {
 *   "category": { "id": "...", "name": "...", "description": "..." },
 *   "items": [{ "id": "...", "title": "...", "prompt": "...", "image": "本地图片路径" }]
 * }
 *
 * 用法：
 *   node scripts/build-style-cards-pack.mjs --items outputs/.../pack-items.json \
 *     --out-dir outputs/.../dist --file-name 电影海报风格库-25.canvaslib
 */
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const AdmZip = require('adm-zip')

function parseArgs(argv) {
  const args = { outDir: 'outputs/style-cards-dist', fileName: 'style-cards.canvaslib' }
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!key.startsWith('--')) throw new Error(`无法识别的参数：${key}`)
    if (key === '--items') { args.items = value; i += 1 }
    else if (key === '--out-dir') { args.outDir = value; i += 1 }
    else if (key === '--file-name') { args.fileName = value; i += 1 }
    else throw new Error(`未知参数：${key}`)
  }
  if (!args.items) throw new Error('请通过 --items 指定 pack-items.json')
  return args
}

function makeSlot(id, label) {
  return {
    id,
    label,
    nodeType: 'image',
    contractVersion: 3,
    required: true,
    multiple: false,
    titleTemplate: '{resource} · {slot}'
  }
}

function imageComponent(blobs, id, filePath) {
  const bytes = fs.readFileSync(filePath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const blobKey = `blobs/${sha256}`
  if (!blobs.has(blobKey)) blobs.set(blobKey, bytes)
  const ext = path.extname(filePath).toLowerCase()
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
  return {
    id: `${id}-c0`,
    role: '参考图',
    valueType: 'image',
    text: null,
    metadata: { librarySlotId: 'cover' },
    order: 0,
    blobKey,
    mime,
    fileName: `参考图${ext || '.jpg'}`,
    sizeBytes: bytes.byteLength
  }
}

function main() {
  const args = parseArgs(process.argv)
  const inputPath = path.resolve(args.items)
  const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
  const categoryInput = input.category
  const items = input.items ?? []
  if (!categoryInput?.id || !categoryInput?.name) throw new Error('category.id / category.name 必填')
  if (!items.length) throw new Error('items 为空')

  const now = Date.now()
  const category = {
    id: categoryInput.id,
    version: 1,
    name: categoryInput.name,
    description: categoryInput.description ?? '',
    presentation: 'gallery',
    coverSlotId: 'cover',
    blueprint: { protocolVersion: 1, layout: 'grid', slots: [makeSlot('cover', '参考图')] }
  }

  const blobs = new Map()
  const resources = []
  const usedIds = new Set()

  items.forEach((item, index) => {
    const id = String(item.id || `style-card-${index + 1}`)
    if (usedIds.has(id)) throw new Error(`资源 id 重复：${id}`)
    usedIds.add(id)
    const title = String(item.title ?? '').trim()
    const prompt = String(item.prompt ?? '').trim()
    if (!title) throw new Error(`第 ${index + 1} 条缺少 title`)
    if (!prompt) throw new Error(`第 ${index + 1} 条缺少 prompt`)
    const imagePath = path.resolve(path.dirname(inputPath), item.image)
    if (!fs.existsSync(imagePath)) throw new Error(`第 ${index + 1} 条图片不存在：${imagePath}`)

    const revisionId = `${id}-rev1`
    resources.push({
      id,
      formPreset: 'image',
      title: title.slice(0, 170),
      description: prompt.slice(0, 19000),
      latestRevisionId: revisionId,
      archived: false,
      tags: [],
      collections: [],
      folders: [],
      revisions: [{
        id: revisionId,
        category,
        revisionNumber: 1,
        baseRevisionId: null,
        title: title.slice(0, 170),
        description: prompt.slice(0, 19000),
        changeNote: '视觉反推风格提示词',
        createdAt: now,
        components: [imageComponent(blobs, id, imagePath)]
      }]
    })
  })

  // 导入时按 updated_at 倒序展示；包内反转以保证导入后为输入顺序。
  resources.reverse()

  const manifest = {
    format: 'canvas-studio-resource-library',
    version: 2,
    exportedAt: now,
    resources,
    folders: [],
    categories: [category]
  }

  const outDir = path.resolve(args.outDir)
  fs.mkdirSync(outDir, { recursive: true })
  const destination = path.join(outDir, args.fileName)
  const zip = new AdmZip()
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
  zip.addFile('manifest.json', manifestBytes)
  let blobBytes = 0
  for (const [key, bytes] of blobs) {
    blobBytes += bytes.byteLength
    zip.addFile(key, bytes)
  }
  if (blobBytes + manifestBytes.length > 512 * 1024 * 1024) throw new Error('资源包超过 512MB')
  zip.writeZip(destination)

  const sha = createHash('sha256').update(fs.readFileSync(destination)).digest('hex')
  process.stdout.write(JSON.stringify({
    ok: true,
    file: destination,
    resources: resources.length,
    blobs: blobs.size,
    sizeMB: Number((fs.statSync(destination).size / 1024 / 1024).toFixed(2)),
    sha256: sha
  }, null, 2) + '\n')
}

main()
