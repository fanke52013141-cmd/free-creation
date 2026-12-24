'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { planLiteBuild } = require('./build.cjs')

test('Lite native matrix invokes the pinned CLI in each explicit build mode', () => {
  const root = join(__dirname, '..', '..')
  for (const profile of ['lite-image', 'lite-media']) {
    const plan = planLiteBuild({ CANVAS_BUILD_PROFILE: profile }, [], [], root)
    assert.deepEqual(plan.args, [
      join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'),
      'build', '--mode', profile
    ])
    assert.equal(plan.cwd, root)
  }
})

test('Lite launcher rejects contaminated Node settings or extra arguments instead of clearing them', () => {
  for (const [env, execArgs, args] of [
    [{NODE_PATH:'tool-shim-path'}, [], []],
    [{NODE_OPTIONS:'--require other.js'}, [], []],
    [{}, ['--require', 'other.js'], []],
    [{}, [], ['--mode','qa']]
  ]) {
    assert.throws(
      () => planLiteBuild({CANVAS_BUILD_PROFILE: 'lite-image', ...env}, execArgs, args, '.'),
      { message: 'LITE_BUILD_REQUIRES_DIRECT_CLEAN_NODE' }
    )
  }
  for (const invalid of [undefined, 'production', 'commercial-offline', 'qa'])
    assert.throws(() => planLiteBuild({CANVAS_BUILD_PROFILE:invalid}, [], [], '.'), {
      message: 'LITE_BUILD_PROFILE_REQUIRED'
    })
})

test('Lite launcher does not strip other build resolver conflicts', () => {
  const env = Object.freeze({CANVAS_BUILD_PROFILE: 'lite-image', CANVAS_OWNER: '1',
    CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE:'ignored-by-this-launcher'})
  assert.equal(planLiteBuild(env, [], [], '.').args.at(-1), 'lite-image')
  assert.equal(env.CANVAS_OWNER, '1')
  assert.equal(env.CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE,'ignored-by-this-launcher')
})
