'use strict'
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')

// Called directly by Node in the trusted native build job, not via a pnpm
// executable shim (which unconditionally supplies dependency paths in NODE_PATH).
// The launcher does not sanitize an already-started injected Node process or
// relax the Vite resolver. Start it from a clean parent process instead.
function planLiteBuild(env, execArgv, argv, root) {
  if (env.NODE_PATH || env.NODE_OPTIONS || execArgv.length || argv.length)
    throw new Error('LITE_BUILD_REQUIRES_DIRECT_CLEAN_NODE')
  const profile = env.CANVAS_BUILD_PROFILE
  if (profile !== 'lite-image' && profile !== 'lite-media')
    throw new Error('LITE_BUILD_PROFILE_REQUIRED')
  return {
    args: [join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build', '--mode', profile],
    cwd: root
  }
}

if (require.main === module) {
  try {
    const command = planLiteBuild(process.env, process.execArgv, process.argv.slice(2), join(__dirname, '../..'))
    const result = spawnSync(process.execPath, command.args, {
      cwd: command.cwd,
      env: process.env, // keep all existing conflict inputs for resolveBuildProfile
      stdio: 'inherit',
      shell: false
    })
    process.exitCode = result.status ?? 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
module.exports = { planLiteBuild }
