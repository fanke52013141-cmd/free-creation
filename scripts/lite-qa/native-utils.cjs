'use strict'
// Test harness only. No fixture, test endpoint, or test hook belongs in app.asar.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const crypto = require('node:crypto')

const base = ['文本', '文件', '网址节点', '图片', '生图', 'P图', '裁剪', '拆分', 'AI 处理', 'AI 对话']
const media = ['视频生成', '视频素材', '视频截取', '抽帧', '轨道线', '语音合成', '音频', '声音调整', '去气口']
const typeIds = {
  '文本':'text','文件':'file','网址节点':'website','图片':'image','生图':'image-gen','P图':'image-edit','裁剪':'image-crop','拆分':'image-split','AI 处理':'ai-process','AI 对话':'chat',
  '视频生成':'video','视频素材':'video-asset','视频截取':'video-clip','抽帧':'video-frame','轨道线':'timeline','语音合成':'speech','音频':'audio','声音调整':'sound-adjust','去气口':'silence-trim'
}
const expectedLabels = (profile) => {
  assert.ok(['lite-image', 'lite-media'].includes(profile), 'unknown profile')
  return [...base, ...(profile === 'lite-media' ? media : [])]
}
function checkPalette(profile, names) {
  assert.deepEqual([...names].sort(), expectedLabels(profile).sort(), 'palette differs from requested edition')
}
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1]
    assert.ok(['--profile', '--executable', '--evidence'].includes(flag) && value && !value.startsWith('--') && !out[flag.slice(2)], 'invalid / duplicate argument')
    out[flag.slice(2)] = value
  }
  expectedLabels(out.profile)
  assert.ok(path.isAbsolute(out.executable || ''), '--executable must be absolute')
  assert.ok(out.evidence, 'missing --evidence')
  out.evidence = path.resolve(out.evidence)
  return out
}
function inside(base, candidate) {
  const rel = path.relative(path.resolve(base), path.resolve(candidate))
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}
function assertLab(platform, env) {
  assert.ok(['darwin', 'win32'].includes(platform), 'Native Windows or macOS required; Linux is NOT an acceptance substitute')
  assert.ok((env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted') || env.FC_LITE_QA_EPHEMERAL_HOST === '1', 'Use a disposable, clean native runner, never an existing customer profile')
}
function nativeExecutable(file) {
  if (process.platform === 'darwin' && file.endsWith('.app')) {
    const contents = path.join(file, 'Contents')
    const name = cp.execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(contents, 'Info.plist')], { encoding: 'utf8' }).trim()
    assert.ok(name && name === path.basename(name), 'invalid bundle executable')
    file = path.join(contents, 'MacOS', name)
  }
  assert.ok(process.platform === 'darwin' ? /\.app\/Contents\/MacOS\/[^/]+$/.test(file) : /\.exe$/i.test(file), 'not a native deliverable')
  assert.ok(fs.statSync(file).isFile(), 'no executable')
  return fs.realpathSync(file)
}
function assetPath(root, projectId, asset) {
  // Persisted media paths use portable forward-slash components, never local navigation.
  const valid = part => part.length > 0 && part !== '.' && part !== '..' && !/[\\:\x00/]/.test(part)
  assert.ok(typeof projectId === 'string' && valid(projectId) &&
    typeof asset?.path === 'string' && asset.path.startsWith('projects/' + projectId + '/media/') &&
    asset.path.split('/').every(valid), 'media outside project')
  // macOS user-data/temp paths can begin with /var while realpath returns /private/var.
  // Resolve the data-root alias first; do NOT permit a project/media directory symlink
  // to change which project's directory is authoritative.
  const folder = path.join(fs.realpathSync(root), 'projects', projectId, 'media')
  const canonicalFolder = fs.realpathSync(folder)
  assert.equal(path.relative(folder, canonicalFolder), '', 'project media folder redirected')
  const absolute = fs.realpathSync(path.join(folder, ...asset.path.split('/').slice(3)))
  assert.ok(inside(canonicalFolder, absolute), 'media escaped project')
  const stat = fs.statSync(absolute)
  assert.ok(stat.isFile() && stat.size > 0, 'not a nonempty persisted media file')
  return absolute
}
function pngSize(bytes) {
  assert.ok(bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) && bytes.toString('ascii',12,16)==='IHDR', 'not PNG')
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
}
function hash(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex') }
async function api(page, name, ...args) {
  const result = await page.evaluate(async ({ name, args }) => {
    let fn = window.api
    for (const key of name.split('.')) fn = fn[key]
    if (typeof fn !== 'function') return {ok:false,error:{code:'MISSING_PUBLIC_API'}}
    return await fn(...args)
  }, {name,args})
  assert.ok(result?.ok === true, name + ': ' + String(result?.error?.code || 'no-envelope').replace(/[^a-z0-9_-]/gi,'').slice(0,70))
  return result.data
}
async function importFile(page, projectId, name, mime, file) {
  const result = await page.evaluate(async ({projectId,name,mime,b64}) => window.api.importMediaBuffer({
    projectId, name, mime, data: Uint8Array.from(atob(b64), c => c.charCodeAt(0))
  }), {projectId,name,mime,b64:fs.readFileSync(file).toString('base64')})
  assert.ok(result?.ok, 'importMediaBuffer: ' + (result?.error?.code || 'no-envelope'))
  return result.data
}
module.exports={typeIds,expectedLabels,checkPalette,parseArgs,inside,assertLab,nativeExecutable,assetPath,pngSize,hash,api,importFile}
