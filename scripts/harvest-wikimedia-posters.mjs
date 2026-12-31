#!/usr/bin/env node
/**
 * 采集 Wikimedia Commons 上的公有领域 / CC0 / CC-BY 电影海报元数据与缩略图。
 * 仅用于本地风格剖析与个人资产库；每条记录保留来源文件页、作者与许可，不抹除出处。
 *
 * 用法：
 *   node scripts/harvest-wikimedia-posters.mjs meta
 *   node scripts/harvest-wikimedia-posters.mjs download --limit 240
 *
 * 输出：outputs/style-library-build/poster/
 *   candidates.json   通过过滤的全部候选（去重后）
 *   raw-meta.jsonl    每个文件的原始 imageinfo（排查用）
 *   images/<id>.jpg   720px 宽缩略图
 *   manifest.jsonl    已下载清单（断点续跑）
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const OUT_DIR = path.resolve('outputs/style-library-build/poster')
const IMG_DIR = path.join(OUT_DIR, 'images')
const API = 'https://commons.wikimedia.org/w/api.php'
const UA = 'CanvasStudioStyleBuilder/1.0 (local single-user style research)'
const SLEEP_MS = 3200
const THUMB_WIDTH = 720

const DECADES = ['1890s','1900s','1910s','1920s','1930s','1940s','1950s','1960s','1970s','1980s','1990s','2000s','2010s','2020s']
const GENRES = [
  'animated films','comedy films','documentary films','drama films','experimental films',
  'fantasy films','horror films','science fiction films','Westerns'
]
const EXTRA_CATS = [
  'Category:Film posters of silent films',
  'Category:Featured pictures of film posters'
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const idOf = (title) => crypto.createHash('sha1').update(title).digest('hex').slice(0, 16)

async function apiGet(params, attempt = 0) {
  const url = `${API}?${new URLSearchParams({ format: 'json', ...params })}`
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } })
    if (res.status === 429 || res.status === 503) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 30000
      console.warn(`[rate-limit] ${res.status}，等待 ${wait / 1000}s`)
      await sleep(wait)
      return apiGet(params, attempt + 1)
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } catch (err) {
    if (attempt >= 4) throw err
    const wait = 8000 * (attempt + 1)
    console.warn(`[retry ${attempt + 1}] ${err.message}，${wait / 1000}s 后重试`)
    await sleep(wait)
    return apiGet(params, attempt + 1)
  }
}

async function listCategoryFiles(catTitle) {
  const files = []
  let cont = null
  do {
    const params = {
      action: 'query',
      generator: 'categorymembers',
      gcmtitle: catTitle,
      gcmtype: 'file',
      gcmlimit: '500',
      prop: 'imageinfo',
      iiprop: 'url|size|mime|extmetadata',
      iiurlwidth: String(THUMB_WIDTH)
    }
    if (cont) Object.assign(params, cont)
    const json = await apiGet(params)
    const pages = json?.query?.pages ?? {}
    for (const page of Object.values(pages)) {
      if (page.title && page.imageinfo?.[0]) files.push({ title: page.title, info: page.imageinfo[0] })
    }
    cont = json.continue ? { gcmcontinue: json.continue.gcmcontinue, continue: json.continue.continue } : null
    await sleep(SLEEP_MS)
  } while (cont)
  return files
}

function yearFrom(title, meta) {
  const hay = `${title} ${meta?.DateTime?.value ?? ''} ${(meta?.Categories?.value ?? '').slice(0, 500)}`
  const m = hay.match(/(18[89]\d|19\d{2}|20[0-2]\d)/)
  return m ? Number(m[1]) : null
}

function licenseOf(meta) {
  const raw = String(meta?.LicenseShortName?.value ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return raw
}

function isPosterCandidate(title, info) {
  if (!/^image\/(jpeg|png)$/.test(info.mime || '')) return false
  if ((info.width || 0) < 500 || (info.height || 0) < 650) return false
  const ratio = info.height / info.width
  if (ratio < 1.18 || ratio > 1.9) return false // 竖版海报比例；剧照/lobby card 多为横版
  if (/\b(logo|banner|screenshot|pressbook|herald|ticket|stamp|map|book cover|dvd|blu-?ray)\b/i.test(title)) {
    // DVD/书封类先剔除，保持“电影海报”口径；pressbook/herald 多为物料扫描件
    if (!/poster/i.test(title)) return false
  }
  return true
}

function normalizeTitle(t) {
  return t.replace(/^File:/, '').replace(/\.(jpe?g|png|webp)$/i, '').toLowerCase().replace(/[\s_]+/g, ' ').trim()
}

async function collectMeta() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const cats = [
    ...DECADES.map((d) => `Category:${d} film posters`),
    ...GENRES.map((g) => `Category:Film posters of ${g}`),
    ...EXTRA_CATS
  ]
  const byTitle = new Map()
  const rawStream = fs.createWriteStream(path.join(OUT_DIR, 'raw-meta.jsonl'), { encoding: 'utf8' })
  const stats = { categories: 0, rawFiles: 0, passed: 0, byLicense: {}, byDecade: {} }

  for (const cat of cats) {
    let files = []
    try {
      files = await listCategoryFiles(cat)
    } catch (err) {
      console.error(`[skip] ${cat}: ${err.message}`)
      continue
    }
    stats.categories += 1
    console.log(`${cat}: ${files.length} files`)
    for (const { title, info } of files) {
      stats.rawFiles += 1
      rawStream.write(JSON.stringify({ cat, title, info }) + '\n')
      if (!isPosterCandidate(title, info)) continue
      const license = licenseOf(info.extmetadata)
      const licKey = /public domain/i.test(license) ? 'PD'
        : /cc0/i.test(license) ? 'CC0'
        : /cc by/i.test(license) ? 'CC-BY'
        : /public domain|pd-|copyright-free/i.test(JSON.stringify(info.extmetadata || {})) ? 'PD-template'
        : 'OTHER'
      if (licKey === 'OTHER') continue // 只保留明确开放许可
      const key = normalizeTitle(title)
      const year = yearFrom(title, info.extmetadata)
      const decade = year ? `${Math.floor(year / 10) * 10}s` : 'unknown'
      const record = {
        id: idOf(key),
        title: title.replace(/^File:/, ''),
        year,
        decade,
        foundIn: [...new Set([...(byTitle.get(key)?.foundIn ?? []), cat])],
        width: info.width,
        height: info.height,
        mime: info.mime,
        thumb: info.thumburl,
        url: info.url,
        filePage: info.descriptionurl,
        license,
        licenseKey: licKey,
        artist: String(info.extmetadata?.Artist?.value ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 160)
      }
      if (byTitle.has(key)) {
        const old = byTitle.get(key)
        old.foundIn = [...new Set([...old.foundIn, cat])]
      } else {
        byTitle.set(key, record)
        stats.passed += 1
        stats.byLicense[licKey] = (stats.byLicense[licKey] ?? 0) + 1
        stats.byDecade[decade] = (stats.byDecade[decade] ?? 0) + 1
      }
    }
  }
  rawStream.end()

  const candidates = [...byTitle.values()].sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title))
  fs.writeFileSync(path.join(OUT_DIR, 'candidates.json'), JSON.stringify({ generatedAt: new Date().toISOString(), stats, candidates }, null, 2))
  console.log(JSON.stringify(stats, null, 2))
  console.log(`候选 ${candidates.length} 张 -> ${path.join(OUT_DIR, 'candidates.json')}`)
}

function selectBalanced(candidates, limit) {
  // 年代优先（1910s-1970s 公版密度高），同年代内按类型覆盖（foundIn 不同）打散
  const priority = ['1910s','1920s','1930s','1940s','1950s','1960s','1970s','1900s','1890s','unknown','1980s','1990s','2000s','2010s','2020s']
  const buckets = new Map()
  for (const c of candidates) {
    const k = c.decade
    if (!buckets.has(k)) buckets.set(k, [])
    buckets.get(k).push(c)
  }
  const picked = []
  const seenGenre = new Map()
  // 轮询年代桶，每轮每个年代取 1 张，保证多样性
  const orderedKeys = priority.filter((k) => buckets.has(k))
  while (picked.length < limit) {
    let progressed = false
    for (const k of orderedKeys) {
      const arr = buckets.get(k)
      if (!arr.length) continue
      // 优先选尚未覆盖的类型分类
      const idx = arr.findIndex((c) => {
        const g = c.foundIn.find((f) => /horror|science|western|comedy|fantasy|drama|animated|experimental/i.test(f)) || 'general'
        const n = seenGenre.get(g) ?? 0
        return n < 3
      })
      const chosen = arr.splice(idx >= 0 ? idx : 0, 1)[0]
      const g = chosen.foundIn.find((f) => /horror|science|western|comedy|fantasy|drama|animated|experimental/i.test(f)) || 'general'
      seenGenre.set(g, (seenGenre.get(g) ?? 0) + 1)
      picked.push(chosen)
      progressed = true
      if (picked.length >= limit) break
    }
    if (!progressed) break
  }
  return picked
}

async function downloadOne(c) {
  const file = path.join(IMG_DIR, `${c.id}.jpg`)
  if (fs.existsSync(file) && fs.statSync(file).size > 8000) return { ...c, file, skipped: true }
  const res = await fetch(c.thumb, { headers: { 'User-Agent': UA } })
  if (!res.ok) throw new Error(`download HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  fs.writeFileSync(file, buf)
  return { ...c, file, bytes: buf.length }
}

async function download(limit) {
  fs.mkdirSync(IMG_DIR, { recursive: true })
  const { candidates } = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'candidates.json'), 'utf8'))
  const manifestPath = path.join(OUT_DIR, 'manifest.jsonl')
  const doneIds = new Set()
  if (fs.existsSync(manifestPath)) {
    for (const line of fs.readFileSync(manifestPath, 'utf8').split('\n').filter(Boolean)) {
      try {
        doneIds.add(JSON.parse(line).id)
      } catch (error) {
        // 中断可能留下不完整的 JSON 行，该条记录仍需重新下载。
        if (!(error instanceof SyntaxError)) throw error
        continue
      }
    }
  }
  const picked = selectBalanced(candidates, limit + doneIds.size).filter((c) => !doneIds.has(c.id)).slice(0, limit)
  const out = fs.createWriteStream(manifestPath, { flags: 'a', encoding: 'utf8' })
  let ok = 0
  for (const c of picked) {
    try {
      const rec = await downloadOne(c)
      out.write(JSON.stringify(rec) + '\n')
      doneIds.add(c.id)
      ok += 1
      console.log(`[${ok}/${picked.length}] ${c.year ?? '????'} ${c.title.slice(0, 70)}`)
    } catch (err) {
      console.warn(`[fail] ${c.title.slice(0, 60)}: ${err.message}`)
    }
    await sleep(900)
  }
  out.end()
  console.log(`下载完成 ${ok} 张；累计 ${doneIds.size} 张 -> ${IMG_DIR}`)
}

const [cmd, ...rest] = process.argv.slice(2)
const limitArg = rest.includes('--limit') ? Number(rest[rest.indexOf('--limit') + 1]) : 240
if (cmd === 'meta') await collectMeta()
else if (cmd === 'download') await download(limitArg)
else console.log('用法: node scripts/harvest-wikimedia-posters.mjs meta|download [--limit N]')
