/**
 * Build or preflight the staging JS only. This command cannot sign, package, or deliver.
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMMERCIAL_OFFLINE_RELEASE } from '../build/commercial-offline-release.ts'
import { TRUSTED_ROOT } from '../src/main/security/license/trusted-root.generated.ts'
import { CommercialBuildError, resolveBuildProfile } from './commercial-build-profile.ts'
import checker from './check-commercial-build.cjs'

const repository = fileURLToPath(new URL('../', import.meta.url))
const channel = COMMERCIAL_OFFLINE_RELEASE.profile

function run(relative: string, args: readonly string[], env: NodeJS.ProcessEnv): void {
  const checked = spawnSync(process.execPath, [join(repository, relative), ...args], {
    cwd: repository,
    stdio: 'inherit',
    env,
    shell: false
  })
  if (checked.status !== 0) throw new Error('COMMERCIAL_BUILD_EXECUTION_FAILED')
}

function main(): void {
  const args = process.argv.slice(2)
  const onlyPreflight = args.length === 1 && args[0] === '--preflight'
  if (args.length !== 0 && !onlyPreflight) throw new Error('COMMERCIAL_BUILD_UNSUPPORTED_ARGUMENT')

  const env = { ...process.env, CANVAS_BUILD_PROFILE: process.env.CANVAS_BUILD_PROFILE ?? channel }
  const selected = resolveBuildProfile(env, {
    command: 'build',
    mode: channel,
    approvedRootKid: COMMERCIAL_OFFLINE_RELEASE.approvedRootKid
  })
  if (!selected.commercial) throw new Error('COMMERCIAL_BUILD_PROFILE_MODE_MISMATCH')
  console.log('COMMERCIAL_BUILD_PREFLIGHT_OK', { channel, rootKid: selected.trustedRoot.kid })
  if (onlyPreflight) return

  for (const target of [
    'tsconfig.node.json',
    'tsconfig.web.json',
    'packages/license-protocol/tsconfig.json',
    'tools/cs-issuer/tsconfig.json'
  ]) {
    const flags = /^tsconfig\./.test(target) ? ['--composite', 'false'] : []
    run('node_modules/typescript/bin/tsc', ['--noEmit', '-p', target, ...flags], env)
  }
  run('node_modules/electron-vite/bin/electron-vite.js', ['build', '--mode', channel], env)
  const checked = checker.checkCommercialBuild(
    join(repository, COMMERCIAL_OFFLINE_RELEASE.compileRoot),
    selected.trustedRoot,
    TRUSTED_ROOT
  )
  console.log('COMMERCIAL_BUILD_STAGING_ONLY', { channel, ...checked })
}

try {
  main()
} catch (error) {
  // Only project-owned stable error codes are safe for a persistent build log.
  const message = error instanceof Error ? error.message : ''
  console.error(
    error instanceof CommercialBuildError || /^COMMERCIAL_BUILD_[A-Z_]+$/.test(message)
      ? message
      : 'COMMERCIAL_BUILD_UNEXPECTED_FAILURE'
  )
  process.exitCode = 1
}
