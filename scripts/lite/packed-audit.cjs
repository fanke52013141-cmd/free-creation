'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { profile, resources, platform } = require('./profiles.cjs')
const { join, basename, dirname, relative } = path
const json = f => JSON.parse(fs.readFileSync(f, 'utf8'))
function requireFile(f) { if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw Error('Missing packaged file: ' + basename(f)) }
function walk(dir, visit) {
  if (!fs.existsSync(dir)) return
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, ent.name)
    if (visit(f, ent) === false) continue
    if (ent.isDirectory()) walk(f, visit)
  }
}
const notice = /^(?:licen[sc]es?|copyright|notice|third[-_ ]?party[-_ ]?notices?)(?:$|[._-])/i
function collectComponents(source, includeLicense, records = []) {
  walk(source, (file, e) => {
    if (e.name !== 'package.json' || !e.isFile()) return
    const dir = dirname(file)
    if (!/(?:^|[\\/])node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+$/.test(dir)) return
    const pkg = json(file)
    if (!pkg.name || !pkg.version) return
    const id = pkg.name + '@' + pkg.version
    records.push({ name: pkg.name, version: pkg.version, license: typeof pkg.license === 'string' ? pkg.license : 'NOASSERTION' })
    if (includeLicense) {
      const dest = join(includeLicense, encodeURIComponent(id)), local = fs.readdirSync(dir).filter(n => notice.test(n) && fs.statSync(join(dir, n)).isFile())
      for (const n of local) { fs.mkdirSync(dest, { recursive: true }); fs.copyFileSync(join(dir,n), join(dest,n)) }
    }
  })
  return records
}
// Safety: this function is called ONLY on electron-builder's staged copy, never a developer installation.
function slimNative(root, p) {
  if (!fs.lstatSync(root).isDirectory() || !fs.realpathSync(root).startsWith(fs.realpathSync('dist-lite') + path.sep))
    throw Error('Refusing to prune outside isolated build staging area')
  const nm = join(root,'node_modules')
  walk(nm, (file, ent) => {
    if (!ent.isDirectory()) return
    if (basename(dirname(file)) === 'node_modules' && ['onnxruntime-common','onnxruntime-node'].includes(ent.name)) {
      if (!p.media) { fs.rmSync(file, { recursive:true, force:true }); return false }
      if (ent.name === 'onnxruntime-node') {
        const bins = join(file, 'bin', 'napi-v6')
        for (const os of fs.readdirSync(bins)) {
          if (os !== process.platform) fs.rmSync(join(bins,os), { recursive:true, force:true })
          else for (const arch of fs.readdirSync(join(bins,os))) if (arch !== process.arch) fs.rmSync(join(bins,os,arch),{recursive:true,force:true})
        }
      }
    }
  })
}
function audit(app, p, {os=process.platform,arch=process.arch}={}) {
  platform(os,arch)
  const res = resources(app,os), root = join(res,'app'), nm = join(root,'node_modules')
  for (const f of ['out/main/index.js','out/preload/index.js','out/renderer/index.html','package.json','resources/icon.png']) requireFile(join(root, f))
  if (json(join(root,'package.json')).name !== 'free-creation-'+p.id) throw Error('Wrong application identity')
  if (fs.existsSync(join(res, 'app.asar'))) throw Error('Unexpected unrelated application archive')
  for (const f of ['test','qa','qa-fixtures','dist','tools','scripts','.git','.env','src','resources/demo',
    'resources/video-conversion','out/main/local-agent.js','out/preload/license.js','out/renderer/license.html']) {
    if (fs.existsSync(join(root, f))) throw Error('Forbidden application payload: ' + f)
  }
  const files = []
  walk(root,(f,e) => {
    if (e.isSymbolicLink()) {
      const real=fs.realpathSync(f), target=relative(fs.realpathSync(root),real)
      if(target==='..'||target.startsWith('..'+path.sep)||path.isAbsolute(target)) throw Error('Symlink escapes packaged application')
    }
    if (!e.isFile()) return
    if (/^(?:\.env(?:\..+)?|\.npmrc|id_(?:rsa|ecdsa|ed25519)|credentials\.json|.*\.(?:pfx|p12|cslicense|cschallenge|sqlite|sqlite3))$/i.test(e.name))
      throw Error('Forbidden credential or data file: '+e.name)
    files.push(relative(root,f).split(path.sep).join('/'))
  })
  if (!files.some(f => f.endsWith('/better_sqlite3.node')) || !files.some(f=>/\/skia\..+\.node$/.test(f))) throw Error('Missing packaged sqlite or canvas native module')
  if (p.media) {
    const ext = os==='win32'?'.exe':''
    for (const t of ['ffmpeg','ffprobe']) requireFile(join(res,'bin',t+ext))
    requireFile(join(root,'resources','models','silero_vad.onnx'))
    if (!files.some(f=>f.endsWith('/'+os+'/'+arch+'/onnxruntime_binding.node'))) throw Error('Missing native Silero inference runtime')
    requireFile(join(res,'third-party','media-sources','SOURCES.sha256'))
  } else if (fs.existsSync(join(res,'bin')) || fs.existsSync(join(root,'resources','models')) ||
      files.some(f=>/node_modules\/(?:onnxruntime-(?:node|common))\//.test(f))) throw Error('Image package contains media-only payload')
  if (fs.existsSync(join(res,'bin','dreamina.exe')) || fs.existsSync(join(app,'canvas-studio-agent.cmd'))) throw Error('Unexpected external CLI')
  return { installedFiles:files.length, runtimeComponents:collectComponents(nm) }
}
async function afterPack(ctx) {
  const p=profile(), app=ctx.electronPlatformName==='win32'?ctx.appOutDir:join(ctx.appOutDir,p.product+'.app')
  const res=resources(app), root=join(res,'app')
  slimNative(root,p)
  const { runtimeComponents } = audit(app,p)
  const dest=join(res,'third-party')
  fs.mkdirSync(dest,{recursive:true})
  fs.copyFileSync('scripts/lite/OFL-1.1.txt',join(dest,'OFL-1.1.txt'))
  if(p.media) fs.copyFileSync('scripts/lite/SILERO-LICENSE.txt',join(dest,'Silero-VAD-LICENSE.txt'))
  // Bundled JavaScript dependencies may no longer appear as separate package folders in the installed app.
  // Collect notices from installed *production dependency closure*, incl. rendered client bundles, not all dev tooling.
  const components = new Map()
  for (const c of runtimeComponents) components.set(c.name+'@'+c.version,{...c,location:'staged-node-module'})
  const seen = new Set()
  function visit(parent, deps) {
    const requireFrom = createRequire(join(parent,'package.json'))
    for (const name of Object.keys(deps||{})) {
      if (!p.media && ['onnxruntime-node','onnxruntime-common'].includes(name)) continue
      const resolved = (requireFrom.resolve.paths(name)||[]).map(dir => join(dir,name,'package.json')).find(f=>fs.existsSync(f))
      if (!resolved) continue  // optional/peer packages absent on this target
      const dir = dirname(fs.realpathSync(resolved))
      if (seen.has(dir)) continue
      seen.add(dir)
      const meta=json(join(dir,'package.json')), key=meta.name+'@'+meta.version
      if (!components.has(key)) components.set(key,{name:meta.name,version:meta.version,license:typeof meta.license==='string'?meta.license:'NOASSERTION',location:'production-dependency (may be bundled at build time)'})
      for (const n of fs.readdirSync(dir).filter(n=>notice.test(n))) {
        const f=join(dir,n); if(!fs.statSync(f).isFile()) continue
        const d=join(dest,'licenses',encodeURIComponent(key)); fs.mkdirSync(d,{recursive:true}); fs.copyFileSync(f,join(d,n))
      }
      visit(dir,{...meta.dependencies,...meta.optionalDependencies,...meta.peerDependencies})
    }
  }
  visit(process.cwd(),json('package.json').dependencies)
  const gcc=p.media?[{name:'FFmpeg',version:'8.1.4',license:'GPL-2.0-or-later'}, {name:'zlib',version:'1.3.2',license:'Zlib'}, {name:'x264',version:'31e19f92f00c7003fa115047ce50978bc98c3a0d',license:'GPL-2.0-or-later'}, {name:'Silero VAD model',version:'repository-pinned',license:'MIT'}]:[]
  const entries=[...components.values(),{name:'Electron',version:require('electron/package.json').version,license:'MIT and Chromium third-party notices'},...gcc].sort((a,b)=>a.name.localeCompare(b.name)||a.version.localeCompare(b.version))
  fs.writeFileSync(join(dest,'components.json'), JSON.stringify({profile:p.id,source:process.env.GITHUB_SHA,components:entries},null,2)+'\n')
}
module.exports={audit,afterPack,walk}
