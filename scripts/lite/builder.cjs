'use strict'
// Independent config: do NOT inherit the full desktop installer, its launchers, or its commercial afterPack.
const { dirname } = require('node:path')
const { profile, platform } = require('./profiles.cjs')
const p = profile()
platform()
const binding = process.platform === 'win32' ? '@napi-rs/canvas-win32-x64-msvc' : '@napi-rs/canvas-darwin-arm64'
const bindingDirectory = dirname(require.resolve(binding, { paths: [dirname(require.resolve('@napi-rs/canvas'))] }))
module.exports = {
  extends: null,
  appId: p.appId,
  productName: p.product,
  asar: false,
  npmRebuild: false, // explicit Electron ABI rebuild in the workflow, before packaging
  directories: { output: 'dist-lite/' + p.id, buildResources: 'build' },
  extraMetadata: { name: 'free-creation-' + p.id, productName: p.product, main: './out/main/index.js', scripts: null, devDependencies: null },
  files: [
    'out/**', 'resources/icon.png', 'resources/fonts/**', 'resources/skills/image-generation/**',
    ...(p.media ? ['resources/models/silero_vad.onnx'] : []),
    'package.json', '!**/*.map', '!**/{.env,.env.*,*.pfx,*.p12,.npmrc}',
    { from: bindingDirectory, to: 'node_modules/' + binding, filter: ['**/*'] }
  ],
  extraResources: [
    ...(p.media ? [{ from: '.lite-tools/bin', to: 'bin' }, { from: '.lite-tools/sources', to: 'third-party/media-sources' }] : []),
    { from: 'scripts/lite/README-使用说明.txt', to: 'README-使用说明.txt' }
  ],
  win: { target: ['dir'], executableName: p.product, signExecutable: false },
  mac: { target: ['dir'], identity: '-', hardenedRuntime: true, entitlements: 'scripts/lite/entitlements.internal.plist',
    entitlementsInherit: 'scripts/lite/entitlements.internal.plist', notarize: false, category: 'public.app-category.graphics-design' },
  afterPack: require('./packed-audit.cjs').afterPack,
  publish: null
}
